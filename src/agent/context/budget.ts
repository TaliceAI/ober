import type { ModelProvider } from "../types.ts";
import { CHARS_PER_TOKEN } from "./estimate.ts";

export type ModelLimits = Pick<
  ModelProvider,
  "contextWindow" | "maxOutputTokens"
>;

/** Compaction policy. All sizes are shares of the model's own limits. */
export interface ContextPolicy {
  safetyMarginRatio?: number;
  compactionTriggerRatio?: number;
  compactionTargetRatio?: number;
  /** Share of the message budget kept in full for the most recent work. */
  recentRatio?: number;
  maxCompactionRetries?: number;
}

/** With an unknown window, `contextWindow` is null and `maxInputTokens` infinite. */
export interface ContextBudget {
  contextWindow: number | null;
  reserveOutputTokens: number;
  safetyMarginTokens: number;
  maxInputTokens: number;
}

export interface CompactionThresholds {
  /** Compact when a request is larger than this. */
  triggerTokens: number;
  /** Size to aim for when compacting. */
  targetTokens: number;
}

const DEFAULT_SAFETY_MARGIN_RATIO = 0.05;
const DEFAULT_TRIGGER_RATIO = 0.75;
/** Low enough that local servers can reuse their KV cache for several steps. */
const DEFAULT_TARGET_RATIO = 0.3;
const DEFAULT_OUTPUT_RATIO = 0.25;
const TOOL_RESULT_RATIO = 0.12;
const MIN_TOOL_RESULT_CHARS = 1_024;
/** Used only while the context window is unknown. */
const UNKNOWN_WINDOW_TOOL_RESULT_CHARS = 8_000;

export function computeBudget(
  limits: ModelLimits,
  policy: ContextPolicy = {},
): ContextBudget {
  const { contextWindow, maxOutputTokens } = limits;
  if (contextWindow === undefined) {
    // No proactive compaction; overflow and truncation retries still apply.
    return {
      contextWindow: null,
      reserveOutputTokens: maxOutputTokens ?? 0,
      safetyMarginTokens: 0,
      maxInputTokens: Number.POSITIVE_INFINITY,
    };
  }

  const reserveOutputTokens = Math.floor(
    Math.min(
      maxOutputTokens ?? contextWindow * DEFAULT_OUTPUT_RATIO,
      contextWindow * 0.5,
    ),
  );
  const safetyMarginTokens = Math.floor(
    contextWindow *
      clamp(policy.safetyMarginRatio ?? DEFAULT_SAFETY_MARGIN_RATIO, 0, 0.2),
  );
  return {
    contextWindow,
    reserveOutputTokens,
    safetyMarginTokens,
    maxInputTokens: contextWindow - reserveOutputTokens - safetyMarginTokens,
  };
}

/**
 * Trigger and target for one request. Both leave the fixed overhead (system
 * prompt and tool schemas) out of the shares, so a large overhead does not
 * cause compaction on every step.
 */
export function computeThresholds(
  budget: ContextBudget,
  overheadTokens: number,
  policy: ContextPolicy = {},
): CompactionThresholds {
  const { maxInputTokens } = budget;
  const trigger = clamp(
    policy.compactionTriggerRatio ?? DEFAULT_TRIGGER_RATIO,
    0.3,
    1,
  );
  const target = clamp(
    policy.compactionTargetRatio ?? DEFAULT_TARGET_RATIO,
    0.15,
    trigger,
  );
  const available = Math.max(0, maxInputTokens - overheadTokens);
  const share = (ratio: number) =>
    Math.min(maxInputTokens, Math.floor(overheadTokens + available * ratio));
  return { triggerTokens: share(trigger), targetTokens: share(target) };
}

/** Largest single tool result shown to the model, in characters. */
export function maxToolResultChars(budget: ContextBudget): number {
  if (budget.contextWindow === null) return UNKNOWN_WINDOW_TOOL_RESULT_CHARS;
  return Math.max(
    MIN_TOOL_RESULT_CHARS,
    Math.floor(budget.maxInputTokens * TOOL_RESULT_RATIO * CHARS_PER_TOKEN),
  );
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
