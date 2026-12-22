import {
  isContextOverflowError,
  isMemoryPressureError,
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
const DEFAULT_THINKING_PREVIEW_CHARS = 96;

/**
 * Extracts a compact single-line live preview from the latest non-empty line
 * of a model's reasoning stream, keeping a sliding tail window when long.
 */
export function extractThinkingPreview(
  raw: string,
  maxChars = DEFAULT_THINKING_PREVIEW_CHARS,
): string {
  if (!raw) return "";
  const lines = raw.split(/\r?\n/);
  let latest = "";
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]?.trim() ?? "";
    if (trimmed) {
      latest = trimmed.replace(/\s+/g, " ");
      break;
    }
  }
  if (!latest || latest.length <= maxChars) return latest;

  const windowLen = Math.max(1, maxChars - 1);
  const startIdx = latest.length - windowLen;
  let tail = latest.slice(startIdx);
  if (startIdx > 0 && latest[startIdx - 1] !== " ") {
    const firstSpace = tail.indexOf(" ");
    if (firstSpace > 0 && firstSpace < Math.min(18, tail.length - 8)) {
      tail = tail.slice(firstSpace + 1);
    }
  }
  return `…${tail.trimStart()}`;
}

/**
 * Calls the model with a context-budgeted request. Compacts proactively when
 * over threshold, retries with harder compaction on context overflow or
 * truncation (`doneReason: "length"`), retries with a temporary smaller view
 * (stored history untouched) when the server is short on memory, and retries transiently when a provider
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
    let memoryPressure = false;
    let transientRecoveryMessage: AgentMessage | undefined;
    let committedPrepared: PrepareContextResult | undefined;
    let prepared = this.deps.context().prepareRequest({
      systemPrompt,
      tools,
      history: this.deps.memory.getMessages(),
    });

    while (true) {
      if (prepared !== committedPrepared) {
        this.commitCompaction(
          step,
          prepared,
          memoryPressure
            ? "memory_pressure"
            : retries > 0
              ? "overflow_retry"
              : "threshold",
        );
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
          step,
          prepared.systemPrompt,
          requestMessages,
          tools,
          signal,
        );
      } catch (err) {
        const overflow = isContextOverflowError(err);
        const outOfMemory = isMemoryPressureError(err);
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

        const retry =
          overflow || outOfMemory
            ? this.prepareRetry(
                retries,
                prepared.afterTokens,
                OVERFLOW_SHRINK_RATIO,
                params,
              )
            : undefined;
        if (!retry) throw err;
        retries += 1;
        memoryPressure ||= outOfMemory;
        const retryEvent = outOfMemory
          ? "context:memory_pressure_retry"
          : "context:overflow_retry";
        logger?.warn(retryEvent, {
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
          this.deps.emit({
            type: "activity",
            step,
            kind: "retrying",
            label: "Retrying with compacted context",
            detail: "Previous response hit token limit",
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
        this.deps.emit({
          type: "activity",
          step,
          kind: "retrying",
          label: "Retrying step",
          detail: `Empty model response (attempt ${emptyRetries}/${this.maxEmptyResponseRetries})`,
        });
        continue;
      }

      if (response.text !== undefined) {
        const normalizedText = response.text.trim();
        if (normalizedText !== response.text) {
          return { ...response, text: normalizedText };
        }
      }
      return response;
    }
  }

  private generate(
    provider: ModelProvider,
    step: number,
    systemPrompt: string,
    messages: AgentMessage[],
    tools: ToolDescriptorLike[],
    signal?: AbortSignal,
  ): Promise<ModelResponse> {
    let hasVisibleText = false;
    let streamedText = "";
    let thinkingText = "";
    let lastThinkingPreview = "";
    const streamingToolNames = new Map<number, string>();
    let lastToolLabel = "";

    return provider.generate({
      messages,
      systemPrompt,
      tools,
      signal,
      onToken: (delta) => {
        if (!delta) return;
        let emittedDelta = delta;
        if (!hasVisibleText) {
          emittedDelta = delta.trimStart();
          if (!emittedDelta) return;
          hasVisibleText = true;
        }
        streamedText += emittedDelta;
        this.deps.emit({
          type: "message:delta",
          delta: emittedDelta,
          accumulated: streamedText,
        });
      },
      onThinking: (delta) => {
        if (!delta) return;
        thinkingText += delta;
        const preview = extractThinkingPreview(thinkingText);
        if (!preview || preview === lastThinkingPreview) return;
        lastThinkingPreview = preview;
        this.deps.emit({
          type: "activity",
          step,
          kind: "thinking",
          label: "Thinking",
          detail: preview,
        });
      },
      onToolCallDelta: ({ index, name }) => {
        const cleanName = name?.trim();
        if (!cleanName) return;
        streamingToolNames.set(index, cleanName);
        const uniqueNames = Array.from(
          new Set(
            Array.from(streamingToolNames.entries())
              .sort(([a], [b]) => a - b)
              .map(([, toolName]) => toolName),
          ),
        );
        const label = `Preparing ${uniqueNames.join(", ")}`;
        if (label === lastToolLabel) return;
        lastToolLabel = label;
        this.deps.emit({
          type: "activity",
          step,
          kind: "preparing_tool",
          label,
        });
      },
    });
  }

  /**
   * Reports the compaction and persists compacted history, except under memory
   * pressure: RAM can free up, so that smaller view lasts for one request only.
   */
  private commitCompaction(
    step: number,
    prepared: PrepareContextResult,
    reason: Extract<AgentEvent, { type: "context:compacted" }>["reason"],
  ): void {
    if (!prepared.compacted) return;
    if (prepared.historyCompacted && reason !== "memory_pressure") {
      this.deps.memory.replaceMessages(prepared.history);
    }
    const details = {
      step,
      reason,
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
