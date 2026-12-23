import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "../types.ts";
import {
  capToolContent,
  ContextTooLargeError,
  createMessage,
  isContextOverflowError,
  isMemoryPressureError,
  Level,
  sanitizeMessageSequence,
  SessionContext,
  tagToolCalls,
  type Tag,
} from "./index.ts";

const REQUEST = { systemPrompt: "You are Talice OBER.", tools: [] };
let callCount = 0;

/** Appends an assistant tool call with its result. */
function addTool(
  session: SessionContext,
  name: string,
  args: Record<string, unknown>,
  output: unknown,
  tags: Tag[] = [],
): void {
  const id = `tc_${(callCount += 1)}`;
  session.append(
    [
      createMessage("assistant", "", { toolCalls: [{ id, name, args }] }),
      createMessage(
        "tool",
        JSON.stringify({ toolCallId: id, name, ok: true, output }),
        { toolCallId: id, toolName: name },
      ),
    ],
    tags,
  );
}

function sessionWith(contextWindow?: number, maxOutputTokens = 512) {
  const session = new SessionContext();
  session.setLimits({ contextWindow, maxOutputTokens });
  return session;
}

/** A long session: one goal, a decision, many bulky commands, one edit. */
function fillLongSession(session: SessionContext): void {
  session.addMessage("user", "Create a 4-shot crab dad joke video.");
  addTool(
    session,
    "ask_question",
    { question: "Which audio pipeline?" },
    {
      question: "Which audio pipeline?",
      answer: "Rely on HeyGen fully to deliver the TTS",
    },
  );
  for (let i = 0; i < 12; i += 1) {
    addTool(
      session,
      "run_command",
      { command: `render-shot ${i}` },
      { exitCode: 0, stdout: "X".repeat(3_000) },
    );
  }
  session.addMessage("user", "Use the second half of clip 4.");
  addTool(
    session,
    "run_command",
    { command: "final-check" },
    { exitCode: 0, stdout: "all good" },
  );
}

const textOf = (messages: AgentMessage[]) =>
  messages.map((m) => m.content).join("\n");

describe("SessionContext compaction", () => {
  it("sends history unchanged below the trigger and keeps the prefix stable", () => {
    const session = sessionWith(16_384);
    session.addMessage("user", "Create a slideshow video.");
    const first = session.prepare(REQUEST);
    expect(first.changed).toBeUndefined();
    expect(first.messages).toEqual(session.getMessages());

    session.addMessage("assistant", "I will check the files.");
    const second = session.prepare(REQUEST);
    expect(second.messages.slice(0, first.messages.length)).toEqual(
      first.messages,
    );
    expect(session.mementos.list().map((m) => m.reason)).toEqual(["start"]);
  });

  it("compacts the view to fit, keeps the ledger intact, and quotes user input", () => {
    const session = sessionWith(8_192);
    fillLongSession(session);
    const ledger = structuredClone(session.getMessages());

    const prepared = session.prepare(REQUEST);
    expect(prepared.changed).toBe("budget");
    expect(prepared.afterTokens).toBeLessThan(prepared.beforeTokens);
    expect(prepared.afterTokens).toBeLessThanOrEqual(
      prepared.budget.maxInputTokens,
    );
    expect(session.getMessages()).toEqual(ledger);

    const text = textOf(prepared.messages);
    expect(text).toContain("Create a 4-shot crab dad joke video.");
    expect(text).toContain("Rely on HeyGen fully to deliver the TTS");
    expect(text).toContain("Use the second half of clip 4.");
    expect(text).toContain("all good");
    expect(prepared.messages[0]?.role).toBe("user");
    // Tool calls and results are still paired.
    expect(sanitizeMessageSequence(prepared.messages)).toEqual(
      prepared.messages,
    );
  });

  it("does not compact again on the next step, and keeps the compacted prefix", () => {
    const session = sessionWith(8_192);
    fillLongSession(session);
    const compacted = session.prepare(REQUEST);
    session.addMessage("user", "Now add music.");
    const next = session.prepare(REQUEST);
    expect(next.changed).toBeUndefined();
    expect(next.messages.slice(0, compacted.messages.length)).toEqual(
      compacted.messages,
    );
    expect(next.mementoId).toBe(compacted.mementoId);
  });

  it("stays within budget over many compactions with a single digest block", () => {
    const session = sessionWith(4_096);
    session.addMessage("user", "Render a reel about Hungarian wine culture.");
    for (let i = 0; i < 150; i += 1) {
      addTool(
        session,
        "run_command",
        { command: `step ${i} ${"arg ".repeat(20)}` },
        { exitCode: 0, stdout: "Y".repeat(1_500) },
      );
      const { messages, afterTokens, budget } = session.prepare(REQUEST);
      expect(afterTokens).toBeLessThanOrEqual(budget.maxInputTokens);
      const blocks = textOf(messages).match(/\[Compacted conversation/g) ?? [];
      expect(blocks.length).toBeLessThanOrEqual(1);
    }
    const text = textOf(session.prepare(REQUEST).messages);
    expect(text).toContain("Hungarian wine culture");
    expect(text).toContain("earlier steps omitted");
    expect(session.getMessages()).toHaveLength(301);
  });

  it("shrinks a single oversized exchange to fit a small window", () => {
    const session = sessionWith(2_048);
    session.addMessage("user", "Generate a video script.");
    addTool(
      session,
      "write_file",
      { path: "script.txt", content: "A".repeat(15_000) },
      { path: "script.txt", log: "B".repeat(10_000) },
    );
    const prepared = session.prepare(REQUEST);
    expect(prepared.afterTokens).toBeLessThanOrEqual(
      prepared.budget.maxInputTokens,
    );
    expect(textOf(prepared.messages)).toContain("Generate a video script.");
  });

  it("omits outdated reads and workbench noise before anything else", () => {
    const session = sessionWith(16_384);
    session.addMessage("user", "Write the storyboard.");
    addTool(session, "search", { tools: ["read_file"] }, { loaded: [] });
    addTool(
      session,
      "read_file",
      { path: "a.md" },
      { path: "a.md", content: `OUTDATED ${"o".repeat(6_000)}` },
      ["read", "path:a.md"],
    );
    addTool(
      session,
      "read_file",
      { path: "b.md" },
      { path: "b.md", content: `CURRENT ${"c".repeat(6_000)}` },
      ["read", "path:b.md"],
    );
    addTool(session, "write_file", { path: "a.md" }, { path: "a.md" }, [
      "path:a.md",
    ]);
    for (let i = 0; i < 4; i += 1) {
      addTool(
        session,
        "run_command",
        { command: `c${i}` },
        { stdout: "z".repeat(5_500) },
      );
    }

    const prepared = session.prepare({
      ...REQUEST,
      retry: { targetTokens: 9_800, reason: "overflow" },
    });
    const text = textOf(prepared.messages);
    expect(text).not.toContain("OUTDATED");
    expect(text).toContain(`CURRENT ${"c".repeat(100)}`);
  });

  it("fails clearly when user input alone exceeds the window", () => {
    const session = sessionWith(2_048);
    session.addMessage("user", "word ".repeat(3_000));
    expect(() => session.prepare(REQUEST)).toThrow(ContextTooLargeError);

    session.setLimits({ contextWindow: 32_768 });
    expect(session.prepare(REQUEST).messages).toHaveLength(1);
  });

  it("does not compact proactively when the context window is unknown", () => {
    const session = sessionWith(undefined);
    session.addMessage("user", "Go.");
    for (let i = 0; i < 40; i += 1) {
      session.addMessage("assistant", `${i} ${"x".repeat(20_000)}`);
    }
    expect(session.getBudget().contextWindow).toBeNull();
    expect(session.prepare(REQUEST).changed).toBeUndefined();

    // A provider overflow can still force it.
    const forced = session.prepare({
      ...REQUEST,
      retry: { targetTokens: 5_000, reason: "overflow" },
    });
    expect(forced.changed).toBe("overflow");
    expect(forced.afterTokens).toBeLessThanOrEqual(5_000);
  });

  it("keeps the shorter view under memory pressure until it is released", () => {
    const session = sessionWith(262_144);
    fillLongSession(session);
    const before = session.prepare(REQUEST);
    const pressed = session.prepare({
      ...REQUEST,
      retry: { targetTokens: before.afterTokens / 2, reason: "pressure" },
    });
    expect(pressed.changed).toBe("pressure");
    expect(pressed.afterTokens).toBeLessThan(before.afterTokens);
    expect(pressed.mementoId).toBe(before.mementoId);

    // Later steps build on the shorter view, so the server can reuse its cache.
    addTool(session, "run_command", { command: "next" }, { exitCode: 0 });
    const next = session.prepare(REQUEST);
    expect(next.changed).toBeUndefined();
    expect(next.underPressure).toBe(true);
    expect(next.messages.slice(0, pressed.messages.length)).toEqual(
      pressed.messages,
    );

    session.releasePressure();
    const released = session.prepare(REQUEST);
    expect(released.underPressure).toBe(false);
    expect(released.messages).toEqual(session.getMessages());
  });

  it("adds a reminder only when it changes, and keeps the latest one", () => {
    const taskList = (done: number) =>
      `Tasks: ${done} done. ${"Render the next shot. ".repeat(10)}`;
    const session = sessionWith(8_192);
    session.addMessage("user", "Go");
    session.remind(taskList(1));
    const first = session.prepare(REQUEST).messages;
    session.remind(taskList(1));
    addTool(session, "run_command", { command: "a" }, { exitCode: 0 });
    // The earlier request stays a prefix, which the server's cache needs.
    expect(session.prepare(REQUEST).messages.slice(0, 2)).toEqual(first);

    session.remind(taskList(2));
    fillLongSession(session);
    fillLongSession(session);
    const text = textOf(session.prepare(REQUEST).messages);
    expect(text).not.toContain(taskList(1));
    expect(text).toContain(taskList(2));
  });

  it("calibrates estimates with the provider's reported input tokens", () => {
    const session = sessionWith(16_384);
    session.addMessage("user", "Hello world ".repeat(100));
    const before = session.prepare(REQUEST);
    session.recordActualInputTokens(
      before.rawEstimatedAfterTokens,
      Math.round(before.rawEstimatedAfterTokens * 1.8),
    );
    expect(session.prepare(REQUEST).afterTokens).toBeGreaterThan(
      before.afterTokens * 1.5,
    );
  });
});

describe("SessionContext mementos", () => {
  it("restores the full history when the model's window grows", () => {
    const session = sessionWith(8_192);
    fillLongSession(session);
    expect(session.prepare(REQUEST).changed).toBe("budget");

    session.setLimits({ contextWindow: 262_144, maxOutputTokens: 8_192 });
    const expanded = session.prepare(REQUEST);
    expect(expanded.changed).toBe("model-change");
    expect(expanded.messages).toEqual(session.getMessages());

    const mementos = session.mementos.list();
    expect(mementos.map((m) => m.reason)).toEqual([
      "start",
      "budget",
      "model-change",
    ]);
    expect(mementos[2]!.parentId).toBe(mementos[1]!.id);
    expect(session.prepare(REQUEST).changed).toBeUndefined();
  });

  it("reduces entries selected by tag on demand, and expand undoes it", () => {
    const session = sessionWith(262_144);
    fillLongSession(session);
    const full = session.prepare(REQUEST).messages;
    const saved = session.save();

    session.compact({ any: ["tool:run_command"] }, Level.Digest);
    const compacted = session.prepare(REQUEST);
    const text = textOf(compacted.messages);
    expect(text).not.toContain("XXXX");
    expect(text).toContain("tool(run_command render-shot 3): ok (exitCode=0)");
    expect(text).toContain("Rely on HeyGen fully");

    session.addMessage("assistant", "Added after the checkpoint.");
    session.restore(saved, "expand");
    expect(session.prepare(REQUEST).messages).toEqual([
      ...full,
      session.getMessages().at(-1)!,
    ]);
  });

  it("never drops user messages or decisions on demand", () => {
    const session = sessionWith(262_144);
    fillLongSession(session);
    session.compact({}, Level.Omitted);
    const text = textOf(session.prepare(REQUEST).messages);
    expect(text).toContain("Create a 4-shot crab dad joke video.");
    expect(text).toContain("Use the second half of clip 4.");
    expect(text).toContain("Rely on HeyGen fully to deliver the TTS");
  });

  it("rewinds to a checkpoint, hides later work, and keeps it in the ledger", () => {
    const session = sessionWith(8_192);
    session.addMessage("user", "Plan A.");
    const checkpoint = session.save();
    session.addMessage("assistant", "Abandoned idea.");

    const restored = session.restore(checkpoint, "rewind");
    expect(restored.reason).toBe("restore");
    session.addMessage("user", "Plan B.");
    // Later compaction must not bring hidden entries back.
    fillLongSession(session);

    const prepared = session.prepare(REQUEST);
    expect(prepared.changed).toBe("budget");
    const text = textOf(prepared.messages);
    expect(text).toContain("Plan A.");
    expect(text).toContain("rewound to an earlier point");
    expect(text).toContain("Plan B.");
    expect(text).not.toContain("Abandoned idea.");
    expect(textOf(session.getMessages())).toContain("Abandoned idea.");
  });

  it("rejects mementos from another session", () => {
    const other = new SessionContext().save();
    expect(() => new SessionContext().restore(other, "expand")).toThrow(
      "Unknown memento",
    );
  });
});

describe("tags", () => {
  it("tags entries on append and filters them", () => {
    const session = sessionWith(8_192);
    fillLongSession(session);
    expect(session.query({ all: ["user"] })).toHaveLength(2);
    expect(session.query({ any: ["decision"] })).toHaveLength(1);
    expect(session.query({ any: ["tool:run_command"] })).toHaveLength(13);
    expect(session.query({ none: ["tool:run_command", "user"] })).toHaveLength(
      1,
    );
  });
});

describe("tool call tags", () => {
  const options = {
    projectDir: "/project",
    sideEffectsOf: (name: string) =>
      name === "read_file" ? ("none" as const) : ("mutating" as const),
  };
  const call = (name: string, args: Record<string, unknown>) => ({
    id: "tc",
    name,
    args,
  });

  it("marks reads and normalizes paths so reads and writes can be matched", () => {
    expect([
      ...tagToolCalls([call("read_file", { path: "./a.md" })], options),
    ]).toEqual(["read", "path:a.md"]);
    expect([
      ...tagToolCalls([call("write_file", { path: "/project/a.md" })], options),
    ]).toEqual(["path:a.md"]);
  });

  it("marks plan edits and media files", () => {
    const tags = tagToolCalls(
      [
        call("write_file", { path: "PLAN.md" }),
        call("generate_media", { outputPath: "out/shot.mp4" }),
      ],
      options,
    );
    expect(tags.has("plan")).toBe(true);
    expect(tags.has("asset")).toBe(true);
    expect(tags.has("read")).toBe(false);
  });
});

describe("message helpers", () => {
  it("sanitizeMessageSequence strips orphaned tool messages and unmatched toolCalls", () => {
    const cleaned = sanitizeMessageSequence([
      createMessage("tool", "{}", {
        toolCallId: "orphan_1",
        toolName: "read_file",
      }),
      createMessage("user", "hi"),
      createMessage("assistant", "calling", {
        toolCalls: [{ id: "tc_dangling", name: "list_files", args: {} }],
      }),
      createMessage("user", "next"),
    ]);
    expect(cleaned.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(cleaned[1]?.toolCalls).toBeUndefined();
  });

  it("caps oversized tool results with a head and tail preview", () => {
    const serialized = JSON.stringify({
      toolCallId: "tc_1",
      name: "any_tool",
      ok: true,
      output: { data: `START-${"x".repeat(4000)}-END` },
    });
    const capped = capToolContent(serialized, 800);
    expect(capped.length).toBeLessThanOrEqual(900);
    const parsed = JSON.parse(capped) as Record<string, unknown>;
    expect(parsed.ok).toBe(true);
    expect(parsed.truncated).toBe(true);
    expect(parsed.outputPreview).toContain("START-");
    expect(parsed.outputPreview).toContain("-END");
    expect(parsed.outputPreview).toContain("[truncated");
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
    for (const message of [
      "Ollama /api/chat stream error: context window exceeded",
      "This model's maximum context length is 32768 tokens",
      "prompt is too long",
    ]) {
      expect(isContextOverflowError(new Error(message))).toBe(true);
    }
    expect(isContextOverflowError(new Error("Connection refused"))).toBe(false);
  });
});
