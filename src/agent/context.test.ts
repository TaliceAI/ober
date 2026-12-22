import { describe, expect, it } from "bun:test";
import {
  ContextManager,
  isContextOverflowError,
  isMemoryPressureError,
  sanitizeMessageSequence,
  serializeToolResult,
} from "./context/index.ts";
import { AgentMemory } from "./memory.ts";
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
      systemPrompt: "You are Talice OBER.",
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
        systemPrompt: "You are Talice OBER.",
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

  it("enforces the hard maxInputTokens ceiling even with an oversized tool-call exchange in history", () => {
    const manager = new ContextManager({
      contextWindow: 1_024,
      reserveOutputTokens: 256,
    });

    const history: AgentMessage[] = [
      makeMessage({ role: "user", content: "Generate a video script." }),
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
      systemPrompt: "You are Talice OBER.",
      tools: [],
      history,
    });

    expect(prepared.compacted).toBe(true);
    expect(prepared.afterTokens).toBeLessThanOrEqual(
      prepared.budget.maxInputTokens,
    );
    expect(prepared.messages.length).toBeGreaterThan(0);
    expect(prepared.messages[0]?.role).toBe("user");
    // Every remaining tool message still pairs with an assistant tool call
    expect(sanitizeMessageSequence(prepared.messages)).toEqual(
      prepared.messages,
    );
  });

  it("compacts large tool-call arguments in older groups while keeping call ids", () => {
    const manager = new ContextManager({
      contextWindow: 4_096,
      reserveOutputTokens: 512,
      keepRecentMessages: 1,
    });

    const history: AgentMessage[] = [
      makeMessage({ role: "user", content: "Write the script files." }),
    ];
    for (let i = 0; i < 4; i += 1) {
      history.push(
        makeMessage({
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: `tc_${i}`,
              name: "write_file",
              args: { path: `part${i}.txt`, content: "C".repeat(2_000) },
            },
          ],
        }),
        makeMessage({
          role: "tool",
          toolCallId: `tc_${i}`,
          toolName: "write_file",
          content: JSON.stringify({
            ok: true,
            output: { path: `part${i}.txt` },
          }),
        }),
      );
    }

    const prepared = manager.prepareRequest({
      systemPrompt: "You are Talice OBER.",
      tools: [],
      history,
      forceCompact: true,
    });

    expect(prepared.compacted).toBe(true);
    const lastCall = prepared.messages.findLast((m) => m.toolCalls?.length);
    expect(lastCall?.toolCalls?.[0]?.id).toBe("tc_3");
    for (const msg of prepared.messages) {
      for (const call of msg.toolCalls ?? []) {
        if (call.id === "tc_3") continue;
        expect(String(call.args.content).length).toBeLessThan(2_000);
      }
    }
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

  it("compacts tool-call history atomically without orphaning tool results and preserves user edits + ask_question answers", () => {
    const manager = new ContextManager({
      contextWindow: 2_400,
      reserveOutputTokens: 400,
      keepRecentMessages: 2,
    });

    const history: AgentMessage[] = [
      makeMessage({
        role: "user",
        content: "Create a 4-shot crab dad joke video.",
      }),
      makeMessage({
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "tc_q1",
            name: "ask_question",
            args: { question: "Which audio pipeline?" },
          },
        ],
      }),
      makeMessage({
        role: "tool",
        toolCallId: "tc_q1",
        toolName: "ask_question",
        content: JSON.stringify({
          toolCallId: "tc_q1",
          name: "ask_question",
          ok: true,
          output: {
            question: "Which audio pipeline?",
            answer: "Rely on HeyGen fully to deliver the TTS",
          },
        }),
      }),
      makeMessage({
        role: "assistant",
        content: "Probing generated clips.",
        toolCalls: [
          { id: "tc_probe", name: "probe_media", args: { path: "shot1.mp4" } },
        ],
      }),
      makeMessage({
        role: "tool",
        toolCallId: "tc_probe",
        toolName: "probe_media",
        content: JSON.stringify({
          toolCallId: "tc_probe",
          name: "probe_media",
          ok: true,
          output: { path: "shot1.mp4", blob: "X".repeat(4_000) },
        }),
      }),
      makeMessage({
        role: "user",
        content:
          "Make shot 2 silent with reverse kitchen background and use the second half of clip 4.",
      }),
      makeMessage({
        role: "assistant",
        content: "Inspecting clips.",
        toolCalls: [
          { id: "tc_ls", name: "list_files", args: { path: "clips" } },
        ],
      }),
      makeMessage({
        role: "tool",
        toolCallId: "tc_ls",
        toolName: "list_files",
        content: JSON.stringify({
          toolCallId: "tc_ls",
          name: "list_files",
          ok: true,
          output: {
            entries: ["shot1.mp4", "shot2.mp4", "shot3.mp4", "shot4.mp4"],
          },
        }),
      }),
      makeMessage({
        role: "assistant",
        content: "Checking final render.",
        toolCalls: [
          { id: "tc_read", name: "read_file", args: { path: "build.sh" } },
        ],
      }),
      makeMessage({
        role: "tool",
        toolCallId: "tc_read",
        toolName: "read_file",
        content: JSON.stringify({
          toolCallId: "tc_read",
          name: "read_file",
          ok: true,
          output: { path: "build.sh", content: "ffmpeg ...".repeat(150) },
        }),
      }),
    ];

    const prepared = manager.prepareRequest({
      systemPrompt: "You are Talice OBER.",
      tools: [],
      history,
      forceCompact: true,
      targetTokensOverride: 900,
    });

    expect(prepared.compacted).toBe(true);
    expect(prepared.afterTokens).toBeLessThanOrEqual(
      prepared.budget.maxInputTokens,
    );

    // Every tool message must be immediately preceded by its assistant(toolCalls) group
    for (let i = 0; i < prepared.messages.length; i += 1) {
      const m = prepared.messages[i]!;
      if (m.role === "tool") {
        expect(i).toBeGreaterThan(0);
        let j = i - 1;
        while (j >= 0 && prepared.messages[j]!.role === "tool") j -= 1;
        expect(prepared.messages[j]?.role).toBe("assistant");
        expect(
          prepared.messages[j]?.toolCalls?.some((c) => c.id === m.toolCallId),
        ).toBe(true);
      }
    }

    const joined = prepared.messages.map((m) => m.content).join("\n");
    expect(joined).toContain("crab dad joke");
    expect(joined).toContain("HeyGen fully");
    expect(joined).toContain("second half of clip 4");
  });

  it("sanitizeMessageSequence strips orphaned tool messages and unmatched toolCalls", () => {
    const cleaned = sanitizeMessageSequence([
      makeMessage({
        role: "tool",
        toolCallId: "orphan_1",
        toolName: "read_file",
        content: "{}",
      }),
      makeMessage({ role: "user", content: "hi" }),
      makeMessage({
        role: "assistant",
        content: "calling",
        toolCalls: [{ id: "tc_dangling", name: "list_files", args: {} }],
      }),
      makeMessage({ role: "user", content: "next" }),
    ]);

    expect(cleaned.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(cleaned[1]?.toolCalls).toBeUndefined();
  });

  it("AgentMemory folds trimmed messages into a summary that keeps the initial prompt, without orphaned tool messages", () => {
    const memory = new AgentMemory({ maxMessages: 4 });
    memory.addMessage("user", "Original project goal");
    memory.addMessage("assistant", "", {
      toolCalls: [{ id: "tc_1", name: "list_files", args: {} }],
    });
    memory.addMessage("tool", '{"ok":true}', {
      toolCallId: "tc_1",
      toolName: "list_files",
    });
    memory.addMessage("assistant", "", {
      toolCalls: [{ id: "tc_2", name: "read_file", args: {} }],
    });
    memory.addMessage("tool", '{"ok":true}', {
      toolCallId: "tc_2",
      toolName: "read_file",
    });

    const msgs = memory.getMessages();
    expect(msgs.length).toBeLessThanOrEqual(4);
    expect(msgs[0]?.role).toBe("user");
    expect(msgs[0]?.metadata?.compactedSummary).toBe(true);
    expect(msgs[0]?.content).toContain("Original project goal");
    expect(msgs[1]?.role).not.toBe("tool");
    // The most recent exchange is kept intact
    expect(msgs.at(-1)?.toolCallId).toBe("tc_2");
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

  it("does not compact proactively when the context window is unknown", () => {
    const manager = new ContextManager();
    const history = Array.from({ length: 40 }, (_, i) => ({
      id: `m${i}`,
      role: "user" as const,
      content: `${i} ${"x".repeat(20_000)}`,
      createdAt: i,
    }));
    const input = { systemPrompt: "sys", tools: [], history };

    expect(manager.getBudget().contextWindow).toBeNull();
    expect(manager.prepareRequest(input).compacted).toBe(false);

    // A provider overflow can still force it.
    const forced = manager.prepareRequest({
      ...input,
      forceCompact: true,
      targetTokensOverride: 5_000,
    });
    expect(forced.compacted).toBe(true);
    expect(forced.afterTokens).toBeLessThanOrEqual(5_000);
  });

  it("tells server memory pressure apart from context overflow", () => {
    // Real oMLX message: it mentions "context length" but is about RAM.
    const err = new Error(
      "oMLX prefill memory guard rejected this prompt: raise memory_guard_tier, or reduce context length. code: prefill_memory_exceeded",
    );
    expect(isMemoryPressureError(err)).toBe(true);
    expect(isContextOverflowError(err)).toBe(false);
    expect(isMemoryPressureError(new Error("context window exceeded"))).toBe(
      false,
    );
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
