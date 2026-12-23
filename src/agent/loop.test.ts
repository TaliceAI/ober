import { afterEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoop } from "./loop.ts";
import { SessionContext } from "./context/index.ts";
import { extractThinkingPreview, ModelInvoker } from "./loop/model-invoker.ts";
import { coreTools, createCoreToolRegistry } from "./tools/index.ts";
import type {
  AgentEvent,
  AgentMessage,
  ModelProvider,
  ModelResponse,
} from "./types.ts";

const tempDirs: string[] = [];

async function createTempDir(prefix = "talice-ober-test-"): Promise<string> {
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

describe("core tool registry", () => {
  it("registers all core harness tools with model descriptors (no hardcoded plugin tools)", () => {
    const registry = createCoreToolRegistry();
    const names = registry.list().map((tool) => tool.name);

    expect(names).toEqual(coreTools.map((tool) => tool.name));
    expect(names).toContain("list_files");
    expect(names).toContain("read_file");
    expect(names).toContain("write_file");
    expect(names).toContain("run_command");
    expect(names).toContain("ask_question");
    expect(names).toContain("get_configured_models");
    expect(names).toContain("generate_media");
    expect(names).toContain("request_plan_approval");
    expect(names).toContain("update_plan_tasks");
    // FFmpeg tools belong to the FFmpeg plugin, not core tools
    expect(names).not.toContain("probe_media");
    expect(names).not.toContain("ffmpeg_render");
    expect(names).not.toContain("ffmpeg_compress_image");

    const descriptors = registry.toModelDescriptors();
    expect(descriptors).toHaveLength(coreTools.length);
  });

  it("writes, lists, and reads files inside projectDir using filesystem tools", async () => {
    const registry = createCoreToolRegistry();
    const projectDir = await createTempDir();
    const ctx = { sessionId: "ses_test", projectDir };

    const writeRes = await registry.execute(
      {
        id: "tc_1",
        name: "write_file",
        args: {
          path: "scenes/script.txt",
          content: "Scene 1: Sunrise over mountains.",
        },
      },
      ctx,
    );
    expect(writeRes.ok).toBe(true);

    const dotDotNameRes = await registry.execute(
      {
        id: "tc_1b",
        name: "write_file",
        args: {
          path: "..notes.txt",
          content: "Leading double-dot filename inside project.",
        },
      },
      ctx,
    );
    expect(dotDotNameRes.ok).toBe(true);

    const listRes = await registry.execute(
      {
        id: "tc_2",
        name: "list_files",
        args: { path: ".", recursive: true },
      },
      ctx,
    );
    expect(listRes.ok).toBe(true);
    const listOutput = listRes.output as {
      entries: Array<{ path: string; type: string }>;
    };
    expect(
      listOutput.entries.some((entry) => entry.path.endsWith("script.txt")),
    ).toBe(true);

    const readRes = await registry.execute(
      {
        id: "tc_3",
        name: "read_file",
        args: { path: "scenes/script.txt" },
      },
      ctx,
    );
    expect(readRes.ok).toBe(true);
    const readOutput = readRes.output as { content: string };
    expect(readOutput.content).toBe("Scene 1: Sunrise over mountains.");
  });

  it("forbids writing files outside projectDir (traversal, absolute, prefix collision, symlinks)", async () => {
    const registry = createCoreToolRegistry();
    const projectDir = await createTempDir("talice-ober-proj-");
    const outsideDir = await createTempDir("talice-ober-outside-");
    const siblingPrefixDir = `${projectDir}-sibling`;
    tempDirs.push(siblingPrefixDir);
    const ctx = { sessionId: "ses_test", projectDir };

    // 1. Relative traversal outside projectDir
    const traversalRes = await registry.execute(
      {
        id: "tc_traversal",
        name: "write_file",
        args: { path: "../escaped.txt", content: "nope" },
      },
      ctx,
    );
    expect(traversalRes.ok).toBe(false);
    expect(traversalRes.error).toContain("Write forbidden");

    // 2. Absolute path outside projectDir
    const outsideFile = join(outsideDir, "absolute-escape.txt");
    const absRes = await registry.execute(
      {
        id: "tc_abs",
        name: "write_file",
        args: { path: outsideFile, content: "nope" },
      },
      ctx,
    );
    expect(absRes.ok).toBe(false);
    expect(absRes.error).toContain("Write forbidden");
    expect(existsSync(outsideFile)).toBe(false);

    // 3. Sibling path with matching prefix
    const siblingFile = join(siblingPrefixDir, "prefix-escape.txt");
    const siblingRes = await registry.execute(
      {
        id: "tc_sibling",
        name: "write_file",
        args: { path: siblingFile, content: "nope" },
      },
      ctx,
    );
    expect(siblingRes.ok).toBe(false);
    expect(siblingRes.error).toContain("Write forbidden");
    expect(existsSync(siblingFile)).toBe(false);

    // 4. Symlink to outside directory
    await symlink(outsideDir, join(projectDir, "outside-link"));
    const symlinkDirRes = await registry.execute(
      {
        id: "tc_symlink_dir",
        name: "write_file",
        args: { path: "outside-link/via-symlink.txt", content: "nope" },
      },
      ctx,
    );
    expect(symlinkDirRes.ok).toBe(false);
    expect(symlinkDirRes.error).toContain("Write forbidden");
    expect(existsSync(join(outsideDir, "via-symlink.txt"))).toBe(false);

    // 5. Dangling symlink pointing to non-existent file outside projectDir
    const danglingTarget = join(outsideDir, "dangling-escape.txt");
    await symlink(danglingTarget, join(projectDir, "dangling-link"));
    const danglingRes = await registry.execute(
      {
        id: "tc_dangling",
        name: "write_file",
        args: { path: "dangling-link", content: "nope" },
      },
      ctx,
    );
    expect(danglingRes.ok).toBe(false);
    expect(danglingRes.error).toContain("Write forbidden");
    expect(existsSync(danglingTarget)).toBe(false);
  });

  it("executes shell commands with run_command", async () => {
    const registry = createCoreToolRegistry();
    const res = await registry.execute(
      {
        id: "tc_4",
        name: "run_command",
        args: { command: "echo hello-ober" },
      },
      { sessionId: "ses_test" },
    );

    expect(res.ok).toBe(true);
    const output = res.output as { exitCode: number; stdout: string };
    expect(output.exitCode).toBe(0);
    expect(output.stdout.trim()).toBe("hello-ober");
  });

  it("streams stdout and stderr incrementally while run_command is executing", async () => {
    const registry = createCoreToolRegistry();
    const streamed: Array<{
      stream: "stdout" | "stderr";
      chunk: string;
      time: number;
    }> = [];

    const res = await registry.execute(
      {
        id: "tc_stream",
        name: "run_command",
        args: {
          command:
            "echo tick-1; echo err-1 >&2; sleep 0.12; echo tick-2; echo err-2 >&2",
        },
      },
      {
        sessionId: "ses_test",
        onOutput: ({ stream, chunk }) => {
          streamed.push({ stream, chunk, time: performance.now() });
        },
      },
    );

    expect(res.ok).toBe(true);
    const stdoutText = streamed
      .filter((item) => item.stream === "stdout")
      .map((item) => item.chunk)
      .join("");
    const stderrText = streamed
      .filter((item) => item.stream === "stderr")
      .map((item) => item.chunk)
      .join("");

    expect(stdoutText).toContain("tick-1");
    expect(stdoutText).toContain("tick-2");
    expect(stderrText).toContain("err-1");
    expect(stderrText).toContain("err-2");

    // Verify first output arrived noticeably before the second tick (streaming, not buffered until exit)
    const firstTick = streamed.find((item) => item.chunk.includes("tick-1"));
    const secondTick = streamed.find((item) => item.chunk.includes("tick-2"));
    expect(firstTick).toBeDefined();
    expect(secondTick).toBeDefined();
    expect(secondTick!.time - firstTick!.time).toBeGreaterThanOrEqual(50);
  });
});

describe("AgentLoop multi-step tool execution", () => {
  it("loops across tool calls and passes assistant toolCalls + tool outputs to the next step", async () => {
    const projectDir = await createTempDir();
    const seenMessagesPerStep: AgentMessage[][] = [];
    let seenToolNames: string[] = [];
    let callCount = 0;

    const provider: ModelProvider = {
      name: "mock-provider",
      async generate(input): Promise<ModelResponse> {
        callCount += 1;
        seenMessagesPerStep.push(input.messages);
        seenToolNames = input.tools.map((tool) => tool.name);

        if (callCount === 1) {
          return {
            text: "",
            thinking: "I will create storyboard.md first.",
            done: false,
            toolCalls: [
              {
                id: "call_write",
                name: "write_file",
                args: {
                  path: "storyboard.md",
                  content: "# Storyboard\nShot 1",
                },
              },
            ],
          };
        }

        if (callCount === 2) {
          return {
            text: "Now verifying storyboard.md.",
            done: false,
            toolCalls: [
              {
                id: "call_read",
                name: "read_file",
                args: { path: "storyboard.md" },
              },
            ],
          };
        }

        return {
          text: "Storyboard written and verified.",
          done: true,
        };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      workbench: { initialTools: ["write_file", "read_file"] },
    });

    const result = await loop.runTurn("Create and verify a storyboard file.");

    expect(result.ok).toBe(true);
    expect(result.steps).toBe(3);
    expect(result.finalText).toBe("Storyboard written and verified.");
    expect(seenToolNames).toContain("write_file");
    expect(seenToolNames).toContain("read_file");

    // Step 2 sees: user -> assistant(write_file) -> tool(write_file)
    const step2Messages = seenMessagesPerStep[1] ?? [];
    expect(step2Messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "tool",
    ]);
    expect(step2Messages[1]?.toolCalls?.[0]?.name).toBe("write_file");
    expect(step2Messages[2]?.toolName).toBe("write_file");

    // Step 3 preserves step 1's grounded tool call + result alongside step 2's tool exchange
    // (no 1-step tool amnesia, and raw `thinking` is never injected as an assistant message)
    const step3Messages = seenMessagesPerStep[2] ?? [];
    expect(step3Messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
      "tool",
    ]);
    expect(step3Messages[1]?.content).toBe("");
    expect(step3Messages[1]?.toolCalls?.[0]?.name).toBe("write_file");
    expect(step3Messages[2]?.toolName).toBe("write_file");
    expect(step3Messages[3]?.toolCalls?.[0]?.name).toBe("read_file");
    expect(step3Messages[4]?.toolName).toBe("read_file");
    expect(step3Messages[4]?.content).toContain("# Storyboard");

    // The session keeps full grounded assistant(toolCalls) + tool exchanges
    const stored = loop.session.getMessages();
    expect(stored.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
      "tool",
      "assistant",
    ]);
    expect(stored[0]?.content).toBe("Create and verify a storyboard file.");
    expect(stored[1]?.toolCalls?.[0]?.name).toBe("write_file");
    expect(stored[3]?.content).toBe("Now verifying storyboard.md.");
    expect(stored[5]?.content).toBe("Storyboard written and verified.");
  });

  it("blocks writes outside projectDir via AgentLoop guardrail", async () => {
    const projectDir = await createTempDir("talice-ober-loop-proj-");
    const outsideDir = await createTempDir("talice-ober-loop-outside-");
    const outsideTarget = join(outsideDir, "blocked.txt");
    const events: AgentEvent[] = [];
    let callCount = 0;

    const provider: ModelProvider = {
      name: "mock-provider",
      async generate(input): Promise<ModelResponse> {
        callCount += 1;
        expect(input.systemPrompt).toContain(projectDir);

        if (callCount === 1) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "call_escape",
                name: "write_file",
                args: { path: outsideTarget, content: "should not be written" },
              },
            ],
          };
        }

        return {
          text: "Understood, writing outside the project directory is forbidden.",
          done: true,
        };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      workbench: { initialTools: ["write_file"] },
    });
    loop.onEvent((event) => events.push(event));

    const result = await loop.runTurn("Write a file outside the project.");

    expect(result.ok).toBe(true);
    expect(result.steps).toBe(2);
    expect(existsSync(outsideTarget)).toBe(false);
    expect(
      events.some(
        (e) =>
          e.type === "guardrail:blocked" &&
          e.stage === "tool" &&
          e.reason.includes("Write forbidden"),
      ),
    ).toBe(true);
  });

  it("emits tool:output events between tool:start and tool:end during local command execution", async () => {
    const projectDir = await createTempDir("talice-ober-stream-proj-");
    const events: AgentEvent[] = [];
    let callCount = 0;

    const provider: ModelProvider = {
      name: "mock-provider",
      async generate(): Promise<ModelResponse> {
        callCount += 1;
        if (callCount === 1) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "call_cmd",
                name: "run_command",
                args: {
                  command: "echo building-frame-1; echo progress-err >&2",
                },
              },
            ],
          };
        }
        return { text: "Render complete.", done: true };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      workbench: { initialTools: ["run_command"] },
      logger: false,
    });
    loop.onEvent((event) => events.push(event));

    const result = await loop.runTurn("Run a local command.");
    expect(result.ok).toBe(true);

    const startIdx = events.findIndex(
      (e) => e.type === "tool:start" && e.call.id === "call_cmd",
    );
    const endIdx = events.findIndex(
      (e) => e.type === "tool:end" && e.result.toolCallId === "call_cmd",
    );
    const outputEvents = events
      .map((event, idx) => ({ event, idx }))
      .filter(
        (
          entry,
        ): entry is {
          event: Extract<AgentEvent, { type: "tool:output" }>;
          idx: number;
        } =>
          entry.event.type === "tool:output" &&
          entry.event.toolCallId === "call_cmd",
      );

    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(endIdx).toBeGreaterThan(startIdx);
    expect(outputEvents.length).toBeGreaterThan(0);
    for (const { idx } of outputEvents) {
      expect(idx).toBeGreaterThan(startIdx);
      expect(idx).toBeLessThan(endIdx);
    }

    const combinedStdout = outputEvents
      .filter(({ event }) => event.stream === "stdout")
      .map(({ event }) => event.chunk)
      .join("");
    const combinedStderr = outputEvents
      .filter(({ event }) => event.stream === "stderr")
      .map(({ event }) => event.chunk)
      .join("");

    expect(combinedStdout).toContain("building-frame-1");
    expect(combinedStderr).toContain("progress-err");
  });

  it("throws an error instead of silently completing when the model hits token/context limit", async () => {
    const projectDir = await createTempDir("talice-ober-trunc-proj-");
    const events: AgentEvent[] = [];
    let callCount = 0;

    const provider: ModelProvider = {
      name: "mock-provider",
      async generate(): Promise<ModelResponse> {
        callCount += 1;
        if (callCount === 1) {
          return {
            text: "Checking environment first.",
            done: false,
            toolCalls: [
              {
                id: "call_ls",
                name: "list_files",
                args: { path: "." },
              },
            ],
          };
        }
        return {
          text: "",
          thinking: "ran out of context while thinking",
          done: true,
          doneReason: "length",
          usage: { inputTokens: 3416, outputTokens: 680, estimatedCostUsd: 0 },
        };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      logger: false,
    });
    loop.onEvent((event) => events.push(event));

    await expect(loop.runTurn("Create a video.")).rejects.toThrow(
      /truncated at step 2.*doneReason=length.*inputTokens=3416.*outputTokens=680/,
    );
    expect(events.some((e) => e.type === "turn:complete")).toBe(false);
    expect(events.some((e) => e.type === "error")).toBe(true);
  });

  it("throws an error when the model stream ends prematurely with done=false and no tool calls", async () => {
    const projectDir = await createTempDir("talice-ober-incomp-proj-");
    const events: AgentEvent[] = [];

    const provider: ModelProvider = {
      name: "mock-provider",
      async generate(): Promise<ModelResponse> {
        return {
          text: "",
          done: false,
          doneReason: "incomplete",
        };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      logger: false,
    });
    loop.onEvent((event) => events.push(event));

    await expect(loop.runTurn("Create a video.")).rejects.toThrow(
      /ended prematurely at step 1.*doneReason=incomplete/,
    );
    expect(events.some((e) => e.type === "turn:complete")).toBe(false);
    expect(events.some((e) => e.type === "error")).toBe(true);
  });

  it("caps oversized tool outputs in requests and keeps the full result in the session", async () => {
    const projectDir = await createTempDir("talice-ober-cap-proj-");
    const seenToolMessages: string[] = [];
    let callCount = 0;

    const provider: ModelProvider = {
      name: "mock-provider",
      async generate(input): Promise<ModelResponse> {
        callCount += 1;
        if (callCount === 1) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "call_big",
                name: "run_command",
                args: {
                  command:
                    "python3 -c \"print('HEADER-' + 'A' * 5000 + '-FOOTER')\"",
                },
              },
            ],
          };
        }
        for (const msg of input.messages) {
          if (msg.role === "tool") seenToolMessages.push(msg.content);
        }
        return { text: "Done.", done: true };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      workbench: { initialTools: ["run_command"] },
      logger: false,
      maxToolResultChars: 1000,
    });

    const result = await loop.runTurn("Run big command.");
    expect(result.ok).toBe(true);
    expect(seenToolMessages).toHaveLength(1);
    const parsed = JSON.parse(seenToolMessages[0]!) as {
      truncated: boolean;
      outputPreview: string;
    };
    expect(parsed.truncated).toBe(true);
    expect(parsed.outputPreview).toContain("HEADER-");
    expect(parsed.outputPreview).toContain("-FOOTER");
    expect(parsed.outputPreview).toContain("[truncated");
    const storedToolMsg = loop.session
      .getMessages()
      .find((m) => m.role === "tool");
    expect(storedToolMsg).toBeDefined();
    expect(storedToolMsg!.content).toContain("A".repeat(5000));
  });

  it("retains ask_question answers across later steps and annotates duplicate read-only calls", async () => {
    const projectDir = await createTempDir("talice-ober-retain-q-");
    let step = 0;
    let step3Messages: AgentMessage[] = [];
    let duplicateToolContent = "";

    const provider: ModelProvider = {
      name: "mock-provider",
      async generate(input): Promise<ModelResponse> {
        step += 1;
        if (step === 1) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_ask",
                name: "ask_question",
                args: {
                  question: "How should we deliver dialogue?",
                  type: "select",
                  options: ["HeyGen TTS", "Local voiceover"],
                },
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
                id: "tc_ls_1",
                name: "list_files",
                args: { path: "." },
              },
            ],
          };
        }
        if (step === 3) {
          step3Messages = input.messages;
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_ls_2",
                name: "list_files",
                args: { path: "." },
              },
            ],
          };
        }
        const lastTool = [...input.messages]
          .reverse()
          .find((m) => m.role === "tool");
        duplicateToolContent = lastTool?.content ?? "";
        return { text: "All remembered.", done: true };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      workbench: { initialTools: ["ask_question", "list_files"] },
      logger: false,
      requirePlanApproval: false,
      askQuestion: async (req) => ({
        questionId: req.id,
        type: req.type,
        answer: "HeyGen TTS",
        selectedIndex: 0,
      }),
    });

    const res = await loop.runTurn("Create a dad joke video.");
    expect(res.ok).toBe(true);
    // Step 3 MUST still see the user's ask_question answer from Step 1
    expect(
      step3Messages.some(
        (m) => m.role === "tool" && m.content.includes("HeyGen TTS"),
      ),
    ).toBe(true);
    // Duplicate identical read_only call in Step 3 receives a coaching _note
    expect(duplicateToolContent).toContain("Duplicate read-only call");
  });

  it("proactively compacts context before exceeding provider contextWindow across multi-step tool loops", async () => {
    const projectDir = await createTempDir("talice-ober-compact-proj-");
    const events: AgentEvent[] = [];
    const observedRequestTokens: number[] = [];
    let callCount = 0;

    const provider: ModelProvider = {
      name: "small-window-provider",
      // Small local-model window; with workbench loading only run_command,
      // compaction triggers cleanly as large batch outputs accumulate.
      contextWindow: 3_584,
      maxOutputTokens: 512,
      async generate(input): Promise<ModelResponse> {
        callCount += 1;
        const approxChars =
          input.systemPrompt.length +
          JSON.stringify(input.tools).length +
          JSON.stringify(input.messages).length;
        observedRequestTokens.push(Math.ceil(approxChars / 3));

        // Verify valid message ordering on every call
        expect(input.messages[0]?.role).toBe("user");
        for (let i = 0; i < input.messages.length; i += 1) {
          if (input.messages[i]!.role === "tool") {
            expect(i).toBeGreaterThan(0);
          }
        }

        if (callCount <= 5) {
          return {
            text: `Inspecting batch ${callCount}.`,
            done: false,
            toolCalls: [
              {
                id: `call_cmd_${callCount}`,
                name: "run_command",
                args: {
                  command: `python3 -c "print('BATCH-${callCount}-' + 'X' * 1500)"`,
                },
              },
            ],
          };
        }

        return {
          text: "All 5 batches inspected within context budget.",
          done: true,
          doneReason: "stop",
        };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      workbench: { initialTools: ["run_command"] },
      logger: false,
      maxToolResultChars: 2_000,
    });
    loop.onEvent((event) => events.push(event));

    const result = await loop.runTurn("Inspect 5 large batches and summarize.");
    expect(result.ok).toBe(true);
    expect(result.finalText).toContain("All 5 batches inspected");

    const compactionEvents = events.filter(
      (e): e is Extract<AgentEvent, { type: "context:compacted" }> =>
        e.type === "context:compacted",
    );
    expect(compactionEvents.length).toBeGreaterThan(0);
    for (const ev of compactionEvents) {
      expect(ev.afterTokens).toBeLessThanOrEqual(ev.maxInputTokens);
      expect(ev.afterTokens).toBeLessThan(ev.beforeTokens);
    }
  });

  it("compacts and retries automatically when a step truncates with doneReason=length", async () => {
    const projectDir = await createTempDir("talice-ober-retry-len-proj-");
    const events: AgentEvent[] = [];
    let callCount = 0;
    let sawCompactedRetry = false;

    const provider: ModelProvider = {
      name: "retry-provider",
      contextWindow: 16_384,
      async generate(input): Promise<ModelResponse> {
        callCount += 1;
        if (callCount === 1) {
          return {
            text: "Step 1 work.",
            done: false,
            toolCalls: [
              {
                id: "call_1",
                name: "run_command",
                args: { command: "python3 -c \"print('D' * 4000)\"" },
              },
            ],
            usage: { inputTokens: 800, outputTokens: 100 },
          };
        }
        if (callCount === 2) {
          return {
            text: "Step 2 work.",
            done: false,
            toolCalls: [
              {
                id: "call_2",
                name: "run_command",
                args: { command: "python3 -c \"print('E' * 4000)\"" },
              },
            ],
            usage: { inputTokens: 3000, outputTokens: 100 },
          };
        }
        if (callCount === 3) {
          // Simulate step 3 hitting doneReason="length" with empty output
          return {
            text: "",
            thinking: "ran out of room...",
            done: true,
            doneReason: "length",
            usage: { inputTokens: 8000, outputTokens: 8384 },
          };
        }

        // Retry after reactive compaction should have fewer/smaller messages
        sawCompactedRetry = input.messages.some((m) =>
          m.content.toLowerCase().includes("compacted"),
        );
        return {
          text: "Recovered after context compaction!",
          done: true,
          doneReason: "stop",
          usage: { inputTokens: 2000, outputTokens: 60 },
        };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      workbench: { initialTools: ["run_command"] },
      logger: false,
    });
    loop.onEvent((event) => events.push(event));

    const result = await loop.runTurn("Run work and recover if truncated.");
    expect(result.ok).toBe(true);
    expect(result.steps).toBe(3);
    expect(result.finalText).toBe("Recovered after context compaction!");
    expect(sawCompactedRetry).toBe(true);
    expect(
      events.some(
        (e) => e.type === "context:compacted" && e.reason === "overflow_retry",
      ),
    ).toBe(true);
  });

  it("compacts and retries when the provider throws a context-overflow error", async () => {
    const projectDir = await createTempDir("talice-ober-overflow-err-proj-");
    const events: AgentEvent[] = [];
    let callCount = 0;

    const provider: ModelProvider = {
      name: "overflow-err-provider",
      contextWindow: 16_384,
      async generate(): Promise<ModelResponse> {
        callCount += 1;
        if (callCount === 1) {
          return {
            text: "Running command.",
            done: false,
            toolCalls: [
              {
                id: "call_big_out",
                name: "run_command",
                args: { command: "python3 -c \"print('F' * 5000)\"" },
              },
            ],
          };
        }
        if (callCount === 2) {
          throw new Error(
            "Ollama /api/chat failed (400): context window exceeded",
          );
        }
        return {
          text: "Completed after overflow retry.",
          done: true,
          doneReason: "stop",
        };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      workbench: { initialTools: ["run_command"] },
      logger: false,
    });
    loop.onEvent((event) => events.push(event));

    const result = await loop.runTurn("Recover from overflow error.");
    expect(result.ok).toBe(true);
    expect(result.finalText).toBe("Completed after overflow retry.");
    expect(
      events.some(
        (e) => e.type === "context:compacted" && e.reason === "overflow_retry",
      ),
    ).toBe(true);
  });

  it("keeps stored history when it shortens a request for server memory pressure", async () => {
    const projectDir = await createTempDir("talice-ober-mem-pressure-proj-");
    const events: AgentEvent[] = [];
    const sentChars: number[] = [];
    const provider: ModelProvider = {
      name: "low-memory-provider",
      contextWindow: 262_144,
      async generate(input): Promise<ModelResponse> {
        sentChars.push(
          input.messages.reduce((sum, m) => sum + m.content.length, 0),
        );
        if (sentChars.length === 1) {
          throw new Error(
            "oMLX prefill memory guard rejected this prompt; reduce context length (prefill_memory_exceeded)",
          );
        }
        return { text: "ok", done: true, doneReason: "stop" };
      },
    };

    const loop = new AgentLoop({ provider, projectDir, logger: false });
    loop.onEvent((event) => events.push(event));
    for (let i = 0; i < 10; i += 1) {
      loop.session.addMessage(
        i % 2 === 0 ? "user" : "assistant",
        `${i} ${"x".repeat(3_000)}`,
      );
    }
    const before = loop.session.getMessages();

    expect((await loop.runTurn("Continue the video.")).ok).toBe(true);
    expect(sentChars[1]!).toBeLessThan(sentChars[0]!);
    expect(
      events.some(
        (e) => e.type === "context:compacted" && e.reason === "memory_pressure",
      ),
    ).toBe(true);
    expect(loop.session.getMessages().slice(0, before.length)).toEqual(before);

    // The next turn sends the full history again.
    await loop.runTurn("And now the audio.");
    expect(sentChars[2]!).toBeGreaterThan(sentChars[0]!);
  });

  it("does not send the full history again on every step after a memory error", async () => {
    const projectDir = await createTempDir("talice-ober-mem-loop-proj-");
    await writeFile(join(projectDir, "PLAN.md"), "# PLAN\n\n- [ ] Render\n");
    const maxChars = 40_000;
    let failures = 0;
    let steps = 0;
    const requests: string[] = [];
    const provider: ModelProvider = {
      name: "low-memory-provider",
      contextWindow: 262_144,
      async generate(input): Promise<ModelResponse> {
        const chars = input.messages.reduce((n, m) => n + m.content.length, 0);
        if (chars > maxChars) {
          failures += 1;
          throw new Error("[METAL] failed: Insufficient Memory");
        }
        requests.push(input.messages.map((m) => m.content).join("\n"));
        steps += 1;
        return steps > 25
          ? { text: "done", done: true, doneReason: "stop" }
          : {
              toolCalls: [
                { id: `c${steps}`, name: "bulky", args: { n: steps } },
              ],
            };
      },
    };
    const tools = createCoreToolRegistry();
    tools.register({
      name: "bulky",
      description: "Returns a lot of text",
      category: "system",
      execute: async () => "x".repeat(3_000),
    });
    const loop = new AgentLoop({
      provider,
      projectDir,
      tools,
      logger: false,
      workbench: false,
    });

    expect((await loop.runTurn("continue")).ok).toBe(true);
    expect(failures).toBeGreaterThan(0);
    // 14 of these steps are over the limit in full.
    expect(failures).toBeLessThanOrEqual(3);
    for (const content of requests) {
      expect(content).toContain("1. [ ] Render  <- next");
    }
  });

  it("derives contextWindow and reserveOutputTokens solely from provider", async () => {
    const projectDir = await createTempDir("talice-ober-sot-proj-");
    const provider: ModelProvider = {
      name: "custom-provider",
      contextWindow: 12_000,
      maxOutputTokens: 2_000,
      async generate(): Promise<ModelResponse> {
        return { text: "ok", done: true };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      logger: false,
      contextPolicy: { compactionTriggerRatio: 0.7 },
    });

    const budget = loop.session.getBudget();
    expect(budget.contextWindow).toBe(12_000);
    expect(budget.reserveOutputTokens).toBe(2_000);
  });
});

describe("AgentLoop context usage", () => {
  it("reports an estimate before a request and the provider's count after it", async () => {
    const projectDir = await createTempDir("talice-ober-usage-");
    const loop = new AgentLoop({
      provider: {
        name: "usage-provider",
        contextWindow: 32_768,
        async generate(): Promise<ModelResponse> {
          return { text: "Done.", done: true, usage: { inputTokens: 4_321 } };
        },
      },
      projectDir,
      tools: createCoreToolRegistry(),
      logger: false,
    });
    const usage: Array<Extract<AgentEvent, { type: "context:usage" }>> = [];
    loop.onEvent((event) => {
      if (event.type === "context:usage") usage.push(event);
    });

    await loop.reportContextUsage();
    expect(usage).toHaveLength(1);
    expect(usage[0]!.tokens).toBeGreaterThan(0);

    await loop.runTurn("Hello");
    expect(usage).toHaveLength(3);
    expect(usage[1]!.tokens).toBeGreaterThan(usage[0]!.tokens);
    expect(usage[2]).toEqual({
      type: "context:usage",
      tokens: 4_321,
      contextWindow: 32_768,
    });
  });
});

describe("AgentLoop message identity", () => {
  it("stores the exact messages it emits (ids match between events and session)", async () => {
    const projectDir = await createTempDir();
    let callCount = 0;
    const provider: ModelProvider = {
      name: "mock-provider",
      async generate(): Promise<ModelResponse> {
        callCount += 1;
        if (callCount === 1) {
          return {
            text: "Listing files.",
            done: false,
            toolCalls: [{ id: "call_list", name: "list_files", args: {} }],
          };
        }
        return { text: "Done.", done: true };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      workbench: { initialTools: ["list_files"] },
      logger: false,
    });
    const emittedIds: string[] = [];
    loop.onEvent((e) => {
      if (e.type === "message") emittedIds.push(e.message.id);
    });

    await loop.runTurn("What files are here?");

    const storedIds = loop.session.getMessages().map((m) => m.id);
    expect(storedIds).toEqual(emittedIds);
  });
});

describe("Streaming whitespace suppression and ephemeral activity events", () => {
  it("extracts the latest non-empty thinking line and clips long lines cleanly from the left", () => {
    expect(extractThinkingPreview("")).toBe("");
    expect(extractThinkingPreview("\n\n   \n")).toBe("");
    expect(
      extractThinkingPreview(
        "\nFirst line of thoughts.\n\nLet me inspect   the workspace.\n\n",
      ),
    ).toBe("Let me inspect the workspace.");

    const longLine =
      "The user asked for a cyberpunk netrunner room image so I should first inspect configured models and existing workspace files.";
    const clipped = extractThinkingPreview(longLine, 60);
    expect(clipped.startsWith("…")).toBe(true);
    expect(clipped.length).toBeLessThanOrEqual(60);
    expect(clipped.endsWith("existing workspace files.")).toBe(true);
  });

  it("suppresses leading/whitespace-only deltas, trims stored messages, and emits ephemeral activity events", async () => {
    const projectDir = await createTempDir("talice-ober-activity-");
    let callCount = 0;

    const provider: ModelProvider = {
      name: "omlx:Qwen3.5-9B-MLX-4bit",
      async generate(input): Promise<ModelResponse> {
        callCount += 1;

        // Step 1: emits thinking, "\n\n" separator, and an unloaded tool call
        if (callCount === 1) {
          input.onThinking?.("\n\n");
          input.onThinking?.("I should inspect the workspace files first.");
          input.onToken?.("\n\n");
          input.onToolCallDelta?.({ index: 0, name: "list_files" });
          return {
            text: "\n\n",
            thinking: "\n\nI should inspect the workspace files first.",
            done: false,
            doneReason: "tool_calls",
            toolCalls: [{ id: "call_1", name: "list_files", args: {} }],
          };
        }

        // Step 2: emits thinking, "\n\n", then calls `search` to load list_files
        if (callCount === 2) {
          input.onThinking?.("Loading list_files first.");
          input.onToken?.("\n\n");
          input.onToolCallDelta?.({ index: 0, name: "search" });
          return {
            text: "\n\n",
            thinking: "Loading list_files first.",
            done: false,
            doneReason: "tool_calls",
            toolCalls: [
              { id: "call_2", name: "search", args: { tools: ["list_files"] } },
            ],
          };
        }

        // Step 3: whitespace-only thinking, prose wrapped in "\n\n", plus list_files call
        if (callCount === 3) {
          input.onThinking?.("\n\n\n");
          input.onToken?.("\n\n");
          input.onToken?.("Checking the workspace now.");
          input.onToken?.("\n\n");
          input.onToolCallDelta?.({ index: 0, name: "list_files" });
          return {
            text: "\n\nChecking the workspace now.\n\n",
            thinking: "\n\n\n",
            done: false,
            doneReason: "tool_calls",
            toolCalls: [{ id: "call_3", name: "list_files", args: {} }],
          };
        }

        // Step 4: final answer starting with "\n\n"
        input.onToken?.("\n\nWorkspace is empty.");
        return {
          text: "\n\nWorkspace is empty.",
          done: true,
          doneReason: "stop",
        };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      logger: false,
    });

    const events: AgentEvent[] = [];
    loop.onEvent((event) => events.push(event));

    const result = await loop.runTurn("hello");

    expect(result.ok).toBe(true);
    expect(result.finalText).toBe("Workspace is empty.");

    // Leading/whitespace-only "\n\n" chunks never produce empty message:delta events
    const deltas = events.filter((e) => e.type === "message:delta");
    expect(deltas.map((d) => d.accumulated)).toEqual([
      "Checking the workspace now.",
      "Checking the workspace now.\n\n",
      "Workspace is empty.",
    ]);

    // Activity events cover thinking, tool preparation, and unloaded tool loading
    const activities = events.filter((e) => e.type === "activity");
    expect(activities).toEqual([
      {
        type: "activity",
        step: 1,
        kind: "thinking",
        label: "Thinking",
        detail: "I should inspect the workspace files first.",
      },
      {
        type: "activity",
        step: 1,
        kind: "preparing_tool",
        label: "Preparing list_files",
      },
      {
        type: "activity",
        step: 1,
        kind: "loading_tool",
        label: "Loading tool list_files",
        detail: "Requesting schema via search",
      },
      {
        type: "activity",
        step: 2,
        kind: "thinking",
        label: "Thinking",
        detail: "Loading list_files first.",
      },
      {
        type: "activity",
        step: 2,
        kind: "preparing_tool",
        label: "Preparing search",
      },
      {
        type: "activity",
        step: 3,
        kind: "preparing_tool",
        label: "Preparing list_files",
      },
    ]);

    // Stored assistant messages are trimmed (no "\n\n" pollution in the session)
    const assistantMessages = loop.session
      .getMessages()
      .filter((m) => m.role === "assistant");
    expect(assistantMessages.map((m) => m.content)).toEqual([
      "",
      "",
      "Checking the workspace now.",
      "Workspace is empty.",
    ]);
  });

  it("emits a retrying activity event during transient empty-stop recovery", async () => {
    const projectDir = await createTempDir("talice-ober-retry-activity-");
    let calls = 0;
    const provider: ModelProvider = {
      name: "mock-provider",
      async generate(): Promise<ModelResponse> {
        calls += 1;
        if (calls === 1) {
          return { text: "\n\n", done: true, doneReason: "stop" };
        }
        return { text: "Recovered cleanly.", done: true, doneReason: "stop" };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      logger: false,
    });
    const activities: Array<Extract<AgentEvent, { type: "activity" }>> = [];
    loop.onEvent((e) => {
      if (e.type === "activity") activities.push(e);
    });

    const result = await loop.runTurn("hi");
    expect(result.ok).toBe(true);
    expect(result.finalText).toBe("Recovered cleanly.");
    expect(activities).toEqual([
      {
        type: "activity",
        step: 1,
        kind: "retrying",
        label: "Retrying step",
        detail: "Empty model response (attempt 1/2)",
      },
    ]);
  });
});

describe("AgentLoop with local models", () => {
  it("keeps the start of the prompt unchanged through planning and approval", async () => {
    const projectDir = await createTempDir("talice-ober-prefix-");
    const plan = "# PLAN: Demo\n\n- [ ] Write notes\n";
    const calls = [
      { name: "write_file", args: { path: "PLAN.md", content: plan } },
      { name: "request_plan_approval", args: {} },
      { name: "write_file", args: { path: "notes.txt", content: "hi" } },
      {
        name: "update_plan_tasks",
        args: { updates: [{ index: 1, completed: true }] },
      },
    ];
    const requests: Array<{
      systemPrompt: string;
      tools: string[];
      messages: AgentMessage[];
    }> = [];
    const provider: ModelProvider = {
      name: "local-model",
      local: true,
      async generate(input): Promise<ModelResponse> {
        const call = calls[requests.length];
        requests.push({
          systemPrompt: input.systemPrompt,
          tools: input.tools.map((tool) => tool.name),
          messages: [...input.messages],
        });
        return call
          ? { toolCalls: [{ id: `c${requests.length}`, ...call }] }
          : { text: "Done.", done: true, doneReason: "stop" };
      },
    };
    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      logger: false,
      askQuestion: async (request) => ({
        questionId: request.id,
        type: request.type,
        answer: "approve",
        selectedIndex: 0,
        selectedOption: request.options?.[0],
      }),
    });

    expect((await loop.runTurn("Write notes")).ok).toBe(true);
    expect(loop.planStatus).toBe("approved");
    expect(existsSync(join(projectDir, "notes.txt"))).toBe(true);
    expect(requests).toHaveLength(5);

    const [first] = requests;
    expect(first!.tools).toEqual(coreTools.map((tool) => tool.name));
    expect(first!.systemPrompt).not.toContain("Workbench:");
    requests.slice(1).forEach((request, i) => {
      const previous = requests[i]!;
      expect(request.systemPrompt).toBe(previous.systemPrompt);
      expect(request.tools).toEqual(previous.tools);
      expect(request.messages.slice(0, previous.messages.length)).toEqual(
        previous.messages,
      );
    });
    expect(requests[1]!.messages.at(-1)!.content).toContain(
      "awaiting user approval",
    );
    expect(requests[2]!.messages.at(-1)!.content).toContain(
      "PLAN.md is approved",
    );
  });

  it("loads tools on demand again after switching to a cloud model", async () => {
    const projectDir = await createTempDir("talice-ober-switch-");
    const seen: Array<{ systemPrompt: string; tools: string[] }> = [];
    const providerOf = (local: boolean): ModelProvider => ({
      name: local ? "local" : "cloud",
      local,
      async generate(input): Promise<ModelResponse> {
        seen.push({
          systemPrompt: input.systemPrompt,
          tools: input.tools.map((tool) => tool.name),
        });
        return { text: "ok", done: true, doneReason: "stop" };
      },
    });
    const loop = new AgentLoop({
      provider: providerOf(true),
      projectDir,
      tools: createCoreToolRegistry(),
      logger: false,
    });
    await loop.runTurn("hi");
    loop.setProvider(providerOf(false));
    await loop.runTurn("hi");

    expect(seen[0]!.tools).toHaveLength(coreTools.length);
    expect(seen[1]!.tools).toEqual(["search"]);
    expect(seen[1]!.systemPrompt).toContain("Workbench:");
  });
});

describe("ModelInvoker silence", () => {
  it("says when the model is reading the prompt or writing a tool call", async () => {
    const activities: Array<Extract<AgentEvent, { type: "activity" }>> = [];
    const invoker = new ModelInvoker({
      provider: () => ({
        name: "slow",
        async generate(input): Promise<ModelResponse> {
          await Bun.sleep(60);
          input.onThinking?.("Now write the file.");
          await Bun.sleep(60);
          return { text: "ok", done: true, doneReason: "stop" };
        },
      }),
      session: new SessionContext(),
      emit: (event) => {
        if (event.type === "activity") activities.push(event);
      },
      maxCompactionRetries: 0,
      quietMs: 20,
    });

    await invoker.invoke({ step: 1, systemPrompt: "x".repeat(400), tools: [] });
    expect(activities.map(({ kind }) => kind)).toEqual([
      "reading_context",
      "thinking",
      "writing",
    ]);
    expect(activities[0]!.detail).toMatch(/^~[\d.]+k? tokens$/);

    await Bun.sleep(40);
    expect(activities).toHaveLength(3);
  });
});
