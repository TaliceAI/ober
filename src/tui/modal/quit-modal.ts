import {
  TextRenderable,
  bold,
  fg,
  t,
  type BoxRenderable,
  type KeyEvent,
  type RenderContext,
} from "@opentui/core";
import type { ActiveModalController } from "./info-modals.ts";
import { ModalDialog } from "./modal.ts";
import { theme } from "../theme.ts";

export interface QuitModalOptions {
  onQuit: () => void;
  onClose: () => void;
}

/** Plain Ctrl+C only: Ctrl+Shift+C and Super+C copy the selection. */
export function isQuitKey(key: KeyEvent): boolean {
  return (
    key.name.toLowerCase() === "c" &&
    key.ctrl &&
    !key.shift &&
    !key.meta &&
    !key.super
  );
}

export class QuitModal implements ActiveModalController {
  readonly element: BoxRenderable;
  private readonly modal: ModalDialog;
  private readonly options: QuitModalOptions;

  constructor(ctx: RenderContext, options: QuitModalOptions) {
    this.options = options;
    this.modal = new ModalDialog(ctx, {
      id: "quit-modal",
      title: "Quit OBER?",
      width: 52,
      height: 7,
      minWidth: 0,
      minHeight: 7,
      maxWidth: "100%",
      bottomHint: "Ctrl+C: quit · Esc: cancel",
      onClose: options.onClose,
    });
    this.element = this.modal.backdrop;
    this.modal.body.paddingLeft = 1;
    this.modal.body.add(
      new TextRenderable(ctx, {
        id: "quit-modal-message",
        selectable: false,
        wrapMode: "word",
        content: t`${fg(theme.text)("Press")} ${bold(fg(theme.accent)("Ctrl+C"))} ${fg(theme.text)("again to quit the app.")}`,
      }),
    );
  }

  /** The dialog has no focusable content; keys arrive through handleKey. */
  focus(): void {}

  /** Swallows every key so nothing underneath reacts while it is open. */
  handleKey(key: KeyEvent): boolean {
    key.preventDefault();
    key.stopPropagation();
    if (isQuitKey(key)) {
      // Holding Ctrl+C must not count as the confirming second press.
      if (!key.repeated) this.options.onQuit();
    } else if (key.name === "escape") {
      this.options.onClose();
    }
    return true;
  }

  destroy(): void {
    this.modal.destroy();
  }
}
