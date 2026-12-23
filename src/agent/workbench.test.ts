import { afterEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDefaultPluginManager,
  createSelectedToolRegistry,
  FFMPEG_PLUGIN_ID,
} from "../plugins/index.ts";
import { estimateToolsTokens } from "./context/estimate.ts";
import { digestEntry } from "./context/compactors/digest.ts";
import { trimMessages } from "./context/compactors/trim.ts";
import { Guardrails } from "./guardrails/index.ts";
import { AgentLoop } from "./loop.ts";
import { createMessage, SessionContext } from "./context/index.ts";
import { DISPOSE_TOOL_NAME, SEARCH_TOOL_NAME, ToolRegistry } from "./tools.ts";
import { createCoreToolRegistry } from "./tools/index.ts";
import type { AgentEvent, ModelProvider, ModelResponse } from "./types.ts";
import { normalizeToolNameList, ToolWorkbench } from "./workbench.ts";

const tempDirs: string[] = [];

async function createTempDir(
  prefix = "talice-ober-workbench-",
): Promise<string> {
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

describe("ToolWorkbench unit behavior", () => {
  it("exposes only search by default (no workbench tool) and cuts tool schema tokens by >90%", async () => {
    const manager = createDefaultPluginManager({ inMemory: true });
    await manager.initialize();
    const registry = createSelectedToolRegistry({ pluginManager: manager });
    const workbench = new ToolWorkbench({
      registry,
      getEnabledPlugins: () => manager.getEnabledPluginDescriptors(),
    });

    const eagerDescriptors = registry.toModelDescriptors();
    const initialDescriptors = workbench.toModelDescriptors();

    expect(eagerDescriptors.length).toBe(12);
    expect(initialDescriptors.map((d) => d.name)).toEqual([SEARCH_TOOL_NAME]);

    const eagerTokens = estimateToolsTokens(eagerDescriptors);
    const initialTokens = estimateToolsTokens(initialDescriptors);
    expect(initialTokens).toBeLessThan(Math.floor(eagerTokens * 0.1));

    const promptSection = workbench.formatSystemPromptSection();
    expect(promptSection).toBeDefined();
    expect(promptSection).toContain(
      "Core tools: list_files, read_file, write_file, run_command, ask_question, get_configured_models, generate_media, request_plan_approval, update_plan_tasks",
    );
    expect(promptSection).toContain(
      "Plugin tools: ffmpeg_render, ffmpeg_compress_image, probe_media",
    );
  });

  it("returns empty descriptors and omits prompt section when registry has no tools", () => {
    const workbench = new ToolWorkbench({ registry: new ToolRegistry() });
    expect(workbench.toModelDescriptors()).toEqual([]);
    expect(workbench.formatSystemPromptSection()).toBeUndefined();
  });

  it("reserves search and dispose tool names in ToolRegistry", () => {
    const registry = new ToolRegistry();
    for (const reserved of [SEARCH_TOOL_NAME, DISPOSE_TOOL_NAME]) {
      expect(() =>
        registry.register({
          name: reserved,
          description: "collision",
          category: "system",
          async execute() {
            return {};
          },
        }),
      ).toThrow(/reserved/);
    }
  });

  it("normalizes comma-separated strings, whitespace, backticks, and duplicates for small models", () => {
    expect(
      normalizeToolNameList(" `write_file`, read_file , 'write_file' "),
    ).toEqual(["write_file", "read_file"]);
    expect(
      normalizeToolNameList(["list_files, read_file", "  read_file  ", ""]),
    ).toEqual(["list_files", "read_file"]);
    expect(normalizeToolNameList(undefined)).toEqual([]);
  });

  it("formats concise TUI summaries for search and dispose calls", () => {
    const workbench = new ToolWorkbench({ registry: createCoreToolRegistry() });
    expect(
      workbench.searchTool.formatSummary?.({
        tools: ["write_file", "request_plan_approval"],
      }),
    ).toBe("Search tools: write_file, request_plan_approval");
    expect(
      workbench.disposeTool.formatSummary?.({
        tools: ["list_files"],
      }),
    ).toBe("Dispose tools: list_files");
  });

  it("compacts old search tool results and summarizes dropped search/dispose calls cleanly", () => {
    const hugeSearchMsg = createMessage(
      "tool",
      JSON.stringify({
        toolCallId: "tc_search_1",
        name: SEARCH_TOOL_NAME,
        ok: true,
        output: {
          loaded: [
            {
              name: "generate_media",
              source: "core",
              description: "Long description ".repeat(30),
              parameters: {
                type: "object",
                properties: {
                  prompt: { type: "string", description: "x".repeat(400) },
                },
              },
            },
          ],
          activeTools: ["generate_media"],
        },
      }),
      { toolCallId: "tc_search_1", toolName: SEARCH_TOOL_NAME },
    );

    const compacted = trimMessages([hugeSearchMsg], 360)[0]!;
    expect(compacted.content.length).toBeLessThan(hugeSearchMsg.content.length);
    const parsed = JSON.parse(compacted.content) as {
      compacted: boolean;
      summary: {
        loaded: string[];
        activeTools: string[];
      };
    };
    expect(parsed.compacted).toBe(true);
    expect(parsed.summary.loaded).toEqual(["generate_media"]);
    expect(parsed.summary.activeTools).toEqual(["generate_media"]);

    const disposeMsg = createMessage(
      "tool",
      JSON.stringify({
        toolCallId: "tc_dispose_1",
        name: DISPOSE_TOOL_NAME,
        ok: true,
        output: {
          disposed: ["list_files"],
          activeTools: ["generate_media"],
        },
      }),
      { toolCallId: "tc_dispose_1", toolName: DISPOSE_TOOL_NAME },
    );

    const session = new SessionContext();
    const [entry] = session.append([
      createMessage("assistant", "", {
        toolCalls: [
          {
            id: "tc_search_1",
            name: SEARCH_TOOL_NAME,
            args: { tools: ["generate_media"] },
          },
          {
            id: "tc_dispose_1",
            name: DISPOSE_TOOL_NAME,
            args: { tools: ["list_files"] },
          },
        ],
      }),
      hugeSearchMsg,
      disposeMsg,
    ]);
    expect(entry!.tags.has("noise")).toBe(true);
    expect(digestEntry(entry!)).toEqual([
      "- tool(search): loaded=[generate_media]",
      "- tool(dispose): disposed=[list_files]",
    ]);
  });
});

describe("AgentLoop workbench integration", () => {
  it("starts with only search, loads searched tools + dispose on next step, and unloads cleanly with dispose", async () => {
    const projectDir = await createTempDir();
    const manager = createDefaultPluginManager({ inMemory: true });
    await manager.initialize();

    const seenToolsPerStep: string[][] = [];
    const seenPromptsPerStep: string[] = [];
    const seenToolResults: Array<{
      name?: string;
      parsed: Record<string, unknown>;
    }> = [];
    const events: AgentEvent[] = [];
    let step = 0;

    const provider: ModelProvider = {
      name: "mock-local",
      async generate(input): Promise<ModelResponse> {
        step += 1;
        seenToolsPerStep.push(input.tools.map((t) => t.name));
        seenPromptsPerStep.push(input.systemPrompt);

        const lastStepTools = input.messages
          .slice(-2)
          .filter((m) => m.role === "tool");
        for (const msg of lastStepTools) {
          seenToolResults.push({
            name: msg.toolName,
            parsed: JSON.parse(msg.content) as Record<string, unknown>,
          });
        }

        // Step 1: search write_file + ffmpeg_render + probe_media (both core and plugin)
        if (step === 1) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_search_1",
                name: SEARCH_TOOL_NAME,
                args: {
                  tools: ["write_file", "ffmpeg_render", "probe_media"],
                },
              },
            ],
          };
        }

        // Step 2: write_file is now loaded alongside search & dispose -> execute it
        if (step === 2) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_write",
                name: "write_file",
                args: { path: "notes.txt", content: "Workbench works!" },
              },
            ],
          };
        }

        // Step 3: dispose write_file & ffmpeg_render (and try disposing search) + search read_file, probe_media, nonexistent_tool
        if (step === 3) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_dispose_1",
                name: DISPOSE_TOOL_NAME,
                args: {
                  tools: ["write_file", "ffmpeg_render", SEARCH_TOOL_NAME],
                },
              },
              {
                id: "tc_search_2",
                name: SEARCH_TOOL_NAME,
                args: {
                  tools: ["read_file", "probe_media", "nonexistent_tool"],
                },
              },
            ],
          };
        }

        // Step 4: read back notes.txt and dispose everything via '*'
        if (step === 4) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_read",
                name: "read_file",
                args: { path: "notes.txt" },
              },
              {
                id: "tc_clear",
                name: DISPOSE_TOOL_NAME,
                args: { tools: ["*"] },
              },
            ],
          };
        }

        // Step 5: back to only ['search'] (dispose disappears when nothing is loaded)
        return { text: "All done cleanly.", done: true };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      pluginRuntime: manager.getPluginRuntimeAccess(),
      logger: false,
    });
    loop.onEvent((event) => events.push(event));

    const res = await loop.runTurn("Write and verify notes.txt.");
    expect(res.ok).toBe(true);
    expect(res.steps).toBe(5);
    expect(await readFile(join(projectDir, "notes.txt"), "utf8")).toBe(
      "Workbench works!",
    );

    // Step 1: only search tool sent; prompt ends with separated Core/Plugin comma lists
    expect(seenToolsPerStep[0]).toEqual([SEARCH_TOOL_NAME]);
    expect(seenPromptsPerStep[0]).not.toContain("Enabled plugins:");
    expect(seenPromptsPerStep[0]!.trimEnd()).toMatch(
      /Core tools: .+\nPlugin tools: ffmpeg_render, ffmpeg_compress_image, probe_media$/,
    );

    // Step 2: searched tools + dispose are now loaded alongside search
    expect(seenToolsPerStep[1]).toEqual([
      SEARCH_TOOL_NAME,
      DISPOSE_TOOL_NAME,
      "write_file",
      "ffmpeg_render",
      "probe_media",
    ]);

    // Step 1 search result returned compact param summaries (no duplicate raw JSON schema) + deduplicated FFmpeg plugin instructions
    const searchOut = seenToolResults.find((r) => r.name === SEARCH_TOOL_NAME)
      ?.parsed.output as {
      loaded: Array<{
        name: string;
        source: string;
        requiredParams?: string[];
        optionalParams?: string[];
        parameters?: unknown;
      }>;
      plugins: Array<{ id: string; instructions?: string }>;
      activeTools: string[];
    };
    expect(searchOut.loaded.map((t) => `${t.name}:${t.source}`)).toEqual([
      "write_file:core",
      "ffmpeg_render:plugin:ffmpeg",
      "probe_media:plugin:ffmpeg",
    ]);
    expect(searchOut.loaded[0]?.parameters).toBeUndefined();
    expect(searchOut.loaded[0]?.requiredParams).toEqual(["path", "content"]);
    expect(searchOut.loaded[0]?.optionalParams).toEqual(["append"]);
    expect(searchOut.plugins).toHaveLength(1);
    expect(searchOut.plugins[0]?.id).toBe(FFMPEG_PLUGIN_ID);
    expect(searchOut.plugins[0]?.instructions).toContain("ffmpeg_render");
    expect(searchOut.plugins[0]?.instructions).toContain("lavfi");

    // Step 4: after dispose + search, write_file & ffmpeg_render are gone; probe_media & read_file remain
    expect(seenToolsPerStep[3]).toEqual([
      SEARCH_TOOL_NAME,
      DISPOSE_TOOL_NAME,
      "probe_media",
      "read_file",
    ]);

    const step3DisposeOut = seenToolResults.find(
      (r) =>
        r.name === DISPOSE_TOOL_NAME &&
        Array.isArray(
          (r.parsed.output as Record<string, unknown>)?.cannotDispose,
        ),
    )?.parsed.output as {
      disposed: string[];
      cannotDispose: string[];
    };
    expect(step3DisposeOut.disposed).toEqual(["write_file", "ffmpeg_render"]);
    expect(step3DisposeOut.cannotDispose).toEqual([SEARCH_TOOL_NAME]);

    const step3SearchOut = seenToolResults.find(
      (r) =>
        r.name === SEARCH_TOOL_NAME &&
        Array.isArray((r.parsed.output as Record<string, unknown>)?.notFound),
    )?.parsed.output as {
      loaded: Array<{ name: string }>;
      alreadyLoaded: string[];
      notFound: string[];
    };
    expect(step3SearchOut.loaded.map((t) => t.name)).toEqual(["read_file"]);
    expect(step3SearchOut.alreadyLoaded).toEqual(["probe_media"]);
    expect(step3SearchOut.notFound).toEqual(["nonexistent_tool"]);

    // Step 5: after dispose('*'), only search remains
    expect(seenToolsPerStep[4]).toEqual([SEARCH_TOOL_NAME]);

    // AgentLoop emits workbench:changed events and resolves search/dispose via getTool()
    expect(events.some((e) => e.type === "workbench:changed")).toBe(true);
    expect(loop.getTool(SEARCH_TOOL_NAME)?.name).toBe(SEARCH_TOOL_NAME);
    expect(loop.getTool(DISPOSE_TOOL_NAME)?.name).toBe(DISPOSE_TOOL_NAME);
    expect(loop.getTool("workbench")).toBeUndefined();

    loop.close("test-end");
  });

  it("rejects calls to unloaded tools with coaching guidance until loaded via search", async () => {
    const projectDir = await createTempDir();
    let step = 0;
    let unloadedErrorMessage = "";

    const provider: ModelProvider = {
      name: "mock-local",
      async generate(input): Promise<ModelResponse> {
        step += 1;
        if (step === 1) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_premature",
                name: "write_file",
                args: { path: "early.txt", content: "too soon" },
              },
            ],
          };
        }
        if (step === 2) {
          unloadedErrorMessage = input.messages.at(-1)?.content ?? "";
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_load",
                name: SEARCH_TOOL_NAME,
                args: { tools: "write_file" },
              },
            ],
          };
        }
        if (step === 3) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_write_ok",
                name: "write_file",
                args: { path: "ready.txt", content: "loaded first" },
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
      logger: false,
    });

    const res = await loop.runTurn("Write a file.");
    expect(res.ok).toBe(true);
    expect(existsSync(join(projectDir, "early.txt"))).toBe(false);
    expect(await readFile(join(projectDir, "ready.txt"), "utf8")).toBe(
      "loaded first",
    );
    const parsedError = JSON.parse(unloadedErrorMessage) as {
      ok: boolean;
      error: string;
    };
    expect(parsedError.ok).toBe(false);
    expect(parsedError.error).toContain('Tool "write_file" is not loaded');
    expect(parsedError.error).toContain(SEARCH_TOOL_NAME);
  });

  it("returns helpful errors when search or dispose is called without tool names", async () => {
    const projectDir = await createTempDir();
    let step = 0;
    let searchErr = "";
    let disposeErr = "";

    const provider: ModelProvider = {
      name: "mock-local",
      async generate(input): Promise<ModelResponse> {
        step += 1;
        if (step === 1) {
          return {
            text: "",
            done: false,
            toolCalls: [
              { id: "tc_empty_s", name: SEARCH_TOOL_NAME, args: {} },
              { id: "tc_empty_d", name: DISPOSE_TOOL_NAME, args: {} },
            ],
          };
        }
        const toolMsgs = input.messages.filter((m) => m.role === "tool");
        searchErr = toolMsgs[0]?.content ?? "";
        disposeErr = toolMsgs[1]?.content ?? "";
        return { text: "Recovered.", done: true };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      logger: false,
    });

    const res = await loop.runTurn("Empty tool calls test.");
    expect(res.ok).toBe(true);
    expect((JSON.parse(searchErr) as { ok: boolean; error: string }).ok).toBe(
      false,
    );
    expect(
      (JSON.parse(searchErr) as { ok: boolean; error: string }).error,
    ).toContain('Provide at least one tool name in "tools"');
    expect((JSON.parse(disposeErr) as { ok: boolean; error: string }).ok).toBe(
      false,
    );
    expect(
      (JSON.parse(disposeErr) as { ok: boolean; error: string }).error,
    ).toContain('Provide at least one loaded tool name in "tools"');
  });

  it("allows search and dispose before PLAN.md approval and avoids false duplicate-read notes", async () => {
    const projectDir = await createTempDir();
    let step = 0;
    let secondSearchContent = "";

    const provider: ModelProvider = {
      name: "mock-local",
      async generate(input): Promise<ModelResponse> {
        step += 1;
        if (step === 1) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_s1",
                name: SEARCH_TOOL_NAME,
                args: { tools: ["list_files"] },
              },
            ],
          };
        }
        if (step === 2) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_d1",
                name: DISPOSE_TOOL_NAME,
                args: { tools: ["list_files"] },
              },
            ],
          };
        }
        if (step === 3) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_s2",
                name: SEARCH_TOOL_NAME,
                args: { tools: ["list_files"] },
              },
            ],
          };
        }
        secondSearchContent = input.messages.at(-1)?.content ?? "";
        return { text: "Checked.", done: true };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      requirePlanApproval: true,
      logger: false,
    });

    const res = await loop.runTurn("Inspect workspace.");
    expect(res.ok).toBe(true);
    expect(secondSearchContent).toContain('"list_files"');
    expect(secondSearchContent).not.toContain("Duplicate read-only call");
    expect(loop.workbench.getLoadedTools()).toEqual(["list_files"]);
  });

  it("persists loaded tools across turns by default, and clears them when resetOnTurn is true", async () => {
    const projectDir = await createTempDir();
    const seenTools: string[][] = [];
    let call = 0;

    const provider: ModelProvider = {
      name: "mock-local",
      async generate(input): Promise<ModelResponse> {
        call += 1;
        seenTools.push(input.tools.map((t) => t.name));
        if (call === 1) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_load",
                name: SEARCH_TOOL_NAME,
                args: { tools: ["list_files"] },
              },
            ],
          };
        }
        return { text: "OK", done: true };
      },
    };

    const persistentLoop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      logger: false,
    });
    await persistentLoop.runTurn("Turn 1");
    await persistentLoop.runTurn("continue");
    expect(seenTools[2]).toEqual([
      SEARCH_TOOL_NAME,
      DISPOSE_TOOL_NAME,
      "list_files",
    ]);

    const resettingSeen: string[][] = [];
    let resetCall = 0;
    const resetLoop = new AgentLoop({
      provider: {
        name: "mock-local",
        async generate(input): Promise<ModelResponse> {
          resetCall += 1;
          resettingSeen.push(input.tools.map((t) => t.name));
          if (resetCall === 1) {
            return {
              text: "",
              done: false,
              toolCalls: [
                {
                  id: "tc_load_r",
                  name: SEARCH_TOOL_NAME,
                  args: { tools: ["list_files"] },
                },
              ],
            };
          }
          return { text: "OK", done: true };
        },
      },
      projectDir,
      tools: createCoreToolRegistry(),
      workbench: { resetOnTurn: true },
      logger: false,
    });
    await resetLoop.runTurn("Turn 1");
    await resetLoop.runTurn("Turn 2");
    expect(resettingSeen[2]).toEqual([SEARCH_TOOL_NAME]);
  });

  it("respects guardrail allowedTools and blockedTools in catalog and search", async () => {
    const projectDir = await createTempDir();
    let seenPrompt = "";
    let searchResult = "";
    let step = 0;

    const provider: ModelProvider = {
      name: "mock-local",
      async generate(input): Promise<ModelResponse> {
        step += 1;
        seenPrompt = input.systemPrompt;
        if (step === 1) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_search_restricted",
                name: SEARCH_TOOL_NAME,
                args: { tools: ["list_files", "run_command"] },
              },
            ],
          };
        }
        searchResult = input.messages.at(-1)?.content ?? "";
        return { text: "OK", done: true };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      guardrails: new Guardrails({
        allowedTools: ["list_files", "read_file"],
        blockedTools: ["read_file"],
      }),
      logger: false,
    });

    const res = await loop.runTurn("Check allowed tools.");
    expect(res.ok).toBe(true);
    expect(seenPrompt).toContain("Core tools: list_files");
    expect(seenPrompt).not.toContain("Core tools: list_files, read_file");
    expect(seenPrompt).not.toContain("run_command");
    expect(searchResult).toContain('"notFound":["run_command"]');
    expect(loop.workbench.getLoadedTools()).toEqual(["list_files"]);
  });

  it("recovers from an empty stop response when a local server drops an undeclared tool call, hinting the unloaded tool without polluting memory", async () => {
    const projectDir = await createTempDir();
    let call = 0;
    let recoveryHintMessage = "";

    const provider: ModelProvider = {
      name: "mock-ping",
      async generate(input): Promise<ModelResponse> {
        call += 1;
        // Attempt 1 (Step 1): model thinks about ask_question (unloaded), server drops tool call -> empty stop
        if (call === 1) {
          return {
            text: "",
            thinking:
              "Let me use ask_question once to confirm the video duration.",
            done: true,
            doneReason: "stop",
            usage: { inputTokens: 1_200, outputTokens: 280 },
          };
        }
        // Retry 1 (still Step 1): receives transient recovery hint naming ask_question -> calls search(["ask_question"])
        if (call === 2) {
          recoveryHintMessage = input.messages.at(-1)?.content ?? "";
          return {
            text: "",
            done: false,
            doneReason: "tool_calls",
            toolCalls: [
              {
                id: "tc_search_ask",
                name: SEARCH_TOOL_NAME,
                args: { tools: ["ask_question"] },
              },
            ],
          };
        }
        // Step 2: ask_question is now loaded -> complete cleanly
        expect(input.tools.map((t) => t.name)).toEqual([
          SEARCH_TOOL_NAME,
          DISPOSE_TOOL_NAME,
          "ask_question",
        ]);
        // Transient recovery hint must NOT remain in conversation history on Step 2
        expect(
          input.messages.some((m) =>
            m.content.includes("previous response contained no text"),
          ),
        ).toBe(false);
        return { text: "Recovered and loaded ask_question.", done: true };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      logger: false,
    });

    const res = await loop.runTurn("Create a tomato test tone video.");
    expect(res.ok).toBe(true);
    expect(res.steps).toBe(2);
    expect(res.finalText).toBe("Recovered and loaded ask_question.");
    expect(recoveryHintMessage).toContain("Currently callable tools: search.");
    expect(recoveryHintMessage).toContain("ask_question");
    expect(recoveryHintMessage).toContain('{"tools":["ask_question"]}');
    expect(
      loop.session
        .getMessages()
        .some((m) => m.content.includes("previous response contained no text")),
    ).toBe(false);
  });

  it("throws after exhausting maxEmptyResponseRetries when the provider keeps returning empty stop responses", async () => {
    const projectDir = await createTempDir();
    let calls = 0;

    const provider: ModelProvider = {
      name: "mock-ping",
      async generate(): Promise<ModelResponse> {
        calls += 1;
        return {
          text: "",
          thinking: "still dropping tool call",
          done: true,
          doneReason: "stop",
          usage: { inputTokens: 1_000, outputTokens: 120 },
        };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      maxEmptyResponseRetries: 2,
      logger: false,
    });

    await expect(loop.runTurn("Create a video.")).rejects.toThrow(
      /empty response with no tool calls at step 1/,
    );
    // Initial attempt + 2 retries = 3 total provider calls
    expect(calls).toBe(3);
  });

  it("nudges dispose on get_configured_models, ask_question, and approved request_plan_approval (and omits nudges when rejected or workbench is disabled)", async () => {
    const projectDir = await createTempDir();
    const observedResults: Array<{
      name: string;
      output: Record<string, unknown>;
    }> = [];
    let step = 0;

    const approvalResponses = [
      { answer: "Make it 10s instead", selectedIndex: undefined },
      { answer: "approve", selectedIndex: 0 },
    ];
    let approvalCall = 0;
    let askCall = 0;

    const provider: ModelProvider = {
      name: "mock-local",
      async generate(input): Promise<ModelResponse> {
        step += 1;
        // A reminder of the plan can follow the tool result.
        const lastTool = input.messages
          .slice(-2)
          .findLast((m) => m.role === "tool");
        if (lastTool?.role === "tool") {
          const parsed = JSON.parse(lastTool.content) as {
            name: string;
            output?: Record<string, unknown>;
          };
          if (parsed.output) {
            observedResults.push({ name: parsed.name, output: parsed.output });
          }
        }

        if (step === 1) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_models",
                name: "get_configured_models",
                args: {},
              },
            ],
          };
        }
        if (step === 2) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_ask",
                name: "ask_question",
                args: {
                  question: "Preferred style?",
                  type: "select",
                  options: ["FFmpeg"],
                },
              },
            ],
          };
        }
        if (step === 3) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_plan",
                name: "write_file",
                args: {
                  path: "PLAN.md",
                  content: "# PLAN: Demo\n\n- [ ] Render video\n",
                },
              },
            ],
          };
        }
        if (step === 4) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_approve_revise",
                name: "request_plan_approval",
                args: { summary: "v1" },
              },
            ],
          };
        }
        if (step === 5) {
          // Dispose get_configured_models before final approval so approval nudge omits it
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_dispose_models",
                name: DISPOSE_TOOL_NAME,
                args: { tools: ["get_configured_models"] },
              },
            ],
          };
        }
        if (step === 6) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_approve_ok",
                name: "request_plan_approval",
                args: { summary: "v2" },
              },
            ],
          };
        }
        return { text: "Approved and nudged.", done: true };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      workbench: {
        initialTools: [
          "get_configured_models",
          "ask_question",
          "write_file",
          "request_plan_approval",
        ],
      },
      askQuestion: async (req) => {
        if (req.id.startsWith("q_plan_")) {
          const next = approvalResponses[approvalCall++]!;
          return {
            questionId: req.id,
            type: req.type,
            answer: next.answer,
            ...(next.selectedIndex !== undefined
              ? {
                  selectedIndex: next.selectedIndex,
                  selectedOption: req.options?.[next.selectedIndex],
                }
              : {}),
          };
        }
        askCall += 1;
        return {
          questionId: req.id,
          type: req.type,
          answer: "FFmpeg",
          selectedIndex: 0,
          selectedOption: req.options?.[0],
        };
      },
      logger: false,
    });

    const res = await loop.runTurn("Create a demo video.");
    expect(res.ok).toBe(true);
    expect(askCall).toBe(1);

    const modelsOut = observedResults.find(
      (r) => r.name === "get_configured_models",
    )?.output;
    expect(String(modelsOut?.note ?? "")).toContain(
      '{"tools": ["get_configured_models"]}',
    );

    const askOut = observedResults.find(
      (r) => r.name === "ask_question",
    )?.output;
    expect(String(askOut?.note ?? "")).toContain('{"tools": ["ask_question"]}');

    const approvalResults = observedResults
      .filter((r) => r.name === "request_plan_approval")
      .map((r) => r.output);
    expect(approvalResults).toHaveLength(2);
    // Changes requested -> NO dispose nudge
    expect(approvalResults[0]?.status).toBe("changes_requested");
    expect(String(approvalResults[0]?.message ?? "")).not.toContain("dispose");
    // Approved -> nudges only the still-loaded planning tools (ask_question & request_plan_approval, not already-disposed get_configured_models)
    expect(approvalResults[1]?.status).toBe("approved");
    expect(String(approvalResults[1]?.message ?? "")).toContain(
      '{"tools": ["ask_question","request_plan_approval"]}',
    );

    // When workbench is disabled, tools do not emit dispose nudges
    let disabledModelsOut = "";
    let dStep = 0;
    const disabledLoop = new AgentLoop({
      provider: {
        name: "mock-local",
        async generate(input): Promise<ModelResponse> {
          dStep += 1;
          if (dStep === 1) {
            return {
              text: "",
              done: false,
              toolCalls: [
                { id: "tc_m", name: "get_configured_models", args: {} },
              ],
            };
          }
          disabledModelsOut = input.messages.at(-1)?.content ?? "";
          return { text: "OK", done: true };
        },
      },
      projectDir,
      tools: createCoreToolRegistry(),
      workbench: false,
      logger: false,
    });
    await disabledLoop.runTurn("Check models.");
    expect(disabledModelsOut).not.toContain("dispose");
  });
});
