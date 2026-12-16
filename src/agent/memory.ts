import {
  groupMessagesAtomic,
  sanitizeMessageSequence,
} from "./context/sequence.ts";
import { buildSummaryMessage, isSummaryMessage } from "./context/summary.ts";
import type { AgentMessage, MessageRole } from "./types.ts";
import { newMessageId } from "./util.ts";

export interface MemoryEntry {
  key: string;
  value: unknown;
  updatedAt: number;
}

export interface SessionSnapshot {
  sessionId: string;
  createdAt: number;
  updatedAt: number;
  messages: AgentMessage[];
  facts: Record<string, MemoryEntry>;
}

export type NewMessageFields = Pick<
  AgentMessage,
  "toolCallId" | "toolName" | "toolCalls" | "metadata"
>;

const DEFAULT_MAX_MESSAGES = 1_000;
const TRIM_SUMMARY_MAX_CHARS = 3_000;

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

/**
 * Session conversation history and key/value facts.
 *
 * Token-based compaction is the ContextManager's job. `maxMessages` is only a
 * hard safety cap: when exceeded, the oldest atomic groups are folded into a
 * summary message (the same one compaction uses) instead of being discarded,
 * so the original request, user edits, and user answers survive.
 */
export class AgentMemory {
  readonly sessionId: string;
  readonly createdAt: number;
  private updatedAt: number;
  private messages: AgentMessage[] = [];
  private readonly facts = new Map<string, MemoryEntry>();
  private readonly maxMessages: number;

  constructor(options?: { sessionId?: string; maxMessages?: number }) {
    this.sessionId = options?.sessionId ?? newMessageId("ses");
    this.createdAt = Date.now();
    this.updatedAt = this.createdAt;
    this.maxMessages = Math.max(
      2,
      options?.maxMessages ?? DEFAULT_MAX_MESSAGES,
    );
  }

  private trimToMaxMessages(): void {
    if (this.messages.length <= this.maxMessages) return;

    const groups = groupMessagesAtomic(this.messages);
    // Reserve one slot for the summary; never drop the most recent group.
    let remaining = this.messages.length + 1;
    let dropCount = 0;
    while (dropCount < groups.length - 1 && remaining > this.maxMessages) {
      remaining -= groups[dropCount]!.length;
      dropCount += 1;
    }
    if (dropCount === 0) return;

    const first = this.messages[0]!;
    const summary = buildSummaryMessage(
      groups.slice(0, dropCount).flat(),
      isSummaryMessage(first) ? first : undefined,
      TRIM_SUMMARY_MAX_CHARS,
    );
    this.messages = sanitizeMessageSequence([
      summary,
      ...groups.slice(dropCount).flat(),
    ]);
  }

  addMessage(
    role: MessageRole,
    content: string,
    extra?: NewMessageFields,
  ): AgentMessage {
    const message = createMessage(role, content, extra);
    this.appendMessages([message]);
    return message;
  }

  /**
   * Stores already-built messages as-is (ids preserved), e.g. a complete
   * assistant(toolCalls) + tool results exchange. Trims once afterwards so
   * an exchange is never split mid-way.
   */
  appendMessages(messages: AgentMessage[]): void {
    if (messages.length === 0) return;
    this.messages.push(...messages);
    this.trimToMaxMessages();
    this.updatedAt = Date.now();
  }

  getMessages(limit?: number): AgentMessage[] {
    if (limit === undefined) return [...this.messages];
    return this.messages.slice(-limit);
  }

  setFact(key: string, value: unknown): void {
    const now = Date.now();
    this.facts.set(key, { key, value, updatedAt: now });
    this.updatedAt = now;
  }

  getFact<T = unknown>(key: string): T | undefined {
    return this.facts.get(key)?.value as T | undefined;
  }

  deleteFact(key: string): boolean {
    const deleted = this.facts.delete(key);
    if (deleted) this.updatedAt = Date.now();
    return deleted;
  }

  listFacts(): MemoryEntry[] {
    return Array.from(this.facts.values());
  }

  clearMessages(): void {
    this.messages = [];
    this.updatedAt = Date.now();
  }

  replaceMessages(messages: AgentMessage[]): void {
    this.messages = [...messages];
    this.trimToMaxMessages();
    this.updatedAt = Date.now();
  }

  snapshot(): SessionSnapshot {
    return {
      sessionId: this.sessionId,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      messages: [...this.messages],
      facts: Object.fromEntries(this.facts.entries()),
    };
  }
}
