import { describe, expect, it } from "bun:test";
import {
  ContextManager,
  isContextOverflowError,
  serializeToolResult,
} from "./context.ts";
import type { AgentMessage, ToolResult } from "./types.ts";

function makeMessage(
  partial: Partial<AgentMessage> & Pick<AgentMessage, "role" | "content">,
): AgentMessage {
  return {
    id: partial.id ?? `msg_${Math.random().toString(36).slice(2, 8)}`,
    createdAt: partial.createdAt ?? Date.now(),
    ...partial,
  };
}

describe("ContextManager", () => {
  it("leaves messages untouched when under the compaction trigger threshold", () => {
    const manager = new ContextManager({ contextWindow: 16_384 });
    const history: AgentMessage[] = [
      makeMessage({ role: "user", content: "Create a slideshow video." }),
      makeMessage({ role: "assistant", content: "I will check the files." }),
    ];

    const prepared = manager.prepareRequest({
      systemPrompt: "You are a media assistant.",
      tools: [],
      history,
    });

    expect(prepared.compacted).toBe(false);
    expect(prepared.historyCompacted).toBe(false);
    expect(prepared.history).toBe(history);
    expect(prepared.messages).toEqual(history);
    expect(prepared.afterTokens).toBeLessThanOrEqual(
      prepared.budget.maxInputTokens,
    );
  });

  it("folds older user/assistant history into a compact summary while preserving the original request", () => {
    const manager = new ContextManager({
      contextWindow: 2_048,
      reserveOutputTokens: 512,
      keepRecentMessages: 2,
    });

    const history: AgentMessage[] = [
      makeMessage({
        role: "user",
        content: "Create a 1080p slideshow from all Hoover Dam photos.",
      }),
    ];

    for (let i = 1; i <= 10; i += 1) {
      history.push(
        makeMessage({
          role: "assistant",
          content: `Step ${i} analysis: ${"detailed reasoning ".repeat(25)}`,
        }),
      );
    }

    const prepared = manager.prepareRequest({
      systemPrompt: "You are Talice Gaffer.",
      tools: [],
      history,
    });

    expect(prepared.compacted).toBe(true);
    expect(prepared.historyCompacted).toBe(true);
    expect(prepared.afterTokens).toBeLessThanOrEqual(
      prepared.budget.maxInputTokens,
    );
    expect(prepared.afterTokens).toBeLessThan(prepared.beforeTokens);
    expect(prepared.history[0]?.role).toBe("user");
    expect(prepared.history[0]?.content).toContain("Hoover Dam");
    expect(prepared.history.length).toBeLessThan(history.length);
  });

  it("handles multiple consecutive compaction passes without nesting summary headers", () => {
    const manager = new ContextManager({
      contextWindow: 1_536,
      reserveOutputTokens: 384,
      keepRecentMessages: 2,
    });

    let history: AgentMessage[] = [
      makeMessage({
        role: "user",
        content: "Render a 30s vertical reel about Hungarian wine culture.",
      }),
    ];

    for (let pass = 1; pass <= 3; pass += 1) {
      for (let i = 1; i <= 5; i += 1) {
        history.push(
          makeMessage({
            role: "assistant",
            content: `Pass ${pass} step ${i}: ${"planning details ".repeat(40)}`,
          }),
        );
      }

      const prepared = manager.prepareRequest({
        systemPrompt: "You are Talice Gaffer.",
        tools: [],
        history,
      });

      expect(prepared.compacted).toBe(true);
      expect(prepared.afterTokens).toBeLessThanOrEqual(
        prepared.budget.maxInputTokens,
      );
      history = prepared.history;
    }

    const first = history[0]!;
    expect(first.role).toBe("user");
    expect(first.content).toContain("Hungarian wine culture");
    const headerMatches = first.content.match(
      /\[Compacted conversation summary\]/g,
    );
    expect(headerMatches?.length).toBe(1);
  });

  it("enforces the hard maxInputTokens ceiling even with an oversized ephemeral tool exchange", () => {
    const manager = new ContextManager({
      contextWindow: 1_024,
      reserveOutputTokens: 256,
    });

    const history: AgentMessage[] = [
      makeMessage({ role: "user", content: "Generate a video script." }),
    ];
    const ephemeral: AgentMessage[] = [
      makeMessage({
        role: "assistant",
        content: "Writing a very large file.",
        toolCalls: [
          {
            id: "tc_huge",
            name: "write_file",
            args: { path: "script.txt", content: "A".repeat(15_000) },
          },
        ],
      }),
      makeMessage({
        role: "tool",
        toolCallId: "tc_huge",
        toolName: "write_file",
        content: JSON.stringify({
          toolCallId: "tc_huge",
          name: "write_file",
          ok: true,
          output: { bytesWritten: 15_000, log: "B".repeat(10_000) },
        }),
      }),
    ];

    const prepared = manager.prepareRequest({
      systemPrompt: "You are Talice Gaffer.",
      tools: [],
      history,
      ephemeral,
    });

    expect(prepared.compacted).toBe(true);
    expect(prepared.afterTokens).toBeLessThanOrEqual(
      prepared.budget.maxInputTokens,
    );
    expect(prepared.messages.length).toBeGreaterThan(0);
    expect(prepared.messages[0]?.role).toBe("user");
    // Ephemeral tool messages never leak into persistent history
    expect(prepared.history.every((m) => m.role !== "tool")).toBe(true);
  });

  it("calibrates token estimation upward when provider reports higher actual inputTokens", () => {
    const manager = new ContextManager({ contextWindow: 4_096 });
    const history = [
      makeMessage({ role: "user", content: "Hello world ".repeat(100) }),
    ];

    const beforeCalibration = manager.prepareRequest({
      systemPrompt: "sys",
      tools: [],
      history,
    });

    manager.recordActualInputTokens(
      beforeCalibration.rawEstimatedAfterTokens,
      Math.round(beforeCalibration.rawEstimatedAfterTokens * 1.8),
    );

    const afterCalibration = manager.estimateRequestTokens({
      systemPrompt: "sys",
      tools: [],
      messages: history,
    });

    expect(afterCalibration).toBeGreaterThan(
      Math.round(beforeCalibration.afterTokens * 1.5),
    );
  });
});

describe("serializeToolResult and overflow detection", () => {
  it("generically truncates oversized tool results with head and tail preview", () => {
    const result: ToolResult = {
      toolCallId: "tc_1",
      name: "any_tool",
      ok: true,
      durationMs: 120,
      output: { data: `START-${"x".repeat(4000)}-END` },
    };

    const serialized = serializeToolResult(result, 800);
    const parsed = JSON.parse(serialized) as {
      truncated: boolean;
      outputPreview: string;
    };
    expect(parsed.truncated).toBe(true);
    expect(parsed.outputPreview).toContain("START-");
    expect(parsed.outputPreview).toContain("-END");
    expect(parsed.outputPreview).toContain("[truncated");
  });

  it("detects provider context-overflow error messages", () => {
    expect(
      isContextOverflowError(
        new Error("Ollama /api/chat stream error: context window exceeded"),
      ),
    ).toBe(true);
    expect(
      isContextOverflowError(
        new Error("This model's maximum context length is 32768 tokens"),
      ),
    ).toBe(true);
    expect(isContextOverflowError(new Error("prompt is too long"))).toBe(true);
    expect(isContextOverflowError(new Error("Connection refused"))).toBe(false);
  });
});
