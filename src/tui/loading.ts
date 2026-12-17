import {
  bold,
  BoxRenderable,
  dim,
  fg,
  type RenderContext,
  t,
  TextRenderable,
} from "@opentui/core";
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
const DOT_FRAMES = ["   ", ".  ", ".. ", "..."] as const;

let nextLoadingMsgSeq = 0;

export function formatLoadingElapsed(ms: number): string {
  if (ms < 1_000) return "";
  const seconds = ms / 1_000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const remSeconds = Math.round(seconds % 60);
  return `${minutes}m ${remSeconds}s`;
}

export interface LoadingMessageOptions {
  label?: string;
  message?: string;
  detail?: string;
  /** Render the `Gaffer (...)` header row above the spinner. Defaults to true. */
  showHeader?: boolean;
  /** Show elapsed seconds once a step takes >= 1s. Defaults to true. */
  showElapsed?: boolean;
  /** Animation interval in ms; pass 0 to disable periodic timer (useful in tests). */
  intervalMs?: number;
}

export interface LoadingMessageUpdate {
  message?: string;
  /** Pass a string to set/update detail, or null/"" to clear it. */
  detail?: string | null;
  resetTimer?: boolean;
}

export class LoadingMessage {
  readonly element: BoxRenderable;
  readonly hasHeader: boolean;

  private readonly ctx: RenderContext;
  private readonly statusText: TextRenderable;
  private readonly showElapsed: boolean;
  private detailText: TextRenderable | null = null;
  private message: string;
  private detail: string;
  private startedAt = performance.now();
  private frameIndex = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(ctx: RenderContext, options?: LoadingMessageOptions) {
    this.ctx = ctx;
    const label = options?.label ?? "Gaffer";
    this.message = options?.message ?? "Thinking";
    this.detail = options?.detail?.trim() ?? "";
    this.hasHeader = options?.showHeader ?? true;
    this.showElapsed = options?.showElapsed ?? true;

    this.element = new BoxRenderable(ctx, {
      id: `loading-msg-${++nextLoadingMsgSeq}`,
      width: "100%",
      flexDirection: "column",
      paddingLeft: 1,
      paddingRight: 1,
      marginBottom: 1,
    });

    if (this.hasHeader) {
      this.element.add(
        new TextRenderable(ctx, {
          content: t`${bold(fg(theme.accent)(label))}`,
        }),
      );
    }

    this.statusText = new TextRenderable(ctx, {
      content: this.renderFrame(),
    });
    this.element.add(this.statusText);

    if (this.detail) {
      this.syncDetailRenderable();
    }

    const intervalMs = options?.intervalMs ?? 80;
    if (intervalMs > 0) {
      this.start(intervalMs);
    }
  }

  get currentMessage(): string {
    return this.message;
  }

  get currentDetail(): string {
    return this.detail;
  }

  private renderFrame() {
    const spinner = SPINNER_FRAMES[this.frameIndex % SPINNER_FRAMES.length]!;
    const dots =
      DOT_FRAMES[Math.floor(this.frameIndex / 3) % DOT_FRAMES.length]!;
    const elapsed = this.showElapsed
      ? formatLoadingElapsed(performance.now() - this.startedAt)
      : "";
    if (elapsed) {
      return t`${fg(theme.accentSecondary)(spinner)} ${dim(
        fg(theme.textMuted)(`${this.message}${dots}`),
      )} ${dim(fg(theme.textDim)(elapsed))}`;
    }
    return t`${fg(theme.accentSecondary)(spinner)} ${dim(
      fg(theme.textMuted)(`${this.message}${dots}`),
    )}`;
  }

  private syncDetailRenderable(): void {
    if (this.element.isDestroyed) return;
    if (!this.detail) {
      if (this.detailText) {
        const old = this.detailText;
        this.detailText = null;
        this.element.remove(old);
        old.destroy();
      }
      return;
    }

    if (!this.detailText) {
      this.detailText = new TextRenderable(this.ctx, {
        content: this.detail,
        fg: theme.textDim,
        wrapMode: "none",
        truncate: true,
      });
      this.element.add(this.detailText);
    } else {
      this.detailText.content = this.detail;
    }
  }

  update(patch: LoadingMessageUpdate): void {
    if (this.element.isDestroyed) return;
    if (patch.resetTimer) {
      this.startedAt = performance.now();
    }
    if (patch.message !== undefined) {
      this.message = patch.message;
    }
    if (patch.detail !== undefined) {
      this.detail = patch.detail?.trim() ?? "";
      this.syncDetailRenderable();
    }
    this.statusText.content = this.renderFrame();
  }

  setMessage(message: string): void {
    this.update({ message });
  }

  setDetail(detail?: string | null): void {
    this.update({ detail: detail ?? null });
  }

  start(intervalMs = 80): void {
    if (this.timer || intervalMs <= 0) return;
    this.timer = setInterval(() => {
      if (this.element.isDestroyed) {
        this.stop();
        return;
      }
      this.frameIndex =
        (this.frameIndex + 1) % (SPINNER_FRAMES.length * DOT_FRAMES.length);
      this.statusText.content = this.renderFrame();
    }, intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  destroy(): void {
    this.stop();
    this.detailText = null;
    this.element.destroyRecursively();
  }
}
