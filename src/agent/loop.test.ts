import { afterEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoop } from "./loop.ts";
import { createDefaultToolRegistry, defaultTools } from "./tools/index.ts";
import type {
  AgentEvent,
  AgentMessage,
  ModelProvider,
  ModelResponse,
} from "./types.ts";

const tempDirs: string[] = [];

async function createTempDir(prefix = "talice-gaffer-test-"): Promise<string> {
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

describe("default tool registry", () => {
  it("registers all default tools with model descriptors", () => {
    const registry = createDefaultToolRegistry();
    const names = registry.list().map((tool) => tool.name);

    expect(names).toEqual(defaultTools.map((tool) => tool.name));
    expect(names).toContain("list_files");
    expect(names).toContain("read_file");
    expect(names).toContain("write_file");
    expect(names).toContain("run_command");
    expect(names).toContain("probe_media");
    expect(names).toContain("ffmpeg_render");

    const descriptors = registry.toModelDescriptors();
    expect(descriptors).toHaveLength(defaultTools.length);
  });

  it("writes, lists, and reads files inside projectDir using filesystem tools", async () => {
    const registry = createDefaultToolRegistry();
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
    const registry = createDefaultToolRegistry();
    const projectDir = await createTempDir("talice-gaffer-proj-");
    const outsideDir = await createTempDir("talice-gaffer-outside-");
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
    const registry = createDefaultToolRegistry();
    const res = await registry.execute(
      {
        id: "tc_4",
        name: "run_command",
        args: { command: "echo hello-gaffer" },
      },
      { sessionId: "ses_test" },
    );

    expect(res.ok).toBe(true);
    const output = res.output as { exitCode: number; stdout: string };
    expect(output.exitCode).toBe(0);
    expect(output.stdout.trim()).toBe("hello-gaffer");
  });

  it("streams stdout and stderr incrementally while run_command is executing", async () => {
    const registry = createDefaultToolRegistry();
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
            text: "",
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
      tools: createDefaultToolRegistry(),
    });

    const result = await loop.runTurn("Create and verify a storyboard file.");

    expect(result.ok).toBe(true);
    expect(result.steps).toBe(3);
    expect(result.finalText).toBe("Storyboard written and verified.");
    expect(seenToolNames).toContain("write_file");
    expect(seenToolNames).toContain("read_file");

    // Step 2 should see: user -> assistant(toolCalls) -> tool(write_file)
    const step2Messages = seenMessagesPerStep[1] ?? [];
    expect(step2Messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "tool",
    ]);
    expect(step2Messages[1]?.toolCalls?.[0]?.name).toBe("write_file");
    expect(step2Messages[2]?.toolName).toBe("write_file");

    // Step 3 should include the read_file tool result
    const step3Messages = seenMessagesPerStep[2] ?? [];
    expect(step3Messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
      "tool",
    ]);
    expect(step3Messages[4]?.content).toContain("# Storyboard");
  });

  it("blocks writes outside projectDir via AgentLoop guardrail", async () => {
    const projectDir = await createTempDir("talice-gaffer-loop-proj-");
    const outsideDir = await createTempDir("talice-gaffer-loop-outside-");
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
      tools: createDefaultToolRegistry(),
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
    const projectDir = await createTempDir("talice-gaffer-stream-proj-");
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
      tools: createDefaultToolRegistry(),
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
});
