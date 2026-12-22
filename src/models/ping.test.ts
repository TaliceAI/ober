import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeConfig } from "../config/store.ts";
import { DEFAULT_PING_BASE_URL, discoverPing, PingProvider } from "./ping.ts";
import { ModelSelectionService } from "./selection-service.ts";

const originalFetch = globalThis.fetch;
const tempDirs: string[] = [];

function mockFetch(
  handler: (url: string, init?: RequestInit) => Promise<Response>,
): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init)) as typeof fetch;
}

const PING_MODELS_BODY = {
  object: "list",
  data: [
    {
      id: "inkling-2-mini",
      object: "model",
      owned_by: "pmndre-ping",
      max_model_len: 32768,
      context_length: 16384,
      meta: { title: "Inkling-2-Mini", state: "unloaded" },
    },
  ],
};

function sseStream(events: unknown[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const event of events) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify(event)}\n\n`),
        );
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
}

afterEach(async () => {
  globalThis.fetch = originalFetch;
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Ping provider", () => {
  it("defaults to the local Ping endpoint and keeps it in config", () => {
    const config = normalizeConfig({}, {});
    expect(config.providers.ping.baseUrl).toBe(DEFAULT_PING_BASE_URL);
    expect(
      normalizeConfig(
        {
          harnessModel: { provider: "ping", model: "inkling-2-mini" },
          providers: { ping: { baseUrl: "http://127.0.0.1:9999/v1/" } },
        },
        {},
      ),
    ).toMatchObject({
      harnessModel: { provider: "ping", model: "inkling-2-mini" },
      providers: { ping: { baseUrl: "http://127.0.0.1:9999/v1" } },
    });
  });

  it("discovers models with context window and load state", async () => {
    mockFetch(async (url) => {
      expect(url).toBe(`${DEFAULT_PING_BASE_URL}/models`);
      return Response.json(PING_MODELS_BODY);
    });
    const result = await discoverPing({ baseUrl: DEFAULT_PING_BASE_URL });
    expect(result.running).toBe(true);
    expect(result.models).toEqual([
      {
        id: "inkling-2-mini",
        title: "Inkling-2-Mini",
        contextWindow: 16384,
        state: "unloaded",
      },
    ]);
  });

  it("reports an offline server instead of throwing", async () => {
    mockFetch(async () => {
      throw new Error("connect ECONNREFUSED");
    });
    const result = await discoverPing({ baseUrl: DEFAULT_PING_BASE_URL });
    expect(result.running).toBe(false);
    expect(result.models).toEqual([]);
    expect(result.detail).toContain("ECONNREFUSED");
  });

  it("streams chat completions without auth and assembles tool calls", async () => {
    let captured: { url?: string; auth?: string | null; body?: any } = {};
    mockFetch(async (url, init) => {
      captured = {
        url,
        auth: new Headers(init?.headers).get("Authorization"),
        body: JSON.parse(String(init?.body)),
      };
      return new Response(
        sseStream([
          { choices: [{ delta: { content: "Hi" } }] },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      function: { name: "list_files", arguments: '{"pa' },
                    },
                  ],
                },
              },
            ],
          },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, function: { arguments: 'th":"."}' } },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 7 },
          },
        ]),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );
    });

    const provider = new PingProvider({ model: "inkling-2-mini" });
    expect(provider.name).toBe("ping:inkling-2-mini");
    // Never guessed: undefined until the server reports it.
    expect(provider.contextWindow).toBeUndefined();

    const response = await provider.generate({
      messages: [{ id: "m1", role: "user", content: "List", createdAt: 1 }],
      systemPrompt: "sys",
      tools: [{ name: "list_files", description: "List project files" }],
      onToken: () => {},
    });

    expect(captured.url).toBe(`${DEFAULT_PING_BASE_URL}/chat/completions`);
    expect(captured.auth).toBeNull();
    expect(captured.body.model).toBe("inkling-2-mini");
    expect(response.text).toBe("Hi");
    expect(response.toolCalls).toHaveLength(1);
    expect(response.toolCalls![0]!.name).toBe("list_files");
    expect(response.toolCalls![0]!.args).toEqual({ path: "." });
    expect(response.toolCalls![0]!.id).toStartWith("ping_tc_");
    expect(response.usage).toEqual({
      inputTokens: 100,
      outputTokens: 7,
      estimatedCostUsd: 0,
    });
  });

  it("health check reports whether the model is served", async () => {
    mockFetch(async () => Response.json(PING_MODELS_BODY));
    const ok = await new PingProvider({
      model: "inkling-2-mini",
    }).healthCheck();
    expect(ok.ok).toBe(true);
    const missing = await new PingProvider({ model: "nope" }).healthCheck();
    expect(missing.ok).toBe(false);
    expect(missing.detail).toContain("inkling-2-mini");
  });

  it("selection service activates Ping as a local harness model", async () => {
    const dir = await mkdtemp(join(tmpdir(), "talice-ober-ping-test-"));
    tempDirs.push(dir);
    mockFetch(async () => Response.json(PING_MODELS_BODY));

    const service = new ModelSelectionService({ configDir: dir, env: {} });
    await service.initialize();
    await service.discoverLocalPing();
    const { service: active, state } = await service.selectHarnessModel({
      provider: "ping",
      model: "inkling-2-mini",
    });

    expect(active.id).toBe("local-ping");
    expect(active.locality).toBe("local");
    expect(active.baseUrl).toBe(DEFAULT_PING_BASE_URL);
    // Context window comes from discovery, not the default.
    expect(active.provider.contextWindow).toBe(16384);
    expect(state.config.harnessModel).toEqual({
      provider: "ping",
      model: "inkling-2-mini",
    });
    expect(service.getConfiguredModelsSnapshot().harnessModel.locality).toBe(
      "local",
    );
  });
});
