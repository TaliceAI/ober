import { describe, expect, it } from "bun:test";
import type { ModelProvider, ModelResponse } from "../types.ts";
import {
  createMessage,
  Level,
  SessionContext,
  summarize,
  tagToolCalls,
  type SummaryRequest,
} from "./index.ts";

const REQUEST = { systemPrompt: "You are Talice OBER.", tools: [] };
type ModelRequest = Parameters<ModelProvider["generate"]>[0];
let callCount = 0;

function addCommand(session: SessionContext, command: string, stdout = "ok") {
  const id = `call_${(callCount += 1)}`;
  const calls = [{ id, name: "run_command", args: { command } }];
  session.append(
    [
      createMessage("assistant", "", { toolCalls: calls }),
      createMessage(
        "tool",
        JSON.stringify({
          toolCallId: id,
          name: "run_command",
          ok: true,
          output: { exitCode: 0, stdout },
        }),
        { toolCallId: id, toolName: "run_command" },
      ),
    ],
    tagToolCalls(calls, { projectDir: "/p", sideEffectsOf: () => "mutating" }),
  );
}

function longSession(steps = 200): SessionContext {
  const session = new SessionContext();
  session.setLimits({ contextWindow: 16_384, maxOutputTokens: 512 });
  session.addMessage("user", "Make a video about wine.");
  for (let i = 0; i < steps; i += 1) {
    addCommand(
      session,
      `render --shot ${i} --out shots/${i}.mp4`,
      "x".repeat(300),
    );
  }
  return session;
}

const textOf = (session: SessionContext) =>
  session
    .prepare(REQUEST)
    .messages.map((m) => m.content + JSON.stringify(m.toolCalls ?? ""))
    .join("\n");

function providerOf(
  reply: (request: ModelRequest, call: number) => ModelResponse,
) {
  const requests: ModelRequest[] = [];
  const provider = {
    name: "fake",
    generate: async (request: ModelRequest) => {
      requests.push(request);
      return reply(request, requests.length);
    },
  } as unknown as ModelProvider;
  return { provider, requests };
}

describe("LLM summaries in a session", () => {
  it("asks for none while the session fits or the window is unknown", () => {
    expect(longSession(3).pendingSummary(REQUEST)).toBeUndefined();
    const unknown = longSession();
    unknown.setLimits({});
    expect(unknown.pendingSummary(REQUEST)).toBeUndefined();
  });

  it("replaces old steps with the summary and keeps user messages", () => {
    const session = longSession();
    const pending = session.pendingSummary(REQUEST)!;
    expect(pending.entries.some((e) => e.tags.has("user"))).toBe(false);
    expect(pending.maxTokens).toBeLessThan(pending.acceptTokens);

    expect(session.addSummary(pending, "- shots 0-150 rendered")).toBe(true);
    const text = textOf(session);
    expect(text.split("- shots 0-150 rendered")).toHaveLength(2);
    expect(text).toContain("Make a video about wine.");
    expect(text).not.toContain("--shot 0 ");
    expect(text).toContain("--shot 199 ");
    expect(session.getMessages()).toHaveLength(401);
  });

  it("extends the earlier summary with newer work only", () => {
    const session = longSession();
    const first = session.pendingSummary(REQUEST)!;
    session.addSummary(first, "FIRST");
    session.prepare(REQUEST);
    for (let i = 200; i < 400; i += 1) {
      addCommand(session, `render --shot ${i}`, "x".repeat(300));
    }
    const second = session.pendingSummary(REQUEST)!;
    expect(second.previous).toBe("FIRST");
    const covered = new Set(first.entries.map((e) => e.seq));
    expect(second.entries.some((e) => covered.has(e.seq))).toBe(false);

    session.addSummary(second, "SECOND");
    const text = textOf(session);
    expect(text).toContain("SECOND");
    expect(text).not.toContain("FIRST");
  });

  it("rejects empty and oversized summaries, and still fits without one", () => {
    const session = longSession();
    const pending = session.pendingSummary(REQUEST)!;
    expect(session.addSummary(pending, undefined)).toBe(false);
    expect(session.addSummary(pending, "y".repeat(200_000))).toBe(false);
    const prepared = session.prepare(REQUEST);
    expect(prepared.afterTokens).toBeLessThan(prepared.budget.maxInputTokens);
  });

  it("applies a manual summary at once and restores the detail on request", () => {
    const session = longSession(6);
    const before = session.save();
    const full = textOf(session);
    const request = session.manualSummary(REQUEST)!;
    expect(session.addSummary(request, "MANUAL", { apply: true })).toBe(true);
    expect(textOf(session)).toContain("MANUAL");
    expect(textOf(session)).toContain("--shot 5 ");
    expect(textOf(session)).not.toContain("--shot 1 ");

    // Shortening by tag must not bring summarized steps back.
    session.compact({ any: ["tool:run_command"] }, Level.Digest);
    expect(textOf(session)).not.toContain("--shot 1 ");

    session.restore(before, "expand");
    expect(textOf(session)).toBe(full);
  });
});

describe("manual summary size", () => {
  it("is rejected when its wrapper makes a short session longer", () => {
    const session = new SessionContext();
    for (const text of ["a", "b"]) {
      session.addMessage("user", text);
      session.addMessage("assistant", `A short answer to ${text}.`);
    }
    const before = textOf(session);
    const request = session.manualSummary(REQUEST)!;
    const text = "y".repeat((request.acceptTokens - 1) * 3);
    expect(session.addSummary(request, text, { apply: true })).toBe(false);
    expect(textOf(session)).toBe(before);
  });
});

describe("rewind", () => {
  it("returns to the point before a message, including its summary", () => {
    const session = new SessionContext();
    const turn = (text: string) => {
      session.save("turn");
      session.addMessage("user", text);
      session.addMessage("assistant", `answer to ${text}`);
    };
    turn("first");
    turn("second");
    turn("third");
    expect(session.turnCheckpoints().map((c) => c.prompt)).toEqual([
      "first",
      "second",
      "third",
    ]);

    const request = session.manualSummary(REQUEST);
    if (request) session.addSummary(request, "S", { apply: true });
    session.restore(session.turnCheckpoints()[1]!.memento, "rewind");

    const text = textOf(session);
    expect(text).toContain("answer to first");
    expect(text).not.toContain("second");
    expect(text).toContain("The session was rewound");
    expect(session.turnCheckpoints().map((c) => c.prompt)).toEqual(["first"]);
    expect(session.getMessages()).toHaveLength(7);
  });
});

describe("summarize", () => {
  const requestOf = (steps: number): SummaryRequest => ({
    entries: longSession(steps).query({ any: ["tool:run_command"] }),
    maxTokens: 200,
    acceptTokens: 10_000,
  });

  it("splits long transcripts and carries the summary forward", async () => {
    const { provider, requests } = providerOf((_, call) => ({
      text: `summary ${call}`,
    }));
    const text = await summarize(requestOf(60), {
      provider,
      maxInputTokens: 4_000,
    });
    expect(requests.length).toBeGreaterThan(1);
    expect(text).toBe(`summary ${requests.length}`);
    expect(requests[1]!.messages[0]!.content).toContain("summary 1");
    for (const { messages, tools, systemPrompt } of requests) {
      expect(tools).toEqual([]);
      expect(messages[0]!.content.length + systemPrompt.length).toBeLessThan(
        4_000 * 3,
      );
    }
  });

  it("rejects truncated and empty output", async () => {
    for (const response of [
      { text: "cut off", doneReason: "length" },
      { text: "  " },
    ]) {
      const { provider } = providerOf(() => response as ModelResponse);
      expect(
        await summarize(requestOf(2), { provider, maxInputTokens: 8_000 }),
      ).toBeUndefined();
    }
  });
});
