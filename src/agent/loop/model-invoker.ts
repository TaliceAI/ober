import {
  isContextOverflowError,
  type ContextManager,
  type PrepareContextResult,
  type ToolDescriptorLike,
} from "../context/index.ts";
import type { SessionLogger } from "../logger.ts";
import type { AgentMemory } from "../memory.ts";
import type { AgentEvent, ModelProvider, ModelResponse } from "../types.ts";
import { errorMessage } from "../util.ts";

export interface ModelInvokerDeps {
  provider: () => ModelProvider;
  context: () => ContextManager;
  memory: AgentMemory;
  logger?: SessionLogger;
  emit: (event: AgentEvent) => void;
  maxCompactionRetries: number;
}

export interface InvokeModelParams {
  step: number;
  systemPrompt: string;
  tools: ToolDescriptorLike[];
  signal?: AbortSignal;
}

/** Shrink ratios applied to the current size when retrying after a failure. */
const OVERFLOW_SHRINK_RATIO = 0.5;
const TRUNCATION_SHRINK_RATIO = 0.55;

/**
 * Calls the model with a context-budgeted request. Compacts proactively when
 * over threshold, and retries with harder compaction when the provider reports
 * a context overflow or truncates the response (`doneReason: "length"`).
 */
export class ModelInvoker {
  constructor(private readonly deps: ModelInvokerDeps) {}

  async invoke(params: InvokeModelParams): Promise<ModelResponse> {
    const { step, systemPrompt, tools, signal } = params;
    const { logger } = this.deps;
    let retries = 0;
    let prepared = this.deps.context().prepareRequest({
      systemPrompt,
      tools,
      history: this.deps.memory.getMessages(),
    });

    while (true) {
      this.commitCompaction(step, prepared, retries > 0);

      const provider = this.deps.provider();
      const llmStart = performance.now();
      logger?.debug("llm:request", {
        step,
        provider: provider.name,
        messageCount: prepared.messages.length,
        estimatedInputTokens: prepared.afterTokens,
        maxInputTokens: prepared.budget.maxInputTokens,
        contextWindow: prepared.budget.contextWindow,
        compacted: prepared.compacted,
        ...(retries > 0 ? { compactionRetry: retries } : {}),
        tools: tools.map((tool) => tool.name),
      });

      let response: ModelResponse;
      try {
        response = await this.generate(provider, prepared, tools, signal);
      } catch (err) {
        const retry = isContextOverflowError(err)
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

      this.deps
        .context()
        .recordActualInputTokens(
          prepared.rawEstimatedAfterTokens,
          response.usage?.inputTokens,
        );

      logger?.debug("llm:response", {
        step,
        provider: provider.name,
        durationMs: Math.round(performance.now() - llmStart),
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

      return response;
    }
  }

  private generate(
    provider: ModelProvider,
    prepared: PrepareContextResult,
    tools: ToolDescriptorLike[],
    signal?: AbortSignal,
  ): Promise<ModelResponse> {
    let streamedText = "";
    return provider.generate({
      messages: prepared.messages,
      systemPrompt: prepared.systemPrompt,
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
