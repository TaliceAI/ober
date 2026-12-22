import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_OLLAMA_MAX_OUTPUT_TOKENS,
  fetchOllamaContextWindow,
  OllamaProvider,
} from "./ollama.ts";
import { ModelSelectionService } from "./selection-service.ts";

const originalFetch = globalThis.fetch;
const originalEnvNumCtx = process.env.OLLAMA_NUM_CTX;
const originalEnvNumPredict = process.env.OLLAMA_NUM_PREDICT;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalEnvNumCtx === undefined) {
    delete process.env.OLLAMA_NUM_CTX;
  } else {
    process.env.OLLAMA_NUM_CTX = originalEnvNumCtx;
  }
  if (originalEnvNumPredict === undefined) {
    delete process.env.OLLAMA_NUM_PREDICT;
  } else {
    process.env.OLLAMA_NUM_PREDICT = originalEnvNumPredict;
  }
});

function createNdjsonStream(
  chunks: Array<Record<string, unknown>>,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(`${JSON.stringify(chunk)}\n`));
      }
      controller.close();
    },
  });
}

function mockFetch(
  handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): void {
  globalThis.fetch = Object.assign(handler, {
    preconnect: originalFetch.preconnect,
  }) as typeof fetch;
}

describe("OllamaProvider", () => {
  it("sends the reported window as options.num_ctx, omits it when unknown, and respects env / config overrides", async () => {
    delete process.env.OLLAMA_NUM_CTX;
    delete process.env.OLLAMA_NUM_PREDICT;
    let capturedBody: Record<string, unknown> | undefined;

    mockFetch(async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          message: { role: "assistant", content: "ok" },
          done: true,
          done_reason: "stop",
          prompt_eval_count: 100,
          eval_count: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const defaultProvider = new OllamaProvider({
      temperature: 0.4,
      contextWindow: 40_960,
    });
    expect(defaultProvider.numCtx).toBe(40_960);
    expect(defaultProvider.contextWindow).toBe(40_960);
    expect(defaultProvider.maxOutputTokens).toBe(
      DEFAULT_OLLAMA_MAX_OUTPUT_TOKENS,
    );

    await defaultProvider.generate({
      messages: [{ id: "m1", role: "user", content: "hi", createdAt: 1 }],
      systemPrompt: "sys",
      tools: [],
    });

    expect(capturedBody?.options).toEqual({
      num_ctx: 40_960,
      num_predict: DEFAULT_OLLAMA_MAX_OUTPUT_TOKENS,
      temperature: 0.4,
    });

    const unknownProvider = new OllamaProvider();
    expect(unknownProvider.contextWindow).toBeUndefined();
    await unknownProvider.generate({
      messages: [{ id: "m1", role: "user", content: "hi", createdAt: 1 }],
      systemPrompt: "sys",
      tools: [],
    });
    expect(capturedBody?.options).toEqual({
      num_predict: DEFAULT_OLLAMA_MAX_OUTPUT_TOKENS,
    });

    process.env.OLLAMA_NUM_CTX = "65536";
    process.env.OLLAMA_NUM_PREDICT = "4096";
    const envProvider = new OllamaProvider();
    expect(envProvider.numCtx).toBe(65536);
    expect(envProvider.contextWindow).toBe(65536);
    expect(envProvider.maxOutputTokens).toBe(4096);

    const explicitProvider = new OllamaProvider({
      numCtx: 8192,
      maxOutputTokens: 20000,
    });
    expect(explicitProvider.numCtx).toBe(8192);
    expect(explicitProvider.contextWindow).toBe(8192);
    // Clamped to at most 50% of numCtx so output cannot starve input context
    expect(explicitProvider.maxOutputTokens).toBe(4096);
  });

  it("captures thinking, doneReason, and token counts while streaming", async () => {
    mockFetch(
      async () =>
        new Response(
          createNdjsonStream([
            {
              message: { role: "assistant", thinking: "Step 1..." },
              done: false,
            },
            { message: { role: "assistant", content: "Hello" }, done: false },
            {
              message: { role: "assistant", content: " world" },
              done: true,
              done_reason: "stop",
              prompt_eval_count: 1200,
              eval_count: 42,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/x-ndjson" } },
        ),
    );

    const provider = new OllamaProvider();
    const streamed: string[] = [];
    const thinkingStream: string[] = [];
    const toolDeltas: Array<{ index: number; name?: string }> = [];
    const res = await provider.generate({
      messages: [{ id: "m1", role: "user", content: "hi", createdAt: 1 }],
      systemPrompt: "sys",
      tools: [],
      onToken: (delta) => streamed.push(delta),
      onThinking: (delta) => thinkingStream.push(delta),
      onToolCallDelta: (delta) => toolDeltas.push(delta),
    });

    expect(streamed.join("")).toBe("Hello world");
    expect(thinkingStream).toEqual(["Step 1..."]);
    expect(toolDeltas).toEqual([]);
    expect(res.text).toBe("Hello world");
    expect(res.thinking).toBe("Step 1...");
    expect(res.done).toBe(true);
    expect(res.doneReason).toBe("stop");
    expect(res.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 42,
      estimatedCostUsd: 0,
    });
  });

  it("marks prematurely ended streams without done:true as incomplete", async () => {
    mockFetch(
      async () =>
        new Response(
          createNdjsonStream([
            {
              message: { role: "assistant", thinking: "still thinking..." },
              done: false,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/x-ndjson" } },
        ),
    );

    const provider = new OllamaProvider();
    const res = await provider.generate({
      messages: [{ id: "m1", role: "user", content: "hi", createdAt: 1 }],
      systemPrompt: "sys",
      tools: [],
      onToken: () => {},
    });

    expect(res.text).toBe("");
    expect(res.thinking).toBe("still thinking...");
    expect(res.done).toBe(false);
    expect(res.doneReason).toBe("incomplete");
  });

  it("throws when Ollama emits an error chunk mid-stream", async () => {
    mockFetch(
      async () =>
        new Response(
          createNdjsonStream([
            { message: { role: "assistant", thinking: "hmm" }, done: false },
            { error: "context window exceeded" },
          ]),
          { status: 200, headers: { "Content-Type": "application/x-ndjson" } },
        ),
    );

    const provider = new OllamaProvider();
    await expect(
      provider.generate({
        messages: [{ id: "m1", role: "user", content: "hi", createdAt: 1 }],
        systemPrompt: "sys",
        tools: [],
        onToken: () => {},
      }),
    ).rejects.toThrow("Ollama /api/chat stream error: context window exceeded");
  });
});

describe("Ollama context window discovery", () => {
  const showBody = (parameters?: string) => ({
    parameters,
    model_info: {
      "general.architecture": "qwen35",
      "qwen35.context_length": 262144,
      "qwen35.embedding_length": 4096,
    },
  });

  it("reads the model's context_length and prefers a Modelfile num_ctx", async () => {
    let body: Record<string, unknown> = showBody();
    mockFetch(async () => Response.json(body));
    const query = () =>
      fetchOllamaContextWindow({ model: "m", baseUrl: "http://ollama" });

    expect(await query()).toBe(262144);
    body = showBody('temperature    0.7\nnum_ctx    16384\nstop    "x"');
    expect(await query()).toBe(16384);
    body = {};
    expect(await query()).toBeUndefined();
  });

  it("stays unknown while the server is down and resolves on a later retry", async () => {
    delete process.env.OLLAMA_NUM_CTX;
    const configDir = await mkdtemp(join(tmpdir(), "talice-ober-ollama-test-"));
    try {
      let online = false;
      const service = new ModelSelectionService({
        configDir,
        env: {},
        fetchOllamaContextWindowFn: async () => {
          if (!online) throw new Error("Connection refused");
          return 131072;
        },
      });
      await service.initialize();
      const offline = await service.resolveContextWindow();
      expect(offline.provider.contextWindow).toBeUndefined();

      online = true;
      const resolved = await service.resolveContextWindow();
      expect(resolved.provider.contextWindow).toBe(131072);
      expect(service.getState().activeService).toBe(resolved);
    } finally {
      await rm(configDir, { recursive: true, force: true });
    }
  });
});
