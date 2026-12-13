import {
  BoxRenderable,
  TextRenderable,
  bold,
  dim,
  fg,
  t,
  type RenderContext,
} from "@opentui/core";
import type { ToolCall, ToolResult } from "../agent/types.ts";
import { CommandOutputBuffer } from "./command-output-buffer.ts";
import { theme } from "./theme.ts";

const SPINNER_FRAMES = [
  "▱▱▱▱▱▱▱",
  "▰▱▱▱▱▱▱",
  "▰▰▱▱▱▱▱",
  "▰▰▰▰▱▱▱",
  "▰▰▰▰▰▱▱",
  "▰▰▰▰▰▰▱",
  "▰▰▰▰▰▰▰",
] as const;

const LIVE_MAX_LINES = 14;
const FINAL_MAX_LINES = 10;
const RENDER_THROTTLE_MS = 50;
const SPINNER_INTERVAL_MS = 100;
const MAX_GENERIC_ARGS_CHARS = 240;

let nextToolWidgetSeq = 0;

function shellQuote(arg: string): string {
  if (arg === "") return "''";
  if (/^[a-zA-Z0-9_./:=,@+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const remSeconds = Math.round(seconds % 60);
  return `${minutes}m ${remSeconds}s`;
}

export function formatToolCommandSummary(call: ToolCall): string {
  if (call.name === "run_command" && typeof call.args.command === "string") {
    const cwd =
      typeof call.args.cwd === "string" && call.args.cwd
        ? `  (cwd: ${call.args.cwd})`
        : "";
    return `$ ${call.args.command}${cwd}`;
  }

  if (
    call.name === "ffmpeg_render" &&
    Array.isArray(call.args.args) &&
    call.args.args.every((item) => typeof item === "string")
  ) {
    const cmd = `ffmpeg ${call.args.args.map(shellQuote).join(" ")}`;
    const cwd =
      typeof call.args.cwd === "string" && call.args.cwd
        ? `  (cwd: ${call.args.cwd})`
        : "";
    return `$ ${cmd}${cwd}`;
  }

  if (call.name === "probe_media" && typeof call.args.path === "string") {
    return `$ ffprobe ${shellQuote(call.args.path)}`;
  }

  if (call.name === "get_configured_models") {
    const category =
      typeof call.args.category === "string" && call.args.category
        ? ` (${call.args.category})`
        : "";
    return `Inspecting configured models${category}`;
  }

  if (call.name === "generate_media") {
    const kind = typeof call.args.kind === "string" ? call.args.kind : "media";
    const model =
      typeof call.args.model === "string" && call.args.model
        ? ` ${call.args.model}`
        : "";
    const out =
      typeof call.args.outputPath === "string" && call.args.outputPath
        ? ` -> ${call.args.outputPath}`
        : "";
    return `Generating [${kind}]${model}${out}`;
  }

  const serialized = JSON.stringify(call.args);
  const preview =
    serialized.length > MAX_GENERIC_ARGS_CHARS
      ? `${serialized.slice(0, MAX_GENERIC_ARGS_CHARS)}…`
      : serialized;
  return `Running ${call.name}(${preview})`;
}

function extractCommandExitMeta(
  result: ToolResult,
): { exitCode?: number; timedOut?: boolean; aborted?: boolean } | null {
  if (!result.output || typeof result.output !== "object") return null;
  const record = result.output as Record<string, unknown>;
  const exitCode =
    typeof record.exitCode === "number" ? record.exitCode : undefined;
  const timedOut =
    typeof record.timedOut === "boolean" ? record.timedOut : undefined;
  const aborted =
    typeof record.aborted === "boolean" ? record.aborted : undefined;
  if (exitCode === undefined && !timedOut && !aborted) return null;
  return { exitCode, timedOut, aborted };
}

export class ToolExecutionWidget {
  readonly element: BoxRenderable;

  private readonly ctx: RenderContext;
  private readonly call: ToolCall;
  private readonly widgetSeq: number;
  private readonly headerText: TextRenderable;
  private readonly buffer = new CommandOutputBuffer();
  private readonly startedAt = performance.now();

  private outputBox: BoxRenderable | null = null;
  private outputText: TextRenderable | null = null;
  private spinnerTimer: ReturnType<typeof setInterval> | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private frameIndex = 0;
  private finished = false;
  private dirty = false;

  constructor(ctx: RenderContext, call: ToolCall) {
    this.ctx = ctx;
    this.call = call;
    this.widgetSeq = ++nextToolWidgetSeq;

    this.element = new BoxRenderable(ctx, {
      id: `tool-exec-${this.widgetSeq}`,
      width: "100%",
      flexDirection: "column",
      paddingLeft: 1,
      paddingRight: 1,
      marginBottom: 1,
    });

    this.headerText = new TextRenderable(ctx, {
      content: this.renderRunningHeader(),
    });
    this.element.add(this.headerText);

    this.element.add(
      new TextRenderable(ctx, {
        content: formatToolCommandSummary(call),
        fg: theme.textMuted,
        wrapMode: "char",
      }),
    );

    this.spinnerTimer = setInterval(() => {
      if (this.finished || this.element.isDestroyed) {
        this.stopTimers();
        return;
      }
      this.frameIndex = (this.frameIndex + 1) % SPINNER_FRAMES.length;
      this.headerText.content = this.renderRunningHeader();
    }, SPINNER_INTERVAL_MS);
  }

  appendOutput(chunk: string): void {
    if (!chunk || this.element.isDestroyed) return;
    this.buffer.append(chunk);
    this.dirty = true;

    if (!this.outputBox) {
      this.flushOutput(LIVE_MAX_LINES);
      return;
    }

    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        if (this.dirty && !this.element.isDestroyed) {
          this.flushOutput(this.finished ? FINAL_MAX_LINES : LIVE_MAX_LINES);
        }
      }, RENDER_THROTTLE_MS);
    }
  }

  finish(result: ToolResult): void {
    if (this.finished) return;
    this.finished = true;
    this.stopTimers();
    if (this.element.isDestroyed) return;

    const exitMeta = extractCommandExitMeta(result);
    const duration = formatDuration(result.durationMs);

    if (!result.ok) {
      this.headerText.content = t`${bold(fg("#f7768e")(`✗ Tool · ${result.name} failed`))} ${dim(fg(theme.textMuted)(duration))}`;
    } else if (exitMeta?.timedOut) {
      this.headerText.content = t`${bold(fg(theme.warning)(`! Tool · ${result.name} timed out`))} ${dim(fg(theme.textMuted)(duration))}`;
    } else if (exitMeta?.aborted) {
      this.headerText.content = t`${bold(fg(theme.warning)(`! Tool · ${result.name} aborted`))} ${dim(fg(theme.textMuted)(duration))}`;
    } else if (exitMeta?.exitCode !== undefined && exitMeta.exitCode !== 0) {
      this.headerText.content = t`${bold(fg(theme.warning)(`! Tool · ${result.name} (exit ${exitMeta.exitCode})`))} ${dim(fg(theme.textMuted)(duration))}`;
    } else {
      this.headerText.content = t`${bold(fg(theme.success)(`✓ Tool · ${result.name}`))} ${dim(fg(theme.textMuted)(duration))}`;
    }

    if (this.buffer.hasOutput()) {
      this.flushOutput(FINAL_MAX_LINES);
      if (this.outputBox) {
        const tail = this.buffer.getTail(FINAL_MAX_LINES);
        this.outputBox.title = ` Output (${tail.totalLines} ${tail.totalLines === 1 ? "line" : "lines"}) `;
        this.outputBox.titleColor = result.ok ? theme.textMuted : "#f7768e";
        this.outputBox.borderColor = result.ok ? theme.border : "#f7768e";
      }
    }

    if (!result.ok && result.error) {
      this.element.add(
        new TextRenderable(this.ctx, {
          content: result.error,
          fg: "#f7768e",
          wrapMode: "word",
        }),
      );
    }
  }

  stop(): void {
    this.finished = true;
    this.stopTimers();
  }

  private renderRunningHeader() {
    const spinner = SPINNER_FRAMES[this.frameIndex % SPINNER_FRAMES.length]!;
    const elapsed = formatDuration(performance.now() - this.startedAt);
    return t`${bold(fg(theme.warning)(`Tool · ${this.call.name}`))} ${fg(theme.accentSecondary)(spinner)} ${dim(fg(theme.textMuted)(elapsed))}`;
  }

  private ensureOutputBox(): void {
    if (this.outputBox) return;
    this.outputBox = new BoxRenderable(this.ctx, {
      id: `tool-output-${this.widgetSeq}`,
      width: "100%",
      flexDirection: "column",
      marginTop: 1,
      paddingLeft: 1,
      paddingRight: 1,
      border: true,
      borderStyle: "rounded",
      borderColor: theme.border,
      backgroundColor: theme.bg,
      title: " Output · live ",
      titleColor: theme.accentSecondary,
    });
    this.outputText = new TextRenderable(this.ctx, {
      content: "",
      fg: theme.text,
      wrapMode: "char",
    });
    this.outputBox.add(this.outputText);
    this.element.add(this.outputBox);
  }

  private flushOutput(maxLines: number): void {
    this.dirty = false;
    if (!this.buffer.hasOutput()) return;
    this.ensureOutputBox();
    if (!this.outputText) return;

    const tail = this.buffer.getTail(maxLines);
    const renderedLines =
      tail.omittedLines > 0
        ? [
            `… ${tail.omittedLines} earlier ${tail.omittedLines === 1 ? "line" : "lines"} omitted`,
            ...tail.lines,
          ]
        : tail.lines;

    this.outputText.content = renderedLines.join("\n");
  }

  private stopTimers(): void {
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }
}
