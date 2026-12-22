import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoop } from "./loop.ts";
import { SessionStore } from "./session-store.ts";
import { createCoreToolRegistry } from "./tools/index.ts";
import type { AgentEvent, ModelProvider, ModelResponse } from "./types.ts";

const REQUEST = { systemPrompt: "You are Talice OBER.", tools: [] };
let projectDir: string;
let store: SessionStore;

beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), "ober-session-"));
  store = new SessionStore(projectDir);
});
afterEach(() => rmSync(projectDir, { recursive: true, force: true }));

const fileOf = (id: string) => join(store.dir, `${id}.jsonl`);

function providerOf(...replies: Array<ModelResponse | Error>): ModelProvider {
  return {
    name: "fake",
    generate: async () => {
      const reply = replies.shift() ?? { text: "done" };
      if (reply instanceof Error) throw reply;
      return reply;
    },
  } as unknown as ModelProvider;
}

describe("SessionStore", () => {
  it("creates nothing until the first message, then ignores itself in git", () => {
    const session = store.create();
    session.save("turn");
    expect(existsSync(join(projectDir, ".ober"))).toBe(false);
    session.addMessage("user", "Make a\nvideo");
    expect(readFileSync(join(projectDir, ".ober/.gitignore"), "utf8")).toBe(
      "*\n",
    );
    expect(store.list()).toMatchObject([
      { id: session.sessionId, title: "Make a video" },
    ]);
  });

  it("restores the same history, view, summary and checkpoints", () => {
    const session = store.create();
    for (const text of ["one", "two", "three"]) {
      session.save("turn");
      session.addMessage("user", text);
      session.addMessage("assistant", `reply ${text} ${"z".repeat(500)}`);
    }
    const request = session.manualSummary(REQUEST)!;
    session.addSummary(request, "SUMMARY", { apply: true });
    session.addMessage("user", "after the last memento");

    const loaded = store.load(session.sessionId);
    expect(loaded.getMessages()).toEqual(session.getMessages());
    expect(loaded.prepare(REQUEST).messages).toEqual(
      session.prepare(REQUEST).messages,
    );
    expect(loaded.mementos.list()).toEqual(session.mementos.list());
    expect(loaded.turnCheckpoints()).toEqual(session.turnCheckpoints());

    loaded.restore(loaded.turnCheckpoints()[1]!.memento, "rewind");
    const again = store.load(session.sessionId);
    expect(again.prepare(REQUEST).messages).toEqual(
      loaded.prepare(REQUEST).messages,
    );
  });

  it("drops a partial last line and keeps appending", () => {
    const session = store.create();
    session.addMessage("user", "hello");
    appendFileSync(fileOf(session.sessionId), '{"type":"entry","mess');
    const loaded = store.load(session.sessionId);
    loaded.addMessage("assistant", "hi");
    expect(
      store
        .load(session.sessionId)
        .getMessages()
        .map((m) => m.content),
    ).toEqual(["hello", "hi"]);
  });

  it("reports damaged files, unknown ids and linked folders", () => {
    const session = store.create();
    session.addMessage("user", "hello");
    appendFileSync(fileOf(session.sessionId), "broken\n");
    expect(() => store.load(session.sessionId)).toThrow("damaged at line");
    expect(() => store.load("ses_missing")).toThrow("was not found");
    expect(() => store.load("../../etc/passwd")).toThrow("Invalid session id");

    const other = mkdtempSync(join(tmpdir(), "ober-linked-"));
    mkdirSync(join(other, "sessions"));
    rmSync(join(projectDir, ".ober"), { recursive: true });
    symlinkSync(other, join(projectDir, ".ober"));
    expect(() => store.list()).toThrow("symbolic link");
    rmSync(other, { recursive: true });
  });

  it("reports a write failure once and keeps the session usable", () => {
    writeFileSync(join(projectDir, ".ober"), "a file, not a folder");
    const errors: string[] = [];
    const session = new SessionStore(projectDir, {
      onError: (error) => errors.push(error.message),
    }).create();
    session.addMessage("user", "one");
    session.addMessage("assistant", "two");
    expect(errors).toHaveLength(1);
    expect(session.getMessages()).toHaveLength(2);
  });
});

describe("AgentLoop session commands", () => {
  function loopWith(provider: ModelProvider) {
    const events: AgentEvent[] = [];
    const loop = new AgentLoop({
      provider,
      projectDir,
      session: store.create(),
      logger: false,
      workbench: false,
      tools: createCoreToolRegistry(),
    });
    loop.onEvent((event) => {
      events.push(event);
    });
    return { loop, events };
  }

  it("compacts with a summary and reports it", async () => {
    const { loop, events } = loopWith(
      providerOf(
        { text: `a ${"long ".repeat(200)}` },
        { text: "b" },
        { text: "- short summary" },
      ),
    );
    await loop.runTurn("first");
    await loop.runTurn("second");
    const result = await loop.compact();
    expect(result.afterTokens).toBeLessThan(result.beforeTokens);
    expect(events.at(-1)).toMatchObject({
      type: "context:compacted",
      reason: "manual",
    });
  });

  it("leaves the session unchanged when the summary fails", async () => {
    const { loop } = loopWith(
      providerOf({ text: "a" }, { text: "b" }, new Error("offline")),
    );
    await loop.runTurn("first");
    await loop.runTurn("second");
    const before = loop.session.prepare(REQUEST).messages;
    await expect(loop.compact()).rejects.toThrow("offline");
    expect(loop.session.prepare(REQUEST).messages).toEqual(before);
    await expect(loop.compact({ tags: ["tool:nope"] })).rejects.toThrow(
      "Nothing is tagged",
    );
  });

  it("requires approval again after a rewind when a plan exists", async () => {
    const { loop } = loopWith(providerOf());
    await loop.runTurn("first");
    writeFileSync(join(projectDir, "PLAN.md"), "# Plan\n\n- [ ] Task\n");
    await loop.runTurn("continue");
    expect(loop.planStatus).toBe("approved");
    await loop.rewind(loop.session.turnCheckpoints()[1]!.memento);
    expect(loop.planStatus).toBe("pending_approval");
  });

  it("blocks file tools from writing session data", async () => {
    const { loop } = loopWith(
      providerOf({
        toolCalls: [
          {
            id: "c1",
            name: "write_file",
            args: { path: ".OBER/x.jsonl", content: "x" },
          },
        ],
      } as ModelResponse),
    );
    await loop.runTurn("first");
    expect(existsSync(join(projectDir, ".OBER/x.jsonl"))).toBe(false);
    expect(JSON.stringify(loop.session.getMessages())).toContain(
      "session data",
    );
  });
});
