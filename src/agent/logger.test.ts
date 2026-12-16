import { afterEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { AgentLoop } from "./loop.ts";
import { createCoreToolRegistry } from "./tools/index.ts";
import type { ModelProvider, ModelResponse } from "./types.ts";

const tempDirs: string[] = [];

async function createTempDir(
  prefix = "talice-gaffer-log-test-",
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

interface ParsedLogEntry {
  timestamp: string;
  level: string;
  event: string;
  data: Record<string, unknown>;
}

function parseLogLines(raw: string): ParsedLogEntry[] {
  return raw
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const match = line.match(
        /^\[([^\]]+)\] \[([^\]]+)\] \[([^\]]+)\](?: (.*))?$/,
      );
      if (!match) {
        throw new Error(`Invalid log line format: ${line}`);
      }
      return {
        timestamp: match[1]!,
        level: match[2]!,
        event: match[3]!,
        data: match[4] ? (JSON.parse(match[4]) as Record<string, unknown>) : {},
      };
    });
}

describe("SessionLogger integration in AgentLoop", () => {
  it("buffers logs during the session and creates ses_[hash].log on exit with all debug info", async () => {
    const projectDir = await createTempDir();
    const outsideDir = await createTempDir("outside-");
    let step = 0;

    const provider: ModelProvider = {
      name: "mock-ollama",
      async generate(): Promise<ModelResponse> {
        step += 1;
        if (step === 1) {
          return {
            text: "Let me try writing outside first and then inside.",
            done: false,
            usage: { inputTokens: 120, outputTokens: 25, estimatedCostUsd: 0 },
            toolCalls: [
              {
                id: "tc_blocked_write",
                name: "write_file",
                args: {
                  path: join(outsideDir, "nope.txt"),
                  content: "blocked",
                },
              },
              {
                id: "tc_ok_write",
                name: "write_file",
                args: { path: "notes.txt", content: "hello session log" },
              },
            ],
          };
        }

        return {
          text: "Saved notes.txt inside the project.",
          done: true,
          usage: { inputTokens: 180, outputTokens: 12, estimatedCostUsd: 0 },
        };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      workbench: { initialTools: ["write_file"] },
    });

    expect(loop.logger).toBeDefined();
    const logPath = loop.logger!.filePath;
    expect(basename(logPath)).toMatch(/^ses_[a-zA-Z0-9_-]+\.log$/);
    expect(logPath).toBe(join(projectDir, `${loop.memory.sessionId}.log`));

    // Log file should NOT exist before exiting
    expect(existsSync(logPath)).toBe(false);

    // Trigger an input guardrail (empty prompt)
    const blockedTurn = await loop.runTurn("   ");
    expect(blockedTurn.ok).toBe(false);

    // Run a normal multi-step turn with both a blocked tool call and a successful tool call
    const okTurn = await loop.runTurn("Create notes.txt for my video.");
    expect(okTurn.ok).toBe(true);

    // Still buffered until exit
    expect(existsSync(logPath)).toBe(false);

    // Simulate application exit (calling close twice verifies idempotency)
    loop.close("tui-exit");
    loop.close("process-exit");

    expect(existsSync(logPath)).toBe(true);
    const raw = await readFile(logPath, "utf8");
    const entries = parseLogLines(raw);

    // Session start & single session end
    const sessionStart = entries.find((e) => e.event === "session:start");
    expect(sessionStart?.data.sessionId).toBe(loop.memory.sessionId);
    expect(sessionStart?.data.provider).toBe("mock-ollama");

    const sessionEnds = entries.filter((e) => e.event === "session:end");
    expect(sessionEnds).toHaveLength(1);
    expect(sessionEnds[0]?.data.reason).toBe("tui-exit");

    // User prompts
    const prompts = entries.filter((e) => e.event === "user:prompt");
    expect(prompts.map((e) => e.data.prompt)).toEqual([
      "   ",
      "Create notes.txt for my video.",
    ]);

    // Guardrail triggers (input guardrail + tool write boundary guardrail)
    const guardrails = entries.filter((e) => e.event === "guardrail:triggered");
    expect(guardrails).toHaveLength(2);
    expect(guardrails[0]?.data.stage).toBe("input");
    expect(guardrails[0]?.data.rule).toBe("non-empty-prompt");
    expect(guardrails[1]?.data.stage).toBe("tool");
    expect(guardrails[1]?.data.rule).toBe("project-write-boundary");
    expect(guardrails[1]?.data.toolName).toBe("write_file");

    // LLM requests & responses
    const llmRequests = entries.filter((e) => e.event === "llm:request");
    const llmResponses = entries.filter((e) => e.event === "llm:response");
    expect(llmRequests).toHaveLength(2);
    expect(llmResponses).toHaveLength(2);
    expect(llmResponses[0]?.data.text).toBe(
      "Let me try writing outside first and then inside.",
    );
    expect(
      (llmResponses[0]?.data.usage as { inputTokens: number }).inputTokens,
    ).toBe(120);
    expect(llmResponses[1]?.data.text).toBe(
      "Saved notes.txt inside the project.",
    );

    // Tool call & result
    const toolCalls = entries.filter((e) => e.event === "tool:call");
    const toolResults = entries.filter((e) => e.event === "tool:result");
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]?.data.name).toBe("write_file");
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]?.data.ok).toBe(true);

    // Turn complete
    const completed = entries.find((e) => e.event === "turn:complete");
    expect(completed?.data.finalText).toBe(
      "Saved notes.txt inside the project.",
    );
  });

  it("creates distinct ses_[hash].log files on exit even for sessions without turns", async () => {
    const projectDir = await createTempDir();
    const provider: ModelProvider = {
      name: "mock-provider",
      async generate(): Promise<ModelResponse> {
        return { text: "ok", done: true };
      },
    };

    const loopA = new AgentLoop({ provider, projectDir });
    const loopB = new AgentLoop({ provider, projectDir });

    await loopA.runTurn("Session A prompt");

    expect(existsSync(loopA.logger!.filePath)).toBe(false);
    expect(existsSync(loopB.logger!.filePath)).toBe(false);

    loopA.close("tui-exit");
    loopB.close("tui-exit");

    expect(loopA.logger!.filePath).not.toBe(loopB.logger!.filePath);
    expect(existsSync(loopA.logger!.filePath)).toBe(true);
    expect(existsSync(loopB.logger!.filePath)).toBe(true);

    const logA = await readFile(loopA.logger!.filePath, "utf8");
    const logB = await readFile(loopB.logger!.filePath, "utf8");
    expect(logA).toContain("Session A prompt");
    expect(logA).toContain("[session:end]");
    expect(logB).toContain("[session:start]");
    expect(logB).toContain("[session:end]");
  });
});
