import { afterEach, describe, expect, it } from "bun:test";
import { buildFfmpegArgs } from "./ffmpeg/args.ts";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoop } from "../agent/loop.ts";
import { createCoreToolRegistry } from "../agent/tools/index.ts";
import type {
  AgentEvent,
  ModelProvider,
  ModelResponse,
} from "../agent/types.ts";
import {
  createDefaultPluginManager,
  createFfmpegPlugin,
  createSelectedToolRegistry,
  FFMPEG_PLUGIN_ID,
  PluginManager,
  type OberPlugin,
  type PluginStreamEvent,
} from "./index.ts";

const tempDirs: string[] = [];

async function createTempDir(prefix = "talice-ober-plugin-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function createMockStreamPlugin(hooks?: {
  onEnable?: () => void;
  onDisable?: () => void;
  defaultEnabled?: boolean;
}): OberPlugin {
  return {
    id: "mock-local",
    name: "Mock Local Plugin",
    version: "0.2.0",
    description:
      "Streamable local test plugin providing synthetic processing tools.",
    instructions: "Use mock_render to generate streamed output ticks.",
    defaultEnabled: hooks?.defaultEnabled ?? true,
    capabilities: { streaming: true, healthCheck: true },
    onEnable: hooks?.onEnable,
    onDisable: hooks?.onDisable,
    backend: {
      listTools() {
        return [
          {
            name: "mock_render",
            description: "Run a streamable mock render job.",
            inputSchema: {
              type: "object",
              properties: {
                outputPath: { type: "string" },
                fail: { type: "boolean" },
              },
            },
            annotations: {
              category: "render",
              sideEffects: "mutating",
              writePathArgs: ["outputPath"],
              formatSummary: (args) =>
                `$ mock-render -> ${String(args.outputPath ?? "stdout")}`,
            },
          },
          {
            name: "mock_inspect",
            description: "Inspect mock metadata without mutating files.",
            inputSchema: {
              type: "object",
              properties: { target: { type: "string" } },
            },
            annotations: {
              category: "media",
              sideEffects: "none",
            },
          },
        ];
      },
      async checkHealth() {
        return { available: true, version: "0.2.0", detail: "mock ready" };
      },
      async *callTool(
        name: string,
        args: Record<string, unknown>,
      ): AsyncIterable<PluginStreamEvent> {
        if (name === "mock_inspect") {
          yield {
            type: "result",
            output: { target: args.target ?? "default", ok: true },
          };
          return;
        }
        if (name === "mock_render") {
          yield {
            type: "progress",
            message: "Starting render",
            percent: 25,
          };
          await new Promise((resolve) => setTimeout(resolve, 30));
          yield {
            type: "output",
            stream: "stderr",
            chunk: "frame=12 time=00:00:00.50\r",
          };
          await new Promise((resolve) => setTimeout(resolve, 30));
          if (args.fail) {
            yield { type: "error", error: "Simulated backend render failure" };
            return;
          }
          yield {
            type: "output",
            stream: "stdout",
            chunk: "render finished\n",
          };
          yield {
            type: "result",
            output: {
              outputPath: args.outputPath ?? "out.mp4",
              frames: 24,
            },
          };
          return;
        }
        yield { type: "error", error: `Unknown tool "${name}"` };
      },
    },
  };
}

describe("Plugin protocol, streaming, and lifecycle", () => {
  it("streams progress and output chunks in real time through AgentLoop", async () => {
    const projectDir = await createTempDir();
    const manager = new PluginManager({
      inMemory: true,
      plugins: [createMockStreamPlugin()],
    });
    await manager.initialize();

    const events: AgentEvent[] = [];
    const outputTimestamps: number[] = [];
    let step = 0;

    const provider: ModelProvider = {
      name: "mock-provider",
      async generate(input): Promise<ModelResponse> {
        step += 1;
        expect(input.systemPrompt).toContain(
          "Plugin tools: mock_render, mock_inspect",
        );

        if (step === 1) {
          expect(input.tools.map((t) => t.name)).toEqual(["search"]);
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_wb_search",
                name: "search",
                args: { tools: ["mock_render"] },
              },
            ],
          };
        }
        if (step === 2) {
          expect(input.tools.map((t) => t.name)).toEqual([
            "search",
            "dispose",
            "mock_render",
          ]);
          const searchMsg = input.messages.at(-1)?.content ?? "";
          expect(searchMsg).toContain("Mock Local Plugin");
          expect(searchMsg).toContain(
            "Streamable local test plugin providing synthetic processing tools.",
          );
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_mock_render",
                name: "mock_render",
                args: { outputPath: "renders/demo.mp4" },
              },
            ],
          };
        }
        return { text: "Mock render complete.", done: true };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      pluginRuntime: manager.getPluginRuntimeAccess(),
      logger: false,
    });
    loop.onEvent((event) => {
      events.push(event);
      if (event.type === "tool:output") {
        outputTimestamps.push(performance.now());
      }
    });

    const result = await loop.runTurn("Render a demo clip.");
    expect(result.ok).toBe(true);
    expect(result.finalText).toBe("Mock render complete.");

    const startIdx = events.findIndex(
      (e) => e.type === "tool:start" && e.call.id === "tc_mock_render",
    );
    const endIdx = events.findIndex(
      (e) => e.type === "tool:end" && e.result.toolCallId === "tc_mock_render",
    );
    const outputs = events
      .map((event, idx) => ({ event, idx }))
      .filter(
        (
          entry,
        ): entry is {
          event: Extract<AgentEvent, { type: "tool:output" }>;
          idx: number;
        } => entry.event.type === "tool:output",
      );

    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(endIdx).toBeGreaterThan(startIdx);
    expect(outputs).toHaveLength(3);
    for (const { idx } of outputs) {
      expect(idx).toBeGreaterThan(startIdx);
      expect(idx).toBeLessThan(endIdx);
    }
    expect(outputs[0]!.event.chunk).toContain("[25%] Starting render");
    expect(outputs[1]!.event.stream).toBe("stderr");
    expect(outputs[1]!.event.chunk).toContain("frame=12");
    expect(outputs[2]!.event.stream).toBe("stdout");
    expect(outputs[2]!.event.chunk).toContain("render finished");
    // Chunks streamed incrementally over time rather than buffered until exit
    expect(outputTimestamps[2]! - outputTimestamps[0]!).toBeGreaterThanOrEqual(
      40,
    );
    loop.close("test-end");
  });

  it("dynamically adds and removes plugin tools and descriptions from LLM context when toggled", async () => {
    const projectDir = await createTempDir();
    let enableCalls = 0;
    let disableCalls = 0;

    const manager = new PluginManager({
      inMemory: true,
      plugins: [
        createMockStreamPlugin({
          defaultEnabled: false,
          onEnable: () => {
            enableCalls += 1;
          },
          onDisable: () => {
            disableCalls += 1;
          },
        }),
      ],
    });
    await manager.initialize();

    const observedPrompts: string[] = [];
    const observedToolSets: string[][] = [];

    const provider: ModelProvider = {
      name: "mock-provider",
      async generate(input): Promise<ModelResponse> {
        observedPrompts.push(input.systemPrompt);
        observedToolSets.push(input.tools.map((tool) => tool.name));
        return { text: "OK", done: true };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      pluginRuntime: manager.getPluginRuntimeAccess(),
      logger: false,
    });

    // Turn 1: plugin disabled -> plugin tools absent from catalog & workbench
    await loop.runTurn("Check tools while disabled.");
    expect(observedPrompts[0]).not.toContain("Plugin tools:");
    expect(observedPrompts[0]).not.toContain("mock_render");
    expect(observedPrompts[0]).not.toContain("mock_inspect");
    expect(observedToolSets[0]).toEqual(["search"]);
    expect(enableCalls).toBe(0);

    // Enable plugin live -> tools appear in Plugin tools catalog and can be loaded onto workbench
    await manager.setPluginEnabled("mock-local", true);
    expect(enableCalls).toBe(1);
    loop.workbench.load(["mock_render", "mock_inspect"]);
    await loop.runTurn("Check tools after enable.");
    expect(observedPrompts[1]).toContain(
      "Plugin tools: mock_render, mock_inspect",
    );
    expect(observedToolSets[1]).toContain("mock_render");
    expect(observedToolSets[1]).toContain("mock_inspect");

    // Disable a single tool within the plugin -> pruned from both catalog and active workbench
    await manager.setToolEnabled("mock-local", "mock_inspect", false);
    await loop.runTurn("Check tools after deselecting one tool.");
    expect(observedPrompts[2]).toContain("Plugin tools: mock_render");
    expect(observedPrompts[2]).not.toContain("mock_inspect");
    expect(observedToolSets[2]).toContain("mock_render");
    expect(observedToolSets[2]).not.toContain("mock_inspect");

    // Disable plugin live -> pruned from catalog and active workbench
    await manager.setPluginEnabled("mock-local", false);
    expect(disableCalls).toBe(1);
    await loop.runTurn("Check tools after disable.");
    expect(observedPrompts[3]).not.toContain("Plugin tools:");
    expect(observedPrompts[3]).not.toContain("mock_render");
    expect(observedToolSets[3]).toEqual(["search"]);

    loop.close("test-end");
  });

  it("enforces project write boundaries and plan approval gates generically via plugin tool annotations", async () => {
    const projectDir = await createTempDir();
    const outsideDir = await createTempDir();
    const manager = new PluginManager({
      inMemory: true,
      plugins: [createMockStreamPlugin()],
    });
    await manager.initialize();

    const blockedEvents: string[] = [];
    let step = 0;

    const provider: ModelProvider = {
      name: "mock-provider",
      async generate(): Promise<ModelResponse> {
        step += 1;
        if (step === 1) {
          // Read-only plugin tool is allowed before plan approval
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_inspect",
                name: "mock_inspect",
                args: { target: "clip.mp4" },
              },
            ],
          };
        }
        if (step === 2) {
          // Mutating plugin tool is blocked before plan approval
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_blocked_plan",
                name: "mock_render",
                args: { outputPath: "out.mp4" },
              },
            ],
          };
        }
        if (step === 3) {
          // Write path outside projectDir is blocked by project-write-boundary via writePathArgs
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_blocked_path",
                name: "mock_render",
                args: { outputPath: join(outsideDir, "escape.mp4") },
              },
            ],
          };
        }
        return { text: "Done.", done: true };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      pluginRuntime: manager.getPluginRuntimeAccess(),
      workbench: { initialTools: ["mock_inspect", "mock_render"] },
      requirePlanApproval: true,
      logger: false,
    });
    loop.onEvent((event) => {
      if (event.type === "guardrail:blocked") {
        blockedEvents.push(event.reason);
      }
    });

    const result = await loop.runTurn("Test plugin guardrails.");
    expect(result.ok).toBe(true);
    expect(blockedEvents).toHaveLength(2);
    expect(blockedEvents[0]).toContain("PLAN.md");
    expect(blockedEvents[1]).toContain("Write forbidden");
    loop.close("test-end");
  });

  it("propagates backend stream error events as failed ToolResults", async () => {
    const manager = new PluginManager({
      inMemory: true,
      plugins: [createMockStreamPlugin()],
    });
    await manager.initialize();
    const registry = createSelectedToolRegistry({ pluginManager: manager });

    const res = await registry.execute(
      { id: "tc_fail", name: "mock_render", args: { fail: true } },
      { sessionId: "ses_test" },
    );
    expect(res.ok).toBe(false);
    expect(res.error).toBe("Simulated backend render failure");
  });
});

describe("FFmpeg built-in plugin", () => {
  it("is enabled by default, exposes FFmpeg tools, and persists enable/disable state in config.json", async () => {
    const configDir = await createTempDir("talice-ober-plugin-cfg-");

    const manager = createDefaultPluginManager({ configDir, env: {} });
    await manager.initialize();

    const state = manager.getState(FFMPEG_PLUGIN_ID);
    expect(state).toBeDefined();
    expect(state!.enabled).toBe(true);
    expect(state!.plugin.defaultEnabled).toBe(true);
    expect(state!.plugin.description).toContain("FFmpeg");
    expect(state!.tools.map((t) => t.definition.name)).toEqual([
      "ffmpeg_render",
      "ffmpeg_compress_image",
      "probe_media",
    ]);

    // Disable and verify persistence across a fresh PluginManager instance
    await manager.setPluginEnabled(FFMPEG_PLUGIN_ID, false);
    const saved = JSON.parse(await readFile(manager.store!.configPath, "utf8"));
    expect(saved.plugins.ffmpeg).toEqual({ enabled: false });

    const reloaded = createDefaultPluginManager({ configDir, env: {} });
    await reloaded.initialize();
    expect(reloaded.isEnabled(FFMPEG_PLUGIN_ID)).toBe(false);
    expect(reloaded.getEnabledPluginDescriptors()).toEqual([]);

    const registry = createSelectedToolRegistry({ pluginManager: reloaded });
    expect(registry.has("ffmpeg_render")).toBe(false);
    expect(registry.has("ffmpeg_compress_image")).toBe(false);
    expect(registry.has("probe_media")).toBe(false);
    expect(registry.has("list_files")).toBe(true);
  });

  it("streams ffmpeg_render output and executes probe_media via the FFmpeg plugin backend", async () => {
    const projectDir = await createTempDir("talice-ober-ffmpeg-run-");
    const plugin = createFfmpegPlugin();
    const health = await plugin.backend.checkHealth!();
    if (!health.available) {
      // Skip only if ffmpeg is not installed in the test environment
      return;
    }

    const manager = new PluginManager({
      inMemory: true,
      plugins: [plugin],
    });
    await manager.initialize();
    const registry = createSelectedToolRegistry({ pluginManager: manager });

    const streamedChunks: string[] = [];
    const renderRes = await registry.execute(
      {
        id: "tc_ff_render",
        name: "ffmpeg_render",
        args: {
          args: [
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=blue:s=160x90:d=0.5",
            "-pix_fmt",
            "yuv420p",
            "sample.mp4",
          ],
        },
      },
      {
        sessionId: "ses_test",
        projectDir,
        onOutput: ({ chunk }) => streamedChunks.push(chunk),
      },
    );

    expect(renderRes.ok).toBe(true);
    expect(streamedChunks.join("")).toContain("Input #0");
    expect(streamedChunks.join("")).not.toContain("configuration:");

    const probeRes = await registry.execute(
      {
        id: "tc_ff_probe",
        name: "probe_media",
        args: { path: "sample.mp4" },
      },
      { sessionId: "ses_test", projectDir },
    );

    expect(probeRes.ok).toBe(true);
    const probeOutput = probeRes.output as {
      path: string;
      metadata: { streams?: Array<{ width?: number; height?: number }> };
    };
    expect(probeOutput.metadata.streams?.[0]?.width).toBe(160);
    expect(probeOutput.metadata.streams?.[0]?.height).toBe(90);
  });
});

describe("ffmpeg_render arguments", () => {
  const bars = ["red", "green", "blue", "yellow"].map((color) => ({
    lavfi: `color=c=${color}:s=80x90:d=1`,
  }));

  it("puts inputs before filter, maps, options and output", () => {
    expect(
      buildFfmpegArgs({
        outputOptions: ["-c:v", "libx264"],
        output: "out.mp4",
        map: ["[v]", "1:a"],
        filter: '"[0:v]scale=80:90[v]"',
        inputs: [
          { lavfi: "color=c=red:d=1" },
          { path: "tone.wav", options: ["-ss", "2"] },
        ],
      }),
    ).toEqual({
      ok: true,
      output: "out.mp4",
      args: [
        ...["-y", "-f", "lavfi", "-i", "color=c=red:d=1"],
        ...["-ss", "2", "-i", "tone.wav"],
        ...["-filter_complex", "[0:v]scale=80:90[v]"],
        ...["-map", "[v]", "-map", "1:a", "-c:v", "libx264", "out.mp4"],
      ],
    });
  });

  it("still accepts raw args and explains invalid calls", () => {
    expect(buildFfmpegArgs({ args: ["-i", "a.mp4", "b.mp4"] })).toEqual({
      ok: true,
      args: ["-i", "a.mp4", "b.mp4"],
    });
    const cases: Array<[Record<string, unknown>, string]> = [
      [{}, "inputs"],
      [{ inputs: [{ path: "a.mp4" }] }, "output"],
      [{ inputs: [{ path: "a.mp4" }], output: "-f" }, "output"],
      [{ inputs: [{}], output: "b.mp4" }, "path or lavfi"],
      [{ args: ["-i", "a"], output: "b.mp4" }, "not both"],
      [
        {
          inputs: [{ path: "a.mp4" }],
          outputOptions: ["-i", "b.wav"],
          output: "c.mp4",
        },
        "cannot contain -i",
      ],
    ];
    for (const [call, message] of cases) {
      const result = buildFfmpegArgs(call);
      expect(result.ok ? "" : result.error).toContain(message);
    }
  });

  it("renders bars with a tone, and hints at the order of raw args", async () => {
    const projectDir = await createTempDir("talice-ober-ffmpeg-bars-");
    const plugin = createFfmpegPlugin();
    if (!(await plugin.backend.checkHealth!()).available) return;
    const manager = new PluginManager({ inMemory: true, plugins: [plugin] });
    await manager.initialize();
    const registry = createSelectedToolRegistry({ pluginManager: manager });
    const render = (args: Record<string, unknown>) =>
      registry.execute(
        { id: "tc", name: "ffmpeg_render", args },
        { sessionId: "ses_test", projectDir },
      );

    const good = await render({
      inputs: [...bars, { lavfi: "sine=frequency=420:duration=1" }],
      filter: "[0:v][1:v][2:v][3:v]hstack=inputs=4",
      outputOptions: ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-shortest"],
      output: "renders/bars.mp4",
    });
    expect(good.error).toBeUndefined();
    const probe = await registry.execute(
      { id: "p", name: "probe_media", args: { path: "renders/bars.mp4" } },
      { sessionId: "ses_test", projectDir },
    );
    expect(JSON.stringify(probe.output)).toContain('"codec_type":"audio"');

    const wrongOrder = await render({
      args: [
        ...["-y", "-f", "lavfi", "-i", "color=c=red:s=80x90:d=1"],
        ...["-c:v", "libx264", "-i", "renders/bars.mp4", "out.mp4"],
      ],
    });
    expect(wrongOrder.ok).toBe(false);
    expect(wrongOrder.error).toContain("Unknown decoder");
    expect(wrongOrder.error).toContain("Use inputs, filter");

    const outside = await render({ inputs: bars, output: "../out.mp4" });
    expect(outside.error).toContain("outside project directory");
  });
});
