import { afterEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearVercelCatalogCache } from "../../models/vercel.ts";
import { resolveVercelGatewayEndpoints } from "../../models/vercel-media.ts";
import {
  createDefaultPluginManager,
  createDefaultToolRegistryWithPlugins,
} from "../../plugins/index.ts";
import { AgentLoop } from "../loop.ts";
import type { MediaRuntimeAccess } from "../tools.ts";
import type { AgentEvent, ModelProvider, ModelResponse } from "../types.ts";
import { createCoreToolRegistry } from "./index.ts";

const originalFetch = globalThis.fetch;
const tempDirs: string[] = [];

async function createTempDir(
  prefix = "talice-gaffer-media-tools-",
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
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

function createMockMediaRuntime(options?: {
  apiKey?: string;
  baseUrl?: string;
  mediaModels?: Array<{
    id: string;
    provider: "vercel" | "ollama" | "custom";
    category: "video" | "image" | "audio" | "transcription" | "other";
    name?: string;
  }>;
}): MediaRuntimeAccess {
  const apiKey = options?.apiKey;
  const baseUrl = options?.baseUrl ?? "https://ai-gateway.vercel.sh/v1";
  const mediaModels = options?.mediaModels ?? [
    {
      id: "google/gemini-nano-banana-3",
      provider: "vercel",
      category: "image",
      name: "Gemini Nano Banana 3",
    },
    {
      id: "bfl/flux-2-pro",
      provider: "vercel",
      category: "image",
      name: "FLUX.2 [pro]",
    },
    {
      id: "heygen/heygen-video-1",
      provider: "vercel",
      category: "video",
      name: "HeyGen Video",
    },
    {
      id: "elevenlabs/eleven-v3",
      provider: "vercel",
      category: "audio",
      name: "Eleven v3",
    },
    {
      id: "elevenlabs/scribe-v2",
      provider: "vercel",
      category: "transcription",
      name: "ElevenLabs Scribe v2",
    },
  ];

  return {
    getConfiguredModels: () => ({
      harnessModel: {
        provider: "vercel",
        model: "deepseek/deepseek-v4.1-flash-1017",
        locality: "remote",
      },
      providers: {
        ollama: { baseUrl: "http://127.0.0.1:11434" },
        ping: { baseUrl: "http://127.0.0.1:7464/v1" },
        omlx: { baseUrl: "http://127.0.0.1:8000/v1" },
        vercel: {
          baseUrl,
          configured: Boolean(apiKey),
          keySource: apiKey ? "auth" : "none",
        },
      },
      mediaModels,
    }),
    getVercelCredentials: () => ({
      apiKey,
      baseUrl,
    }),
  };
}

afterEach(async () => {
  globalThis.fetch = originalFetch;
  clearVercelCatalogCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("resolveVercelGatewayEndpoints", () => {
  it("maps between /v1 and /v4/ai cleanly", () => {
    expect(
      resolveVercelGatewayEndpoints("https://ai-gateway.vercel.sh/v1"),
    ).toEqual({
      v1BaseUrl: "https://ai-gateway.vercel.sh/v1",
      v4BaseUrl: "https://ai-gateway.vercel.sh/v4/ai",
    });

    expect(
      resolveVercelGatewayEndpoints("https://ai-gateway.vercel.sh/v4/ai/"),
    ).toEqual({
      v1BaseUrl: "https://ai-gateway.vercel.sh/v1",
      v4BaseUrl: "https://ai-gateway.vercel.sh/v4/ai",
    });

    expect(resolveVercelGatewayEndpoints("http://127.0.0.1:8787")).toEqual({
      v1BaseUrl: "http://127.0.0.1:8787/v1",
      v4BaseUrl: "http://127.0.0.1:8787/v4/ai",
    });
  });
});

describe("get_configured_models tool", () => {
  it("returns configured harness model, media models grouped by category, readiness flags, and no secrets", async () => {
    const registry = createCoreToolRegistry();
    const pluginManager = createDefaultPluginManager({ inMemory: true });
    const mediaRuntime = createMockMediaRuntime({
      apiKey: "vck_super_secret_should_never_appear",
    });

    const res = await registry.execute(
      { id: "tc_models", name: "get_configured_models", args: {} },
      {
        sessionId: "ses_test",
        mediaRuntime,
        pluginRuntime: pluginManager.getPluginRuntimeAccess(),
      },
    );

    expect(res.ok).toBe(true);
    const serialized = JSON.stringify(res.output);
    expect(serialized).not.toContain("vck_super_secret_should_never_appear");

    const output = res.output as {
      harnessModel: { provider: string; model: string; locality: string };
      gateways: { vercel: { configured: boolean; keySource: string } };
      mediaModels: Array<{ id: string; category: string; ready: boolean }>;
      byCategory: Record<string, Array<{ id: string }>>;
      capabilities: {
        canGenerateVideo: boolean;
        canGenerateImage: boolean;
        canGenerateAudio: boolean;
        canTranscribeAudio: boolean;
      };
      enabledPlugins: Array<{ id: string; name: string; tools: string[] }>;
    };

    expect(output.harnessModel).toEqual({
      provider: "vercel",
      model: "deepseek/deepseek-v4.1-flash-1017",
      locality: "remote",
    });
    expect(output.gateways.vercel.configured).toBe(true);
    expect(output.mediaModels).toHaveLength(5);
    expect(output.mediaModels.every((m) => m.ready)).toBe(true);
    expect(output.byCategory.video?.map((m) => m.id)).toEqual([
      "heygen/heygen-video-1",
    ]);
    expect(output.capabilities).toEqual({
      canGenerateVideo: true,
      canGenerateImage: true,
      canGenerateAudio: true,
      canTranscribeAudio: true,
    });
    expect(output.enabledPlugins).toHaveLength(1);
    expect(output.enabledPlugins[0]?.id).toBe("ffmpeg");
    expect(output.enabledPlugins[0]?.tools).toEqual([
      "ffmpeg_render",
      "ffmpeg_compress_image",
      "probe_media",
    ]);

    // Category filtering
    const videoOnly = await registry.execute(
      {
        id: "tc_video_only",
        name: "get_configured_models",
        args: { category: "video" },
      },
      { sessionId: "ses_test", mediaRuntime },
    );
    expect(videoOnly.ok).toBe(true);
    const videoOutput = videoOnly.output as {
      mediaModels: Array<{ id: string }>;
    };
    expect(videoOutput.mediaModels.map((m) => m.id)).toEqual([
      "heygen/heygen-video-1",
    ]);
  });
});

describe("generate_media tool", () => {
  it("generates images with multimodal language-image models via /v1/chat/completions", async () => {
    const projectDir = await createTempDir();
    const registry = createCoreToolRegistry();
    const mediaRuntime = createMockMediaRuntime({ apiKey: "vck_test_123" });
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01,
    ]);
    const dataUrl = `data:image/png;base64,${pngBytes.toString("base64")}`;

    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};

    mockFetch(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/models")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "google/gemini-nano-banana-3",
                name: "Gemini Nano Banana 3",
                type: "language",
                modalities: { output: ["text", "image"] },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      capturedUrl = urlStr;
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: "Generated cat illustration.",
                images: [{ type: "image_url", image_url: { url: dataUrl } }],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const res = await registry.execute(
      {
        id: "tc_img_chat",
        name: "generate_media",
        args: {
          kind: "image",
          model: "google/gemini-nano-banana-3",
          prompt: "A curious black cat under warm studio light",
          aspectRatio: "9:16",
          outputPath: "assets/cat_1.png",
        },
      },
      { sessionId: "ses_test", projectDir, mediaRuntime },
    );

    expect(res.ok).toBe(true);
    expect(capturedUrl).toBe(
      "https://ai-gateway.vercel.sh/v1/chat/completions",
    );
    expect(capturedBody.model).toBe("google/gemini-nano-banana-3");
    expect(capturedBody.modalities).toEqual(["text", "image"]);

    const saved = await readFile(join(projectDir, "assets/cat_1.png"));
    expect(Buffer.compare(saved, pngBytes)).toBe(0);
  });

  it("generates multiple images with dedicated image models via /v4/ai/image-model", async () => {
    const projectDir = await createTempDir();
    const registry = createCoreToolRegistry();
    const mediaRuntime = createMockMediaRuntime({ apiKey: "vck_test_123" });
    const img1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]);
    const img2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x02]);

    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    mockFetch(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/models")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "bfl/flux-2-pro",
                name: "FLUX.2 [pro]",
                type: "image",
                modalities: { output: ["image"] },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      capturedUrl = urlStr;
      capturedHeaders = Object.fromEntries(new Headers(init?.headers));
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          images: [img1.toString("base64"), img2.toString("base64")],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const res = await registry.execute(
      {
        id: "tc_img_v4",
        name: "generate_media",
        args: {
          kind: "image",
          model: "bfl/flux-2-pro",
          prompt: "Editorial portrait of a tabby cat",
          aspectRatio: "9:16",
          n: 2,
          outputPath: "assets/flux_cat.png",
        },
      },
      { sessionId: "ses_test", projectDir, mediaRuntime },
    );

    expect(res.ok).toBe(true);
    expect(capturedUrl).toBe("https://ai-gateway.vercel.sh/v4/ai/image-model");
    expect(capturedHeaders["ai-model-id"]).toBe("bfl/flux-2-pro");
    expect(capturedHeaders["ai-image-model-specification-version"]).toBe("4");
    expect(capturedBody.n).toBe(2);
    expect(capturedBody.aspectRatio).toBe("9:16");

    expect(
      Buffer.compare(
        await readFile(join(projectDir, "assets/flux_cat.png")),
        img1,
      ),
    ).toBe(0);
    expect(
      Buffer.compare(
        await readFile(join(projectDir, "assets/flux_cat_2.png")),
        img2,
      ),
    ).toBe(0);
  });

  it("generates video via /v4/ai/video-model/start + /status polling and downloads signed URL without auth header", async () => {
    const projectDir = await createTempDir();
    const registry = createCoreToolRegistry();
    const mediaRuntime = createMockMediaRuntime({ apiKey: "vck_test_123" });
    const fakeMp4 = Buffer.from("000000206674797069736f6d", "hex");

    const progressChunks: string[] = [];
    let statusCalls = 0;
    let startIdempotencyKey: string | null = null;
    let downloadAuthHeader: string | null = "unset";

    mockFetch(async (url, init) => {
      const urlStr = String(url);
      const headers = new Headers(init?.headers);

      if (urlStr === "https://ai-gateway.vercel.sh/v4/ai/video-model/start") {
        expect(headers.get("ai-model-id")).toBe("heygen/heygen-video-1");
        expect(headers.get("ai-video-model-specification-version")).toBe("4");
        startIdempotencyKey = headers.get("idempotency-key");
        return new Response(
          JSON.stringify({ operation: { jobId: "op_video_42" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (urlStr === "https://ai-gateway.vercel.sh/v4/ai/video-model/status") {
        statusCalls += 1;
        const body = JSON.parse(String(init?.body)) as {
          operation?: { jobId?: string };
        };
        expect(body.operation?.jobId).toBe("op_video_42");
        if (statusCalls === 1) {
          return new Response(JSON.stringify({ status: "pending" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            status: "completed",
            videos: [
              {
                type: "url",
                url: "https://ai-gateway.vercel.sh/v4/ai/video-model/content?token=signed_abc",
                mediaType: "video/mp4",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (urlStr.includes("/video-model/content?token=signed_abc")) {
        downloadAuthHeader = headers.get("Authorization");
        return new Response(fakeMp4, {
          status: 200,
          headers: { "Content-Type": "video/mp4" },
        });
      }

      throw new Error(`Unexpected URL: ${urlStr}`);
    });

    const res = await registry.execute(
      {
        id: "tc_vid",
        name: "generate_media",
        args: {
          kind: "video",
          prompt: "Slow-motion close-up of a cat blinking calmly",
          aspectRatio: "9:16",
          duration: 5,
          outputPath: "assets/cat_clip.mp4",
          pollIntervalMs: 10,
        },
      },
      {
        sessionId: "ses_test",
        projectDir,
        mediaRuntime,
        onOutput: ({ chunk }) => progressChunks.push(chunk),
      },
    );

    expect(res.ok).toBe(true);
    expect(startIdempotencyKey).toBeTruthy();
    expect(statusCalls).toBe(2);
    expect(downloadAuthHeader).toBeNull();
    expect(progressChunks.join("")).toContain("heygen/heygen-video-1");

    const saved = await readFile(join(projectDir, "assets/cat_clip.mp4"));
    expect(Buffer.compare(saved, fakeMp4)).toBe(0);
  });

  it("generates speech audio and transcribes project audio files via v4 gateway endpoints", async () => {
    const projectDir = await createTempDir();
    const registry = createCoreToolRegistry();
    const mediaRuntime = createMockMediaRuntime({ apiKey: "vck_test_123" });
    const fakeAudio = Buffer.from("ID3-fake-mp3-payload");

    mockFetch(async (url, init) => {
      const urlStr = String(url);
      const headers = new Headers(init?.headers);

      if (urlStr === "https://ai-gateway.vercel.sh/v4/ai/speech-model") {
        expect(headers.get("ai-model-id")).toBe("elevenlabs/eleven-v3");
        return new Response(
          JSON.stringify({ audio: fakeAudio.toString("base64") }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (urlStr === "https://ai-gateway.vercel.sh/v4/ai/transcription-model") {
        expect(headers.get("ai-model-id")).toBe("elevenlabs/scribe-v2");
        const body = JSON.parse(String(init?.body)) as {
          audio: string;
          mediaType: string;
        };
        expect(body.mediaType).toBe("audio/mpeg");
        expect(Buffer.from(body.audio, "base64").toString()).toBe(
          "ID3-fake-mp3-payload",
        );
        return new Response(
          JSON.stringify({
            text: "Cats cannot taste sweetness.",
            language: "en",
            durationInSeconds: 2.1,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      throw new Error(`Unexpected URL: ${urlStr}`);
    });

    const speechRes = await registry.execute(
      {
        id: "tc_speech",
        name: "generate_media",
        args: {
          kind: "audio",
          prompt: "Cats cannot taste sweetness.",
          outputPath: "assets/vo.mp3",
        },
      },
      { sessionId: "ses_test", projectDir, mediaRuntime },
    );
    expect(speechRes.ok).toBe(true);
    expect(
      Buffer.compare(
        await readFile(join(projectDir, "assets/vo.mp3")),
        fakeAudio,
      ),
    ).toBe(0);

    const transcribeRes = await registry.execute(
      {
        id: "tc_stt",
        name: "generate_media",
        args: {
          kind: "transcription",
          inputAudio: "assets/vo.mp3",
          outputPath: "assets/vo.txt",
        },
      },
      { sessionId: "ses_test", projectDir, mediaRuntime },
    );
    expect(transcribeRes.ok).toBe(true);
    expect((transcribeRes.output as { text: string }).text).toBe(
      "Cats cannot taste sweetness.",
    );
    expect(
      (await readFile(join(projectDir, "assets/vo.txt"), "utf8")).trim(),
    ).toBe("Cats cannot taste sweetness.");
  });

  it("blocks unconfigured models, missing API keys, and writes outside projectDir", async () => {
    const projectDir = await createTempDir("talice-gaffer-proj-");
    const outsideDir = await createTempDir("talice-gaffer-outside-");
    const registry = createCoreToolRegistry();

    const unconfiguredModelRes = await registry.execute(
      {
        id: "tc_unconf",
        name: "generate_media",
        args: {
          kind: "image",
          model: "openai/gpt-image-2",
          prompt: "Cat",
          outputPath: "cat.png",
        },
      },
      {
        sessionId: "ses_test",
        projectDir,
        mediaRuntime: createMockMediaRuntime({ apiKey: "vck_test_123" }),
      },
    );
    expect(unconfiguredModelRes.ok).toBe(false);
    expect(unconfiguredModelRes.error).toContain("is not configured");

    const noKeyRes = await registry.execute(
      {
        id: "tc_nokey",
        name: "generate_media",
        args: {
          kind: "image",
          prompt: "Cat",
          outputPath: "cat.png",
        },
      },
      {
        sessionId: "ses_test",
        projectDir,
        mediaRuntime: createMockMediaRuntime({ apiKey: undefined }),
      },
    );
    expect(noKeyRes.ok).toBe(false);
    expect(noKeyRes.error).toContain("API key is not configured");

    // AgentLoop guardrail blocks generate_media outputPath outside projectDir
    const outsideFile = join(outsideDir, "escaped.png");
    const events: AgentEvent[] = [];
    let step = 0;
    let seenSystemPrompt = "";

    const provider: ModelProvider = {
      name: "mock-provider",
      async generate(input): Promise<ModelResponse> {
        step += 1;
        seenSystemPrompt = input.systemPrompt;
        if (step === 1) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "call_escape_media",
                name: "generate_media",
                args: {
                  kind: "image",
                  prompt: "Cat",
                  outputPath: outsideFile,
                },
              },
            ],
          };
        }
        return { text: "Blocked safely.", done: true };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      workbench: { initialTools: ["generate_media"] },
      mediaRuntime: createMockMediaRuntime({ apiKey: "vck_test_123" }),
      logger: false,
    });
    loop.onEvent((e) => events.push(e));

    const turn = await loop.runTurn("Generate an image.");
    expect(turn.ok).toBe(true);
    expect(existsSync(outsideFile)).toBe(false);
    expect(seenSystemPrompt).toContain("google/gemini-nano-banana-3");
    expect(seenSystemPrompt).toContain("heygen/heygen-video-1");
    expect(seenSystemPrompt).toContain("ask_question");
    expect(seenSystemPrompt).toContain("Immutability rule");
    expect(
      events.some(
        (e) =>
          e.type === "guardrail:blocked" &&
          e.stage === "tool" &&
          e.reason.includes("Write forbidden"),
      ),
    ).toBe(true);

    // Ensure temp project wasn't polluted
    await writeFile(join(projectDir, "keep.txt"), "ok", "utf8");
    expect(existsSync(join(projectDir, "keep.txt"))).toBe(true);
  });

  it("maps HeyGen resolution shorthand into providerOptions.heygen.resolution instead of top-level resolution", async () => {
    const projectDir = await createTempDir();
    const registry = createCoreToolRegistry();
    const mediaRuntime = createMockMediaRuntime({ apiKey: "vck_test_123" });
    const fakeMp4 = Buffer.from("000000206674797069736f6d", "hex");

    let capturedStartBody: Record<string, unknown> = {};

    mockFetch(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/video-model/start")) {
        capturedStartBody = JSON.parse(String(init?.body)) as Record<
          string,
          unknown
        >;
        return new Response(
          JSON.stringify({ operation: { jobId: "op_hg_1" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (urlStr.endsWith("/video-model/status")) {
        return new Response(
          JSON.stringify({
            status: "completed",
            videos: [
              {
                type: "base64",
                data: fakeMp4.toString("base64"),
                mediaType: "video/mp4",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected URL: ${urlStr}`);
    });

    const res = await registry.execute(
      {
        id: "tc_hg_res",
        name: "generate_media",
        args: {
          kind: "video",
          model: "heygen/heygen-video-1",
          prompt: "A smiling man telling a joke",
          resolution: "1080p",
          duration: 5,
          outputPath: "clips/shot1.mp4",
          pollIntervalMs: 10,
        },
      },
      { sessionId: "ses_test", projectDir, mediaRuntime },
    );

    expect(res.ok).toBe(true);
    expect(capturedStartBody.resolution).toBeUndefined();
    expect(capturedStartBody.providerOptions).toEqual({
      heygen: { resolution: "1080p" },
    });
  });

  it("rejects oversized local video inputImage without silent transcoding, and accepts it after FFmpeg plugin ffmpeg_compress_image", async () => {
    const projectDir = await createTempDir();
    const registry = createDefaultToolRegistryWithPlugins();
    const mediaRuntime = createMockMediaRuntime({ apiKey: "vck_test_123" });
    const fakeMp4 = Buffer.from("000000206674797069736f6d", "hex");

    // Generate a real high-entropy PNG > 180KB via ffmpeg (testsrc2 at 1920x1080)
    const bigPngPath = join(projectDir, "big_kf.png");
    const proc = Bun.spawnSync([
      "ffmpeg",
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=1920x1080:duration=1",
      "-frames:v",
      "1",
      bigPngPath,
    ]);
    if (proc.exitCode !== 0) {
      // Skip only if ffmpeg isn't installed in environment
      return;
    }
    const rawPng = await readFile(bigPngPath);
    expect(rawPng.byteLength).toBeGreaterThan(180_000);

    let startCalls = 0;
    let capturedImage: {
      type?: string;
      mediaType?: string;
      data?: string;
    } = {};

    mockFetch(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/video-model/start")) {
        startCalls += 1;
        const body = JSON.parse(String(init?.body)) as {
          image?: { type?: string; mediaType?: string; data?: string };
        };
        capturedImage = body.image ?? {};
        return new Response(
          JSON.stringify({ operation: { jobId: "op_img_comp" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (urlStr.endsWith("/video-model/status")) {
        return new Response(
          JSON.stringify({
            status: "completed",
            videos: [
              {
                type: "base64",
                data: fakeMp4.toString("base64"),
                mediaType: "video/mp4",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected URL: ${urlStr}`);
    });

    const videoArgs = {
      kind: "video",
      model: "heygen/heygen-video-1",
      prompt: "Animate keyframe",
      duration: 5,
      outputPath: "clips/i2v.mp4",
      pollIntervalMs: 10,
    };
    const ctx = { sessionId: "ses_test", projectDir, mediaRuntime };

    // 1) generate_media does no local transcoding: it refuses with a generic compression hint
    const rejected = await registry.execute(
      {
        id: "tc_big_i2v",
        name: "generate_media",
        args: { ...videoArgs, inputImage: "big_kf.png" },
      },
      ctx,
    );
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toContain("image-compression");
    expect(rejected.error).toContain("big_kf_small.jpg");
    expect(startCalls).toBe(0);

    // 2) ffmpeg_compress_image writes a JPEG within the gateway budget
    const compressed = await registry.execute(
      {
        id: "tc_compress",
        name: "ffmpeg_compress_image",
        args: { inputPath: "big_kf.png", outputPath: "big_kf_small.jpg" },
      },
      ctx,
    );
    expect(compressed.ok).toBe(true);
    const out = compressed.output as {
      bytes: number;
      originalBytes: number;
      withinLimit: boolean;
    };
    expect(out.withinLimit).toBe(true);
    expect(out.bytes).toBeLessThanOrEqual(180_000);
    expect(out.originalBytes).toBe(rawPng.byteLength);

    // 3) generate_media accepts the compressed file as-is
    const res = await registry.execute(
      {
        id: "tc_small_i2v",
        name: "generate_media",
        args: { ...videoArgs, inputImage: "big_kf_small.jpg" },
      },
      ctx,
    );
    expect(res.ok).toBe(true);
    expect(capturedImage.type).toBe("file");
    expect(capturedImage.mediaType).toBe("image/jpeg");
    const sentBytes = Buffer.from(capturedImage.data!, "base64").byteLength;
    expect(sentBytes).toBe(out.bytes);
  });

  it("ffmpeg_compress_image plugin tool validates its paths", async () => {
    const projectDir = await createTempDir();
    const registry = createDefaultToolRegistryWithPlugins();
    const ctx = { sessionId: "ses_test", projectDir };

    const badExt = await registry.execute(
      {
        id: "tc_ext",
        name: "ffmpeg_compress_image",
        args: { inputPath: "a.png", outputPath: "a_small.png" },
      },
      ctx,
    );
    expect(badExt.ok).toBe(false);
    expect(badExt.error).toContain(".jpg");

    const outside = await registry.execute(
      {
        id: "tc_outside",
        name: "ffmpeg_compress_image",
        args: { inputPath: "a.png", outputPath: "../escape.jpg" },
      },
      ctx,
    );
    expect(outside.ok).toBe(false);
  });
});
