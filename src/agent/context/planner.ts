import { stableStringify } from "../util.ts";
import { CHARS_PER_TOKEN } from "./estimate.ts";
import type { LedgerEntry } from "./ledger.ts";
import { isPinned } from "./tags.ts";
import { Level, type Segment } from "./view.ts";

export interface PlanInput {
  /** Visible entries, oldest first. */
  entries: readonly LedgerEntry[];
  /** Starting segment for each entry, in the same order. */
  segments: readonly Segment[];
  /** Size to aim for. Older entries are compressed until it is reached. */
  targetTokens: number;
  /** Recent entries are compressed only when the request is above this. */
  hardLimitTokens: number;
  /** Tokens available for recent work that should stay in full. */
  recentTokens: number;
  toolResultChars: number;
  /** Size of the whole request for the given segments. */
  cost: (segments: readonly Segment[]) => number;
  /** Positions covered by the available LLM summary. */
  summarized?: ReadonlySet<number>;
  /** False to stop before entries are left out or recent work is reduced. */
  allowLoss?: boolean;
}

export interface Plan {
  segments: Segment[];
  /** Whether the target was reached. */
  fits: boolean;
  /** Index of the first entry treated as recent work. */
  recentStart: number;
}

const TRIM_RATIO = 0.01;
const MIN_TRIM_CHARS = 240;
const MIN_CAPPED_RESULT_CHARS = 512;

/**
 * Chooses a level for each entry so the request fits. Old entries go first, and
 * each step stops as soon as the target is reached. User messages always stay
 * in full, and decisions are never omitted.
 */
export function planSegments(input: PlanInput): Plan {
  const { entries, targetTokens, hardLimitTokens, cost } = input;
  let segments = [...input.segments];

  const raise = (index: number, level: Level, maxChars?: number): Segment => {
    const current = segments[index]!;
    if (entries[index]!.tags.has("user") || current.level > level) {
      return current;
    }
    return { seq: current.seq, level, ...(maxChars ? { maxChars } : {}) };
  };

  /** Raises as few of the oldest `indexes` as needed; true when it fits. */
  const apply = (
    indexes: number[],
    limit: number,
    level: Level,
    maxChars?: number,
  ): boolean => {
    if (cost(segments) <= limit) return true;
    const withFirst = (count: number): Segment[] => {
      const next = [...segments];
      for (const index of indexes.slice(0, count)) {
        next[index] = raise(index, level, maxChars);
      }
      return next;
    };
    let low = 0;
    let high = indexes.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (cost(withFirst(middle)) <= limit) high = middle;
      else low = middle + 1;
    }
    const next = withFirst(low);
    // A digest can be longer than a very short entry.
    if (cost(next) < cost(segments)) segments = next;
    return cost(segments) <= limit;
  };

  const recentStart = findRecentStart(input);
  const result = (): Plan => ({
    segments,
    fits: cost(segments) <= targetTokens,
    recentStart,
  });
  const all = entries.map((_, index) => index);
  const old = all.slice(0, recentStart);
  const recent = all.slice(recentStart);
  const superseded = findSuperseded(entries);
  const trimChars = Math.max(
    MIN_TRIM_CHARS,
    Math.floor(targetTokens * TRIM_RATIO * CHARS_PER_TOKEN),
  );

  const disposable = old.filter(
    (i) => entries[i]!.tags.has("noise") || superseded.has(i),
  );
  if (
    apply(disposable, targetTokens, Level.Omitted) ||
    apply(old, targetTokens, Level.Trimmed, trimChars) ||
    apply(old, targetTokens, Level.Digest)
  ) {
    return result();
  }

  if (input.summarized) {
    const next = segments.map((segment, i) =>
      input.summarized!.has(segment.seq) && !isPinned(entries[i]!.tags)
        ? raise(i, Level.Summary)
        : segment,
    );
    if (cost(next) < cost(segments)) segments = next;
  }
  if (input.allowLoss === false) return result();

  const omittable = old.filter(
    (i) => !isPinned(entries[i]!.tags) && segments[i]!.level !== Level.Summary,
  );
  if (apply(omittable, targetTokens, Level.Omitted)) return result();

  // Everything old is as small as it gets; shrink recent work gradually.
  for (
    let chars = input.toolResultChars / 2;
    chars >= MIN_CAPPED_RESULT_CHARS;
    chars /= 2
  ) {
    if (apply(recent, hardLimitTokens, Level.Full, Math.floor(chars))) {
      return result();
    }
  }
  if (!apply(recent, hardLimitTokens, Level.Trimmed, MIN_TRIM_CHARS)) {
    apply(recent, hardLimitTokens, Level.Digest);
  }
  return result();
}

/** Index of the oldest entry that still counts as recent work. */
function findRecentStart({
  entries,
  segments,
  recentTokens,
  cost,
}: PlanInput): number {
  const base = cost([]);
  let start = entries.length;
  while (
    start > 0 &&
    (start === entries.length ||
      cost(segments.slice(start - 1)) - base <= recentTokens)
  ) {
    start -= 1;
  }
  return start;
}

/**
 * Finds entries that are out of date or repeated: reminders with a newer one,
 * and reads whose path was written later or that were made again.
 */
function findSuperseded(entries: readonly LedgerEntry[]): Set<number> {
  const superseded = new Set<number>();
  const writtenLater = new Set<string>();
  const readLater = new Set<string>();
  let remindedLater = false;

  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const { tags, messages } = entries[i]!;
    if (tags.has("error")) continue;
    if (tags.has("reminder")) {
      if (remindedLater) superseded.add(i);
      remindedLater = true;
      continue;
    }
    const paths = [...tags].filter((tag) => tag.startsWith("path:"));
    if (!tags.has("read")) {
      for (const path of paths) writtenLater.add(path);
      continue;
    }
    const signature = stableStringify(
      (messages[0]?.toolCalls ?? []).map(({ name, args }) => ({ name, args })),
    );
    const outdated =
      paths.length > 0 && paths.every((path) => writtenLater.has(path));
    if (outdated || readLater.has(signature)) superseded.add(i);
    readLater.add(signature);
  }
  return superseded;
}
