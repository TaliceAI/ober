import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type SessionLogLevel = "DEBUG" | "INFO" | "WARN" | "ERROR";

export interface SessionLoggerOptions {
  sessionId: string;
  projectDir: string;
  logDir?: string;
}

function formatSessionLogFilename(sessionId: string): string {
  const sanitized = sessionId.replace(/[^A-Za-z0-9_-]/g, "_");
  const normalized = sanitized.startsWith("ses_")
    ? sanitized
    : `ses_${sanitized}`;
  return `${normalized}.log`;
}

function safeSerialize(data: unknown): string {
  try {
    return JSON.stringify(data);
  } catch (err) {
    return JSON.stringify({
      serializationError: err instanceof Error ? err.message : String(err),
    });
  }
}

export class SessionLogger {
  readonly sessionId: string;
  readonly logDir: string;
  readonly filePath: string;

  private readonly entries: string[] = [];
  private flushedCount = 0;
  private fileCreated = false;
  private closed = false;

  constructor(options: SessionLoggerOptions) {
    this.sessionId = options.sessionId;
    const baseProjectDir = resolve(options.projectDir);
    this.logDir = options.logDir
      ? resolve(baseProjectDir, options.logDir)
      : baseProjectDir;
    this.filePath = join(
      this.logDir,
      formatSessionLogFilename(options.sessionId),
    );
  }

  log(
    level: SessionLogLevel,
    event: string,
    data?: Record<string, unknown>,
  ): void {
    const timestamp = new Date().toISOString();
    const payload = data !== undefined ? ` ${safeSerialize(data)}` : "";
    this.entries.push(`[${timestamp}] [${level}] [${event}]${payload}\n`);
  }

  debug(event: string, data?: Record<string, unknown>): void {
    this.log("DEBUG", event, data);
  }

  info(event: string, data?: Record<string, unknown>): void {
    this.log("INFO", event, data);
  }

  warn(event: string, data?: Record<string, unknown>): void {
    this.log("WARN", event, data);
  }

  error(event: string, data?: Record<string, unknown>): void {
    this.log("ERROR", event, data);
  }

  /**
   * Synchronously creates/appends buffered log entries to `ses_[hash].log`.
   * Safe to call inside process exit handlers.
   */
  flushSync(): void {
    try {
      const pending = this.entries.slice(this.flushedCount).join("");
      if (!this.fileCreated) {
        mkdirSync(dirname(this.filePath), { recursive: true });
        // A resumed session continues its earlier file.
        appendFileSync(this.filePath, pending, "utf8");
        this.fileCreated = true;
      } else if (pending.length > 0) {
        appendFileSync(this.filePath, pending, "utf8");
      }
      this.flushedCount = this.entries.length;
    } catch {
      // Never allow logging failures to interrupt application exit
    }
  }

  async flush(): Promise<void> {
    this.flushSync();
  }

  /**
   * Finalizes the session, records `session:end`, and writes the log file to disk.
   */
  close(reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.info("session:end", {
      sessionId: this.sessionId,
      ...(reason ? { reason } : {}),
    });
    this.flushSync();
  }
}
