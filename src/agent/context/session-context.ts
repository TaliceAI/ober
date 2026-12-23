import type { AgentMessage, MessageRole } from "../types.ts";
import { newMessageId } from "../util.ts";
import {
  clamp,
  computeBudget,
  computeThresholds,
  maxToolResultChars,
  type ContextBudget,
  type ContextPolicy,
  type ModelLimits,
} from "./budget.ts";
import {
  estimateMessagesTokens,
  estimateOverheadTokensRaw,
  estimateTextTokens,
  type ToolDescriptorLike,
} from "./estimate.ts";
import {
  createMessage,
  Ledger,
  type LedgerEntry,
  type NewMessageFields,
} from "./ledger.ts";
import {
  MementoStore,
  type ContextMemento,
  type MementoReason,
} from "./memento.ts";
import type { SummaryRequest } from "./compactors/summarize.ts";
import { planSegments, type Plan } from "./planner.ts";
import {
  decodeSegments,
  encodeSegments,
  SESSION_FORMAT_VERSION,
  type SessionRecord,
  type SessionWriter,
} from "./records.ts";
import { groupMessagesAtomic, sanitizeMessageSequence } from "./sequence.ts";
import {
  isPinned,
  matchesTags,
  tagMessages,
  type Tag,
  type TagQuery,
} from "./tags.ts";
import {
  EMPTY_VIEW,
  Level,
  ViewRenderer,
  type Segment,
  type Summary,
  type View,
} from "./view.ts";

const DEFAULT_RECENT_RATIO = 0.3;
/** Length of an LLM summary, as a share of the message budget at the target. */
const SUMMARY_RATIO = 0.25;
const MIN_SUMMARY_TOKENS = 200;
/** Summary length while the context window is unknown. */
const UNKNOWN_WINDOW_SUMMARY_TOKENS = 1_000;
/** Newly aged work must take up this share before it is worth an LLM call. */
const MIN_NEW_WORK_RATIO = 0.15;
/** Entries a full manual compaction leaves as they are. */
const MANUAL_KEEP_ENTRIES = 2;
const REWIND_NOTE =
  "[The session was rewound to an earlier point. Files in the project folder were not reverted and may be newer than this conversation. Check them before relying on earlier results.]";

export interface SessionContextOptions {
  sessionId?: string;
  policy?: ContextPolicy;
  /** Overrides the tool result size derived from the context window. */
  maxToolResultChars?: number;
  /** Receives every change, for storage. */
  writer?: SessionWriter;
  /** Rebuilds a stored session. */
  records?: readonly SessionRecord[];
}

export interface RequestShape {
  systemPrompt: string;
  tools: ToolDescriptorLike[];
}

export interface PrepareInput extends RequestShape {
  /** Set when the provider rejected or truncated the previous attempt. */
  retry?: {
    targetTokens: number;
    /** `pressure` (server low on RAM) applies until `releasePressure()`. */
    reason: "overflow" | "pressure";
  };
}

export interface PreparedRequest {
  messages: AgentMessage[];
  /** Why the view changed for this request; undefined when it did not. */
  changed?: "budget" | "overflow" | "pressure" | "model-change";
  /** Whether a view shortened for memory pressure is in use. */
  underPressure: boolean;
  /** The memento in effect. */
  mementoId: string;
  beforeTokens: number;
  afterTokens: number;
  /** Uncalibrated estimate, for `recordActualInputTokens`. */
  rawEstimatedAfterTokens: number;
  budget: ContextBudget;
  messagesBefore: number;
  messagesAfter: number;
}

/** What a memento captured. */
interface MementoState {
  view: View;
  manualLevels: ReadonlyMap<number, Level>;
  summary?: Summary;
}

/** A user message the session can be rewound to. */
export interface TurnCheckpoint {
  memento: ContextMemento;
  prompt: string;
}

/** Everything needed to size a request. */
interface Measure {
  budget: ContextBudget;
  toolChars: number;
  thresholds: { triggerTokens: number; targetTokens: number };
  overheadTokens: number;
  rawCost: (messages: AgentMessage[]) => number;
  cost: (messages: AgentMessage[]) => number;
}

/** The parts that cannot be shortened are larger than the context window. */
export class ContextTooLargeError extends Error {
  constructor(tokens: number, contextWindow: number) {
    super(
      `The session needs about ${tokens} tokens even after compaction, but the model's context window is ${contextWindow}. Choose a model with a larger context window or start a new session.`,
    );
    this.name = "ContextTooLargeError";
  }
}

/**
 * Session history and what the model sees of it (Memento originator).
 *
 * The ledger keeps everything and is never compacted. The view selects a level
 * of detail for each entry. Compacting installs a new view and records it as a
 * memento, so it can always be undone.
 */
export class SessionContext {
  readonly sessionId: string;
  readonly mementos = new MementoStore();

  private readonly ledger = new Ledger();
  private readonly summaries = new Map<string, Summary>();
  private readonly renderer = new ViewRenderer(this.ledger, this.summaries);
  private readonly mementoStates = new WeakMap<ContextMemento, MementoState>();
  private readonly policy: ContextPolicy;
  private readonly configuredToolResultChars?: number;
  private readonly writer?: SessionWriter;

  private view: View = EMPTY_VIEW;
  /** Shorter view used while the model server is low on memory; not saved. */
  private pressureView?: View;
  /** Levels set through `compact()`; later automatic plans keep them. */
  private manualLevels: ReadonlyMap<number, Level> = new Map();
  /** The latest LLM summary on the current timeline. */
  private summary?: Summary;
  private limits: ModelLimits = {};
  private limitsChanged = false;
  private tokenScale = 1;

  constructor(options: SessionContextOptions = {}) {
    this.sessionId = options.sessionId ?? newMessageId("ses");
    this.policy = options.policy ?? {};
    this.configuredToolResultChars = options.maxToolResultChars;
    this.writer = options.writer;
    if (options.records) {
      this.replay(options.records);
      return;
    }
    this.writer?.write({
      type: "session",
      version: SESSION_FORMAT_VERSION,
      id: this.sessionId,
      createdAt: Date.now(),
    });
    this.save("start");
  }

  // --- History -------------------------------------------------------------

  addMessage(
    role: MessageRole,
    content: string,
    extra?: NewMessageFields,
  ): AgentMessage {
    const message = createMessage(role, content, extra);
    this.append([message]);
    return message;
  }

  /** Stores messages as atomic entries. `tags` are added to each of them. */
  append(messages: AgentMessage[], tags: Iterable<Tag> = []): LedgerEntry[] {
    const extra = [...tags];
    return groupMessagesAtomic(sanitizeMessageSequence(messages)).map(
      (group) => {
        const entry = this.ledger.append(group, [
          ...tagMessages(group),
          ...extra,
        ]);
        this.writer?.write({
          type: "entry",
          id: entry.id,
          messages: group,
          tags: [...entry.tags],
        });
        return entry;
      },
    );
  }

  /**
   * Tells the model about current state, unless the latest reminder already
   * says the same. It is appended like any entry, because text that moves with
   * every request would invalidate the model server's prompt cache.
   */
  remind(text: string): void {
    if (this.latestReminder() === text) return;
    this.append(
      [createMessage("user", text, { metadata: { note: true } })],
      ["reminder"],
    );
  }

  /** What the model was last reminded of on the current timeline. */
  latestReminder(): string | undefined {
    const latest = this.currentView().segments.findLast(({ seq }) =>
      this.ledger.at(seq).tags.has("reminder"),
    );
    return latest && this.ledger.at(latest.seq).messages[0]?.content;
  }

  /** The complete history, regardless of compaction. */
  getMessages(): AgentMessage[] {
    return this.ledger.list().flatMap((entry) => entry.messages);
  }

  /** Messages on the current timeline in full, without rewound work. */
  getVisibleMessages(): AgentMessage[] {
    return this.currentView().segments.flatMap(
      ({ seq }) => this.ledger.at(seq).messages,
    );
  }

  query(filter: TagQuery): LedgerEntry[] {
    return this.ledger.query(filter);
  }

  // --- Model limits --------------------------------------------------------

  /** Applies a model's limits. A larger window restores compacted detail. */
  setLimits(limits: ModelLimits): void {
    this.limitsChanged ||= limits.contextWindow !== this.limits.contextWindow;
    this.limits = {
      contextWindow: limits.contextWindow,
      maxOutputTokens: limits.maxOutputTokens,
    };
    this.tokenScale = 1;
  }

  getBudget(): ContextBudget {
    return computeBudget(this.limits, this.policy);
  }

  /** Calibrates token estimates with the input size a provider reported. */
  recordActualInputTokens(rawEstimate: number, actual?: number): void {
    if (!actual || !Number.isFinite(actual) || actual < 0 || rawEstimate <= 0) {
      return;
    }
    const observed = clamp(actual / rawEstimate, 0.9, 2.5);
    const smoothed = (this.tokenScale + observed) / 2;
    // Follow increases quickly: underestimating risks an overflow.
    this.tokenScale =
      observed > this.tokenScale
        ? Math.max(smoothed, observed * 0.95)
        : smoothed;
  }

  // --- Requests ------------------------------------------------------------

  /** Builds the messages for the next request, compacting when needed. */
  prepare(input: PrepareInput): PreparedRequest {
    const measure = this.measure(input);
    const { budget, toolChars, thresholds, cost, rawCost } = measure;
    if (this.limitsChanged) this.releasePressure();
    const current = this.pressureView ?? this.view;
    const before = this.renderer.render(current, toolChars);
    const beforeTokens = cost(before);
    const plan = (targetTokens: number, hardLimitTokens: number): View => {
      const { segments } = this.plan(measure, targetTokens, hardLimitTokens);
      return this.viewOf(this.ledger.lastSeq, segments);
    };

    let view = current;
    let changed: PreparedRequest["changed"];
    if (input.retry) {
      const { targetTokens, reason } = input.retry;
      view = plan(targetTokens, targetTokens);
      changed = reason;
    } else if (this.limitsChanged && this.isCompacted()) {
      const full = this.uncompactedView();
      const fits =
        cost(this.renderer.render(full, toolChars)) <= thresholds.triggerTokens;
      view = fits ? full : plan(thresholds.targetTokens, budget.maxInputTokens);
      changed = "model-change";
    } else if (beforeTokens > thresholds.triggerTokens) {
      view = plan(thresholds.targetTokens, budget.maxInputTokens);
      changed = "budget";
    }
    if (!input.retry) this.limitsChanged = false;

    let messages = before;
    if (changed) {
      const next = this.renderer.render(view, toolChars);
      const nextTokens = cost(next);
      const useful =
        changed === "model-change"
          ? nextTokens !== beforeTokens
          : nextTokens < beforeTokens;
      if (useful) {
        messages = next;
        if (changed === "pressure") this.pressureView = view;
        else this.install(view, changed);
      } else {
        changed = undefined;
      }
    }

    const afterTokens = cost(messages);
    if (
      !input.retry &&
      budget.contextWindow !== null &&
      afterTokens >= budget.contextWindow
    ) {
      throw new ContextTooLargeError(afterTokens, budget.contextWindow);
    }

    return {
      messages,
      ...(changed ? { changed } : {}),
      underPressure: this.pressureView !== undefined,
      mementoId: this.mementos.latest!.id,
      beforeTokens,
      afterTokens,
      rawEstimatedAfterTokens: rawCost(messages),
      budget,
      messagesBefore: before.length,
      messagesAfter: messages.length,
    };
  }

  /** Estimated size of the current context, without compacting anything. */
  estimateTokens(shape: RequestShape): number {
    const { toolChars, cost } = this.measure(shape);
    return cost(
      this.renderer.render(this.pressureView ?? this.view, toolChars),
    );
  }

  /** Returns to the normal view after memory pressure. */
  releasePressure(): void {
    this.pressureView = undefined;
  }

  // --- LLM summaries -------------------------------------------------------

  /**
   * The work to summarize before the next request, or undefined when it fits
   * without an LLM call. Pass the result to `addSummary`.
   */
  pendingSummary(shape: RequestShape): SummaryRequest | undefined {
    const measure = this.measure(shape);
    const { budget, thresholds, toolChars, cost, overheadTokens } = measure;
    // After a model change, `prepare` starts again from the full detail.
    const current = this.limitsChanged
      ? this.uncompactedView()
      : (this.pressureView ?? this.view);
    if (
      budget.contextWindow === null ||
      cost(this.renderer.render(current, toolChars)) <= thresholds.triggerTokens
    ) {
      return undefined;
    }

    const { fits, recentStart } = this.plan(
      measure,
      thresholds.targetTokens,
      budget.maxInputTokens,
      false,
    );
    if (fits) return undefined;

    const available = thresholds.targetTokens - overheadTokens;
    const entries = this.unsummarized(
      this.currentView().segments.slice(0, recentStart),
    );
    const newTokens = this.digestTokens(entries);
    if (newTokens < available * MIN_NEW_WORK_RATIO) return undefined;
    return this.summaryRequest(
      entries,
      this.summaryTokens(measure),
      newTokens + estimateTextTokens(this.summary?.text ?? ""),
    );
  }

  /** All work except the latest entries, for a compaction the user asked for. */
  manualSummary(shape: RequestShape): SummaryRequest | undefined {
    const measure = this.measure(shape);
    const segments = this.currentView().segments.slice(0, -MANUAL_KEEP_ENTRIES);
    const entries = this.unsummarized(segments);
    if (entries.length === 0) return undefined;
    const current = this.renderer.renderSegments(
      this.viewOf(this.ledger.lastSeq, segments),
      measure.toolChars,
    );
    return this.summaryRequest(
      entries,
      this.summaryTokens(measure),
      estimateMessagesTokens(current),
    );
  }

  /**
   * Stores a summary for `request`; false if it is empty or saves nothing.
   * It is used the next time the session is compacted, or at once when
   * `apply` is set.
   */
  addSummary(
    request: SummaryRequest,
    text: string | undefined,
    options: { apply?: boolean } = {},
  ): boolean {
    if (!text || estimateTextTokens(text) >= request.acceptTokens) return false;

    const summary: Summary = {
      id: newMessageId("sum"),
      text,
      covers: new Set([
        ...(this.summary?.covers ?? []),
        ...request.entries.map(({ seq }) => seq),
      ]),
    };
    this.summaries.set(summary.id, summary);
    const applied = options.apply ? this.withSummary(summary) : undefined;
    if (applied && !this.isSmaller(applied.view)) {
      this.summaries.delete(summary.id);
      return false;
    }

    this.summary = summary;
    this.writer?.write({
      type: "summary",
      id: summary.id,
      text,
      covers: [...summary.covers],
    });
    if (applied) {
      this.manualLevels = applied.manualLevels;
      this.install(applied.view, "manual");
    }
    return true;
  }

  // --- Mementos ------------------------------------------------------------

  /**
   * Shows matching entries at `level` from now on. User messages are not
   * affected, and decisions are kept at least as a digest.
   */
  compact(
    filter: TagQuery,
    level: Exclude<Level, Level.Summary>,
  ): ContextMemento {
    const levels = new Map(this.manualLevels);
    const current = this.currentView();
    const segments = current.segments.map((segment) => {
      const { tags } = this.ledger.at(segment.seq);
      if (tags.has("user") || !matchesTags(tags, filter)) return segment;
      const allowed =
        isPinned(tags) && level > Level.Digest ? Level.Digest : level;
      // Never bring back detail that is already reduced further.
      if (segment.level >= allowed) return segment;
      levels.set(segment.seq, allowed);
      return { seq: segment.seq, level: allowed };
    });
    this.manualLevels = levels;
    return this.install(this.viewOf(current.throughSeq, segments), "manual");
  }

  /** Records the current view so it can be restored later. */
  save(reason: MementoReason = "manual"): ContextMemento {
    const memento = this.mementos.add(reason);
    const view = this.currentView();
    this.mementoStates.set(memento, {
      view,
      manualLevels: this.manualLevels,
      summary: this.summary,
    });
    this.writer?.write({
      type: "memento",
      memento,
      throughSeq: view.throughSeq,
      segments: encodeSegments(view.segments),
      manual: encodeSegments(
        [...this.manualLevels]
          .map(([seq, level]) => ({ seq, level }))
          .sort((a, b) => a.seq - b.seq),
      ),
      ...(this.summary ? { summaryId: this.summary.id } : {}),
    });
    return memento;
  }

  /**
   * Returns to a saved view and records that as a new memento.
   * - `expand` also keeps everything that happened since, in full.
   * - `rewind` hides everything that happened since. The ledger keeps it, and
   *   files, spending and remote jobs are not undone.
   */
  restore(memento: ContextMemento, mode: "expand" | "rewind"): ContextMemento {
    const state = this.mementoStates.get(memento);
    if (!state) throw new Error(`Unknown memento "${memento.id}"`);

    const restored = state.view.segments;
    const newer =
      mode === "expand"
        ? this.currentView().segments.filter(
            ({ seq }) => seq > state.view.throughSeq,
          )
        : [];
    this.releasePressure();
    this.manualLevels = state.manualLevels;
    this.summary = state.summary;
    this.view = this.viewOf(this.ledger.lastSeq, [
      ...restored,
      ...newer.map(({ seq }) => ({ seq, level: Level.Full })),
    ]);
    if (mode === "rewind") {
      // The checkpoint may come from a smaller model; use the space there is.
      this.limitsChanged = true;
      this.append([
        createMessage("user", REWIND_NOTE, { metadata: { note: true } }),
      ]);
    }
    return this.save("restore");
  }

  /** User messages on the current timeline that can be rewound, oldest first. */
  turnCheckpoints(): TurnCheckpoint[] {
    const visible = new Set(this.currentView().segments.map(({ seq }) => seq));
    return this.mementos.list().flatMap((memento) => {
      if (memento.reason !== "turn") return [];
      const seq = this.mementoStates.get(memento)!.view.throughSeq + 1;
      if (!visible.has(seq)) return [];
      return [{ memento, prompt: this.ledger.at(seq).messages[0]!.content }];
    });
  }

  // --- Internals -----------------------------------------------------------

  private measure({ systemPrompt, tools }: RequestShape): Measure {
    const budget = this.getBudget();
    const overheadRaw = estimateOverheadTokensRaw(systemPrompt, tools);
    const overheadTokens = Math.ceil(overheadRaw * this.tokenScale);
    const rawCost = (messages: AgentMessage[]) =>
      overheadRaw + estimateMessagesTokens(messages);
    return {
      budget,
      toolChars: this.toolResultChars(budget),
      thresholds: computeThresholds(budget, overheadTokens, this.policy),
      overheadTokens,
      rawCost,
      cost: (messages) => Math.ceil(rawCost(messages) * this.tokenScale),
    };
  }

  private plan(
    { cost, toolChars, overheadTokens }: Measure,
    targetTokens: number,
    hardLimitTokens: number,
    allowLoss = true,
  ): Plan {
    const { segments } = this.uncompactedView();
    return planSegments({
      entries: segments.map(({ seq }) => this.ledger.at(seq)),
      segments,
      targetTokens,
      hardLimitTokens,
      recentTokens:
        Math.max(0, targetTokens - overheadTokens) *
        clamp(this.policy.recentRatio ?? DEFAULT_RECENT_RATIO, 0, 0.9),
      toolResultChars: toolChars,
      cost: (candidate) =>
        cost(
          this.renderer.renderSegments(
            { segments: candidate, summaryId: this.summary?.id },
            toolChars,
          ),
        ),
      summarized: this.summary?.covers,
      allowLoss,
    });
  }

  private viewOf(throughSeq: number, segments: readonly Segment[]): View {
    const summarized = segments.some(({ level }) => level === Level.Summary);
    return {
      throughSeq,
      segments,
      ...(summarized && this.summary ? { summaryId: this.summary.id } : {}),
    };
  }

  /** The current view with `summary` in place of the work it covers. */
  private withSummary(summary: Summary): Omit<MementoState, "summary"> {
    const lastCovered = Math.max(...summary.covers);
    const manualLevels = new Map(this.manualLevels);
    const { throughSeq, segments } = this.currentView();
    const reduced = segments.map((segment) => {
      const { seq } = segment;
      const { tags } = this.ledger.at(seq);
      if (seq > lastCovered || tags.has("user")) return segment;
      const level = summary.covers.has(seq)
        ? Level.Summary
        : tags.has("noise")
          ? Level.Omitted
          : Level.Digest;
      manualLevels.set(seq, level);
      return { seq, level };
    });
    return {
      view: { throughSeq, segments: reduced, summaryId: summary.id },
      manualLevels,
    };
  }

  private isSmaller(view: View): boolean {
    const toolChars = this.toolResultChars(this.getBudget());
    const tokens = (candidate: View) =>
      estimateMessagesTokens(this.renderer.render(candidate, toolChars));
    return tokens(view) < tokens(this.view);
  }

  /** Entries among `segments` that the current summary does not cover yet. */
  private unsummarized(segments: readonly Segment[]): LedgerEntry[] {
    return segments
      .filter(({ seq }) => !this.summary?.covers.has(seq))
      .map(({ seq }) => this.ledger.at(seq))
      .filter(({ tags }) => !isPinned(tags) && !tags.has("noise"));
  }

  private digestTokens(entries: readonly LedgerEntry[]): number {
    const lines = entries.flatMap((entry) => this.renderer.digest(entry));
    return estimateTextTokens(lines.join("\n"));
  }

  private summaryTokens({
    budget,
    thresholds,
    overheadTokens,
  }: Measure): number {
    if (budget.contextWindow === null) return UNKNOWN_WINDOW_SUMMARY_TOKENS;
    return Math.max(
      MIN_SUMMARY_TOKENS,
      Math.floor((thresholds.targetTokens - overheadTokens) * SUMMARY_RATIO),
    );
  }

  private summaryRequest(
    entries: LedgerEntry[],
    maxTokens: number,
    acceptTokens: number,
  ): SummaryRequest {
    return {
      entries,
      ...(this.summary ? { previous: this.summary.text } : {}),
      // Ask for clearly less than it replaces, or the result is rejected.
      maxTokens: Math.min(maxTokens, Math.floor(acceptTokens * 0.6)),
      acceptTokens,
    };
  }

  private replay(records: readonly SessionRecord[]): void {
    for (const record of records) {
      if (record.type === "entry") {
        this.ledger.append(record.messages, record.tags, record.id);
      } else if (record.type === "summary") {
        const { id, text, covers } = record;
        this.summaries.set(id, { id, text, covers: new Set(covers) });
      } else if (record.type === "memento") {
        this.summary = record.summaryId
          ? this.summaries.get(record.summaryId)
          : undefined;
        this.manualLevels = new Map(
          decodeSegments(record.manual).map(({ seq, level }) => [seq, level]),
        );
        this.view = this.viewOf(
          record.throughSeq,
          decodeSegments(record.segments),
        );
        this.mementoStates.set(this.mementos.adopt(record.memento), {
          view: this.view,
          manualLevels: this.manualLevels,
          summary: this.summary,
        });
      }
    }
  }

  private toolResultChars(budget: ContextBudget): number {
    return this.configuredToolResultChars ?? maxToolResultChars(budget);
  }

  private install(view: View, reason: MementoReason): ContextMemento {
    this.view = view;
    this.releasePressure();
    return this.save(reason);
  }

  private isCompacted(): boolean {
    return this.view.segments.some(
      ({ level, maxChars }) => level !== Level.Full || maxChars !== undefined,
    );
  }

  /** The current view with entries added since included as segments. */
  private currentView(): View {
    const segments: Segment[] = [...this.view.segments];
    for (
      let seq = this.view.throughSeq + 1;
      seq <= this.ledger.lastSeq;
      seq += 1
    ) {
      segments.push({ seq, level: Level.Full });
    }
    return this.viewOf(this.ledger.lastSeq, segments);
  }

  /** All visible entries in full, except for levels set by `compact()`. */
  private uncompactedView(): View {
    const { throughSeq, segments } = this.currentView();
    return this.viewOf(
      throughSeq,
      segments.map(({ seq }) => ({
        seq,
        level: this.manualLevels.get(seq) ?? Level.Full,
      })),
    );
  }
}
