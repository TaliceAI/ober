import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeConfig } from "../config/store.ts";
import {
  DEFAULT_OMLX_BASE_URL,
  discoverOmlx,
  isOmlxTextModel,
  OmlxProvider,
  resolveOmlxBaseUrl,
} from "./omlx.ts";
import { ModelSelectionService } from "./selection-service.ts";

const originalFetch = globalThis.fetch;
const tempDirs: string[] = [];

function mockFetch(
  handler: (url: string, init?: RequestInit) => Promise<Response>,
): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init)) as typeof fetch;
}

const OMLX_MODELS_BODY = {
  object: "list",
  data: [
    {
      id: "Qwen3-8B-4bit",
      object: "model",
      owned_by: "omlx",
      model_type: "llm",
      max_model_len: 65536,
    },
    {
      id: "Qwen2.5-VL-7B-Instruct-4bit",
      object: "model",
      owned_by: "omlx",
      model_type: "vlm",
      context_length: 32768,
    },
    {
      id: "bge-m3-mlx",
      object: "model",
      owned_by: "omlx",
      model_type: "embedding",
    },
    {
      id: "bge-reranker-v2-m3",
      object: "model",
      owned_by: "omlx",
      model_type: "rerank",
    },
    {
      id: "whisper-large-v3-turbo",
      object: "model",
      owned_by: "omlx",
      model_type: "audio",
    },
    {
      id: "kokoro-82m-tts",
      object: "model",
      owned_by: "omlx",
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

describe("oMLX provider", () => {
  it("defaults to the local oMLX endpoint, normalizes /v1, and persists config", () => {
    const config = normalizeConfig({}, {});
    expect(config.providers.omlx.baseUrl).toBe(DEFAULT_OMLX_BASE_URL);

    expect(resolveOmlxBaseUrl(undefined, {})).toBe(DEFAULT_OMLX_BASE_URL);
    expect(resolveOmlxBaseUrl("http://127.0.0.1:8000", {})).toBe(
      "http://127.0.0.1:8000/v1",
    );
    expect(resolveOmlxBaseUrl("http://127.0.0.1:8000/", {})).toBe(
      "http://127.0.0.1:8000/v1",
    );
    expect(resolveOmlxBaseUrl("http://localhost:8088/v1/", {})).toBe(
      "http://localhost:8088/v1",
    );
    expect(
      resolveOmlxBaseUrl(undefined, {
        OMLX_BASE_URL: "http://127.0.0.1:9001",
      }),
    ).toBe("http://127.0.0.1:9001/v1");

    expect(
      normalizeConfig(
        {
          harnessModel: { provider: "omlx", model: "Qwen3-8B-4bit" },
          providers: { omlx: { baseUrl: "http://127.0.0.1:8123/" } },
        },
        {},
      ),
    ).toMatchObject({
      harnessModel: { provider: "omlx", model: "Qwen3-8B-4bit" },
      providers: { omlx: { baseUrl: "http://127.0.0.1:8123/v1" } },
    });
  });

  it("filters chat/VLM models from embedding, rerank, and audio models", () => {
    expect(isOmlxTextModel({ id: "Qwen3-8B-4bit", model_type: "llm" })).toBe(
      true,
    );
    expect(isOmlxTextModel({ id: "Qwen2.5-VL-7B", model_type: "vlm" })).toBe(
      true,
    );
    expect(isOmlxTextModel({ id: "my-custom-alias" })).toBe(true);
    expect(isOmlxTextModel({ id: "bge-m3-mlx", model_type: "embedding" })).toBe(
      false,
    );
    expect(
      isOmlxTextModel({ id: "reranker-model", model_type: "rerank" }),
    ).toBe(false);
    expect(
      isOmlxTextModel({ id: "whisper-large-v3", model_type: "audio" }),
    ).toBe(false);
    expect(isOmlxTextModel({ id: "kokoro-82m-tts" })).toBe(false);
    expect(isOmlxTextModel({ id: "qwen3-asr-0.6b" })).toBe(false);
  });

  it("discovers models with context window and model type, filtering non-chat models into textModels", async () => {
    mockFetch(async (url, init) => {
      expect(url).toBe(`${DEFAULT_OMLX_BASE_URL}/models`);
      expect(new Headers(init?.headers).get("Authorization")).toBeNull();
      return Response.json(OMLX_MODELS_BODY);
    });

    const result = await discoverOmlx({
      baseUrl: DEFAULT_OMLX_BASE_URL,
      apiKey: "",
    });
    expect(result.running).toBe(true);
    expect(result.authRequired).toBe(false);
    expect(result.models).toHaveLength(6);
    expect(result.textModels).toEqual([
      {
        id: "Qwen3-8B-4bit",
        ownedBy: "omlx",
        modelType: "llm",
        contextWindow: 65536,
        isTextModel: true,
      },
      {
        id: "Qwen2.5-VL-7B-Instruct-4bit",
        ownedBy: "omlx",
        modelType: "vlm",
        contextWindow: 32768,
        isTextModel: true,
      },
    ]);
  });

  it("distinguishes authentication-required (401/403) from offline servers", async () => {
    mockFetch(async () => {
      return Response.json({ detail: "Invalid API key" }, { status: 401 });
    });

    const authBlocked = await discoverOmlx({
      baseUrl: DEFAULT_OMLX_BASE_URL,
      apiKey: "",
    });
    expect(authBlocked.running).toBe(true);
    expect(authBlocked.authRequired).toBe(true);
    expect(authBlocked.textModels).toEqual([]);
    expect(authBlocked.detail).toContain("OMLX_API_KEY");

    mockFetch(async () => {
      throw new Error("connect ECONNREFUSED");
    });

    const offline = await discoverOmlx({
      baseUrl: DEFAULT_OMLX_BASE_URL,
      apiKey: "",
    });
    expect(offline.running).toBe(false);
    expect(offline.authRequired).toBe(false);
    expect(offline.models).toEqual([]);
    expect(offline.detail).toContain("ECONNREFUSED");
  });

  it("streams chat completions with reasoning_content, tool calls, and optional Bearer auth", async () => {
    let captured: { url?: string; auth?: string | null; body?: any } = {};
    mockFetch(async (url, init) => {
      captured = {
        url,
        auth: new Headers(init?.headers).get("Authorization"),
        body: JSON.parse(String(init?.body)),
      };
      return new Response(
        sseStream([
          {
            choices: [
              { delta: { reasoning_content: "Inspecting workspace." } },
            ],
          },
          { choices: [{ delta: { content: "Checking files." } }] },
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
          },
          {
            choices: [],
            usage: { prompt_tokens: 180, completion_tokens: 24 },
          },
        ]),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );
    });

    const provider = new OmlxProvider({
      model: "Qwen3-8B-4bit",
      baseUrl: "http://127.0.0.1:8000",
      apiKey: "omlx_local_secret",
    });
    expect(provider.name).toBe("omlx:Qwen3-8B-4bit");
    expect(provider.baseUrl).toBe(DEFAULT_OMLX_BASE_URL);
    // Never guessed: undefined until the server reports it.
    expect(provider.contextWindow).toBeUndefined();

    const streamed: string[] = [];
    const thinkingStream: string[] = [];
    const toolDeltas: Array<{ index: number; name?: string }> = [];
    const response = await provider.generate({
      messages: [{ id: "m1", role: "user", content: "List", createdAt: 1 }],
      systemPrompt: "sys",
      tools: [{ name: "list_files", description: "List project files" }],
      onToken: (tok) => streamed.push(tok),
      onThinking: (delta) => thinkingStream.push(delta),
      onToolCallDelta: (delta) => toolDeltas.push(delta),
    });

    expect(captured.url).toBe(`${DEFAULT_OMLX_BASE_URL}/chat/completions`);
    expect(captured.auth).toBe("Bearer omlx_local_secret");
    expect(captured.body.model).toBe("Qwen3-8B-4bit");
    expect(captured.body.stream_options).toEqual({ include_usage: true });
    expect(streamed.join("")).toBe("Checking files.");
    expect(thinkingStream).toEqual(["Inspecting workspace."]);
    // Fires once when tool name arrives, not again on subsequent argument-only chunks
    expect(toolDeltas).toEqual([{ index: 0, name: "list_files" }]);
    expect(response.text).toBe("Checking files.");
    expect(response.thinking).toBe("Inspecting workspace.");
    expect(response.toolCalls).toHaveLength(1);
    expect(response.toolCalls![0]!.name).toBe("list_files");
    expect(response.toolCalls![0]!.args).toEqual({ path: "." });
    expect(response.toolCalls![0]!.id).toStartWith("omlx_tc_");
    expect(response.usage).toEqual({
      inputTokens: 180,
      outputTokens: 24,
      estimatedCostUsd: 0,
    });
  });

  it("health check reports served models, missing models, and auth failures", async () => {
    mockFetch(async () => Response.json(OMLX_MODELS_BODY));
    const ok = await new OmlxProvider({
      model: "Qwen3-8B-4bit",
      apiKey: "",
    }).healthCheck();
    expect(ok.ok).toBe(true);

    const missing = await new OmlxProvider({
      model: "nope",
      apiKey: "",
    }).healthCheck();
    expect(missing.ok).toBe(false);
    expect(missing.detail).toContain("Qwen3-8B-4bit");

    mockFetch(async () =>
      Response.json({ detail: "Unauthorized" }, { status: 401 }),
    );
    const authFail = await new OmlxProvider({
      model: "Qwen3-8B-4bit",
      apiKey: "",
    }).healthCheck();
    expect(authFail.ok).toBe(false);
    expect(authFail.detail).toContain("OMLX_API_KEY");
  });

  it("selection service activates oMLX as a local harness model with discovered context window and auth.json key", async () => {
    const dir = await mkdtemp(join(tmpdir(), "talice-ober-omlx-test-"));
    tempDirs.push(dir);
    const captured: { auth: string | null } = { auth: null };
    mockFetch(async (_url, init) => {
      captured.auth = new Headers(init?.headers).get("Authorization");
      return Response.json(OMLX_MODELS_BODY);
    });

    const service = new ModelSelectionService({ configDir: dir, env: {} });
    await service.initialize();
    await service.configureOmlxApiKey("omlx_stored_key_4321");

    const discovery = await service.discoverLocalOmlx();
    expect(discovery.running).toBe(true);
    expect(captured.auth).toBe("Bearer omlx_stored_key_4321");

    const { service: active, state } = await service.selectHarnessModel({
      provider: "omlx",
      model: "Qwen3-8B-4bit",
    });

    expect(active.id).toBe("local-omlx");
    expect(active.locality).toBe("local");
    expect(active.baseUrl).toBe(DEFAULT_OMLX_BASE_URL);
    // Context window comes from discovery, not the default.
    expect(active.provider.contextWindow).toBe(65536);
    expect(state.config.harnessModel).toEqual({
      provider: "omlx",
      model: "Qwen3-8B-4bit",
    });
    expect(service.getConfiguredModelsSnapshot()).toMatchObject({
      harnessModel: {
        provider: "omlx",
        model: "Qwen3-8B-4bit",
        locality: "local",
      },
      providers: {
        omlx: { baseUrl: DEFAULT_OMLX_BASE_URL },
      },
    });

    // API key stays in auth.json, never in config.json.
    const configRaw = await readFile(service.store.configPath, "utf8");
    expect(configRaw).not.toContain("omlx_stored_key_4321");
    const authJson = JSON.parse(await readFile(service.store.authPath, "utf8"));
    expect(authJson.omlx.apiKey).toBe("omlx_stored_key_4321");
  });
});
