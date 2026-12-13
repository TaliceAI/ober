import type { AgentMessage, MessageRole } from "./types.ts";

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

export class AgentMemory {
  readonly sessionId: string;
  readonly createdAt: number;
  private updatedAt: number;
  private readonly messages: AgentMessage[] = [];
  private readonly facts = new Map<string, MemoryEntry>();
  private readonly maxMessages: number;

  constructor(options?: { sessionId?: string; maxMessages?: number }) {
    this.sessionId =
      options?.sessionId ?? `ses_${crypto.randomUUID().slice(0, 8)}`;
    this.createdAt = Date.now();
    this.updatedAt = this.createdAt;
    this.maxMessages = options?.maxMessages ?? 200;
  }

  addMessage(
    role: MessageRole,
    content: string,
    extra?: Pick<
      AgentMessage,
      "toolCallId" | "toolName" | "toolCalls" | "metadata"
    >,
  ): AgentMessage {
    const message: AgentMessage = {
      id: `msg_${crypto.randomUUID().slice(0, 8)}`,
      role,
      content,
      createdAt: Date.now(),
      ...extra,
    };

    this.messages.push(message);
    if (this.messages.length > this.maxMessages) {
      this.messages.splice(0, this.messages.length - this.maxMessages);
    }

    this.updatedAt = message.createdAt;
    return message;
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
    this.messages.length = 0;
    this.updatedAt = Date.now();
  }

  replaceMessages(messages: AgentMessage[]): void {
    this.messages.length = 0;
    const bounded =
      messages.length > this.maxMessages
        ? messages.slice(-this.maxMessages)
        : messages;
    this.messages.push(...bounded);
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
