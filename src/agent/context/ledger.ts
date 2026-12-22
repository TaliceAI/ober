import type { AgentMessage, MessageRole } from "../types.ts";
import { newMessageId } from "../util.ts";
import { matchesTags, type Tag, type TagQuery } from "./tags.ts";

/**
 * One atomic exchange: a user message, an assistant message, or an assistant
 * message with all its tool results. Never edited after it is appended.
 */
export interface LedgerEntry {
  readonly id: string;
  /** Position in the ledger, starting at 0. */
  readonly seq: number;
  readonly messages: readonly AgentMessage[];
  readonly tags: ReadonlySet<Tag>;
}

export type NewMessageFields = Pick<
  AgentMessage,
  "toolCallId" | "toolName" | "toolCalls" | "metadata"
>;

export function createMessage(
  role: MessageRole,
  content: string,
  extra?: NewMessageFields,
): AgentMessage {
  return {
    id: newMessageId(),
    role,
    content,
    createdAt: Date.now(),
    ...extra,
  };
}

/** Append-only record of everything that happened in a session. */
export class Ledger {
  private readonly entries: LedgerEntry[] = [];

  get lastSeq(): number {
    return this.entries.length - 1;
  }

  append(
    messages: AgentMessage[],
    tags: Iterable<Tag>,
    id = newMessageId("ent"),
  ): LedgerEntry {
    const entry: LedgerEntry = Object.freeze({
      id,
      seq: this.entries.length,
      messages: Object.freeze([...messages]),
      tags: new Set(tags),
    });
    this.entries.push(entry);
    return entry;
  }

  at(seq: number): LedgerEntry {
    const entry = this.entries[seq];
    if (!entry) throw new Error(`No ledger entry at position ${seq}`);
    return entry;
  }

  list(): readonly LedgerEntry[] {
    return this.entries;
  }

  query(filter: TagQuery): LedgerEntry[] {
    return this.entries.filter((entry) => matchesTags(entry.tags, filter));
  }
}
