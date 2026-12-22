import type { AgentMessage } from "../types.ts";
import { digestEntry, DIGEST_HEADER } from "./compactors/digest.ts";
import { trimMessages, truncateToolCallArgs } from "./compactors/trim.ts";
import type { Ledger, LedgerEntry } from "./ledger.ts";
import { isDecisionTool } from "./tags.ts";
import { capToolContent } from "./truncate.ts";

/** How much of an entry the model sees. */
export enum Level {
  Full = 0,
  Trimmed = 1,
  Digest = 2,
  /** Covered by the view's LLM summary. */
  Summary = 3,
  Omitted = 4,
}

/** How one ledger entry is shown. */
export interface Segment {
  readonly seq: number;
  readonly level: Level;
  /** Size limit for one tool result or argument. Defaults to the model's limit. */
  readonly maxChars?: number;
}

/** What the model sees of the ledger. Immutable; captured by mementos. */
export interface View {
  /** Entries up to this position are described by `segments`. */
  readonly throughSeq: number;
  /** Ordered by position. Entries missing here were rewound and stay hidden. */
  readonly segments: readonly Segment[];
  /** The summary shown for segments at `Level.Summary`. */
  readonly summaryId?: string;
}

/** LLM summary of a set of entries. A newer one covers everything before it. */
export interface Summary {
  readonly id: string;
  readonly text: string;
  readonly covers: ReadonlySet<number>;
}

export const EMPTY_VIEW: View = { throughSeq: -1, segments: [] };

/** Turns views into messages. Every level is built from the original entry. */
export class ViewRenderer {
  private readonly cache = new WeakMap<
    LedgerEntry,
    Map<string, AgentMessage[]>
  >();

  private readonly digests = new WeakMap<LedgerEntry, string[]>();

  constructor(
    private readonly ledger: Ledger,
    private readonly summaries: ReadonlyMap<string, Summary>,
  ) {}

  /**
   * Renders the view's segments, then every newer entry in full. The first part
   * depends only on the view, so the prompt prefix stays stable between steps.
   */
  render(view: View, toolResultChars: number): AgentMessage[] {
    const messages = this.renderSegments(view, toolResultChars);
    for (let seq = view.throughSeq + 1; seq <= this.ledger.lastSeq; seq += 1) {
      messages.push(
        ...this.renderEntry({ seq, level: Level.Full }, toolResultChars),
      );
    }
    return messages;
  }

  renderSegments(
    { segments, summaryId }: Pick<View, "segments" | "summaryId">,
    toolResultChars: number,
  ): AgentMessage[] {
    const messages: AgentMessage[] = [];
    let run: Segment[] = [];
    let summary = summaryId ? this.summaries.get(summaryId) : undefined;

    const flush = () => {
      if (run.some((segment) => segment.level >= Level.Digest)) {
        const covered = run.some((s) => s.level === Level.Summary);
        messages.push(this.renderDigest(run, covered ? summary : undefined));
        if (covered) summary = undefined;
      } else {
        for (const segment of run) {
          messages.push(...this.renderEntry(segment, toolResultChars));
        }
      }
      run = [];
    };

    for (const segment of segments) {
      // User messages between digests join the same block, quoted in full.
      if (
        segment.level >= Level.Digest ||
        this.ledger.at(segment.seq).tags.has("user")
      ) {
        run.push(segment);
        continue;
      }
      flush();
      messages.push(...this.renderEntry(segment, toolResultChars));
    }
    flush();
    return messages;
  }

  private renderEntry(
    segment: Segment,
    toolResultChars: number,
  ): AgentMessage[] {
    const entry = this.ledger.at(segment.seq);
    const maxChars = segment.maxChars ?? toolResultChars;
    const key = `${segment.level}:${maxChars}`;
    const cached = this.cache.get(entry) ?? new Map<string, AgentMessage[]>();
    this.cache.set(entry, cached);

    let messages = cached.get(key);
    if (!messages) {
      messages =
        segment.level === Level.Trimmed
          ? trimMessages(entry.messages, maxChars)
          : capMessages(entry.messages, maxChars, segment.maxChars);
      cached.set(key, messages);
    }
    return messages;
  }

  digest(entry: LedgerEntry): string[] {
    let lines = this.digests.get(entry);
    if (!lines) {
      lines = digestEntry(entry);
      this.digests.set(entry, lines);
    }
    return lines;
  }

  /** Joins a run of digested, summarized and omitted entries into one message. */
  private renderDigest(run: Segment[], summary?: Summary): AgentMessage {
    const lines = [DIGEST_HEADER];
    if (summary) lines.push("Summary of earlier work:", summary.text, "");
    let omitted = 0;
    const flushOmitted = () => {
      if (omitted > 0) {
        lines.push(
          `- (${omitted} earlier step${omitted > 1 ? "s" : ""} omitted)`,
        );
      }
      omitted = 0;
    };
    for (const segment of run) {
      if (segment.level === Level.Omitted) {
        omitted += 1;
        continue;
      }
      if (segment.level === Level.Summary) continue;
      flushOmitted();
      lines.push(...this.digest(this.ledger.at(segment.seq)));
    }
    flushOmitted();

    const first = this.ledger.at(run[0]!.seq).messages[0]!;
    return {
      id: `digest_${first.id}`,
      role: "user",
      content: lines.join("\n"),
      createdAt: first.createdAt,
    };
  }
}

/** Level 0: original messages, with oversized tool results capped. */
function capMessages(
  messages: readonly AgentMessage[],
  resultChars: number,
  argChars?: number,
): AgentMessage[] {
  return messages.map((msg) => {
    if (msg.role === "tool" && !isDecisionTool(msg.toolName)) {
      const content = capToolContent(msg.content, resultChars);
      return content === msg.content ? msg : { ...msg, content };
    }
    return msg.toolCalls?.length && argChars !== undefined
      ? { ...msg, toolCalls: truncateToolCallArgs(msg.toolCalls, argChars) }
      : msg;
  });
}
