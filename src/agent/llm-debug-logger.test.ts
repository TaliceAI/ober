import { afterEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { LlmDebugLogger, type LlmDebugLogEntry } from "./llm-debug-logger.ts";
import { AgentLoop } from "./loop.ts";
import { createCoreToolRegistry } from "./tools/index.ts";
import type { ModelProvider, ModelResponse } from "./types.ts";

const tempDirs: string[] = [];

async function createTempDir(
  prefix = "talice-gaffer-llm-debug-",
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

function parseJsonl(raw: string): LlmDebugLogEntry[] {
  return raw
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LlmDebugLogEntry);
}

describe("LlmDebugLogger", () => {
  it("logs only LLM calls with full context, tool schemas, messages, and user prompt", async () => {
    const projectDir = await createTempDir();
    let callCount = 0;

    const provider: ModelProvider = {
      name: "mock-local",
      contextWindow: 16_384,
      maxOutputTokens: 2_048,
      async generate(): Promise<ModelResponse> {
        callCount += 1;
        if (callCount === 1) {
          return {
            text: "",
            thinking: "Loading write_file onto workbench first.",
            done: false,
            doneReason: "tool_calls",
            usage: { inputTokens: 900, outputTokens: 30 },
            toolCalls: [
              {
                id: "tc_wb",
                name: "search",
                args: { tools: ["write_file"] },
              },
            ],
          };
        }
        if (callCount === 2) {
          return {
            text: "",
            thinking: "Writing draft script.",
            done: false,
            doneReason: "tool_calls",
            usage: { inputTokens: 1_250, outputTokens: 80 },
            toolCalls: [
              {
                id: "tc_write",
                name: "write_file",
                args: { path: "script.txt", content: "Hello context debug" },
              },
            ],
          };
        }
        return {
          text: "Script written.",
          done: true,
          doneReason: "stop",
          usage: { inputTokens: 1_400, outputTokens: 12 },
        };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      logger: false,
      llmDebugLogger: true,
    });

    expect(loop.llmDebugLogger).toBeDefined();
    const debugPath = loop.llmDebugLogger!.filePath;
    expect(basename(debugPath)).toMatch(
      /^ses_[a-zA-Z0-9_-]+\.llm-debug\.jsonl$/,
    );
    expect(existsSync(debugPath)).toBe(false);

    // Blocked empty prompt makes no LLM call and should NOT appear in LLM debug log
    const blocked = await loop.runTurn("   ");
    expect(blocked.ok).toBe(false);

    // Real 2-step turn (1 tool call + 1 final answer = 2 LLM calls)
    const prompt = "Write a short script file.";
    const res = await loop.runTurn(prompt);
    expect(res.ok).toBe(true);
    expect(existsSync(debugPath)).toBe(false);

    loop.close("tui-exit");
    loop.close("process-exit");

    expect(existsSync(debugPath)).toBe(true);
    const entries = parseJsonl(await readFile(debugPath, "utf8"));
    expect(entries).toHaveLength(3);

    // Entry 1: first LLM call receives only the search tool and separated catalog in systemPrompt
    const first = entries[0]!;
    expect(first.callIndex).toBe(1);
    expect(first.turn).toBe(1);
    expect(first.step).toBe(1);
    expect(first.compactionRetry).toBe(0);
    expect(first.provider).toBe("mock-local");
    expect(first.userPrompt).toBe(prompt);
    expect(first.context.systemPrompt).toContain(projectDir);
    expect(first.context.systemPrompt).toContain("Core tools:");
    expect(first.context.tools.map((t) => t.name)).toEqual(["search"]);
    expect(first.context.messages).toHaveLength(1);
    expect(first.context.messages[0]?.role).toBe("user");
    expect(first.context.messages[0]?.content).toBe(prompt);
    expect(first.context.budget.contextWindow).toBe(16_384);
    expect(first.response?.thinking).toBe(
      "Loading write_file onto workbench first.",
    );
    expect(first.response?.toolCalls).toHaveLength(1);
    expect(first.response?.usage?.inputTokens).toBe(900);

    // Entry 2: second LLM call has write_file (and dispose) loaded alongside search
    const second = entries[1]!;
    expect(second.callIndex).toBe(2);
    expect(second.step).toBe(2);
    expect(second.context.tools.map((t) => t.name)).toEqual([
      "search",
      "dispose",
      "write_file",
    ]);
    expect(second.response?.usage?.inputTokens).toBe(1_250);

    // Entry 3: third LLM call sees full grounded history (user + workbench exchange + write_file exchange)
    const third = entries[2]!;
    expect(third.callIndex).toBe(3);
    expect(third.turn).toBe(1);
    expect(third.step).toBe(3);
    expect(third.userPrompt).toBe(prompt);
    expect(third.context.messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
      "tool",
    ]);
    expect(third.context.messages[4]?.toolName).toBe("write_file");
    expect(third.context.messages[4]?.content).toContain("script.txt");
    expect(third.response?.text).toBe("Script written.");
    expect(third.response?.usage?.inputTokens).toBe(1_400);
  });

  it("captures context compaction metrics and overflow retry calls", async () => {
    const projectDir = await createTempDir();
    let calls = 0;

    const provider: ModelProvider = {
      name: "small-window-local",
      contextWindow: 6_144,
      maxOutputTokens: 700,
      async generate(): Promise<ModelResponse> {
        calls += 1;
        if (calls === 1) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_1",
                name: "run_command",
                args: { command: "python3 -c \"print('A' * 2500)\"" },
              },
            ],
          };
        }
        if (calls === 2) {
          throw new Error("maximum context length exceeded (4096 tokens)");
        }
        return {
          text: "Recovered after compaction.",
          done: true,
          doneReason: "stop",
          usage: { inputTokens: 1_900, outputTokens: 10 },
        };
      },
    };

    const debugLogger = new LlmDebugLogger({
      sessionId: "ses_compact_test",
      projectDir,
      immediate: true,
    });

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      workbench: { initialTools: ["run_command"] },
      logger: false,
      llmDebugLogger: debugLogger,
      maxToolResultChars: 2_600,
    });

    const result = await loop.runTurn("Inspect large command output.");
    expect(result.ok).toBe(true);

    // immediate: true flushes before close()
    expect(existsSync(debugLogger.filePath)).toBe(true);
    const entries = parseJsonl(await readFile(debugLogger.filePath, "utf8"));
    expect(entries).toHaveLength(3);

    // Call 2 recorded the exact full context that triggered overflow
    const failedCall = entries[1]!;
    expect(failedCall.step).toBe(2);
    expect(failedCall.compactionRetry).toBe(0);
    expect(failedCall.error?.isContextOverflow).toBe(true);
    expect(failedCall.error?.message).toContain("maximum context length");
    expect(failedCall.response).toBeUndefined();

    // Call 3 recorded the compacted retry with shrunk context
    const retryCall = entries[2]!;
    expect(retryCall.step).toBe(2);
    expect(retryCall.compactionRetry).toBe(1);
    expect(retryCall.context.compacted).toBe(true);
    expect(retryCall.context.afterTokens).toBeLessThan(
      retryCall.context.beforeTokens,
    );
    expect(retryCall.response?.text).toBe("Recovered after compaction.");

    loop.close("test-end");
  });

  it("does not create a file when zero LLM calls occur or when disabled", async () => {
    const projectDir = await createTempDir();
    const provider: ModelProvider = {
      name: "mock-provider",
      async generate(): Promise<ModelResponse> {
        return { text: "ok", done: true };
      },
    };

    const emptyLoop = new AgentLoop({
      provider,
      projectDir,
      logger: false,
      llmDebugLogger: true,
    });
    emptyLoop.close("no-calls");
    expect(emptyLoop.llmDebugLogger?.callCount).toBe(0);
    expect(emptyLoop.llmDebugLogger?.hasWritten).toBe(false);
    expect(existsSync(emptyLoop.llmDebugLogger!.filePath)).toBe(false);

    const disabledLoop = new AgentLoop({
      provider,
      projectDir,
      llmDebugLogger: false,
    });
    expect(disabledLoop.llmDebugLogger).toBeUndefined();
    await disabledLoop.runTurn("Hello");
    disabledLoop.close("disabled-test");
  });
});
