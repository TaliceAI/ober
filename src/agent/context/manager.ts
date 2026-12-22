import type { AgentMessage, ModelProvider } from "../types.ts";
import { safeJsonStringify } from "../util.ts";
import {
  estimateMessagesTokens,
  estimateOverheadTokensRaw,
  estimateRequestTokensRaw,
  estimateToolsTokens,
  type ToolDescriptorLike,
} from "./estimate.ts";
import { groupMessagesAtomic, sanitizeMessageSequence } from "./sequence.ts";
import {
  buildSummaryMessage,
  compactOldToolCallArgs,
  compactOldToolMessage,
  isSummaryMessage,
  truncateToolCallArgs,
} from "./summary.ts";
import { truncateHeadTail } from "./truncate.ts";

export const DEFAULT_MAX_OUTPUT_TOKENS = 8_192;
export const DEFAULT_COMPACTION_TRIGGER_RATIO = 0.75;
export const DEFAULT_COMPACTION_TARGET_RATIO = 0.45;
export const DEFAULT_SAFETY_MARGIN_RATIO = 0.05;

const MAX_TRIM_ITERATIONS = 16;
const MIN_TRIMMABLE_CHARS = 96;
const MIN_TRIMMED_CHARS = 64;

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

/** With an unknown window, `contextWindow` is null and token limits are infinite. */
export interface ContextBudget {
  contextWindow: number | null;
  reserveOutputTokens: number;
  safetyMarginTokens: number;
  maxInputTokens: number;
  compactionTriggerTokens: number;
  compactionTargetTokens: number;
}

export interface PrepareContextInput {
  systemPrompt: string;
  tools: ToolDescriptorLike[];
  /** Persistent conversation history, including tool-call exchanges. */
  history: AgentMessage[];
  forceCompact?: boolean;
  targetTokensOverride?: number;
}

export interface PrepareContextResult {
  /** Compacted persistent history to store back in memory when `historyCompacted` is true. */
  history: AgentMessage[];
  /** Message list ready to send to the model provider. */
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

/** Mutable working state shared by the compaction phases of one request. */
interface CompactionPass {
  history: AgentMessage[];
  systemPrompt: string;
  historyCompacted: boolean;
  /** Scaled token estimate for `history` under `systemPrompt`. */
  estimate: (messages: AgentMessage[]) => number;
}

export class ContextManager {
  private readonly contextWindow?: number;
  private readonly configuredReserveOutputTokens?: number;
  private readonly safetyMarginRatio: number;
  private readonly compactionTriggerRatio: number;
  private readonly compactionTargetRatio: number;
  private readonly keepRecentMessages: number;
  private readonly maxSummaryChars: number;
  private tokenScale = 1.0;

  constructor(config?: ContextManagerConfig) {
    this.contextWindow =
      config?.contextWindow === undefined
        ? undefined
        : Math.max(256, Math.floor(config.contextWindow));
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
    if (this.contextWindow === undefined) {
      // No proactive compaction; overflow and truncation retries still apply.
      return {
        contextWindow: null,
        reserveOutputTokens: this.configuredReserveOutputTokens ?? 0,
        safetyMarginTokens: 0,
        maxInputTokens: Number.POSITIVE_INFINITY,
        compactionTriggerTokens: Number.POSITIVE_INFINITY,
        compactionTargetTokens: Number.POSITIVE_INFINITY,
      };
    }

    const maxReserve = Math.floor(this.contextWindow * 0.5);
    const defaultReserve = Math.min(
      DEFAULT_MAX_OUTPUT_TOKENS,
      Math.floor(this.contextWindow * 0.25),
    );
    const reserveOutputTokens = clamp(
      this.configuredReserveOutputTokens !== undefined
        ? Math.floor(this.configuredReserveOutputTokens)
        : defaultReserve,
      0,
      maxReserve,
    );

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
   * Ensures history fits safely inside the model's context budget. Returns
   * messages untouched when under threshold so local runners retain KV-cache reuse.
   *
   * Compaction runs in three phases, each only if still needed:
   * 1. shrink bulky tool results/arguments in older groups,
   * 2. fold older groups into a single summary message,
   * 3. trim the largest remaining messages (and, last resort, the system prompt).
   */
  prepareRequest(input: PrepareContextInput): PrepareContextResult {
    const budget = this.getBudget();
    const toolsRawTokens = estimateToolsTokens(input.tools);
    const rawTokens = (messages: AgentMessage[], systemPrompt: string) =>
      estimateOverheadTokensRaw(systemPrompt, []) +
      toolsRawTokens +
      estimateMessagesTokens(messages);
    const scaled = (messages: AgentMessage[], systemPrompt: string) =>
      Math.ceil(rawTokens(messages, systemPrompt) * this.tokenScale);

    const original = input.history;
    const messagesBefore = original.length;
    const beforeTokens = scaled(original, input.systemPrompt);

    const unchanged = (): PrepareContextResult => ({
      history: original,
      messages: original,
      systemPrompt: input.systemPrompt,
      compacted: false,
      historyCompacted: false,
      beforeTokens,
      afterTokens: beforeTokens,
      rawEstimatedAfterTokens: rawTokens(original, input.systemPrompt),
      budget,
      messagesBefore,
      messagesAfter: messagesBefore,
    });

    const overheadTokens = scaled([], input.systemPrompt);
    const { triggerTokens, targetTokens } = this.computeThresholds(
      budget,
      overheadTokens,
      input.targetTokensOverride,
    );

    const needsCompaction =
      input.forceCompact === true ||
      beforeTokens > triggerTokens ||
      beforeTokens > budget.maxInputTokens;
    if (!needsCompaction) return unchanged();

    const pass: CompactionPass = {
      history: sanitizeMessageSequence(original),
      systemPrompt: input.systemPrompt,
      historyCompacted: false,
      estimate: (messages) => scaled(messages, pass.systemPrompt),
    };

    this.compactOldGroups(pass);
    this.foldOldGroupsIntoSummary(pass, {
      beforeTokens,
      targetTokens,
      maxInputTokens: budget.maxInputTokens,
      forceCompact: input.forceCompact === true,
    });
    this.trimLargestMessages(pass, {
      limit: input.forceCompact ? targetTokens : budget.maxInputTokens,
      maxInputTokens: budget.maxInputTokens,
    });

    const finalMessages = sanitizeMessageSequence(pass.history);
    const afterTokens = pass.estimate(finalMessages);
    const compacted =
      afterTokens < beforeTokens || pass.systemPrompt !== input.systemPrompt;
    if (!compacted) return unchanged();

    return {
      history: pass.historyCompacted ? finalMessages : original,
      messages: finalMessages,
      systemPrompt: pass.systemPrompt,
      compacted: true,
      historyCompacted: pass.historyCompacted,
      beforeTokens,
      afterTokens,
      rawEstimatedAfterTokens: rawTokens(finalMessages, pass.systemPrompt),
      budget,
      messagesBefore,
      messagesAfter: finalMessages.length,
    };
  }

  private computeThresholds(
    budget: ContextBudget,
    overheadTokens: number,
    targetTokensOverride?: number,
  ): { triggerTokens: number; targetTokens: number } {
    const availableForMessages = Math.max(
      0,
      budget.maxInputTokens - overheadTokens,
    );
    const triggerTokens = Math.min(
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
      targetTokensOverride !== undefined
        ? Math.min(
            budget.maxInputTokens,
            Math.max(128, Math.floor(targetTokensOverride)),
          )
        : defaultTarget;
    return { triggerTokens, targetTokens };
  }

  /**
   * Phase 1: compact bulky tool payloads (results and call arguments) in older
   * groups, keeping recent steps and full tool-call lineage intact.
   */
  private compactOldGroups(pass: CompactionPass): void {
    const groups = groupMessagesAtomic(pass.history);
    const olderCount = groups.length - this.keepRecentMessages;
    if (olderCount <= 0) return;

    let shrunkAny = false;
    const candidate = groups.flatMap((group, idx) => {
      if (idx >= olderCount) return group;
      return group.map((msg) => {
        const next = compactOldToolCallArgs(compactOldToolMessage(msg));
        if (next !== msg) shrunkAny = true;
        return next;
      });
    });

    if (shrunkAny && pass.estimate(candidate) < pass.estimate(pass.history)) {
      pass.history = candidate;
      pass.historyCompacted = true;
    }
  }

  /**
   * Phase 2: fold older atomic groups into one summary message while still
   * above target (never splitting assistant(toolCalls) from tool results).
   */
  private foldOldGroupsIntoSummary(
    pass: CompactionPass,
    limits: {
      beforeTokens: number;
      targetTokens: number;
      maxInputTokens: number;
      forceCompact: boolean;
    },
  ): void {
    const groups = groupMessagesAtomic(pass.history);
    let currentTokens = pass.estimate(pass.history);
    const overTarget =
      currentTokens > limits.targetTokens ||
      currentTokens > limits.maxInputTokens ||
      (limits.forceCompact && currentTokens >= limits.beforeTokens);
    if (groups.length <= 1 || !overTarget) return;

    const firstMessage = groups[0]![0]!;
    const existingSummary = isSummaryMessage(firstMessage)
      ? firstMessage
      : undefined;
    const maxKeepGroups = Math.min(this.keepRecentMessages, groups.length - 1);

    for (let keep = maxKeepGroups; keep >= 0; keep -= 1) {
      const splitIdx = groups.length - keep;
      const dropped = groups.slice(0, splitIdx).flat();
      if (dropped.length === 1 && isSummaryMessage(dropped[0]!)) continue;

      const summary = buildSummaryMessage(
        dropped,
        existingSummary,
        this.maxSummaryChars,
      );
      const candidate = sanitizeMessageSequence([
        summary,
        ...groups.slice(splitIdx).flat(),
      ]);
      const candidateTokens = pass.estimate(candidate);

      if (candidateTokens < currentTokens) {
        pass.history = candidate;
        pass.historyCompacted = true;
        currentTokens = candidateTokens;
      }

      if (
        candidateTokens < limits.beforeTokens &&
        candidateTokens <= limits.targetTokens &&
        candidateTokens <= limits.maxInputTokens
      ) {
        return;
      }
    }
  }

  /**
   * Phase 3: while over `limit`, halve the largest messages (tool results
   * first). Above the hard ceiling, fold the oldest group into the summary
   * and, as an absolute last resort, trim the system prompt.
   */
  private trimLargestMessages(
    pass: CompactionPass,
    limits: { limit: number; maxInputTokens: number },
  ): void {
    const limit = Math.min(limits.maxInputTokens, limits.limit);

    for (let i = 0; i < MAX_TRIM_ITERATIONS; i += 1) {
      const currentTokens = pass.estimate(pass.history);
      if (currentTokens <= limit) return;

      if (
        shrinkLargestMessage(pass.history, (m) => m.role === "tool") ||
        shrinkLargestMessage(pass.history)
      ) {
        pass.historyCompacted = true;
        continue;
      }

      if (currentTokens <= limits.maxInputTokens) return;

      const groups = groupMessagesAtomic(pass.history);
      if (groups.length > 1) {
        const existingSummary = isSummaryMessage(groups[0]![0]!)
          ? groups[0]![0]
          : undefined;
        const dropCount = existingSummary ? 2 : 1;
        const summary = buildSummaryMessage(
          groups.slice(0, dropCount).flat(),
          existingSummary,
          this.maxSummaryChars,
        );
        pass.history = sanitizeMessageSequence([
          summary,
          ...groups.slice(dropCount).flat(),
        ]);
        pass.historyCompacted = true;
        continue;
      }

      if (pass.systemPrompt.length > 256) {
        pass.systemPrompt = truncateHeadTail(
          pass.systemPrompt,
          Math.max(128, Math.floor(pass.systemPrompt.length * 0.6)),
        );
        continue;
      }

      return;
    }
  }
}

function messageSize(msg: AgentMessage): number {
  return (
    msg.content.length +
    (msg.toolCalls?.length ? safeJsonStringify(msg.toolCalls).length : 0)
  );
}

/** Halves a message's content and its longest tool-call string arguments. */
function halveMessage(msg: AgentMessage): AgentMessage {
  const content =
    msg.content.length > MIN_TRIMMED_CHARS
      ? truncateHeadTail(
          msg.content,
          Math.max(MIN_TRIMMED_CHARS, Math.floor(msg.content.length * 0.5)),
        )
      : msg.content;

  let toolCalls = msg.toolCalls;
  if (toolCalls?.length) {
    const longestArg = Math.max(
      0,
      ...toolCalls.flatMap((c) =>
        Object.values(c.args ?? {}).map((v) =>
          typeof v === "string" ? v.length : 0,
        ),
      ),
    );
    if (longestArg > MIN_TRIMMED_CHARS) {
      toolCalls = truncateToolCallArgs(
        toolCalls,
        Math.max(MIN_TRIMMED_CHARS, Math.floor(longestArg * 0.5)),
      ).calls;
    }
  }

  return { ...msg, content, ...(toolCalls ? { toolCalls } : {}) };
}

/**
 * Halves the largest message (by content + tool-call size) that can still
 * shrink. Mutates the array slot (not the message). Returns false if none could.
 */
function shrinkLargestMessage(
  messages: AgentMessage[],
  predicate?: (msg: AgentMessage) => boolean,
): boolean {
  const candidates = messages
    .map((msg, idx) => ({ idx, size: messageSize(msg) }))
    .filter(
      ({ idx, size }) =>
        size > MIN_TRIMMABLE_CHARS && (!predicate || predicate(messages[idx]!)),
    )
    .sort((a, b) => b.size - a.size);

  for (const { idx, size } of candidates) {
    const next = halveMessage(messages[idx]!);
    if (messageSize(next) < size) {
      messages[idx] = next;
      return true;
    }
  }
  return false;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
