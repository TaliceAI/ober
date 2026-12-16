import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoop } from "../loop.ts";
import type {
  AgentEvent,
  ModelProvider,
  ModelResponse,
  QuestionRequest,
} from "../types.ts";
import { createCoreToolRegistry } from "./index.ts";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "talice-gaffer-ask-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("ask_question tool", () => {
  it("is registered in default tool registry", () => {
    const registry = createCoreToolRegistry();
    expect(registry.has("ask_question")).toBe(true);
    const tool = registry.get("ask_question");
    expect(tool?.category).toBe("interaction");
  });

  it("handles select questions with string and object options", async () => {
    const registry = createCoreToolRegistry();
    let capturedRequest: QuestionRequest | null = null;

    const result = await registry.execute(
      {
        id: "tc_select",
        name: "ask_question",
        args: {
          question: "Which aspect ratio should we render?",
          options: [
            "16:9",
            {
              label: "9:16 Vertical",
              description: "Best for Shorts/Reels",
              value: "9:16",
            },
          ],
        },
      },
      {
        sessionId: "ses_test",
        askQuestion: async (request) => {
          capturedRequest = request;
          return {
            questionId: request.id,
            type: request.type,
            answer: request.options![1]!.value!,
            selectedIndex: 1,
            selectedOption: request.options![1],
          };
        },
      },
    );

    expect(result.ok).toBe(true);
    expect(capturedRequest).not.toBeNull();
    expect(capturedRequest!.type).toBe("select");
    expect(capturedRequest!.options).toEqual([
      { label: "16:9", value: "16:9" },
      {
        label: "9:16 Vertical",
        description: "Best for Shorts/Reels",
        value: "9:16",
      },
    ]);

    const output = result.output as {
      answer: string;
      selectedIndex: number;
      cancelled: boolean;
    };
    expect(output.answer).toBe("9:16");
    expect(output.selectedIndex).toBe(1);
    expect(output.cancelled).toBe(false);
  });

  it("handles open text questions", async () => {
    const registry = createCoreToolRegistry();
    let capturedRequest: QuestionRequest | null = null;

    const result = await registry.execute(
      {
        id: "tc_text",
        name: "ask_question",
        args: {
          question: "What title should appear on the intro card?",
          type: "text",
          placeholder: "e.g., Prime Factorization Explained",
        },
      },
      {
        sessionId: "ses_test",
        askQuestion: async (request) => {
          capturedRequest = request;
          return {
            questionId: request.id,
            type: "text",
            answer: "Prime Numbers Made Simple",
          };
        },
      },
    );

    expect(result.ok).toBe(true);
    expect(capturedRequest!.type).toBe("text");
    expect(capturedRequest!.placeholder).toBe(
      "e.g., Prime Factorization Explained",
    );
    expect((result.output as { answer: string }).answer).toBe(
      "Prime Numbers Made Simple",
    );
  });

  it("returns clean errors when handler is missing or select has no options", async () => {
    const registry = createCoreToolRegistry();

    const noHandlerRes = await registry.execute(
      {
        id: "tc_no_handler",
        name: "ask_question",
        args: { question: "What style?" },
      },
      { sessionId: "ses_test" },
    );
    expect(noHandlerRes.ok).toBe(false);
    expect(noHandlerRes.error).toContain("no interactive question handler");

    const emptySelectRes = await registry.execute(
      {
        id: "tc_empty_select",
        name: "ask_question",
        args: { question: "Pick one", type: "select", options: [] },
      },
      {
        sessionId: "ses_test",
        askQuestion: async (req) => ({
          questionId: req.id,
          type: req.type,
          answer: "",
        }),
      },
    );
    expect(emptySelectRes.ok).toBe(false);
    expect(emptySelectRes.error).toContain("non-empty options");
  });

  it("integrates with AgentLoop events, tool loop, and session logging", async () => {
    const projectDir = await createTempDir();
    const events: AgentEvent[] = [];
    let step = 0;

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
                id: "call_q1",
                name: "ask_question",
                args: {
                  question: "Choose narration tone:",
                  type: "select",
                  options: ["Energetic", "Calm documentary"],
                },
              },
            ],
          };
        }

        const lastToolMsg = input.messages.at(-1);
        expect(lastToolMsg?.role).toBe("tool");
        expect(lastToolMsg?.content).toContain("Calm documentary");

        return {
          text: "Great, proceeding with Calm documentary narration.",
          done: true,
        };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      workbench: { initialTools: ["ask_question"] },
      askQuestion: async (request) => ({
        questionId: request.id,
        type: request.type,
        answer: "Calm documentary",
        selectedIndex: 1,
        selectedOption: request.options?.[1],
      }),
    });
    loop.onEvent((event) => events.push(event));

    const result = await loop.runTurn("Make an explainer video.");
    loop.close("test-exit");

    expect(result.ok).toBe(true);
    expect(result.steps).toBe(2);
    expect(result.finalText).toBe(
      "Great, proceeding with Calm documentary narration.",
    );
    expect(events.some((e) => e.type === "question:ask")).toBe(true);
    expect(events.some((e) => e.type === "question:answered")).toBe(true);

    const logContent = await readFile(loop.logger!.filePath, "utf8");
    expect(logContent).toContain("[question:ask]");
    expect(logContent).toContain("[question:answered]");
    expect(logContent).toContain("Calm documentary");
  });
});
