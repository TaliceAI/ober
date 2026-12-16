import {
  BoxRenderable,
  CliRenderEvents,
  ClipboardTarget,
  ScrollBoxRenderable,
  createClipboard,
  createHostClipboard,
  createRendererClipboardAdapter,
  type CliRenderer,
  type ClipboardService,
  type HostClipboardService,
  type KeyEvent,
  type MouseEvent,
  type RenderContext,
  type Renderable,
  type RendererClipboardBoundary,
  type Selection,
} from "@opentui/core";

export interface ClipboardWriteOutcome {
  ok: boolean;
  via: "host" | "osc52" | "none";
  detail?: string;
}

export interface ClipboardWriter {
  writeText(text: string, signal?: AbortSignal): Promise<ClipboardWriteOutcome>;
  dispose(): Promise<void> | void;
}

export interface SelectionCopyEvent {
  text: string;
  charCount: number;
  lineCount: number;
  outcome: ClipboardWriteOutcome;
}

export interface CreateTuiClipboardWriterOptions {
  /** Override native host clipboard factory (primarily for unit testing). */
  createHost?: () => HostClipboardService;
}

export interface AttachSelectionClipboardOptions {
  /** Custom clipboard writer; defaults to OpenTUI native host + OSC 52 writer. */
  writer?: ClipboardWriter;
  /** Debounce for keyboard-driven selections (Shift+Arrow, Select All) in ms. */
  keyboardDebounceMs?: number;
  /** Invoked after each non-superseded automatic or manual clipboard copy. */
  onCopied?: (event: SelectionCopyEvent) => void;
}

export interface SelectionClipboardController {
  copyCurrentSelection(): Promise<ClipboardWriteOutcome | null>;
  dispose(): void;
}

const DEFAULT_KEYBOARD_DEBOUNCE_MS = 150;

export function createTuiClipboardWriter(
  renderer: RendererClipboardBoundary,
  options?: CreateTuiClipboardWriterOptions,
): ClipboardWriter {
  let clipboard: ClipboardService | null = null;
  let disposed = false;

  try {
    const host = (options?.createHost ?? createHostClipboard)();
    const terminal = createRendererClipboardAdapter(renderer);
    clipboard = createClipboard({ host, terminal });
  } catch {
    clipboard = null;
  }

  const writeViaOsc52 = (text: string): ClipboardWriteOutcome => {
    try {
      const ok = renderer.copyToClipboardOSC52(text, ClipboardTarget.Clipboard);
      return ok
        ? { ok: true, via: "osc52" }
        : { ok: false, via: "none", detail: "OSC 52 unavailable" };
    } catch (err) {
      return {
        ok: false,
        via: "none",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  };

  return {
    async writeText(
      text: string,
      signal?: AbortSignal,
    ): Promise<ClipboardWriteOutcome> {
      if (disposed || signal?.aborted) {
        return { ok: false, via: "none", detail: "cancelled" };
      }

      if (!clipboard) {
        return writeViaOsc52(text);
      }

      try {
        const result = await clipboard.writeText(text, {
          destination: "best-available",
          selection: "clipboard",
          signal,
        });

        if (result.host.status === "written") {
          return { ok: true, via: "host" };
        }
        if (result.terminal.status === "attempted") {
          return { ok: true, via: "osc52" };
        }
        if (signal?.aborted || result.host.status === "cancelled") {
          return { ok: false, via: "none", detail: "cancelled" };
        }

        // Fallback to OSC 52 if native host clipboard timed out locally so
        // best-available didn't already attempt terminal copy.
        if (result.terminal.status === "not-attempted") {
          const oscFallback = writeViaOsc52(text);
          if (oscFallback.ok) {
            return oscFallback;
          }
        }

        const detail =
          result.host.status === "failed"
            ? result.host.error.message
            : result.host.status;
        return { ok: false, via: "none", detail };
      } catch (err) {
        if (disposed || signal?.aborted) {
          return { ok: false, via: "none", detail: "cancelled" };
        }
        const oscFallback = writeViaOsc52(text);
        if (oscFallback.ok) {
          return oscFallback;
        }
        return {
          ok: false,
          via: "none",
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      const active = clipboard;
      clipboard = null;
      if (active) {
        try {
          await active.dispose();
        } catch {
          // Ignore shutdown errors during TUI teardown.
        }
      }
    },
  };
}

function getActiveSelectionText(
  renderer: Pick<CliRenderer, "getSelection">,
): string {
  const selection = renderer.getSelection();
  if (!selection || !selection.isActive) return "";
  return selection.getSelectedText();
}

function isExplicitCopyKey(key: KeyEvent): boolean {
  if (key.name.toLowerCase() !== "c") return false;
  // Cmd+C (Super+C via Kitty keyboard protocol) or Ctrl+Shift+C.
  // Plain Ctrl+C remains reserved for quitting the harness.
  if (key.super && !key.ctrl && !key.meta) return true;
  if (key.ctrl && key.shift && !key.meta && !key.super) return true;
  return false;
}

export function attachSelectionClipboard(
  renderer: Pick<
    CliRenderer,
    | "on"
    | "off"
    | "getSelection"
    | "keyInput"
    | "capabilities"
    | "copyToClipboardOSC52"
    | "clearClipboardOSC52"
  >,
  options?: AttachSelectionClipboardOptions,
): SelectionClipboardController {
  const writer = options?.writer ?? createTuiClipboardWriter(renderer);
  const keyboardDebounceMs = Math.max(
    0,
    options?.keyboardDebounceMs ?? DEFAULT_KEYBOARD_DEBOUNCE_MS,
  );

  let disposed = false;
  let copySeq = 0;
  let activeCopyController: AbortController | null = null;
  let keyboardTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSelectionRef: Selection | null = null;
  let lastKeyboardCopiedText = "";

  const clearKeyboardTimer = () => {
    if (keyboardTimer !== null) {
      clearTimeout(keyboardTimer);
      keyboardTimer = null;
    }
  };

  const performCopy = async (text: string): Promise<ClipboardWriteOutcome> => {
    if (disposed) {
      return { ok: false, via: "none", detail: "disposed" };
    }

    activeCopyController?.abort();
    const controller = new AbortController();
    activeCopyController = controller;
    const seq = ++copySeq;

    const outcome = await writer.writeText(text, controller.signal);

    if (activeCopyController === controller) {
      activeCopyController = null;
    }

    if (!disposed && seq === copySeq && outcome.detail !== "cancelled") {
      const lineCount = text.split("\n").length;
      options?.onCopied?.({
        text,
        charCount: text.length,
        lineCount,
        outcome,
      });
    }

    return outcome;
  };

  const handleSelectionEvent = (selection: Selection | null) => {
    if (disposed) return;
    clearKeyboardTimer();

    if (!selection || !selection.isActive || selection.isDragging) {
      return;
    }

    const text = selection.getSelectedText();
    lastSelectionRef = selection;
    lastKeyboardCopiedText = text;

    if (text.length === 0) {
      return;
    }

    void performCopy(text);
  };

  const scheduleKeyboardSelectionCheck = () => {
    clearKeyboardTimer();
    keyboardTimer = setTimeout(() => {
      keyboardTimer = null;
      if (disposed) return;

      const selection = renderer.getSelection();
      if (!selection || !selection.isActive || selection.isDragging) {
        lastSelectionRef = null;
        lastKeyboardCopiedText = "";
        return;
      }

      const text = selection.getSelectedText();
      if (text.length === 0) {
        lastSelectionRef = selection;
        lastKeyboardCopiedText = "";
        return;
      }

      if (selection === lastSelectionRef && text === lastKeyboardCopiedText) {
        return;
      }

      lastSelectionRef = selection;
      lastKeyboardCopiedText = text;
      void performCopy(text);
    }, keyboardDebounceMs);
  };

  const handleKeypress = (key: KeyEvent) => {
    if (disposed) return;

    if (isExplicitCopyKey(key)) {
      const text = getActiveSelectionText(renderer);
      if (text.length > 0) {
        key.preventDefault();
        clearKeyboardTimer();
        lastSelectionRef = renderer.getSelection();
        lastKeyboardCopiedText = text;
        void performCopy(text);
        return;
      }
    }

    // OpenTUI editor keyboard selection (Shift+Arrow, Shift+Home/End, Cmd+A)
    // updates renderer selection without emitting CliRenderEvents.SELECTION.
    // Check after editor key handlers run so keyboard selections auto-copy too.
    queueMicrotask(() => {
      if (disposed) return;
      const selection = renderer.getSelection();
      if (!selection || !selection.isActive || selection.isDragging) {
        clearKeyboardTimer();
        lastSelectionRef = null;
        lastKeyboardCopiedText = "";
        return;
      }

      const text = selection.getSelectedText();
      if (text.length === 0) {
        clearKeyboardTimer();
        lastSelectionRef = selection;
        lastKeyboardCopiedText = "";
        return;
      }

      if (selection !== lastSelectionRef || text !== lastKeyboardCopiedText) {
        scheduleKeyboardSelectionCheck();
      }
    });
  };

  renderer.on(CliRenderEvents.SELECTION, handleSelectionEvent);
  renderer.keyInput.on("keypress", handleKeypress);

  return {
    async copyCurrentSelection(): Promise<ClipboardWriteOutcome | null> {
      if (disposed) return null;
      const text = getActiveSelectionText(renderer);
      if (text.length === 0) return null;
      clearKeyboardTimer();
      lastSelectionRef = renderer.getSelection();
      lastKeyboardCopiedText = text;
      return performCopy(text);
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearKeyboardTimer();
      activeCopyController?.abort();
      activeCopyController = null;
      renderer.off(CliRenderEvents.SELECTION, handleSelectionEvent);
      renderer.keyInput.off("keypress", handleKeypress);
      void Promise.resolve(writer.dispose()).catch(() => {
        // Ignore teardown errors.
      });
    },
  };
}

function findNearestSelectable(
  root: Renderable,
  x: number,
  y: number,
): Renderable | null {
  let best: Renderable | null = null;
  let bestDist = Infinity;

  const walk = (node: Renderable) => {
    if (node.isDestroyed || !node.visible) return;
    if (node.selectable && node.width > 0 && node.height > 0) {
      const dy =
        y < node.y
          ? node.y - y
          : y >= node.y + node.height
            ? y - (node.y + node.height - 1)
            : 0;
      const dx =
        x < node.x
          ? node.x - x
          : x >= node.x + node.width
            ? x - (node.x + node.width - 1)
            : 0;
      const dist = dy * 1000 + dx;
      if (dist < bestDist) {
        bestDist = dist;
        best = node;
      }
    }
    for (const child of node.getChildren()) {
      walk(child);
    }
  };

  walk(root);
  return best;
}

function isInsideContentArea(
  container: BoxRenderable | ScrollBoxRenderable,
  x: number,
  y: number,
): boolean {
  if (container instanceof ScrollBoxRenderable) {
    const vp = container.viewport;
    return (
      x >= vp.x && x < vp.x + vp.width && y >= vp.y && y < vp.y + vp.height
    );
  }
  return (
    x >= container.x &&
    x < container.x + container.width &&
    y >= container.y &&
    y < container.y + container.height
  );
}

/**
 * Allows drag-to-select to begin from container padding, gaps, blank lines,
 * or empty space below text inside a BoxRenderable or ScrollBoxRenderable
 * without interfering with borders, scrollbars, or direct text clicks.
 */
export function enableAreaSelection(
  ctx: RenderContext,
  container: BoxRenderable | ScrollBoxRenderable,
): void {
  container.onMouseDown = (event: MouseEvent) => {
    if (event.defaultPrevented || event.propagationStopped) return;
    if (event.button !== 0 || event.modifiers.ctrl) return;
    if (ctx.getSelection()?.isDragging) return;
    if (!isInsideContentArea(container, event.x, event.y)) return;

    const anchor = findNearestSelectable(container, event.x, event.y);
    if (!anchor) return;

    ctx.startSelection(anchor, event.x, event.y);
    event.preventDefault();
  };
}

export function formatCopiedFeedback(
  charCount: number,
  lineCount: number,
): string {
  const charLabel = `${charCount} ${charCount === 1 ? "char" : "chars"}`;
  if (lineCount > 1) {
    return `✓ Copied ${lineCount} lines (${charLabel})`;
  }
  return `✓ Copied ${charLabel}`;
}
