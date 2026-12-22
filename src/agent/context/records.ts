import type { AgentMessage } from "../types.ts";
import type { ContextMemento } from "./memento.ts";
import type { Tag } from "./tags.ts";
import type { Level, Segment } from "./view.ts";

export const SESSION_FORMAT_VERSION = 1;

/** `[first seq, count, level, maxChars?]` for neighbours shown the same way. */
export type SegmentRange = [number, number, Level, number?];

/** One line of a stored session. Replaying all lines rebuilds the session. */
export type SessionRecord =
  | { type: "session"; version: number; id: string; createdAt: number }
  | { type: "entry"; id: string; messages: AgentMessage[]; tags: Tag[] }
  | { type: "summary"; id: string; text: string; covers: number[] }
  | {
      type: "memento";
      memento: ContextMemento;
      throughSeq: number;
      segments: SegmentRange[];
      manual: SegmentRange[];
      summaryId?: string;
    };

/** Receives every change to a session, in order. */
export interface SessionWriter {
  write(record: SessionRecord): void;
}

export function encodeSegments(segments: Iterable<Segment>): SegmentRange[] {
  const ranges: SegmentRange[] = [];
  for (const { seq, level, maxChars } of segments) {
    const last = ranges.at(-1);
    if (
      last &&
      last[0] + last[1] === seq &&
      last[2] === level &&
      last[3] === maxChars
    ) {
      last[1] += 1;
    } else {
      ranges.push(
        maxChars === undefined ? [seq, 1, level] : [seq, 1, level, maxChars],
      );
    }
  }
  return ranges;
}

export function decodeSegments(ranges: readonly SegmentRange[]): Segment[] {
  return ranges.flatMap(([first, count, level, maxChars]) =>
    Array.from({ length: count }, (_, index) => ({
      seq: first + index,
      level,
      ...(maxChars === undefined ? {} : { maxChars }),
    })),
  );
}
