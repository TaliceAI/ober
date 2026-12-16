import {
  isContextOverflowError,
  type ContextManager,
  type PrepareContextResult,
  type ToolDescriptorLike,
} from "../context/index.ts";
import type { LlmDebugLogger } from "../llm-debug-logger.ts";
import type { SessionLogger } from "../logger.ts";
import { createMessage, type AgentMemory } from "../memory.ts";
import type {
  AgentEvent,
  AgentMessage,
  ModelProvider,
  ModelResponse,
} from "../types.ts";
import { errorMessage } from "../util.ts";

export const DEFAULT_MAX_EMPTY_RESPONSE_RETRIES = 2;

export interface ModelInvokerDeps {
  provider: () => ModelProvider;
  context: () => ContextManager;
  memory: AgentMemory;
  logger?: SessionLogger;
  llmDebugLogger?: LlmDebugLogger;
  emit: (event: AgentEvent) => void;
  maxCompactionRetries: number;
  maxEmptyResponseRetries?: number;
}

export interface InvokeModelParams {
  turn?: number;
  step: number;
  userPrompt?: string;
  systemPrompt: string;
  tools: ToolDescriptorLike[];
  signal?: AbortSignal;
  /** Optional recovery prompt appended transiently if the provider returns an empty stop response. */
  buildEmptyResponseHint?: (response: ModelResponse, attempt: number) => string;
}

/** Shrink ratios applied to the current size when retrying after a failure. */
const OVERFLOW_SHRINK_RATIO = 0.5;
const TRUNCATION_SHRINK_RATIO = 0.55;

/**
 * Calls the model with a context-budgeted request. Compacts proactively when
 * over threshold, retries with harder compaction on context overflow or
 * truncation (`doneReason: "length"`), and retries transiently when a provider
 * returns an empty `stop` response (e.g. after dropping a malformed or
 * undeclared tool call).
 */
export class ModelInvoker {
  private readonly maxEmptyResponseRetries: number;

  constructor(private readonly deps: ModelInvokerDeps) {
    this.maxEmptyResponseRetries = Math.max(
      0,
      deps.maxEmptyResponseRetries ?? DEFAULT_MAX_EMPTY_RESPONSE_RETRIES,
    );
  }

  async invoke(params: InvokeModelParams): Promise<ModelResponse> {
    const { step, systemPrompt, tools, signal } = params;
    const turn = params.turn ?? 1;
    const userPrompt = params.userPrompt ?? "";
    const { logger, llmDebugLogger } = this.deps;
    let retries = 0;
    let emptyRetries = 0;
    let transientRecoveryMessage: AgentMessage | undefined;
    let committedPrepared: PrepareContextResult | undefined;
    let prepared = this.deps.context().prepareRequest({
      systemPrompt,
      tools,
      history: this.deps.memory.getMessages(),
    });

    while (true) {
      if (prepared !== committedPrepared) {
        this.commitCompaction(step, prepared, retries > 0);
        committedPrepared = prepared;
      }

      const requestMessages = transientRecoveryMessage
        ? [...prepared.messages, transientRecoveryMessage]
        : prepared.messages;

      const provider = this.deps.provider();
      const llmStart = performance.now();
      logger?.debug("llm:request", {
        step,
        provider: provider.name,
        messageCount: requestMessages.length,
        estimatedInputTokens: prepared.afterTokens,
        maxInputTokens: prepared.budget.maxInputTokens,
        contextWindow: prepared.budget.contextWindow,
        compacted: prepared.compacted,
        ...(retries > 0 ? { compactionRetry: retries } : {}),
        ...(emptyRetries > 0 ? { emptyResponseRetry: emptyRetries } : {}),
        tools: tools.map((tool) => tool.name),
      });

      const buildContextSnapshot = () => ({
        compacted: prepared.compacted,
        historyCompacted: prepared.historyCompacted,
        beforeTokens: prepared.beforeTokens,
        afterTokens: prepared.afterTokens,
        rawEstimatedAfterTokens: prepared.rawEstimatedAfterTokens,
        messagesBefore: prepared.messagesBefore,
        messagesAfter: requestMessages.length,
        budget: prepared.budget,
        systemPrompt: prepared.systemPrompt,
        tools,
        messages: requestMessages,
      });

      let response: ModelResponse;
      try {
        response = await this.generate(
          provider,
          prepared.systemPrompt,
          requestMessages,
          tools,
          signal,
        );
      } catch (err) {
        const overflow = isContextOverflowError(err);
        llmDebugLogger?.logLlmCall({
          turn,
          step,
          compactionRetry: retries,
          provider: provider.name,
          userPrompt,
          durationMs: Math.round(performance.now() - llmStart),
          context: buildContextSnapshot(),
          error: {
            message: errorMessage(err),
            isContextOverflow: overflow,
          },
        });

        const retry = overflow
          ? this.prepareRetry(
              retries,
              prepared.afterTokens,
              OVERFLOW_SHRINK_RATIO,
              params,
            )
          : undefined;
        if (!retry) throw err;
        retries += 1;
        logger?.warn("context:overflow_retry", {
          step,
          retry: retries,
          estimatedInputTokens: prepared.afterTokens,
          nextTargetTokens: retry.targetTokens,
          error: errorMessage(err),
        });
        prepared = retry.prepared;
        continue;
      }

      const durationMs = Math.round(performance.now() - llmStart);

      this.deps
        .context()
        .recordActualInputTokens(
          prepared.rawEstimatedAfterTokens,
          response.usage?.inputTokens,
        );

      llmDebugLogger?.logLlmCall({
        turn,
        step,
        compactionRetry: retries,
        provider: provider.name,
        userPrompt,
        durationMs,
        context: buildContextSnapshot(),
        response: {
          text: response.text ?? "",
          ...(response.thinking !== undefined
            ? { thinking: response.thinking }
            : {}),
          toolCalls: response.toolCalls ?? [],
          done: response.done,
          doneReason: response.doneReason,
          usage: response.usage,
        },
      });

      logger?.debug("llm:response", {
        step,
        provider: provider.name,
        durationMs,
        done: response.done,
        doneReason: response.doneReason,
        thinkingChars: response.thinking?.length ?? 0,
        text: response.text ?? "",
        toolCalls: response.toolCalls ?? [],
        usage: response.usage,
      });

      const truncated =
        (response.toolCalls ?? []).length === 0 &&
        response.doneReason === "length";
      if (truncated) {
        const retry = this.prepareRetry(
          retries,
          response.usage?.inputTokens ?? prepared.afterTokens,
          TRUNCATION_SHRINK_RATIO,
          params,
        );
        if (retry) {
          retries += 1;
          logger?.warn("context:truncated_retry", {
            step,
            retry: retries,
            inputTokens: response.usage?.inputTokens,
            outputTokens: response.usage?.outputTokens,
            thinkingChars: response.thinking?.length ?? 0,
            nextTargetTokens: retry.targetTokens,
          });
          prepared = retry.prepared;
          continue;
        }
      }

      const emptyStop =
        (response.toolCalls ?? []).length === 0 &&
        !response.text?.trim() &&
        response.done !== false &&
        response.doneReason !== "length";
      if (emptyStop && emptyRetries < this.maxEmptyResponseRetries) {
        emptyRetries += 1;
        const hint =
          params.buildEmptyResponseHint?.(response, emptyRetries) ??
          "Your previous response contained no text and no valid tool call. Please retry with a valid JSON tool call or a concise text reply.";
        transientRecoveryMessage = createMessage("user", hint);
        logger?.warn("llm:empty_response_retry", {
          step,
          retry: emptyRetries,
          doneReason: response.doneReason,
          inputTokens: response.usage?.inputTokens,
          outputTokens: response.usage?.outputTokens,
          thinkingChars: response.thinking?.length ?? 0,
        });
        continue;
      }

      return response;
    }
  }

  private generate(
    provider: ModelProvider,
    systemPrompt: string,
    messages: AgentMessage[],
    tools: ToolDescriptorLike[],
    signal?: AbortSignal,
  ): Promise<ModelResponse> {
    let streamedText = "";
    return provider.generate({
      messages,
      systemPrompt,
      tools,
      signal,
      onToken: (delta) => {
        if (!delta) return;
        streamedText += delta;
        this.deps.emit({
          type: "message:delta",
          delta,
          accumulated: streamedText,
        });
      },
    });
  }

  /** Persists compacted history and reports the compaction. */
  private commitCompaction(
    step: number,
    prepared: PrepareContextResult,
    isRetry: boolean,
  ): void {
    if (!prepared.compacted) return;
    if (prepared.historyCompacted) {
      this.deps.memory.replaceMessages(prepared.history);
    }
    const details = {
      step,
      reason: isRetry ? ("overflow_retry" as const) : ("threshold" as const),
      beforeTokens: prepared.beforeTokens,
      afterTokens: prepared.afterTokens,
      contextWindow: prepared.budget.contextWindow,
      maxInputTokens: prepared.budget.maxInputTokens,
      messagesBefore: prepared.messagesBefore,
      messagesAfter: prepared.messagesAfter,
    };
    this.deps.logger?.info("context:compacted", details);
    this.deps.emit({ type: "context:compacted", ...details });
  }

  /**
   * Prepares a harder-compacted request for a retry, or returns undefined if
   * retries are exhausted or compaction can no longer shrink the request.
   */
  private prepareRetry(
    retries: number,
    currentTokens: number,
    shrinkRatio: number,
    params: InvokeModelParams,
  ): { prepared: PrepareContextResult; targetTokens: number } | undefined {
    if (retries >= this.deps.maxCompactionRetries) return undefined;
    const targetTokens = Math.max(128, Math.floor(currentTokens * shrinkRatio));
    const prepared = this.deps.context().prepareRequest({
      systemPrompt: params.systemPrompt,
      tools: params.tools,
      history: this.deps.memory.getMessages(),
      forceCompact: true,
      targetTokensOverride: targetTokens,
    });
    return prepared.compacted && prepared.afterTokens < prepared.beforeTokens
      ? { prepared, targetTokens }
      : undefined;
  }
}
