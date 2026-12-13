import type { AgentMessage, ModelProvider, ToolResult } from "./types.ts";

export const DEFAULT_CONTEXT_WINDOW = 32_768;
export const DEFAULT_MAX_OUTPUT_TOKENS = 8_192;
export const DEFAULT_COMPACTION_TRIGGER_RATIO = 0.75;
export const DEFAULT_COMPACTION_TARGET_RATIO = 0.45;
export const DEFAULT_SAFETY_MARGIN_RATIO = 0.05;

export interface ToolDescriptorLike {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
}

/** Policy knobs for context compaction (distinct from model hardware/API limits). */
export interface ContextPolicy {
  safetyMarginRatio?: number;
  compactionTriggerRatio?: number;
  compactionTargetRatio?: number;
  keepRecentMessages?: number;
  maxSummaryChars?: number;
  maxCompactionRetries?: number;
}

export interface ContextManagerConfig extends ContextPolicy {
  contextWindow?: number;
  reserveOutputTokens?: number;
}

export interface ContextBudget {
  contextWindow: number;
  reserveOutputTokens: number;
  safetyMarginTokens: number;
  maxInputTokens: number;
  compactionTriggerTokens: number;
  compactionTargetTokens: number;
}

export interface PrepareContextInput {
  systemPrompt: string;
  tools: ToolDescriptorLike[];
  /** Persistent conversation history (user inputs and assistant responses/thoughts). */
  history: AgentMessage[];
  /** Optional ephemeral trailing messages for the current step (e.g. pending tool call + results). */
  ephemeral?: AgentMessage[];
  forceCompact?: boolean;
  targetTokensOverride?: number;
}

export interface PrepareContextResult {
  /** Compacted persistent history to store back in memory when `historyCompacted` is true. */
  history: AgentMessage[];
  /** Full message list (`history + ephemeral`) ready to send to the model provider. */
  messages: AgentMessage[];
  systemPrompt: string;
  compacted: boolean;
  historyCompacted: boolean;
  beforeTokens: number;
  afterTokens: number;
  rawEstimatedAfterTokens: number;
  budget: ContextBudget;
  messagesBefore: number;
  messagesAfter: number;
}

const SUMMARY_HEADER = "[Compacted conversation summary]";
const PER_MESSAGE_OVERHEAD_TOKENS = 8;
const BASE_REQUEST_OVERHEAD_TOKENS = 32;

/**
 * Simple, conservative token estimator for mixed prose and structured text.
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3);
}

export function estimateMessageTokens(message: AgentMessage): number {
  let tokens =
    PER_MESSAGE_OVERHEAD_TOKENS +
    estimateTextTokens(message.role) +
    estimateTextTokens(message.content);

  if (message.toolName) {
    tokens += estimateTextTokens(message.toolName) + 4;
  }
  if (message.toolCalls?.length) {
    tokens += estimateTextTokens(safeJsonStringify(message.toolCalls));
  }
  return tokens;
}

export function estimateToolsTokens(tools: ToolDescriptorLike[]): number {
  if (tools.length === 0) return 0;
  return estimateTextTokens(safeJsonStringify(tools)) + tools.length * 12;
}

export function estimateRequestTokensRaw(input: {
  systemPrompt: string;
  tools: ToolDescriptorLike[];
  messages: AgentMessage[];
}): number {
  let total =
    BASE_REQUEST_OVERHEAD_TOKENS +
    estimateTextTokens(input.systemPrompt) +
    estimateToolsTokens(input.tools);
  for (const message of input.messages) {
    total += estimateMessageTokens(message);
  }
  return total;
}

/**
 * Generic size-bounded JSON serialization for passing a tool result to the model.
 */
export function serializeToolResult(
  result: ToolResult,
  maxChars: number,
): string {
  const serialized = safeJsonStringify(result);
  if (serialized.length <= maxChars) {
    return serialized;
  }

  const previewBudget = Math.max(256, maxChars - 256);
  const headChars = Math.floor(previewBudget * 0.7);
  const tailChars = previewBudget - headChars;
  const omittedChars = serialized.length - headChars - tailChars;

  return safeJsonStringify({
    toolCallId: result.toolCallId,
    name: result.name,
    ok: result.ok,
    durationMs: result.durationMs,
    error: result.error,
    truncated: true,
    originalChars: serialized.length,
    outputPreview: `${serialized.slice(0, headChars)}\n... [truncated ${omittedChars} chars] ...\n${serialized.slice(-tailChars)}`,
  });
}

export function isContextOverflowError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /context\s*(window|length|size|limit)|maximum\s*context|too\s*many\s*tokens|prompt\s*(is\s*)?too\s*long|exceeds?\s+.*(context|token)|num_ctx|n_ctx/i.test(
    message,
  );
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function truncateHeadTail(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= 40) return text.slice(0, maxChars);

  const marker = " ...[compacted]... ";
  const available = Math.max(16, maxChars - marker.length);
  const head = Math.floor(available * 0.65);
  const tail = available - head;
  return `${text.slice(0, head)}${marker}${text.slice(-tail)}`;
}

function isSummaryMessage(msg: AgentMessage): boolean {
  return (
    msg.metadata?.compactedSummary === true ||
    msg.content.startsWith(SUMMARY_HEADER)
  );
}

function buildSummaryMessage(
  dropped: AgentMessage[],
  existingSummary: AgentMessage | undefined,
  maxChars: number,
): AgentMessage {
  const originalGoal =
    (typeof existingSummary?.metadata?.originalUserGoal === "string"
      ? existingSummary.metadata.originalUserGoal
      : undefined) ??
    dropped.find((m) => m.role === "user" && !isSummaryMessage(m))?.content;

  const lines: string[] = [SUMMARY_HEADER];
  if (originalGoal) {
    lines.push(
      `Original request: ${truncateHeadTail(originalGoal.replace(/\s+/g, " ").trim(), 400)}`,
    );
  }

  if (existingSummary) {
    const priorBody = existingSummary.content
      .replace(SUMMARY_HEADER, "")
      .replace(/^Original request:.*$/m, "")
      .trim();
    if (priorBody) {
      lines.push(
        truncateHeadTail(priorBody, Math.max(200, Math.floor(maxChars * 0.45))),
      );
    }
  }

  for (const msg of dropped) {
    if (isSummaryMessage(msg)) continue;
    const text = msg.content.replace(/\s+/g, " ").trim();
    if (!text) continue;
    if (
      msg.role === "user" &&
      originalGoal &&
      text === originalGoal.replace(/\s+/g, " ").trim()
    ) {
      continue;
    }
    lines.push(`- ${msg.role}: ${truncateHeadTail(text, 240)}`);
  }

  const content = truncateHeadTail(lines.join("\n"), maxChars);
  return {
    id: existingSummary?.id ?? `msg_cmp_${crypto.randomUUID().slice(0, 8)}`,
    role: "user",
    content,
    createdAt: existingSummary?.createdAt ?? Date.now(),
    metadata: {
      compactedSummary: true,
      ...(originalGoal ? { originalUserGoal: originalGoal } : {}),
    },
  };
}

export class ContextManager {
  private readonly contextWindow: number;
  private readonly configuredReserveOutputTokens?: number;
  private readonly safetyMarginRatio: number;
  private readonly compactionTriggerRatio: number;
  private readonly compactionTargetRatio: number;
  private readonly keepRecentMessages: number;
  private readonly maxSummaryChars: number;
  private tokenScale = 1.0;

  constructor(config?: ContextManagerConfig) {
    this.contextWindow = Math.max(
      256,
      Math.floor(config?.contextWindow ?? DEFAULT_CONTEXT_WINDOW),
    );
    this.configuredReserveOutputTokens = config?.reserveOutputTokens;
    this.safetyMarginRatio = clamp(
      config?.safetyMarginRatio ?? DEFAULT_SAFETY_MARGIN_RATIO,
      0,
      0.2,
    );
    this.compactionTriggerRatio = clamp(
      config?.compactionTriggerRatio ?? DEFAULT_COMPACTION_TRIGGER_RATIO,
      0.3,
      1.0,
    );
    this.compactionTargetRatio = clamp(
      config?.compactionTargetRatio ?? DEFAULT_COMPACTION_TARGET_RATIO,
      0.15,
      this.compactionTriggerRatio,
    );
    this.keepRecentMessages = Math.max(1, config?.keepRecentMessages ?? 4);
    this.maxSummaryChars = Math.max(300, config?.maxSummaryChars ?? 3_000);
  }

  static forProvider(
    provider: Pick<ModelProvider, "contextWindow" | "maxOutputTokens">,
    policy?: ContextPolicy,
  ): ContextManager {
    return new ContextManager({
      ...policy,
      contextWindow: provider.contextWindow,
      reserveOutputTokens: provider.maxOutputTokens,
    });
  }

  getBudget(): ContextBudget {
    const maxReserve = Math.floor(this.contextWindow * 0.5);
    const defaultReserve = Math.min(
      DEFAULT_MAX_OUTPUT_TOKENS,
      Math.floor(this.contextWindow * 0.25),
    );
    const reserveOutputTokens =
      this.configuredReserveOutputTokens !== undefined
        ? clamp(Math.floor(this.configuredReserveOutputTokens), 0, maxReserve)
        : clamp(defaultReserve, 0, maxReserve);

    const rawSafety = Math.floor(this.contextWindow * this.safetyMarginRatio);
    const safetyMarginTokens = Math.min(
      rawSafety,
      Math.max(0, this.contextWindow - reserveOutputTokens - 128),
    );

    const maxInputTokens = Math.max(
      128,
      this.contextWindow - reserveOutputTokens - safetyMarginTokens,
    );
    const compactionTriggerTokens = Math.min(
      maxInputTokens,
      Math.max(128, Math.floor(maxInputTokens * this.compactionTriggerRatio)),
    );
    const compactionTargetTokens = Math.min(
      compactionTriggerTokens,
      Math.max(96, Math.floor(maxInputTokens * this.compactionTargetRatio)),
    );

    return {
      contextWindow: this.contextWindow,
      reserveOutputTokens,
      safetyMarginTokens,
      maxInputTokens,
      compactionTriggerTokens,
      compactionTargetTokens,
    };
  }

  estimateRequestTokens(input: {
    systemPrompt: string;
    tools: ToolDescriptorLike[];
    messages: AgentMessage[];
  }): number {
    return Math.ceil(estimateRequestTokensRaw(input) * this.tokenScale);
  }

  /**
   * Calibrates the heuristic token scale using actual `inputTokens` reported
   * by the model provider.
   */
  recordActualInputTokens(
    rawEstimatedTokens: number,
    actualInputTokens?: number,
  ): void {
    if (
      typeof actualInputTokens !== "number" ||
      !Number.isFinite(actualInputTokens) ||
      actualInputTokens <= 0 ||
      rawEstimatedTokens <= 0
    ) {
      return;
    }

    const observed = clamp(actualInputTokens / rawEstimatedTokens, 0.9, 2.5);
    const smoothed = this.tokenScale * 0.5 + observed * 0.5;
    this.tokenScale = clamp(
      observed > this.tokenScale
        ? Math.max(smoothed, observed * 0.95)
        : smoothed,
      0.9,
      2.5,
    );
  }

  /**
   * Ensures `history + ephemeral` fits safely inside the model's context budget.
   * Returns messages untouched when under threshold so local runners retain KV-cache reuse.
   */
  prepareRequest(input: PrepareContextInput): PrepareContextResult {
    const budget = this.getBudget();
    const { tools } = input;
    let systemPrompt = input.systemPrompt;
    const ephemeralInput = input.ephemeral ?? [];
    const originalMessages = [...input.history, ...ephemeralInput];
    const messagesBefore = originalMessages.length;

    const estimate = (msgs: AgentMessage[], sys = systemPrompt) =>
      this.estimateRequestTokens({ systemPrompt: sys, tools, messages: msgs });

    const beforeTokens = estimate(originalMessages);
    const overheadTokens = Math.ceil(
      (BASE_REQUEST_OVERHEAD_TOKENS +
        estimateTextTokens(systemPrompt) +
        estimateToolsTokens(tools)) *
        this.tokenScale,
    );
    const availableForMessages = Math.max(
      0,
      budget.maxInputTokens - overheadTokens,
    );
    const effectiveTrigger = Math.min(
      budget.maxInputTokens,
      Math.max(
        budget.compactionTriggerTokens,
        overheadTokens + Math.floor(availableForMessages * 0.75),
      ),
    );
    const defaultTarget = Math.min(
      budget.maxInputTokens,
      Math.max(
        budget.compactionTargetTokens,
        overheadTokens + Math.floor(availableForMessages * 0.45),
      ),
    );
    const targetTokens =
      input.targetTokensOverride !== undefined
        ? Math.min(
            budget.maxInputTokens,
            Math.max(128, Math.floor(input.targetTokensOverride)),
          )
        : defaultTarget;

    const needsCompaction =
      input.forceCompact === true ||
      beforeTokens > effectiveTrigger ||
      beforeTokens > budget.maxInputTokens;

    if (!needsCompaction) {
      return {
        history: input.history,
        messages: originalMessages,
        systemPrompt,
        compacted: false,
        historyCompacted: false,
        beforeTokens,
        afterTokens: beforeTokens,
        rawEstimatedAfterTokens: estimateRequestTokensRaw({
          systemPrompt,
          tools,
          messages: originalMessages,
        }),
        budget,
        messagesBefore,
        messagesAfter: messagesBefore,
      };
    }

    let history = input.history.map((m) => ({ ...m }));
    let ephemeral = ephemeralInput.map((m) => ({ ...m }));
    let historyCompacted = false;

    // Step 1: Fold older history messages into a single concise summary message
    if (history.length > 1) {
      const baseHistory = history;
      const existingSummary = isSummaryMessage(baseHistory[0]!)
        ? baseHistory[0]
        : undefined;
      const maxKeep = Math.min(this.keepRecentMessages, baseHistory.length - 1);

      for (let keep = maxKeep; keep >= 0; keep -= 1) {
        const splitIdx = baseHistory.length - keep;
        const dropped = baseHistory.slice(0, splitIdx);
        const recent = baseHistory.slice(splitIdx);

        if (dropped.length === 1 && isSummaryMessage(dropped[0]!)) {
          continue;
        }

        const summary = buildSummaryMessage(
          dropped,
          existingSummary,
          this.maxSummaryChars,
        );
        const candidateHistory = [summary, ...recent];
        const candidateAll = [...candidateHistory, ...ephemeral];
        const candidateTokens = estimate(candidateAll);

        if (candidateTokens < estimate([...history, ...ephemeral])) {
          history = candidateHistory;
          historyCompacted = true;
        }

        if (
          candidateTokens < beforeTokens &&
          candidateTokens <= targetTokens &&
          candidateTokens <= budget.maxInputTokens
        ) {
          break;
        }
      }
    }

    // Step 2: If still over target/maxInputTokens, trim largest message contents
    const limit = Math.min(
      budget.maxInputTokens,
      input.forceCompact ? targetTokens : budget.maxInputTokens,
    );

    let iterations = 0;
    while (estimate([...history, ...ephemeral]) > limit && iterations < 16) {
      iterations += 1;

      // Prefer trimming ephemeral payloads (e.g. oversized current tool output) first,
      // then the largest history message.
      const largestEphemeralIdx = findLargestTrimmableIndex(ephemeral, 96);
      if (largestEphemeralIdx !== -1) {
        const msg = ephemeral[largestEphemeralIdx]!;
        ephemeral[largestEphemeralIdx] = {
          ...msg,
          content: truncateHeadTail(
            msg.content,
            Math.max(64, Math.floor(msg.content.length * 0.5)),
          ),
        };
        continue;
      }

      const largestHistoryIdx = findLargestTrimmableIndex(history, 96);
      if (largestHistoryIdx !== -1) {
        const msg = history[largestHistoryIdx]!;
        history[largestHistoryIdx] = {
          ...msg,
          content: truncateHeadTail(
            msg.content,
            Math.max(64, Math.floor(msg.content.length * 0.5)),
          ),
        };
        historyCompacted = true;
        continue;
      }

      // If ephemeral toolCalls args themselves exceed maxInputTokens, drop ephemeral
      // exchange and rely on the compacted user/assistant summary.
      if (
        ephemeral.length > 0 &&
        estimate([...history, ...ephemeral]) > budget.maxInputTokens
      ) {
        ephemeral = [];
        continue;
      }

      // Absolute last resort: trim systemPrompt only if still over hard ceiling
      if (
        estimate([...history, ...ephemeral]) > budget.maxInputTokens &&
        systemPrompt.length > 256
      ) {
        systemPrompt = truncateHeadTail(
          systemPrompt,
          Math.max(128, Math.floor(systemPrompt.length * 0.6)),
        );
        continue;
      }

      break;
    }

    const finalMessages = [...history, ...ephemeral];
    const afterTokens = estimate(finalMessages, systemPrompt);
    const compacted =
      afterTokens < beforeTokens || systemPrompt !== input.systemPrompt;

    return {
      history: compacted && historyCompacted ? history : input.history,
      messages: compacted ? finalMessages : originalMessages,
      systemPrompt,
      compacted,
      historyCompacted: compacted && historyCompacted,
      beforeTokens,
      afterTokens: compacted ? afterTokens : beforeTokens,
      rawEstimatedAfterTokens: estimateRequestTokensRaw({
        systemPrompt,
        tools,
        messages: compacted ? finalMessages : originalMessages,
      }),
      budget,
      messagesBefore,
      messagesAfter: compacted ? finalMessages.length : messagesBefore,
    };
  }
}

function findLargestTrimmableIndex(
  messages: AgentMessage[],
  minLen: number,
): number {
  let largestIdx = -1;
  let largestLen = minLen;
  for (let i = 0; i < messages.length; i += 1) {
    const len = messages[i]!.content.length;
    if (len > largestLen) {
      largestLen = len;
      largestIdx = i;
    }
  }
  return largestIdx;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
