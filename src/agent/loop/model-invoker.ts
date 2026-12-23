import {
  createMessage,
  isContextOverflowError,
  isMemoryPressureError,
  summarize,
  type PreparedRequest,
  type SessionContext,
  type SummaryRequest,
  type ToolDescriptorLike,
} from "../context/index.ts";
import type { LlmDebugLogger } from "../llm-debug-logger.ts";
import type { SessionLogger } from "../logger.ts";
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
  session: SessionContext;
  logger?: SessionLogger;
  llmDebugLogger?: LlmDebugLogger;
  emit: (event: AgentEvent) => void;
  /** Reports the cost of summary requests, which are not returned to the loop. */
  onSummaryCost?: (usd: number) => void;
  maxCompactionRetries: number;
  maxEmptyResponseRetries?: number;
  /** Silence after which the feed says what the model is probably doing. */
  quietMs?: number;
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
const DEFAULT_QUIET_MS = 3_000;
const DEFAULT_THINKING_PREVIEW_CHARS = 96;

const COMPACTION_EVENT_REASONS = {
  budget: "threshold",
  overflow: "overflow_retry",
  pressure: "memory_pressure",
  "model-change": "model_change",
} as const satisfies Record<NonNullable<PreparedRequest["changed"]>, string>;

function formatTokenCount(tokens: number): string {
  return tokens < 1_000 ? String(tokens) : `${(tokens / 1_000).toFixed(1)}k`;
}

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
    let memoryPressure = false;
    let transientRecoveryMessage: AgentMessage | undefined;
    let reportedPrepared: PreparedRequest | undefined;
    await this.summarizeIfNeeded(params);
    let prepared = this.deps.session.prepare({ systemPrompt, tools });

    while (true) {
      if (prepared !== reportedPrepared) {
        this.reportCompaction(step, prepared);
        this.reportUsage(prepared);
        reportedPrepared = prepared;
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
        compacted: prepared.changed !== undefined,
        ...(prepared.underPressure ? { memoryPressure: true } : {}),
        mementoId: prepared.mementoId,
        ...(retries > 0 ? { compactionRetry: retries } : {}),
        ...(emptyRetries > 0 ? { emptyResponseRetry: emptyRetries } : {}),
        tools: tools.map((tool) => tool.name),
      });

      const buildContextSnapshot = () => ({
        compacted: prepared.changed !== undefined,
        mementoId: prepared.mementoId,
        beforeTokens: prepared.beforeTokens,
        afterTokens: prepared.afterTokens,
        rawEstimatedAfterTokens: prepared.rawEstimatedAfterTokens,
        messagesBefore: prepared.messagesBefore,
        messagesAfter: requestMessages.length,
        budget: prepared.budget,
        systemPrompt,
        tools,
        messages: requestMessages,
      });

      let response: ModelResponse;
      try {
        response = await this.generate(
          provider,
          step,
          systemPrompt,
          requestMessages,
          tools,
          prepared.afterTokens,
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
                prepared,
                prepared.afterTokens,
                OVERFLOW_SHRINK_RATIO,
                memoryPressure || outOfMemory,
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

      this.deps.session.recordActualInputTokens(
        prepared.rawEstimatedAfterTokens,
        response.usage?.inputTokens,
      );
      if (response.usage?.inputTokens) {
        this.reportUsage(prepared, response.usage.inputTokens);
      }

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
          prepared,
          response.usage?.inputTokens ?? prepared.afterTokens,
          TRUNCATION_SHRINK_RATIO,
          memoryPressure,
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

  private async generate(
    provider: ModelProvider,
    step: number,
    systemPrompt: string,
    messages: AgentMessage[],
    tools: ToolDescriptorLike[],
    inputTokens: number,
    signal?: AbortSignal,
  ): Promise<ModelResponse> {
    const quiet = this.watchForSilence(step, inputTokens);
    let hasVisibleText = false;
    let streamedText = "";
    let thinkingText = "";
    let lastThinkingPreview = "";
    const streamingToolNames = new Map<number, string>();
    let lastToolLabel = "";

    const request = {
      messages,
      systemPrompt,
      tools,
      signal,
      onToken: (delta: string) => {
        if (!delta) return;
        quiet.onOutput();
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
      onThinking: (delta: string) => {
        if (!delta) return;
        const wasQuiet = quiet.onOutput();
        thinkingText += delta;
        const preview = extractThinkingPreview(thinkingText);
        if (!preview || (preview === lastThinkingPreview && !wasQuiet)) return;
        lastThinkingPreview = preview;
        this.deps.emit({
          type: "activity",
          step,
          kind: "thinking",
          label: "Thinking",
          detail: preview,
        });
      },
      onToolCallDelta: ({ index, name }: { index: number; name?: string }) => {
        quiet.stop();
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
    };
    try {
      return await provider.generate(request);
    } finally {
      quiet.stop();
    }
  }

  /**
   * Explains long silences. Before the first output the server is reading the
   * prompt. Later it is usually writing a tool call, which servers such as
   * Ollama only send once it is complete.
   */
  private watchForSilence(step: number, inputTokens: number) {
    const quietMs = this.deps.quietMs ?? DEFAULT_QUIET_MS;
    let hasOutput = false;
    let reported = false;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        reported = true;
        this.deps.emit({
          type: "activity",
          step,
          ...(hasOutput
            ? {
                kind: "writing" as const,
                label: "Writing",
                detail: "Long tool calls appear once they are complete",
              }
            : {
                kind: "reading_context" as const,
                label: "Reading context",
                detail: `~${formatTokenCount(inputTokens)} tokens`,
              }),
        });
      }, quietMs);
    };
    arm();
    return {
      /** Returns whether a silence had been reported. */
      onOutput: (): boolean => {
        const wasReported = reported;
        reported = false;
        hasOutput = true;
        if (!stopped) arm();
        return wasReported;
      },
      stop: () => {
        stopped = true;
        clearTimeout(timer);
      },
    };
  }

  /** Summarizes older work first when shortening it would not be enough. */
  private async summarizeIfNeeded(params: InvokeModelParams): Promise<void> {
    const request = this.deps.session.pendingSummary(params);
    if (!request) return;
    try {
      const text = await this.summarize(request, params.step, params.signal);
      if (this.deps.session.addSummary(request, text)) return;
      this.deps.logger?.warn("context:summary_rejected", {
        step: params.step,
        chars: text?.length ?? 0,
      });
    } catch (err) {
      if (params.signal?.aborted) throw err;
      this.deps.logger?.warn("context:summary_failed", {
        step: params.step,
        error: errorMessage(err),
      });
    }
    // Without a summary, `prepare` leaves out the oldest steps instead.
  }

  /** Runs a summary request against the active model. */
  async summarize(
    request: SummaryRequest,
    step: number,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const provider = this.deps.provider();
    const start = performance.now();
    this.deps.emit({
      type: "activity",
      step,
      kind: "compacting",
      label: "Summarizing earlier work",
    });
    return summarize(request, {
      provider,
      maxInputTokens: this.deps.session.getBudget().maxInputTokens,
      signal,
      onResponse: (response) => {
        this.deps.logger?.info("context:summary", {
          step,
          provider: provider.name,
          entries: request.entries.length,
          durationMs: Math.round(performance.now() - start),
          doneReason: response.doneReason,
          text: response.text ?? "",
          usage: response.usage,
        });
        this.deps.onSummaryCost?.(response.usage?.estimatedCostUsd ?? 0);
      },
    });
  }

  /** Reports a change in what the model sees. */
  private reportUsage(
    { afterTokens, budget }: PreparedRequest,
    tokens = afterTokens,
  ): void {
    this.deps.emit({
      type: "context:usage",
      tokens,
      contextWindow: budget.contextWindow,
    });
  }

  private reportCompaction(step: number, prepared: PreparedRequest): void {
    if (!prepared.changed) return;
    const details = {
      step,
      reason: COMPACTION_EVENT_REASONS[prepared.changed],
      beforeTokens: prepared.beforeTokens,
      afterTokens: prepared.afterTokens,
      contextWindow: prepared.budget.contextWindow,
      maxInputTokens: prepared.budget.maxInputTokens,
      messagesBefore: prepared.messagesBefore,
      messagesAfter: prepared.messagesAfter,
    };
    this.deps.logger?.info("context:compacted", {
      ...details,
      mementoId: prepared.mementoId,
    });
    this.deps.emit({ type: "context:compacted", ...details });
  }

  /**
   * Prepares a harder-compacted request for a retry, or returns undefined if
   * retries are exhausted or compaction can no longer shrink the request.
   */
  private prepareRetry(
    retries: number,
    previous: PreparedRequest,
    currentTokens: number,
    shrinkRatio: number,
    memoryPressure: boolean,
    params: InvokeModelParams,
  ): { prepared: PreparedRequest; targetTokens: number } | undefined {
    if (retries >= this.deps.maxCompactionRetries) return undefined;
    const targetTokens = Math.max(128, Math.floor(currentTokens * shrinkRatio));
    const prepared = this.deps.session.prepare({
      systemPrompt: params.systemPrompt,
      tools: params.tools,
      retry: {
        targetTokens,
        reason: memoryPressure ? "pressure" : "overflow",
      },
    });
    // Raw estimates: calibration may have changed since the previous attempt.
    return prepared.changed &&
      prepared.rawEstimatedAfterTokens < previous.rawEstimatedAfterTokens
      ? { prepared, targetTokens }
      : undefined;
  }
}
