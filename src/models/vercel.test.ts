import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoop } from "../agent/loop.ts";
import { discoverOllama, isOllamaTextModel } from "./ollama.ts";
import { ModelSelectionService } from "./selection-service.ts";
import {
  FALLBACK_VERCEL_MODELS,
  VercelGatewayProvider,
  buildMediaGenerationCatalog,
  buildVercelHarnessGroups,
  clearVercelCatalogCache,
  groupConfiguredMediaModels,
  searchMediaCatalog,
  verifyVercelApiKey,
} from "./vercel.ts";

const originalFetch = globalThis.fetch;
const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "talice-ober-models-test-"));
  tempDirs.push(dir);
  return dir;
}

function mockFetch(
  handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): void {
  globalThis.fetch = Object.assign(handler, {
    preconnect: originalFetch.preconnect,
  }) as typeof fetch;
}

function createSseStream(events: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const evt of events) {
        controller.enqueue(encoder.encode(evt));
      }
      controller.close();
    },
  });
}

afterEach(async () => {
  globalThis.fetch = originalFetch;
  clearVercelCatalogCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Ollama text model filtering and discovery", () => {
  it("filters text completion models from embedding models", () => {
    expect(
      isOllamaTextModel({
        name: "ornith-1.5:9b",
        capabilities: ["tools", "thinking", "completion", "vision"],
      }),
    ).toBe(true);
    expect(
      isOllamaTextModel({
        name: "embeddinggemma-2:latest",
        capabilities: ["embedding", "vision", "audio"],
      }),
    ).toBe(false);
    expect(
      isOllamaTextModel({
        name: "nomic-embed-text:latest",
        details: { family: "nomic-bert" },
      }),
    ).toBe(false);
    expect(
      isOllamaTextModel({
        name: "qwen3:8b",
        details: { family: "qwen3" },
      }),
    ).toBe(true);
  });

  it("reports running Ollama with only text models listed, and detects offline / not-installed states", async () => {
    mockFetch(async () => {
      return new Response(
        JSON.stringify({
          models: [
            {
              name: "ornith-1.5:9b",
              details: { parameter_size: "9.0B", family: "qwen35" },
              capabilities: ["completion", "tools"],
            },
            {
              name: "embeddinggemma-2:latest",
              details: { family: "gemma" },
              capabilities: ["embedding"],
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const running = await discoverOllama({
      baseUrl: "http://127.0.0.1:11434",
      checkBinary: () => true,
    });
    expect(running.installed).toBe(true);
    expect(running.running).toBe(true);
    expect(running.models).toHaveLength(2);
    expect(running.textModels.map((m) => m.name)).toEqual(["ornith-1.5:9b"]);

    mockFetch(async () => {
      throw new Error("ECONNREFUSED");
    });

    const offline = await discoverOllama({
      baseUrl: "http://127.0.0.1:11434",
      checkBinary: () => true,
    });
    expect(offline.installed).toBe(true);
    expect(offline.running).toBe(false);
    expect(offline.textModels).toEqual([]);

    const missing = await discoverOllama({
      baseUrl: "http://127.0.0.1:11434",
      checkBinary: () => false,
    });
    expect(missing.installed).toBe(false);
    expect(missing.running).toBe(false);
  });
});

describe("VercelGatewayProvider & catalog", () => {
  it("streams text tokens, reasoning, tool calls, and token usage via OpenAI-compatible SSE", async () => {
    const captured: {
      auth: string | null;
      body?: Record<string, unknown>;
    } = { auth: null };

    mockFetch(async (_url, init) => {
      captured.auth = new Headers(init?.headers).get("Authorization");
      captured.body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        createSseStream([
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning: "Planning..." } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Hello " } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: "world" } }] })}\n\n`,
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      type: "function",
                      function: { name: "list_files", arguments: '{"path":' },
                    },
                  ],
                },
              },
            ],
          })}\n\n`,
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      function: { arguments: '"."}' },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 320, completion_tokens: 45 },
          })}\n\n`,
          "data: [DONE]\n\n",
        ]),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );
    });

    const provider = new VercelGatewayProvider({
      model: "openai/gpt-5",
      apiKey: "vck_test_123",
      contextWindow: 400_000,
      maxOutputTokens: 32_000,
    });

    const streamed: string[] = [];
    const response = await provider.generate({
      messages: [
        { id: "m1", role: "user", content: "List files", createdAt: 1 },
      ],
      systemPrompt: "sys",
      tools: [{ name: "list_files", description: "List project files" }],
      onToken: (delta) => streamed.push(delta),
    });

    expect(captured.auth).toBe("Bearer vck_test_123");
    expect(captured.body?.model).toBe("openai/gpt-5");
    expect(captured.body?.stream).toBe(true);
    expect(streamed.join("")).toBe("Hello world");
    expect(response.text).toBe("Hello world");
    expect(response.thinking).toBe("Planning...");
    expect(response.toolCalls).toEqual([
      { id: "call_1", name: "list_files", args: { path: "." } },
    ]);
    expect(response.done).toBe(false);
    expect(response.usage).toEqual({ inputTokens: 320, outputTokens: 45 });
  });

  it("verifies API key via /credits and reports authentication failure on 401", async () => {
    mockFetch(async (url) => {
      expect(String(url)).toEndWith("/credits");
      return new Response(JSON.stringify({ error: { message: "bad key" } }), {
        status: 401,
      });
    });

    const bad = await verifyVercelApiKey({ apiKey: "vck_bad" });
    expect(bad.ok).toBe(false);
    expect(bad.detail).toContain("authentication failed");

    mockFetch(
      async () =>
        new Response(JSON.stringify({ balance: "10.00" }), { status: 200 }),
    );
    const good = await verifyVercelApiKey({ apiKey: "vck_good" });
    expect(good.ok).toBe(true);
  });

  it("groups harness models into DeepSeek, GPT 5.x, and Gemini and supports media search + dynamic grouping", () => {
    const groups = buildVercelHarnessGroups(FALLBACK_VERCEL_MODELS);
    expect(groups.map((g) => g.label)).toEqual([
      "DeepSeek",
      "GPT 5.x",
      "Gemini",
    ]);
    expect(groups[0]!.models.every((m) => m.id.startsWith("deepseek/"))).toBe(
      true,
    );
    expect(
      groups[1]!.models.every((m) => m.id.startsWith("openai/gpt-5")),
    ).toBe(true);
    expect(
      groups[2]!.models.every((m) => m.id.startsWith("google/gemini")),
    ).toBe(true);

    const mediaCatalog = buildMediaGenerationCatalog(FALLBACK_VERCEL_MODELS);
    const videoMatches = searchMediaCatalog(mediaCatalog, "seedance");
    expect(videoMatches.length).toBeGreaterThan(0);
    expect(videoMatches[0]!.id).toContain("seedance");
    expect(videoMatches[0]!.category).toBe("video");

    const grouped = groupConfiguredMediaModels([
      { id: "bfl/flux-2-pro", provider: "vercel", category: "image" },
      { id: "bytedance/seedance-2.0", provider: "vercel", category: "video" },
      { id: "elevenlabs/eleven-v3", provider: "vercel", category: "audio" },
    ]);
    expect(grouped.map((g) => g.label)).toEqual([
      "Video",
      "Image",
      "Audio / Speech",
    ]);
  });
});

describe("ModelSelectionService & AgentLoop runtime switching", () => {
  it("persists Vercel key, harness selection, and media models across restarts and switches AgentLoop provider live", async () => {
    const dir = await createTempDir();

    const fetchVercelModelsFn = async () => ({
      models: FALLBACK_VERCEL_MODELS.map((model) =>
        model.id === "openai/gpt-5"
          ? { ...model, contextWindow: 400_000 }
          : model,
      ),
      source: "live" as const,
    });
    const service = new ModelSelectionService({
      configDir: dir,
      env: {},
      verifyVercelApiKeyFn: async () => ({
        ok: true,
        latencyMs: 12,
        detail: "ok",
      }),
      fetchVercelModelsFn,
    });

    await service.initialize();
    expect(service.getState().vercelConfigured).toBe(false);

    // Selecting Vercel without key throws cleanly
    await expect(
      service.selectHarnessModel({ provider: "vercel", model: "openai/gpt-5" }),
    ).rejects.toThrow("Configure a Vercel AI Gateway API key");

    // Configure key & select Vercel harness model
    await service.loadVercelCatalog();
    const keyRes = await service.configureVercelApiKey("vck_test_secret_9999");
    expect(keyRes.state.vercelConfigured).toBe(true);
    expect(keyRes.validation?.ok).toBe(true);

    const loop = new AgentLoop({
      provider: service.getState().activeService.provider,
      projectDir: dir,
      logger: false,
    });
    expect(loop.provider.name).toContain("ollama:");

    const switched = await service.selectHarnessModel({
      provider: "vercel",
      model: "openai/gpt-5",
    });
    expect(switched.service.provider.name).toBe("vercel:openai/gpt-5");
    expect(switched.service.provider.contextWindow).toBe(400_000);

    loop.setProvider(switched.service.provider);
    expect(loop.provider.name).toBe("vercel:openai/gpt-5");
    expect(loop.context.getBudget().contextWindow).toBe(400_000);

    // Add media models
    await service.addMediaModel({
      id: "bytedance/seedance-2.0",
      provider: "vercel",
      category: "video",
    });
    await service.addMediaModel({
      id: "bfl/flux-2-pro",
      provider: "vercel",
      category: "image",
    });

    // Re-open with a fresh instance pointing at the same configDir
    const reloaded = new ModelSelectionService({
      configDir: dir,
      env: {},
      fetchVercelModelsFn,
    });
    const { state } = await reloaded.initialize();
    // The real window is available without opening the Model modal.
    const resolved = await reloaded.resolveContextWindow();
    expect(resolved.provider.contextWindow).toBe(400_000);
    expect(state.vercelConfigured).toBe(true);
    expect(state.config.harnessModel).toEqual({
      provider: "vercel",
      model: "openai/gpt-5",
    });
    expect(state.config.mediaModels.map((m) => m.id)).toEqual([
      "bytedance/seedance-2.0",
      "bfl/flux-2-pro",
    ]);
    expect(reloaded.manager.getMediaModels()).toHaveLength(2);
  });
});
