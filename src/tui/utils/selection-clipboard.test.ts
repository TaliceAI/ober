import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BoxRenderable,
  ScrollBoxRenderable,
  TextRenderable,
  TextareaRenderable,
  bold,
  defaultTextareaKeyBindings,
  fg,
  t,
  type HostClipboardService,
  type HostClipboardWriteResult,
} from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { AboutModal } from "../modal/info-modals.ts";
import { PLAN_FILENAME, PlanPanel } from "../components/plan-panel.ts";
import {
  attachSelectionClipboard,
  createTuiClipboardWriter,
  enableAreaSelection,
  formatCopiedFeedback,
  type ClipboardWriter,
  type SelectionCopyEvent,
} from "./selection-clipboard.ts";
import { theme } from "../theme.ts";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "talice-ober-selection-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function createMockHostClipboard(
  handler: (
    text: string,
    signal?: AbortSignal,
  ) => Promise<HostClipboardWriteResult> | HostClipboardWriteResult,
): {
  host: HostClipboardService;
  writes: string[];
  disposedCount: () => number;
} {
  const writes: string[] = [];
  let disposed = 0;

  const host: HostClipboardService = {
    maxWriteBytes: 1024 * 1024,
    read: async () => ({ status: "empty" }),
    writeText: async (text, options) => {
      writes.push(text);
      return handler(text, options?.signal);
    },
    clear: async () => ({ status: "cleared" }),
    dispose: async () => {
      disposed += 1;
    },
  };

  return {
    host,
    writes,
    disposedCount: () => disposed,
  };
}

function createFakeRendererBoundary(options?: {
  remote?: boolean;
  osc52Support?: "supported" | "unsupported" | "unknown";
  osc52Result?: boolean;
}) {
  const oscWrites: string[] = [];
  const boundary = {
    capabilities: {
      remote: options?.remote ?? false,
      osc52_support: options?.osc52Support ?? ("unknown" as const),
    },
    copyToClipboardOSC52: (text: string) => {
      oscWrites.push(text);
      return options?.osc52Result ?? true;
    },
    clearClipboardOSC52: () => true,
  };
  return { boundary, oscWrites };
}

function createRecordingWriter(): {
  writer: ClipboardWriter;
  copied: string[];
  disposed: () => boolean;
} {
  const copied: string[] = [];
  let isDisposed = false;
  return {
    copied,
    disposed: () => isDisposed,
    writer: {
      async writeText(text: string) {
        copied.push(text);
        return { ok: true, via: "host" };
      },
      dispose() {
        isDisposed = true;
      },
    },
  };
}

describe("formatCopiedFeedback", () => {
  it("formats singular char, single-line, and multi-line copy counts", () => {
    expect(formatCopiedFeedback(1, 1)).toBe("✓ Copied 1 char");
    expect(formatCopiedFeedback(24, 1)).toBe("✓ Copied 24 chars");
    expect(formatCopiedFeedback(128, 3)).toBe("✓ Copied 3 lines (128 chars)");
  });
});

describe("createTuiClipboardWriter", () => {
  it("writes locally via native host clipboard without invoking OSC 52", async () => {
    const { boundary, oscWrites } = createFakeRendererBoundary({
      remote: false,
      osc52Support: "supported",
    });
    const mockHost = createMockHostClipboard(() => ({ status: "written" }));
    const writer = createTuiClipboardWriter(boundary, {
      createHost: () => mockHost.host,
    });

    const result = await writer.writeText("hello clipboard");
    expect(result).toEqual({ ok: true, via: "host" });
    expect(mockHost.writes).toEqual(["hello clipboard"]);
    expect(oscWrites).toEqual([]);

    await writer.dispose();
    expect(mockHost.disposedCount()).toBe(1);
  });

  it("falls back to OSC 52 when native host clipboard is unsupported or fails", async () => {
    const { boundary, oscWrites } = createFakeRendererBoundary({
      remote: false,
      osc52Support: "unknown",
    });
    const mockHost = createMockHostClipboard(() => ({ status: "unsupported" }));
    const writer = createTuiClipboardWriter(boundary, {
      createHost: () => mockHost.host,
    });

    const result = await writer.writeText("fallback text");
    expect(result).toEqual({ ok: true, via: "osc52" });
    expect(mockHost.writes).toEqual(["fallback text"]);
    expect(oscWrites).toEqual(["fallback text"]);

    await writer.dispose();
  });

  it("falls back to OSC 52 when local native host clipboard times out", async () => {
    const { boundary, oscWrites } = createFakeRendererBoundary({
      remote: false,
      osc52Support: "supported",
    });
    const mockHost = createMockHostClipboard(() => ({ status: "timed-out" }));
    const writer = createTuiClipboardWriter(boundary, {
      createHost: () => mockHost.host,
    });

    const result = await writer.writeText("timeout fallback");
    expect(result).toEqual({ ok: true, via: "osc52" });
    expect(oscWrites).toEqual(["timeout fallback"]);

    await writer.dispose();
  });

  it("uses OSC 52 directly on remote sessions without touching local host clipboard", async () => {
    const { boundary, oscWrites } = createFakeRendererBoundary({
      remote: true,
      osc52Support: "supported",
    });
    const mockHost = createMockHostClipboard(() => ({ status: "written" }));
    const writer = createTuiClipboardWriter(boundary, {
      createHost: () => mockHost.host,
    });

    const result = await writer.writeText("ssh session text");
    expect(result).toEqual({ ok: true, via: "osc52" });
    expect(mockHost.writes).toEqual([]);
    expect(oscWrites).toEqual(["ssh session text"]);

    await writer.dispose();
  });

  it("gracefully falls back to OSC 52 if native host clipboard creation throws", async () => {
    const { boundary, oscWrites } = createFakeRendererBoundary({
      remote: false,
      osc52Support: "supported",
    });
    const writer = createTuiClipboardWriter(boundary, {
      createHost: () => {
        throw new Error("no native backend");
      },
    });

    const result = await writer.writeText("resilient copy");
    expect(result).toEqual({ ok: true, via: "osc52" });
    expect(oscWrites).toEqual(["resilient copy"]);

    await writer.dispose();
  });
});

describe("TUI automatic copy-on-select and area selection", () => {
  it("auto-copies dragged text, multi-message selections, padding/gap drags, and double-clicks while ignoring empty clicks and preserving input focus", async () => {
    const setup = await createTestRenderer({
      width: 80,
      height: 24,
      backgroundColor: theme.bg,
      selectionBg: theme.selectionBg,
      selectionFg: theme.text,
    });
    const { renderer, mockMouse } = setup;

    const recorder = createRecordingWriter();
    const copyEvents: SelectionCopyEvent[] = [];
    const controller = attachSelectionClipboard(renderer, {
      writer: recorder.writer,
      keyboardDebounceMs: 25,
      onCopied: (evt) => copyEvents.push(evt),
    });

    try {
      const root = new BoxRenderable(renderer, {
        width: "100%",
        height: "100%",
        flexDirection: "column",
        padding: 1,
        gap: 1,
      });

      const feedBox = new ScrollBoxRenderable(renderer, {
        id: "chat-feed",
        width: "100%",
        flexGrow: 1,
        flexDirection: "column",
        padding: 1,
        gap: 1,
        border: true,
        borderStyle: "rounded",
      });
      feedBox.focusable = false;
      enableAreaSelection(renderer, feedBox);

      const msg1 = new BoxRenderable(renderer, {
        width: "100%",
        flexDirection: "column",
        paddingLeft: 1,
        paddingRight: 1,
        marginBottom: 1,
      });
      msg1.add(
        new TextRenderable(renderer, {
          content: t`${bold(fg(theme.accent)("OBER"))}`,
        }),
      );
      const body1 = new TextRenderable(renderer, {
        content: "First selectable message from OBER",
        fg: theme.text,
        wrapMode: "word",
      });
      msg1.add(body1);

      const msg2 = new BoxRenderable(renderer, {
        width: "100%",
        flexDirection: "column",
        paddingLeft: 1,
        paddingRight: 1,
        marginBottom: 1,
      });
      msg2.add(
        new TextRenderable(renderer, {
          content: t`${bold(fg(theme.accentSecondary)("You"))}`,
        }),
      );
      const body2 = new TextRenderable(renderer, {
        content: "Second reply line here",
        fg: theme.text,
        wrapMode: "word",
      });
      msg2.add(body2);

      feedBox.add(msg1);
      feedBox.add(msg2);

      const inputWrapper = new BoxRenderable(renderer, {
        width: "100%",
        height: 5,
        border: true,
        onMouseDown: () => chatInput.focus(),
      });
      const chatInput = new TextareaRenderable(renderer, {
        width: "100%",
        flexGrow: 1,
        initialValue: "Prompt draft text",
        selectionBg: theme.selectionBg,
        selectionFg: theme.text,
        keyBindings: defaultTextareaKeyBindings,
      });
      inputWrapper.add(chatInput);

      root.add(feedBox);
      root.add(inputWrapper);
      renderer.root.add(root);

      chatInput.focus();
      await setup.renderOnce();
      expect(chatInput.focused).toBe(true);

      // 1. Direct drag on text auto-copies and keeps chatInput focused
      await mockMouse.drag(body1.x, body1.y, body1.x + 15, body1.y);
      await Bun.sleep(5);
      expect(recorder.copied.at(-1)).toBe("First selectable");
      expect(copyEvents.at(-1)?.charCount).toBe(16);
      expect(chatInput.focused).toBe(true);

      // 2. Single click on text produces empty selection and does NOT copy
      const countBeforeClick = recorder.copied.length;
      await mockMouse.click(body1.x + 2, body1.y);
      await Bun.sleep(5);
      expect(recorder.copied.length).toBe(countBeforeClick);

      // 3. Double-click selects a word and auto-copies it
      await mockMouse.doubleClick(body1.x + 8, body1.y);
      await Bun.sleep(5);
      expect(recorder.copied.at(-1)).toBe("selectable");

      // 4. Drag starting in left padding copies cleanly
      await mockMouse.drag(body1.x - 2, body1.y, body1.x + 4, body1.y);
      await Bun.sleep(5);
      expect(recorder.copied.at(-1)).toBe("First");

      // 5. Drag starting in empty space below msg2 up into msg1 copies both
      await mockMouse.drag(body2.x + 20, body2.y + 3, body1.x, body1.y);
      await Bun.sleep(5);
      expect(recorder.copied.at(-1)).toBe(
        "First selectable message from OBER\nYou\nSecond reply line here",
      );
      expect(copyEvents.at(-1)?.lineCount).toBe(3);

      // 6. Single click in empty space clears selection and does NOT copy
      const countBeforeEmptyClick = recorder.copied.length;
      await mockMouse.click(body2.x, body2.y + 3);
      await Bun.sleep(5);
      expect(recorder.copied.length).toBe(countBeforeEmptyClick);
      expect(renderer.getSelection()?.getSelectedText() ?? "").toBe("");
    } finally {
      controller.dispose();
      expect(recorder.disposed()).toBe(true);
      await setup.dispose();
    }
  });

  it("preserves scrollbar interaction when enableAreaSelection is attached", async () => {
    const setup = await createTestRenderer({ width: 60, height: 14 });
    const { renderer, mockMouse } = setup;
    const recorder = createRecordingWriter();
    const controller = attachSelectionClipboard(renderer, {
      writer: recorder.writer,
    });

    try {
      const feedBox = new ScrollBoxRenderable(renderer, {
        width: 50,
        height: 10,
        flexDirection: "column",
        padding: 1,
        border: true,
      });
      feedBox.focusable = false;
      enableAreaSelection(renderer, feedBox);

      for (let i = 0; i < 18; i++) {
        feedBox.add(new TextRenderable(renderer, { content: `Feed row ${i}` }));
      }
      renderer.root.add(feedBox);
      await setup.renderOnce();

      expect(feedBox.scrollTop).toBe(0);
      const sbX = feedBox.verticalScrollBar.x;
      const sbY = feedBox.viewport.y + feedBox.viewport.height - 1;
      await mockMouse.click(sbX, sbY);
      await setup.renderOnce();

      expect(feedBox.scrollTop).toBeGreaterThan(0);
      expect(recorder.copied).toEqual([]);
    } finally {
      controller.dispose();
      await setup.dispose();
    }
  });

  it("auto-copies mouse and debounced keyboard selections in TextareaRenderable without breaking edit replacement", async () => {
    const setup = await createTestRenderer({
      width: 70,
      height: 12,
      kittyKeyboard: true,
      selectionBg: theme.selectionBg,
      selectionFg: theme.text,
    });
    const { renderer, mockMouse, mockInput } = setup;
    const recorder = createRecordingWriter();
    const controller = attachSelectionClipboard(renderer, {
      writer: recorder.writer,
      keyboardDebounceMs: 30,
    });

    try {
      const chatInput = new TextareaRenderable(renderer, {
        width: "100%",
        height: 5,
        initialValue: "Render tomato video",
        selectionBg: theme.selectionBg,
        selectionFg: theme.text,
        keyBindings: defaultTextareaKeyBindings,
      });
      renderer.root.add(chatInput);
      chatInput.focus();
      await setup.renderOnce();

      // Mouse drag inside chatInput auto-copies AND keeps selection active for editing
      await mockMouse.drag(
        chatInput.x,
        chatInput.y,
        chatInput.x + 5,
        chatInput.y,
      );
      await Bun.sleep(5);
      expect(recorder.copied).toEqual(["Render"]);
      expect(chatInput.getSelectedText()).toBe("Render");

      // Typing replaces the active selection instead of appending
      mockInput.pressKey("X");
      await setup.renderOnce();
      expect(chatInput.plainText).toBe("X tomato video");

      // Rapid Shift+Right keyboard selection debounces into a single clipboard write
      chatInput.cursorOffset = 2;
      const beforeKb = recorder.copied.length;
      for (let i = 0; i < 5; i++) {
        mockInput.pressArrow("right", { shift: true });
      }
      await Bun.sleep(60);
      expect(recorder.copied.length).toBe(beforeKb + 1);
      expect(recorder.copied.at(-1)).toBe("tomato");

      // Explicit Ctrl+Shift+C and Super+C re-copy active selection immediately
      mockInput.pressKey("c", { ctrl: true, shift: true });
      await Bun.sleep(5);
      expect(recorder.copied.length).toBe(beforeKb + 2);
      expect(recorder.copied.at(-1)).toBe("tomato");

      mockInput.pressKey("c", { super: true });
      await Bun.sleep(5);
      expect(recorder.copied.length).toBe(beforeKb + 3);
      expect(recorder.copied.at(-1)).toBe("tomato");
      // Textarea content remains untouched (copy shortcuts didn't type "c")
      expect(chatInput.plainText).toBe("X tomato video");
    } finally {
      controller.dispose();
      await setup.dispose();
    }
  });

  it("supports auto-copy selection inside PlanPanel and AboutModal including padding/margin drags", async () => {
    const projectDir = await createTempDir();
    await writeFile(
      join(projectDir, PLAN_FILENAME),
      "# PLAN: Wine Video\n\n### 1. Script\n- [ ] Write Hungarian wine narration\n",
      "utf8",
    );

    const setup = await createTestRenderer({
      width: 90,
      height: 24,
      selectionBg: theme.selectionBg,
      selectionFg: theme.text,
    });
    const { renderer, mockMouse } = setup;
    const recorder = createRecordingWriter();
    const controller = attachSelectionClipboard(renderer, {
      writer: recorder.writer,
    });

    const planPanel = new PlanPanel(renderer, {
      projectDir,
      pollIntervalMs: 0,
      debounceMs: 10,
    });

    let aboutModal: AboutModal | null = null;

    try {
      renderer.root.add(planPanel.element);
      for (let i = 0; i < 30; i++) {
        await planPanel.refresh();
        await setup.renderOnce();
        if (
          setup.captureCharFrame().includes("Write Hungarian wine narration")
        ) {
          break;
        }
        await Bun.sleep(10);
      }

      const planLines = setup.captureCharFrame().split("\n");
      const taskRow = planLines.findIndex((line) =>
        line.includes("Write Hungarian wine narration"),
      );
      expect(taskRow).toBeGreaterThan(0);

      // Start drag in the 1-cell left padding inside PlanPanel border
      const taskEndCol =
        planLines[taskRow]!.indexOf("narration") + "narration".length - 1;
      await mockMouse.drag(1, taskRow, taskEndCol, taskRow);
      await Bun.sleep(5);
      expect(recorder.copied.at(-1)).toContain(
        "[ ] Write Hungarian wine narration",
      );

      // Open AboutModal on top and drag text inside it
      aboutModal = new AboutModal(renderer, {
        projectDir,
        modelState: {
          configDir: "/tmp",
          configPath: "/tmp/config.json",
          authPath: "/tmp/auth.json",
          config: {
            version: 1,
            harnessModel: { provider: "ollama", model: "qwen3" },
            mediaModels: [],
            providers: {
              ollama: { baseUrl: "http://127.0.0.1:11434" },
              ping: { baseUrl: "http://127.0.0.1:8080/v1" },
              omlx: { baseUrl: "http://127.0.0.1:8000/v1" },
              vercel: { baseUrl: "https://ai-gateway.vercel.sh/v1" },
            },
            plugins: {},
          },
          activeService: {
            id: "ollama:qwen3",
            locality: "local",
            modalities: ["text"],
            model: "qwen3",
            provider: {
              name: "ollama (qwen3)",
              async generate() {
                return {};
              },
            },
          },
          groupedMediaModels: [],
          vercelConfigured: false,
          vercelKeySource: "none",
          vercelKeyMasked: "",
        },
        onClose: () => {},
      });
      renderer.root.add(aboutModal.element);
      await setup.renderOnce();

      const modalLines = setup.captureCharFrame().split("\n");
      const overviewRow = modalLines.findIndex((line) =>
        line.includes("CLI-first AI agent harness"),
      );
      expect(overviewRow).toBeGreaterThan(0);
      const startCol = modalLines[overviewRow]!.indexOf("CLI-first");
      await mockMouse.drag(startCol, overviewRow, startCol + 25, overviewRow);
      await Bun.sleep(5);
      expect(recorder.copied.at(-1)).toBe("CLI-first AI agent harness");
    } finally {
      aboutModal?.destroy();
      planPanel.destroy();
      controller.dispose();
      await setup.dispose();
    }
  });

  it("aborts superseded in-flight clipboard writes and only notifies for the latest selection", async () => {
    const setup = await createTestRenderer({ width: 60, height: 10 });
    const { renderer, mockMouse } = setup;

    const pending: Array<{
      text: string;
      aborted: boolean;
      resolve: () => void;
    }> = [];
    const writer: ClipboardWriter = {
      writeText(text, signal) {
        return new Promise((resolve) => {
          const entry = {
            text,
            aborted: false,
            resolve: () =>
              resolve(
                entry.aborted
                  ? { ok: false, via: "none", detail: "cancelled" }
                  : { ok: true, via: "host" },
              ),
          };
          signal?.addEventListener(
            "abort",
            () => {
              entry.aborted = true;
              entry.resolve();
            },
            { once: true },
          );
          pending.push(entry);
        });
      },
      dispose() {},
    };

    const events: SelectionCopyEvent[] = [];
    const controller = attachSelectionClipboard(renderer, {
      writer,
      onCopied: (evt) => events.push(evt),
    });

    try {
      const txt = new TextRenderable(renderer, {
        content: "alpha beta gamma",
      });
      renderer.root.add(txt);
      await setup.renderOnce();

      await mockMouse.drag(0, 0, 4, 0); // "alpha"
      await mockMouse.drag(6, 0, 9, 0); // "beta" supersedes "alpha"

      expect(pending.length).toBe(2);
      expect(pending[0]!.text).toBe("alpha");
      expect(pending[0]!.aborted).toBe(true);
      expect(pending[1]!.text).toBe("beta");
      expect(pending[1]!.aborted).toBe(false);

      pending[1]!.resolve();
      await Bun.sleep(5);

      expect(events.map((e) => e.text)).toEqual(["beta"]);
    } finally {
      controller.dispose();
      await setup.dispose();
    }
  });
});
