import {
  BoxRenderable,
  RGBA,
  TextRenderable,
  bold,
  fg,
  t,
  type RenderContext,
} from "@opentui/core";
import { theme } from "../theme.ts";

export interface ModalDialogOptions {
  id: string;
  title: string;
  subtitle?: string;
  width?: number | `${number}%`;
  height?: number | `${number}%`;
  minWidth?: number;
  minHeight?: number;
  maxWidth?: number | `${number}%`;
  maxHeight?: number;
  bottomHint?: string;
  onClose: () => void;
}

export class ModalDialog {
  readonly backdrop: BoxRenderable;
  readonly dialog: BoxRenderable;
  readonly body: BoxRenderable;

  private readonly closeBtn: BoxRenderable;
  private readonly closeBtnText: TextRenderable;
  private readonly subtitleText?: TextRenderable;
  private closeHovered = false;

  constructor(ctx: RenderContext, options: ModalDialogOptions) {
    this.backdrop = new BoxRenderable(ctx, {
      id: `${options.id}-backdrop`,
      position: "absolute",
      top: 0,
      left: 0,
      width: "100%",
      height: "100%",
      zIndex: 100,
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: RGBA.fromValues(0.03, 0.04, 0.07, 0.78),
      onMouseDown: (event) => {
        event.stopPropagation();
        options.onClose();
      },
    });

    this.dialog = new BoxRenderable(ctx, {
      id: options.id,
      width: options.width ?? "78%",
      height: options.height ?? "78%",
      minWidth: options.minWidth ?? 52,
      minHeight: options.minHeight ?? 16,
      maxWidth: options.maxWidth,
      maxHeight: options.maxHeight,
      flexDirection: "column",
      border: true,
      borderStyle: "rounded",
      borderColor: theme.borderFocused,
      backgroundColor: theme.surfaceElevated,
      bottomTitle: options.bottomHint ? ` ${options.bottomHint} ` : undefined,
      bottomTitleAlignment: "right",
      paddingLeft: 1,
      paddingRight: 1,
      paddingTop: 0,
      paddingBottom: 0,
      gap: 1,
      onMouseDown: (event) => {
        event.stopPropagation();
      },
    });

    const titleBar = new BoxRenderable(ctx, {
      id: `${options.id}-titlebar`,
      width: "100%",
      flexShrink: 0,
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      border: ["bottom"],
      borderStyle: "single",
      borderColor: theme.border,
      paddingLeft: 1,
      paddingRight: 1,
      paddingBottom: 0,
    });

    const titleLeft = new BoxRenderable(ctx, {
      flexDirection: "row",
      alignItems: "center",
      gap: 2,
      flexShrink: 1,
      minWidth: 0,
    });

    titleLeft.add(
      new TextRenderable(ctx, {
        selectable: false,
        wrapMode: "none",
        content: t`${bold(fg(theme.accent)(`◆ ${options.title}`))}`,
      }),
    );

    if (options.subtitle) {
      this.subtitleText = new TextRenderable(ctx, {
        selectable: false,
        wrapMode: "none",
        truncate: true,
        content: t`${fg(theme.textMuted)(options.subtitle)}`,
      });
      titleLeft.add(this.subtitleText);
    }

    this.closeBtn = new BoxRenderable(ctx, {
      id: `${options.id}-close-btn`,
      flexShrink: 0,
      paddingLeft: 1,
      paddingRight: 1,
      backgroundColor: theme.surfaceElevated,
      onMouseDown: (event) => {
        event.stopPropagation();
        options.onClose();
      },
      onMouseOver: () => {
        this.closeHovered = true;
        this.renderCloseButton();
      },
      onMouseOut: () => {
        this.closeHovered = false;
        this.renderCloseButton();
      },
    });

    this.closeBtnText = new TextRenderable(ctx, {
      selectable: false,
      wrapMode: "none",
      content: "",
      onMouseDown: (event) => {
        event.stopPropagation();
        options.onClose();
      },
    });
    this.closeBtn.add(this.closeBtnText);
    this.renderCloseButton();

    titleBar.add(titleLeft);
    titleBar.add(this.closeBtn);

    this.body = new BoxRenderable(ctx, {
      id: `${options.id}-body`,
      width: "100%",
      flexGrow: 1,
      minHeight: 0,
      flexDirection: "column",
    });

    this.dialog.add(titleBar);
    this.dialog.add(this.body);
    this.backdrop.add(this.dialog);
  }

  setSubtitle(text: string): void {
    if (this.subtitleText && !this.subtitleText.isDestroyed) {
      this.subtitleText.content = t`${fg(theme.textMuted)(text)}`;
    }
  }

  private renderCloseButton(): void {
    if (this.closeBtnText.isDestroyed) return;
    this.closeBtn.backgroundColor = this.closeHovered
      ? theme.selectionBg
      : theme.surfaceElevated;
    this.closeBtnText.content = this.closeHovered
      ? t`${bold(fg(theme.error)("[×]"))} ${fg(theme.text)("Esc")}`
      : t`${fg(theme.textMuted)("[×] Esc")}`;
  }

  destroy(): void {
    if (!this.backdrop.isDestroyed) {
      this.backdrop.destroyRecursively();
    }
  }
}
