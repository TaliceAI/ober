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
const DOT_FRAMES = ["", ".", "..", "..."] as const;

export interface LoadingMessageOptions {
  label?: string;
  message?: string;
  intervalMs?: number;
}

export class LoadingMessage {
  readonly element: BoxRenderable;
  private readonly statusText: TextRenderable;
  private message: string;
  private frameIndex = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(ctx: RenderContext, options?: LoadingMessageOptions) {
    const label = options?.label ?? "Gaffer";
    this.message = options?.message ?? "Thinking";

    this.element = new BoxRenderable(ctx, {
      id: `loading-msg-${Date.now()}`,
      width: "100%",
      flexDirection: "column",
      paddingLeft: 1,
      paddingRight: 1,
      marginBottom: 1,
    });

    this.element.add(
      new TextRenderable(ctx, {
        content: t`${bold(fg(theme.accent)(label))}`,
      }),
    );

    this.statusText = new TextRenderable(ctx, {
      content: this.renderFrame(),
    });

    this.element.add(this.statusText);
    this.start(options?.intervalMs ?? 80);
  }

  private renderFrame() {
    const spinner = SPINNER_FRAMES[this.frameIndex % SPINNER_FRAMES.length]!;
    const dots =
      DOT_FRAMES[Math.floor(this.frameIndex / 3) % DOT_FRAMES.length]!;
    return t`${fg(theme.accentSecondary)(spinner)} ${dim(
      fg(theme.textMuted)(`${this.message}${dots}`),
    )}`;
  }

  setMessage(message: string): void {
    this.message = message;
    this.statusText.content = this.renderFrame();
  }

  start(intervalMs = 80): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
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
    this.element.destroyRecursively();
  }
}
