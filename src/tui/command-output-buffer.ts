const COMPLETE_ANSI_REGEX =
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const INCOMPLETE_ANSI_TAIL_REGEX = /\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*)?$/;

const MAX_PENDING_ESCAPE_CHARS = 64;
const MAX_LINE_CHARS = 2_000;

export interface CommandOutputTail {
  lines: string[];
  omittedLines: number;
  totalLines: number;
}

export interface CommandOutputBufferOptions {
  maxStoredLines?: number;
}

/**
 * Rolling terminal output buffer that handles ANSI escape sequences,
 * CRLF newlines, and standalone carriage returns (`\r`, as used by progress
 * bars and streaming encoders) across arbitrary streaming chunk boundaries.
 */
export class CommandOutputBuffer {
  private readonly maxStoredLines: number;
  private readonly completedLines: string[] = [];
  private droppedLines = 0;
  private currentLine = "";
  private pendingCarriageReturn = false;
  private pendingEscape = "";

  constructor(options?: CommandOutputBufferOptions) {
    this.maxStoredLines = Math.max(1, options?.maxStoredLines ?? 500);
  }

  append(chunk: string): void {
    if (!chunk) return;

    const cleaned = this.stripAnsiStreaming(chunk);
    for (let i = 0; i < cleaned.length; i += 1) {
      const ch = cleaned[i]!;

      if (this.pendingCarriageReturn) {
        this.pendingCarriageReturn = false;
        if (ch === "\n") {
          this.commitCurrentLine();
          continue;
        }
        // Standalone `\r` followed by more output overwrites the current line
        this.currentLine = "";
      }

      if (ch === "\r") {
        this.pendingCarriageReturn = true;
        continue;
      }

      if (ch === "\n") {
        this.commitCurrentLine();
        continue;
      }

      if (ch === "\b") {
        if (this.currentLine.length > 0) {
          this.currentLine = this.currentLine.slice(0, -1);
        }
        continue;
      }

      if (ch === "\t") {
        this.appendChars("  ");
        continue;
      }

      const code = ch.charCodeAt(0);
      if (code < 0x20 || code === 0x7f) {
        continue;
      }

      this.appendChars(ch);
    }
  }

  hasOutput(): boolean {
    return (
      this.droppedLines > 0 ||
      this.completedLines.length > 0 ||
      this.currentLine.length > 0
    );
  }

  getTail(maxLines: number): CommandOutputTail {
    const limit = Math.max(1, maxLines);
    const hasCurrent = this.currentLine.length > 0;
    const availableCount = this.completedLines.length + (hasCurrent ? 1 : 0);
    const totalLines = this.droppedLines + availableCount;

    if (availableCount === 0) {
      return { lines: [], omittedLines: this.droppedLines, totalLines };
    }

    const start = Math.max(0, availableCount - limit);
    const lines: string[] = [];

    for (let idx = start; idx < this.completedLines.length; idx += 1) {
      lines.push(this.completedLines[idx]!);
    }
    if (hasCurrent) {
      lines.push(this.currentLine);
    }

    return {
      lines,
      omittedLines: this.droppedLines + start,
      totalLines,
    };
  }

  private appendChars(text: string): void {
    if (this.currentLine.length >= MAX_LINE_CHARS) return;
    const remaining = MAX_LINE_CHARS - this.currentLine.length;
    this.currentLine +=
      text.length <= remaining ? text : text.slice(0, remaining);
  }

  private commitCurrentLine(): void {
    this.completedLines.push(this.currentLine);
    this.currentLine = "";
    if (this.completedLines.length > this.maxStoredLines) {
      const overflow = this.completedLines.length - this.maxStoredLines;
      this.completedLines.splice(0, overflow);
      this.droppedLines += overflow;
    }
  }

  private stripAnsiStreaming(chunk: string): string {
    const combined = this.pendingEscape + chunk;
    this.pendingEscape = "";

    const withoutComplete = combined.replace(COMPLETE_ANSI_REGEX, "");
    const tailMatch = withoutComplete.match(INCOMPLETE_ANSI_TAIL_REGEX);
    if (tailMatch && tailMatch[0].length <= MAX_PENDING_ESCAPE_CHARS) {
      this.pendingEscape = tailMatch[0];
      return withoutComplete.slice(0, -tailMatch[0].length);
    }

    return withoutComplete;
  }
}
