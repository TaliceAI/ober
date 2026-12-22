import { KeyEvent, TextAttributes } from "@opentui/core";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestRenderer } from "@opentui/core/testing";
import { createCoreToolRegistry } from "../../agent/tools/index.ts";
import { ModelSelectionService } from "../../models/selection-service.ts";
import { FALLBACK_VERCEL_MODELS } from "../../models/vercel.ts";
import {
  createDefaultPluginManager,
  createFfmpegPlugin,
  PluginManager,
} from "../../plugins/index.ts";
import { OberHeader, type HeaderMenuAction } from "../components/header.ts";
import { AboutModal, HelpModal } from "./info-modals.ts";
import { ModelConfigModal } from "./model-modal.ts";
import { PluginsModal } from "./plugins-modal.ts";
import { QuitModal } from "./quit-modal.ts";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "talice-ober-tui-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function findCoords(
  frame: string,
  needle: string,
): { x: number; y: number } | null {
  const lines = frame.split("\n");
  for (let y = 0; y < lines.length; y += 1) {
    const x = lines[y]!.indexOf(needle);
    if (x !== -1) {
      return { x: x + Math.floor(needle.length / 2), y };
    }
  }
  return null;
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  renderOnce?: () => Promise<void>,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (renderOnce) {
      await renderOnce();
    }
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  if (renderOnce) {
    await renderOnce();
  }
  expect(await predicate()).toBe(true);
}

describe("OberHeader menu and layout", () => {
  it("shows the menu in the bottom right corner beside the project dir and makes Model, Plugins, About, Help clickable", async () => {
    const setup = await createTestRenderer({ width: 120, height: 12 });
    const clicked: HeaderMenuAction[] = [];
    const header = new OberHeader(setup.renderer, {
      sessionId: "ses_12345678",
      modelLabel: "ollama:ornith-1.5:9b",
      projectDir: "/tmp/demo-video",
      onMenuSelect: (action) => clicked.push(action),
    });

    try {
      setup.renderer.root.add(header.element);
      await setup.renderOnce();

      const frame = setup.captureCharFrame();
      const lines = frame.split("\n");

      const titleRow = lines.findIndex((line) =>
        line.includes("█▀█ █▄▄ █▀▀ █▀█"),
      );
      expect(titleRow).toBeGreaterThanOrEqual(0);
      expect(lines[titleRow]!).toContain("by Talice AI");
      expect(lines[titleRow + 1]!).toContain("█▄█ █▄█ ██▄ █▀▄");
      expect(lines[titleRow + 1]!).toContain("Media Generation Harness");

      const menuRow = lines.findIndex((line) => line.includes("Model"));
      expect(lines[titleRow + 3]!).toContain("Project: /tmp/demo-video");
      expect(menuRow).toBe(titleRow + 3);
      expect(lines[menuRow]!.trimEnd()).toMatch(/Help  │$/);
      expect(lines[menuRow]!).toContain("Plugins");
      expect(lines[menuRow]!).toContain("About");
      expect(lines[menuRow]!).toContain("Help");

      const underlined = setup
        .captureSpans()
        .lines[menuRow]!.spans.filter(
          (span) => span.attributes & TextAttributes.UNDERLINE,
        )
        .map((span) => span.text);
      expect(underlined).toEqual(["M", "P", "A", "H"]);

      const modelCoords = findCoords(frame, "Model");
      const pluginsCoords = findCoords(frame, "Plugins");
      const aboutCoords = findCoords(frame, "About");
      const helpCoords = findCoords(frame, "Help");
      expect(modelCoords).not.toBeNull();
      expect(pluginsCoords).not.toBeNull();
      expect(aboutCoords).not.toBeNull();
      expect(helpCoords).not.toBeNull();

      await setup.mockMouse.click(modelCoords!.x, modelCoords!.y);
      await setup.mockMouse.click(pluginsCoords!.x, pluginsCoords!.y);
      await setup.mockMouse.click(aboutCoords!.x, aboutCoords!.y);
      await setup.mockMouse.click(helpCoords!.x, helpCoords!.y);

      expect(clicked).toEqual(["model", "plugins", "about", "help"]);
    } finally {
      await setup.dispose();
    }
  });
});

describe("QuitModal", () => {
  it("quits only on a fresh Ctrl+C, closes on Esc, and swallows other keys", async () => {
    const setup = await createTestRenderer({ width: 80, height: 20 });
    const calls: string[] = [];
    const quit = new QuitModal(setup.renderer, {
      onQuit: () => calls.push("quit"),
      onClose: () => calls.push("close"),
    });
    const press = (overrides: Partial<KeyEvent>) => {
      const key = new KeyEvent({
        name: "c",
        ctrl: false,
        meta: false,
        shift: false,
        option: false,
        sequence: "",
        number: false,
        raw: "",
        eventType: "press",
        source: "raw",
        ...overrides,
      });
      quit.handleKey(key);
      expect(key.defaultPrevented).toBe(true);
    };

    try {
      setup.renderer.root.add(quit.element);
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain(
        "Press Ctrl+C again to quit the app.",
      );

      press({});
      press({ ctrl: true, shift: true });
      press({ ctrl: true, repeated: true });
      expect(calls).toEqual([]);

      press({ name: "escape" });
      expect(calls).toEqual(["close"]);

      press({ ctrl: true });
      expect(calls).toEqual(["close", "quit"]);
    } finally {
      quit.destroy();
      await setup.dispose();
    }
  });
});

describe("AboutModal and HelpModal", () => {
  it("renders About and Help modal dialogs with descriptive content and closes on Esc", async () => {
    const configDir = await createTempDir();
    const service = new ModelSelectionService({ configDir, env: {} });
    await service.initialize();
    const pluginManager = createDefaultPluginManager({
      store: service.store,
    });
    await pluginManager.initialize();

    const setup = await createTestRenderer({ width: 120, height: 34 });
    let closedCount = 0;

    const about = new AboutModal(setup.renderer, {
      projectDir: "/tmp/video-project",
      modelState: service.getState(),
      plugins: pluginManager.getStates(),
      onClose: () => {
        closedCount += 1;
      },
    });

    const aboutListener = (key: Parameters<typeof about.handleKey>[0]) => {
      about.handleKey(key);
    };

    try {
      setup.renderer.root.add(about.element);
      setup.renderer.keyInput.on("keypress", aboutListener);
      about.focus();
      await setup.renderOnce();

      const aboutFrame = setup.captureCharFrame();
      expect(aboutFrame).toContain("About Talice OBER");
      expect(aboutFrame).toContain("Autonomous Media Generation Harness");
      expect(aboutFrame).toContain("Current Environment");
      expect(aboutFrame).toContain("config.json");
      expect(aboutFrame).toContain("auth.json");

      setup.mockInput.pressEscape();
      await waitUntil(() => closedCount === 1);
      expect(closedCount).toBe(1);

      setup.renderer.keyInput.off("keypress", aboutListener);
      setup.renderer.root.remove(about.element);
      about.destroy();

      const help = new HelpModal(setup.renderer, {
        plugins: pluginManager.getStates(),
        onClose: () => {
          closedCount += 1;
        },
      });
      setup.renderer.root.add(help.element);
      const helpListener = (key: Parameters<typeof help.handleKey>[0]) => {
        help.handleKey(key);
      };
      setup.renderer.keyInput.on("keypress", helpListener);
      help.focus();
      await setup.renderOnce();

      const helpFrame = setup.captureCharFrame();
      expect(helpFrame).toContain("Help & Shortcuts");
      expect(helpFrame).toContain("Header & Global Shortcuts");
      expect(helpFrame).toContain("Plugins Modal");

      // Scroll down to verify lower sections (Built-in Agent Tools & Enabled Plugin Tools)
      for (let i = 0; i < 40; i += 1) {
        setup.mockInput.pressArrow("down");
      }
      await setup.renderOnce();
      const midHelpFrame = setup.captureCharFrame();
      expect(midHelpFrame).toContain("Built-in Agent Tools");

      for (let i = 0; i < 30; i += 1) {
        setup.mockInput.pressArrow("down");
      }
      await setup.renderOnce();
      const bottomHelpFrame = setup.captureCharFrame();
      expect(bottomHelpFrame).toContain("Enabled Plugin Tools");
      expect(bottomHelpFrame).toContain("ffmpeg_render");

      setup.mockInput.pressEscape();
      await waitUntil(() => closedCount === 2);
      expect(closedCount).toBe(2);

      setup.renderer.keyInput.off("keypress", helpListener);
      help.destroy();
    } finally {
      await setup.dispose();
    }
  });
});

describe("ModelConfigModal split-panel interactive flow", () => {
  it("renders equal-width panels, shows Vercel API key input when unconfigured, configures Vercel, and live-searches/groups media models", async () => {
    const configDir = await createTempDir();
    const service = new ModelSelectionService({
      configDir,
      env: {},
      discoverOllamaFn: async () => ({
        installed: true,
        running: true,
        baseUrl: "http://127.0.0.1:11434",
        models: [
          {
            name: "ornith-1.5:9b",
            parameterSize: "9.0B",
            capabilities: ["completion", "tools"],
            isTextModel: true,
          },
          {
            name: "qwen3:8b",
            parameterSize: "8.0B",
            capabilities: ["completion"],
            isTextModel: true,
          },
          {
            name: "embeddinggemma-2:latest",
            capabilities: ["embedding"],
            isTextModel: false,
          },
        ],
        textModels: [
          {
            name: "ornith-1.5:9b",
            parameterSize: "9.0B",
            capabilities: ["completion", "tools"],
            isTextModel: true,
          },
          {
            name: "qwen3:8b",
            parameterSize: "8.0B",
            capabilities: ["completion"],
            isTextModel: true,
          },
        ],
      }),
      discoverPingFn: async () => ({
        running: false,
        baseUrl: "http://127.0.0.1:8080",
        models: [],
      }),
      discoverOmlxFn: async () => ({
        running: false,
        authRequired: false,
        baseUrl: "http://127.0.0.1:8000/v1",
        models: [],
        textModels: [],
      }),
      fetchVercelModelsFn: async () => ({
        models: FALLBACK_VERCEL_MODELS,
        source: "live",
      }),
      verifyVercelApiKeyFn: async () => ({
        ok: true,
        latencyMs: 18,
        detail: "ok",
      }),
    });
    await service.initialize();

    const setup = await createTestRenderer({ width: 132, height: 36 });
    const harnessChanges: string[] = [];

    const modal = new ModelConfigModal(setup.renderer, {
      service,
      onClose: () => {},
      onHarnessModelChanged: (svc) => {
        harnessChanges.push(svc.provider.name);
      },
    });

    const keyListener = (key: Parameters<typeof modal.handleKey>[0]) => {
      modal.handleKey(key);
    };

    try {
      setup.renderer.root.add(modal.element);
      setup.renderer.keyInput.on("keypress", keyListener);
      modal.focus();

      // Wait for async Ollama discovery + catalog load
      await waitUntil(
        () => setup.captureCharFrame().includes("qwen3:8b"),
        setup.renderOnce,
      );

      const initialFrame = setup.captureCharFrame();
      expect(initialFrame).toContain("Active: Local Ollama");
      expect(initialFrame).toContain("ornith-1.5:9b");

      // Verify equal-width two-panel split
      const leftPanel = modal.element.findDescendantById("model-left-panel");
      const rightPanel = modal.element.findDescendantById("model-right-panel");
      expect(leftPanel).toBeDefined();
      expect(rightPanel).toBeDefined();
      expect(
        Math.abs(leftPanel!.width - rightPanel!.width),
      ).toBeLessThanOrEqual(1);

      // Verify tree structure on left panel (only text models from Ollama)
      expect(initialFrame).toContain("Local AI");
      expect(initialFrame).toContain("Ollama (2 text models)");
      expect(initialFrame).toContain("ornith-1.5:9b");
      expect(initialFrame).toContain("qwen3:8b");
      expect(initialFrame).not.toContain("embeddinggemma-2");
      expect(initialFrame).toContain("AI Gateways");
      expect(initialFrame).toContain("Vercel (harness main model)");
      expect(initialFrame).toContain("DeepSeek");
      expect(initialFrame).toContain("GPT 5.x");
      expect(initialFrame).toContain("Gemini");

      // Since Vercel is not configured, API key input field must be displayed
      expect(initialFrame).toContain("Vercel AI Gateway API Key");
      expect(initialFrame).toContain("~/.talice/auth.json");

      // Tab into Vercel API key input, type key, press Enter
      setup.mockInput.pressTab();
      await setup.mockInput.typeText("vck_test_gateway_key_5678");
      setup.mockInput.pressEnter();

      await waitUntil(
        () => setup.captureCharFrame().includes("[configured]"),
        setup.renderOnce,
      );
      const configuredFrame = setup.captureCharFrame();
      expect(configuredFrame).toContain("[configured]");
      expect(configuredFrame).toContain("vck_••••5678");

      // Verify key stored ONLY in auth.json, never in config.json
      const authJson = JSON.parse(
        await readFile(service.store.authPath, "utf8"),
      );
      expect(authJson.vercel.apiKey).toBe("vck_test_gateway_key_5678");
      const configRaw = await readFile(service.store.configPath, "utf8");
      expect(configRaw).not.toContain("vck_test_gateway_key_5678");

      // Click GPT 5.x group to expand it, then click openai/gpt-5 to activate
      const gpt5GroupCoords = findCoords(configuredFrame, "GPT 5.x");
      expect(gpt5GroupCoords).not.toBeNull();
      await setup.mockMouse.click(gpt5GroupCoords!.x, gpt5GroupCoords!.y);
      await waitUntil(
        () => setup.captureCharFrame().includes("openai/gpt-5"),
        setup.renderOnce,
      );

      const expandedFrame = setup.captureCharFrame();
      const gpt5ModelCoords = findCoords(expandedFrame, "openai/gpt-5 ");
      expect(gpt5ModelCoords).not.toBeNull();
      await setup.mockMouse.click(gpt5ModelCoords!.x, gpt5ModelCoords!.y);

      await waitUntil(
        () => harnessChanges.includes("vercel:openai/gpt-5"),
        setup.renderOnce,
      );
      expect(setup.captureCharFrame()).toContain(
        "Active: Vercel Gateway · openai/gpt-5",
      );
      expect(service.getState().config.harnessModel).toEqual({
        provider: "vercel",
        model: "openai/gpt-5",
      });

      // Tab to Right Panel live search input, search "seedance", press Enter to add
      setup.mockInput.pressTab();
      await setup.mockInput.typeText("seedance");
      await waitUntil(
        () => setup.captureCharFrame().includes("bytedance/seedance-2.0"),
        setup.renderOnce,
      );
      setup.mockInput.pressEnter();

      await waitUntil(
        () => setup.captureCharFrame().includes("Selected Media Models (1)"),
        setup.renderOnce,
      );
      const afterVideoFrame = setup.captureCharFrame();
      expect(afterVideoFrame).toContain("Video (1)");
      expect(afterVideoFrame).toContain("bytedance/seedance-2.0");

      // Clear search, search "flux", add an Image model to verify dynamic grouping
      for (let i = 0; i < 10; i += 1) {
        setup.mockInput.pressBackspace();
      }
      await setup.mockInput.typeText("flux-2-pro");
      await waitUntil(
        () => setup.captureCharFrame().includes("bfl/flux-2-pro"),
        setup.renderOnce,
      );
      setup.mockInput.pressEnter();

      await waitUntil(
        () => setup.captureCharFrame().includes("Selected Media Models (2)"),
        setup.renderOnce,
      );
      const afterImageFrame = setup.captureCharFrame();
      expect(afterImageFrame).toContain("Video (1)");
      expect(afterImageFrame).toContain("Image (1)");
      expect(afterImageFrame).toContain("bfl/flux-2-pro");

      // Verify persistence in config.json
      const savedConfig = JSON.parse(
        await readFile(service.store.configPath, "utf8"),
      );
      expect(savedConfig.harnessModel).toEqual({
        provider: "vercel",
        model: "openai/gpt-5",
      });
      expect(savedConfig.mediaModels.map((m: { id: string }) => m.id)).toEqual([
        "bytedance/seedance-2.0",
        "bfl/flux-2-pro",
      ]);

      // Remove a media model via clicking [×] on the first added row
      const lines = afterImageFrame.split("\n");
      const addedLineIdx = lines.findIndex((line) =>
        line.includes("• bytedance/seedance-2.0"),
      );
      expect(addedLineIdx).toBeGreaterThan(0);
      const removeX = lines[addedLineIdx]!.lastIndexOf("[×]");
      expect(removeX).toBeGreaterThan(0);
      await setup.mockMouse.click(removeX + 1, addedLineIdx);

      await waitUntil(
        () => setup.captureCharFrame().includes("Selected Media Models (1)"),
        setup.renderOnce,
      );
      expect(service.getState().config.mediaModels.map((m) => m.id)).toEqual([
        "bfl/flux-2-pro",
      ]);
    } finally {
      setup.renderer.keyInput.off("keypress", keyListener);
      modal.destroy();
      await setup.dispose();
    }
  });

  it("discovers local oMLX chat models, filters out non-chat models, and activates selected oMLX model", async () => {
    const configDir = await createTempDir();
    const service = new ModelSelectionService({
      configDir,
      env: {},
      discoverOllamaFn: async () => ({
        installed: false,
        running: false,
        baseUrl: "http://127.0.0.1:11434",
        models: [],
        textModels: [],
      }),
      discoverPingFn: async () => ({
        running: false,
        baseUrl: "http://127.0.0.1:7464/v1",
        models: [],
      }),
      discoverOmlxFn: async () => ({
        running: true,
        authRequired: false,
        baseUrl: "http://127.0.0.1:8000/v1",
        models: [
          {
            id: "Qwen3-8B-4bit",
            modelType: "llm",
            contextWindow: 65536,
            isTextModel: true,
          },
          {
            id: "Qwen2.5-VL-7B-4bit",
            modelType: "vlm",
            contextWindow: 32768,
            isTextModel: true,
          },
          {
            id: "bge-m3-mlx",
            modelType: "embedding",
            isTextModel: false,
          },
        ],
        textModels: [
          {
            id: "Qwen3-8B-4bit",
            modelType: "llm",
            contextWindow: 65536,
            isTextModel: true,
          },
          {
            id: "Qwen2.5-VL-7B-4bit",
            modelType: "vlm",
            contextWindow: 32768,
            isTextModel: true,
          },
        ],
      }),
      fetchVercelModelsFn: async () => ({
        models: FALLBACK_VERCEL_MODELS,
        source: "fallback",
      }),
    });
    await service.initialize();

    const setup = await createTestRenderer({ width: 132, height: 36 });
    const harnessChanges: string[] = [];
    let closedCount = 0;

    const modal = new ModelConfigModal(setup.renderer, {
      service,
      onClose: () => {
        closedCount += 1;
      },
      onHarnessModelChanged: (svc) => {
        harnessChanges.push(svc.provider.name);
      },
    });

    const keyListener = (key: Parameters<typeof modal.handleKey>[0]) => {
      modal.handleKey(key);
    };

    try {
      setup.renderer.root.add(modal.element);
      setup.renderer.keyInput.on("keypress", keyListener);
      modal.focus();

      await waitUntil(
        () => setup.captureCharFrame().includes("Qwen3-8B-4bit"),
        setup.renderOnce,
      );

      const frame = setup.captureCharFrame();
      expect(frame).toContain("oMLX (2 text models)");
      expect(frame).toContain("Qwen3-8B-4bit 64K ctx");
      expect(frame).toContain("Qwen2.5-VL-7B-4bit 32K ctx · vlm");
      expect(frame).not.toContain("bge-m3-mlx");

      const modelCoords = findCoords(frame, "Qwen3-8B-4bit");
      expect(modelCoords).not.toBeNull();
      await setup.mockMouse.click(modelCoords!.x, modelCoords!.y);

      await waitUntil(
        () => harnessChanges.includes("omlx:Qwen3-8B-4bit"),
        setup.renderOnce,
      );
      expect(setup.captureCharFrame()).toContain(
        "Active: Local oMLX · Qwen3-8B-4bit",
      );
      expect(service.getState().config.harnessModel).toEqual({
        provider: "omlx",
        model: "Qwen3-8B-4bit",
      });
      expect(service.getState().activeService.provider.contextWindow).toBe(
        65536,
      );
      expect(closedCount).toBe(0);

      // Double-clicking a model selects it once and closes the dialog
      const vlmCoords = findCoords(
        setup.captureCharFrame(),
        "Qwen2.5-VL-7B-4bit",
      );
      expect(vlmCoords).not.toBeNull();
      await setup.mockMouse.doubleClick(vlmCoords!.x, vlmCoords!.y);
      await waitUntil(() => closedCount === 1, setup.renderOnce);
      expect(harnessChanges).toEqual([
        "omlx:Qwen3-8B-4bit",
        "omlx:Qwen2.5-VL-7B-4bit",
      ]);
      expect(service.getState().config.harnessModel.model).toBe(
        "Qwen2.5-VL-7B-4bit",
      );
    } finally {
      setup.renderer.keyInput.off("keypress", keyListener);
      modal.destroy();
      await setup.dispose();
    }
  });
});

describe("PluginsModal interactive lifecycle and tool selection", () => {
  it("shows FFmpeg enabled by default, toggles plugins and individual tools, and persists changes", async () => {
    const configDir = await createTempDir();
    const manager = new PluginManager({
      configDir,
      env: {},
      plugins: [
        createFfmpegPlugin({
          checkHealthFn: async () => ({
            available: true,
            version: "7.1",
            detail: "ffmpeg & ffprobe ready (7.1)",
          }),
        }),
      ],
    });
    await manager.initialize();

    const registry = createCoreToolRegistry();
    manager.syncToolRegistry(registry);
    manager.onChange(() => manager.syncToolRegistry(registry));

    expect(manager.isEnabled("ffmpeg")).toBe(true);
    expect(registry.has("ffmpeg_render")).toBe(true);
    expect(registry.has("ffmpeg_compress_image")).toBe(true);
    expect(registry.has("probe_media")).toBe(true);

    const setup = await createTestRenderer({ width: 132, height: 34 });
    let closedCount = 0;

    const modal = new PluginsModal(setup.renderer, {
      manager,
      onClose: () => {
        closedCount += 1;
      },
    });
    const keyListener = (key: Parameters<typeof modal.handleKey>[0]) => {
      modal.handleKey(key);
    };

    try {
      setup.renderer.root.add(modal.element);
      setup.renderer.keyInput.on("keypress", keyListener);
      modal.focus();

      await waitUntil(
        () => setup.captureCharFrame().includes("ready (7.1)"),
        setup.renderOnce,
      );

      const initialFrame = setup.captureCharFrame();
      expect(initialFrame).toContain("Plugins (1/1 enabled)");
      expect(initialFrame).toContain("[✓] FFmpeg");
      expect(initialFrame).toContain("[enabled]");
      expect(initialFrame).toContain("Tool Selection (3/3 active)");
      expect(initialFrame).toContain("ffmpeg_render");
      expect(initialFrame).toContain("ffmpeg_compress_image");
      expect(initialFrame).toContain("probe_media");

      // Verify equal-width two-panel split
      const leftPanel = modal.element.findDescendantById("plugins-left-panel");
      const rightPanel = modal.element.findDescendantById(
        "plugins-right-panel",
      );
      expect(leftPanel).toBeDefined();
      expect(rightPanel).toBeDefined();
      expect(
        Math.abs(leftPanel!.width - rightPanel!.width),
      ).toBeLessThanOrEqual(1);

      // Disable FFmpeg via Enter
      setup.mockInput.pressEnter();
      await waitUntil(
        () => setup.captureCharFrame().includes("[disabled]"),
        setup.renderOnce,
      );
      expect(manager.isEnabled("ffmpeg")).toBe(false);
      expect(registry.has("ffmpeg_render")).toBe(false);
      expect(registry.has("ffmpeg_compress_image")).toBe(false);
      expect(registry.has("probe_media")).toBe(false);

      const savedDisabled = JSON.parse(
        await readFile(manager.store!.configPath, "utf8"),
      );
      expect(savedDisabled.plugins.ffmpeg).toEqual({ enabled: false });

      // Re-enable FFmpeg via Enter
      setup.mockInput.pressEnter();
      await waitUntil(
        () => setup.captureCharFrame().includes("[enabled]"),
        setup.renderOnce,
      );
      expect(manager.isEnabled("ffmpeg")).toBe(true);
      expect(registry.has("ffmpeg_render")).toBe(true);
      expect(registry.has("probe_media")).toBe(true);

      // Tab into Tool Selection (right panel), toggle ffmpeg_render off
      setup.mockInput.pressTab();
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await waitUntil(
        () => setup.captureCharFrame().includes("Tool Selection (2/3 active)"),
        setup.renderOnce,
      );
      expect(registry.has("ffmpeg_render")).toBe(false);
      expect(registry.has("ffmpeg_compress_image")).toBe(true);
      expect(registry.has("probe_media")).toBe(true);

      const savedToolToggle = JSON.parse(
        await readFile(manager.store!.configPath, "utf8"),
      );
      expect(savedToolToggle.plugins.ffmpeg).toEqual({
        enabled: true,
        disabledTools: ["ffmpeg_render"],
      });

      // Close via Esc
      setup.mockInput.pressEscape();
      await waitUntil(() => closedCount === 1);
      expect(closedCount).toBe(1);
    } finally {
      setup.renderer.keyInput.off("keypress", keyListener);
      modal.destroy();
      await setup.dispose();
    }
  });
});
