import { newMessageId } from "../util.ts";

export type MementoReason =
  | "start"
  /** Saved before each user message, so the session can be rewound to it. */
  | "turn"
  /** The request passed the compaction trigger. */
  | "budget"
  /** The provider rejected or truncated a request that was too large. */
  | "overflow"
  | "model-change"
  | "manual"
  | "restore";

/**
 * Immutable checkpoint of what the model sees. It holds no messages, and its
 * state is readable only by the SessionContext that created it.
 */
export interface ContextMemento {
  readonly id: string;
  readonly parentId?: string;
  readonly createdAt: number;
  readonly reason: MementoReason;
}

/** Caretaker: keeps mementos and their lineage without looking inside them. */
export class MementoStore {
  private readonly mementos: ContextMemento[] = [];

  get latest(): ContextMemento | undefined {
    return this.mementos.at(-1);
  }

  add(reason: MementoReason): ContextMemento {
    const memento: ContextMemento = Object.freeze({
      id: newMessageId("mem"),
      ...(this.latest ? { parentId: this.latest.id } : {}),
      createdAt: Date.now(),
      reason,
    });
    this.mementos.push(memento);
    return memento;
  }

  /** Adds a memento loaded from storage. */
  adopt(memento: ContextMemento): ContextMemento {
    const adopted = Object.freeze({ ...memento });
    this.mementos.push(adopted);
    return adopted;
  }

  get(id: string): ContextMemento | undefined {
    return this.mementos.find((memento) => memento.id === id);
  }

  list(): readonly ContextMemento[] {
    return this.mementos;
  }
}
