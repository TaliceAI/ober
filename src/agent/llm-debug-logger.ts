import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ContextBudget, ToolDescriptorLike } from "./context/index.ts";
import type { AgentMessage, ModelResponse, ToolCall } from "./types.ts";

export interface LlmDebugLoggerOptions {
  sessionId: string;
  projectDir: string;
  logDir?: string;
  /**
   * When true, appends each LLM call to disk immediately instead of buffering
   * until `close()` / `flushSync()`. Defaults to false (matches SessionLogger).
   */
  immediate?: boolean;
}

export interface LlmDebugContextSnapshot {
  compacted: boolean;
  mementoId: string;
  beforeTokens: number;
  afterTokens: number;
  rawEstimatedAfterTokens: number;
  messagesBefore: number;
  messagesAfter: number;
  budget: ContextBudget;
  systemPrompt: string;
  tools: ToolDescriptorLike[];
  messages: AgentMessage[];
}

export interface LlmDebugResponseSnapshot {
  text: string;
  thinking?: string;
  toolCalls: ToolCall[];
  done?: boolean;
  doneReason?: string;
  usage?: ModelResponse["usage"];
}

export interface LlmDebugErrorSnapshot {
  message: string;
  isContextOverflow: boolean;
}

export interface LlmDebugCallInput {
  turn: number;
  step: number;
  compactionRetry: number;
  provider: string;
  userPrompt: string;
  durationMs: number;
  context: LlmDebugContextSnapshot;
  response?: LlmDebugResponseSnapshot;
  error?: LlmDebugErrorSnapshot;
}

export interface LlmDebugLogEntry extends LlmDebugCallInput {
  callIndex: number;
  timestamp: string;
  sessionId: string;
}

function formatLlmDebugLogFilename(sessionId: string): string {
  const sanitized = sessionId.replace(/[^A-Za-z0-9_-]/g, "_");
  const normalized = sanitized.startsWith("ses_")
    ? sanitized
    : `ses_${sanitized}`;
  return `${normalized}.llm-debug.jsonl`;
}

function safeSerializeLine(entry: LlmDebugLogEntry): string {
  try {
    return `${JSON.stringify(entry)}\n`;
  } catch (err) {
    return `${JSON.stringify({
      callIndex: entry.callIndex,
      timestamp: entry.timestamp,
      sessionId: entry.sessionId,
      serializationError: err instanceof Error ? err.message : String(err),
    })}\n`;
  }
}

function cloneSnapshot<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

/**
 * Dedicated debug logger service that records ONLY LLM calls together with the
 * active user prompt and full context manager payload (`systemPrompt`, `tools`,
 * `messages`, token estimates, compaction flags, and budget) as JSONL.
 */
export class LlmDebugLogger {
  readonly sessionId: string;
  readonly logDir: string;
  readonly filePath: string;

  private readonly immediate: boolean;
  private readonly entries: LlmDebugLogEntry[] = [];
  private readonly serializedLines: string[] = [];
  private flushedCount = 0;
  private fileCreated = false;
  private closed = false;

  constructor(options: LlmDebugLoggerOptions) {
    this.sessionId = options.sessionId;
    this.immediate = Boolean(options.immediate);
    const baseProjectDir = resolve(options.projectDir);
    this.logDir = options.logDir
      ? resolve(baseProjectDir, options.logDir)
      : baseProjectDir;
    this.filePath = join(
      this.logDir,
      formatLlmDebugLogFilename(options.sessionId),
    );
  }

  get callCount(): number {
    return this.entries.length;
  }

  get hasWritten(): boolean {
    return this.fileCreated;
  }

  getEntries(): readonly LlmDebugLogEntry[] {
    return this.entries;
  }

  logLlmCall(input: LlmDebugCallInput): LlmDebugLogEntry {
    const entry: LlmDebugLogEntry = {
      callIndex: this.entries.length + 1,
      timestamp: new Date().toISOString(),
      sessionId: this.sessionId,
      turn: input.turn,
      step: input.step,
      compactionRetry: input.compactionRetry,
      provider: input.provider,
      userPrompt: input.userPrompt,
      durationMs: input.durationMs,
      context: cloneSnapshot(input.context),
      ...(input.response ? { response: cloneSnapshot(input.response) } : {}),
      ...(input.error ? { error: cloneSnapshot(input.error) } : {}),
    };

    this.entries.push(entry);
    this.serializedLines.push(safeSerializeLine(entry));

    if (this.immediate) {
      this.flushSync();
    }

    return entry;
  }

  /**
   * Synchronously writes pending LLM call entries to `ses_[hash].llm-debug.jsonl`.
   * Does not create an empty file when zero LLM calls were recorded.
   */
  flushSync(): void {
    if (this.serializedLines.length === 0) return;
    try {
      const pending = this.serializedLines.slice(this.flushedCount).join("");
      if (!this.fileCreated) {
        mkdirSync(dirname(this.filePath), { recursive: true });
        // A resumed session continues its earlier file.
        appendFileSync(this.filePath, pending, "utf8");
        this.fileCreated = true;
      } else if (pending.length > 0) {
        appendFileSync(this.filePath, pending, "utf8");
      }
      this.flushedCount = this.serializedLines.length;
    } catch {
      // Never allow debug logging failures to interrupt agent execution or exit
    }
  }

  async flush(): Promise<void> {
    this.flushSync();
  }

  /** Flushes all buffered LLM call entries to disk (idempotent). */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.flushSync();
  }
}
