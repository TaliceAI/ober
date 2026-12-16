import { DEFAULT_VERCEL_GATEWAY_URL } from "../config/store.ts";
import { fetchVercelModels } from "./vercel.ts";

const AI_GATEWAY_PROTOCOL_VERSION = "0.0.1";
const DEFAULT_VIDEO_POLL_INTERVAL_MS = 4_000;
const DEFAULT_VIDEO_TIMEOUT_MS = 300_000;
const MAX_VIDEO_TIMEOUT_MS = 900_000;

/**
 * Vercel AI Gateway /v4/ai/video-model/start rejects request bodies over 300KB.
 * Keeping raw inline image bytes <= 180KB keeps base64 (~240KB) + JSON prompt
 * safely under that limit.
 */
export const VERCEL_VIDEO_INLINE_IMAGE_MAX_BYTES = 180_000;

export interface VercelGatewayEndpoints {
  v1BaseUrl: string;
  v4BaseUrl: string;
}

export interface MediaInputFile {
  source: "file" | "url";
  mediaType: string;
  /** Base64 bytes when source === "file", or http(s) URL when source === "url". */
  data: string;
}

export interface GeneratedBinaryMedia {
  bytes: Uint8Array;
  mimeType: string;
}

export interface VercelImageGenerationOptions {
  model: string;
  prompt: string;
  apiKey: string;
  baseUrl?: string;
  aspectRatio?: string;
  size?: string;
  n?: number;
  seed?: number;
  inputImages?: MediaInputFile[];
  /** Explicit catalog model type ("image" | "language"); inferred automatically when omitted. */
  modelType?: string;
  signal?: AbortSignal;
}

export interface VercelImageGenerationResult {
  images: GeneratedBinaryMedia[];
  text?: string;
  endpoint: "v4/image-model" | "v1/chat/completions";
  warnings?: unknown[];
  usage?: Record<string, unknown>;
}

export interface VercelVideoGenerationOptions {
  model: string;
  prompt: string;
  apiKey: string;
  baseUrl?: string;
  aspectRatio?: string;
  resolution?: string;
  duration?: number;
  fps?: number;
  seed?: number;
  n?: number;
  generateAudio?: boolean;
  inputImage?: MediaInputFile;
  pollIntervalMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}

export interface VercelVideoGenerationResult {
  videos: GeneratedBinaryMedia[];
  warnings?: unknown[];
  pollCount: number;
  elapsedMs: number;
}

export interface VercelSpeechGenerationOptions {
  model: string;
  text: string;
  apiKey: string;
  baseUrl?: string;
  voice?: string;
  outputFormat?: string;
  instructions?: string;
  speed?: number;
  language?: string;
  signal?: AbortSignal;
}

export interface VercelSpeechGenerationResult {
  audio: GeneratedBinaryMedia;
  warnings?: unknown[];
  usage?: Record<string, unknown>;
}

export interface VercelTranscriptionOptions {
  model: string;
  audioBase64: string;
  mediaType: string;
  apiKey: string;
  baseUrl?: string;
  signal?: AbortSignal;
}

export interface VercelTranscriptionResult {
  text: string;
  segments?: Array<{ text: string; startSecond: number; endSecond: number }>;
  words?: Array<{ text: string; startSecond: number; endSecond: number }>;
  language?: string;
  durationInSeconds?: number;
  warnings?: unknown[];
  usage?: Record<string, unknown>;
}

export function resolveVercelGatewayEndpoints(
  baseUrl?: string,
): VercelGatewayEndpoints {
  const normalized = (
    baseUrl ??
    process.env.AI_GATEWAY_BASE_URL ??
    DEFAULT_VERCEL_GATEWAY_URL
  )
    .trim()
    .replace(/\/+$/, "");

  if (/\/v1$/i.test(normalized)) {
    return {
      v1BaseUrl: normalized,
      v4BaseUrl: normalized.replace(/\/v1$/i, "/v4/ai"),
    };
  }
  if (/\/v[34]\/ai$/i.test(normalized)) {
    return {
      v1BaseUrl: normalized.replace(/\/v[34]\/ai$/i, "/v1"),
      v4BaseUrl: normalized,
    };
  }
  return {
    v1BaseUrl: `${normalized}/v1`,
    v4BaseUrl: `${normalized}/v4/ai`,
  };
}

export function isMultimodalLanguageImageModel(
  modelId: string,
  modelType?: string,
): boolean {
  if (modelType) {
    const lowerType = modelType.toLowerCase();
    if (lowerType === "language") return true;
    if (lowerType === "image") return false;
  }
  return /^google\/gemini-|^quiverai\/arrow|nano-banana/i.test(modelId.trim());
}

export function inferMimeTypeFromPath(
  filePath: string,
  fallback = "application/octet-stream",
): string {
  const ext = filePath.toLowerCase().split(".").pop() ?? "";
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "bmp":
      return "image/bmp";
    case "mp4":
      return "video/mp4";
    case "mov":
      return "video/quicktime";
    case "webm":
      return "video/webm";
    case "mp3":
      return "audio/mpeg";
    case "wav":
      return "audio/wav";
    case "m4a":
    case "aac":
      return "audio/aac";
    case "ogg":
    case "opus":
      return "audio/ogg";
    case "flac":
      return "audio/flac";
    default:
      return fallback;
  }
}

export function extensionForMimeType(
  mimeType: string,
  fallback = "bin",
): string {
  const normalized = mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
  switch (normalized) {
    case "image/png":
      return "png";
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "video/mp4":
      return "mp4";
    case "video/quicktime":
      return "mov";
    case "video/webm":
      return "webm";
    case "audio/mpeg":
    case "audio/mp3":
      return "mp3";
    case "audio/wav":
    case "audio/wave":
    case "audio/x-wav":
      return "wav";
    case "audio/ogg":
    case "audio/opus":
      return "ogg";
    case "audio/aac":
    case "audio/mp4":
      return "m4a";
    case "audio/flac":
      return "flac";
    default:
      return fallback;
  }
}

function buildV4Headers(
  apiKey: string,
  extra?: Record<string, string>,
): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey.trim()}`,
    "ai-gateway-protocol-version": AI_GATEWAY_PROTOCOL_VERSION,
    "ai-gateway-auth-method": "api-key",
    ...extra,
  };
}

function assertApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed) {
    throw new Error(
      "Vercel AI Gateway API key is not configured. Open Model (m) to add your API key.",
    );
  }
  return trimmed;
}

function parseDataUrl(
  raw: string,
): { mimeType: string; bytes: Uint8Array } | null {
  const match = /^data:([^;,]+);base64,([\s\S]+)$/.exec(raw.trim());
  if (!match) return null;
  const mimeType = match[1]!.trim();
  const base64 = match[2]!.replace(/\s+/g, "");
  return {
    mimeType,
    bytes: new Uint8Array(Buffer.from(base64, "base64")),
  };
}

function detectImageMimeType(
  bytes: Uint8Array,
  fallback = "image/png",
): string {
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return fallback;
}

function detectAudioMimeType(
  outputFormat?: string,
  fallback = "audio/mpeg",
): string {
  const format = outputFormat?.toLowerCase().replace(/^\./, "").trim();
  switch (format) {
    case "mp3":
    case "mpeg":
      return "audio/mpeg";
    case "wav":
    case "wave":
      return "audio/wav";
    case "ogg":
    case "opus":
      return "audio/ogg";
    case "aac":
    case "m4a":
      return "audio/aac";
    case "flac":
      return "audio/flac";
    case "pcm":
      return "audio/pcm";
    default:
      return fallback;
  }
}

function decodeBase64Media(
  raw: string,
  fallbackMimeType: string,
  detectImage = false,
): GeneratedBinaryMedia {
  const dataUrl = parseDataUrl(raw);
  if (dataUrl) {
    return dataUrl;
  }
  const bytes = new Uint8Array(
    Buffer.from(raw.trim().replace(/\s+/g, ""), "base64"),
  );
  return {
    bytes,
    mimeType: detectImage
      ? detectImageMimeType(bytes, fallbackMimeType)
      : fallbackMimeType,
  };
}

async function downloadMediaFromUrl(
  url: string,
  fallbackMimeType: string,
  signal?: AbortSignal,
): Promise<GeneratedBinaryMedia> {
  // Temporary signed gateway content URLs embed their auth token and reject extra Authorization headers.
  const response = await fetch(url, { signal });
  if (!response.ok) {
    const errText = await response.text().catch(() => response.statusText);
    throw new Error(
      `Failed to download generated media (${response.status}): ${errText.slice(0, 300)}`,
    );
  }
  const arrayBuffer = await response.arrayBuffer();
  const contentType = response.headers.get("content-type")?.split(";")[0];
  return {
    bytes: new Uint8Array(arrayBuffer),
    mimeType: contentType?.trim() || fallbackMimeType,
  };
}

function extractGatewayErrorMessage(rawText: string, status: number): string {
  const trimmed = rawText.trim();
  if (!trimmed) return `HTTP ${status}`;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (
      parsed.error &&
      typeof parsed.error === "object" &&
      "message" in parsed.error &&
      typeof (parsed.error as { message?: unknown }).message === "string"
    ) {
      return (parsed.error as { message: string }).message;
    }
    if (typeof parsed.error === "string") {
      return parsed.error;
    }
    if (typeof parsed.message === "string") {
      return parsed.message;
    }
  } catch {
    // Use plain text snippet below
  }
  return trimmed.slice(0, 600);
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(new Error("Media generation aborted"));
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      clearTimeout(timer);
      rejectPromise(new Error("Media generation aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function resolveCatalogModelType(
  modelId: string,
  baseUrl: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const catalog = await fetchVercelModels({
      baseUrl,
      apiKey,
      signal,
      timeoutMs: 2500,
    });
    const entry = catalog.models.find(
      (item) => item.id.toLowerCase() === modelId.toLowerCase(),
    );
    return entry?.type;
  } catch {
    return undefined;
  }
}

async function decodeImageCandidate(
  candidate: unknown,
  signal?: AbortSignal,
): Promise<GeneratedBinaryMedia | null> {
  if (typeof candidate === "string" && candidate.trim()) {
    const trimmed = candidate.trim();
    if (/^https?:\/\//i.test(trimmed)) {
      return downloadMediaFromUrl(trimmed, "image/png", signal);
    }
    return decodeBase64Media(trimmed, "image/png", true);
  }

  if (!candidate || typeof candidate !== "object") return null;
  const obj = candidate as Record<string, unknown>;

  if (
    obj.image_url &&
    typeof obj.image_url === "object" &&
    typeof (obj.image_url as { url?: unknown }).url === "string"
  ) {
    return decodeImageCandidate((obj.image_url as { url: string }).url, signal);
  }
  if (typeof obj.image_url === "string") {
    return decodeImageCandidate(obj.image_url, signal);
  }
  if (typeof obj.url === "string") {
    return decodeImageCandidate(obj.url, signal);
  }
  if (typeof obj.b64_json === "string") {
    return decodeBase64Media(obj.b64_json, "image/png", true);
  }
  if (
    obj.inline_data &&
    typeof obj.inline_data === "object" &&
    typeof (obj.inline_data as { data?: unknown }).data === "string"
  ) {
    const inline = obj.inline_data as { data: string; mime_type?: string };
    return decodeBase64Media(
      inline.data,
      inline.mime_type || "image/png",
      true,
    );
  }
  return null;
}

export async function generateVercelImage(
  options: VercelImageGenerationOptions,
): Promise<VercelImageGenerationResult> {
  const apiKey = assertApiKey(options.apiKey);
  const { v1BaseUrl, v4BaseUrl } = resolveVercelGatewayEndpoints(
    options.baseUrl,
  );
  const modelId = options.model.trim();
  const resolvedType =
    options.modelType ??
    (await resolveCatalogModelType(modelId, v1BaseUrl, apiKey, options.signal));

  if (isMultimodalLanguageImageModel(modelId, resolvedType)) {
    const promptLines = [options.prompt.trim()];
    if (
      options.aspectRatio &&
      !options.prompt.toLowerCase().includes(options.aspectRatio.toLowerCase())
    ) {
      promptLines.push(`Aspect ratio: ${options.aspectRatio}.`);
    }
    if (
      options.size &&
      !options.prompt.toLowerCase().includes(options.size.toLowerCase())
    ) {
      promptLines.push(`Target resolution/size: ${options.size}.`);
    }
    const promptText = promptLines.join("\n");

    const userContent =
      options.inputImages && options.inputImages.length > 0
        ? [
            { type: "text", text: promptText },
            ...options.inputImages.map((img) => ({
              type: "image_url",
              image_url: {
                url:
                  img.source === "url"
                    ? img.data
                    : `data:${img.mediaType};base64,${img.data}`,
              },
            })),
          ]
        : promptText;

    const response = await fetch(`${v1BaseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: "user", content: userContent }],
        modalities: ["text", "image"],
        stream: false,
      }),
      signal: options.signal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => response.statusText);
      throw new Error(
        `Vercel AI Gateway image generation failed (${response.status}): ${extractGatewayErrorMessage(errText, response.status)}`,
      );
    }

    const payload = (await response.json()) as {
      choices?: Array<{
        message?: {
          content?: string | Array<Record<string, unknown>> | null;
          images?: unknown[];
        };
      }>;
      usage?: Record<string, unknown>;
    };

    const message = payload.choices?.[0]?.message;
    const textParts: string[] = [];
    const images: GeneratedBinaryMedia[] = [];

    if (typeof message?.content === "string" && message.content.trim()) {
      textParts.push(message.content.trim());
    } else if (Array.isArray(message?.content)) {
      for (const part of message.content) {
        if (part.type === "text" && typeof part.text === "string") {
          textParts.push(part.text.trim());
        } else {
          const decoded = await decodeImageCandidate(part, options.signal);
          if (decoded) images.push(decoded);
        }
      }
    }

    if (Array.isArray(message?.images)) {
      for (const imgEntry of message.images) {
        const decoded = await decodeImageCandidate(imgEntry, options.signal);
        if (decoded) images.push(decoded);
      }
    }

    if (images.length === 0) {
      const replyDetail = textParts.join(" ").slice(0, 300);
      throw new Error(
        `Model "${modelId}" returned no images${replyDetail ? ` (model text: "${replyDetail}")` : ""}.`,
      );
    }

    return {
      images,
      ...(textParts.length > 0 ? { text: textParts.join("\n") } : {}),
      endpoint: "v1/chat/completions",
      usage: payload.usage,
    };
  }

  // Dedicated image models (type: "image", e.g. bfl/flux-*, openai/gpt-image-*, bytedance/seedream-*)
  const body: Record<string, unknown> = {
    prompt: options.prompt,
    n: Math.max(1, Math.min(options.n ?? 1, 4)),
    ...(options.size ? { size: options.size } : {}),
    ...(options.aspectRatio ? { aspectRatio: options.aspectRatio } : {}),
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    ...(options.inputImages && options.inputImages.length > 0
      ? {
          files: options.inputImages.map((file) =>
            file.source === "url"
              ? { type: "url", url: file.data }
              : { type: "file", mediaType: file.mediaType, data: file.data },
          ),
        }
      : {}),
  };

  const response = await fetch(`${v4BaseUrl}/image-model`, {
    method: "POST",
    headers: buildV4Headers(apiKey, {
      "ai-image-model-specification-version": "4",
      "ai-model-id": modelId,
    }),
    body: JSON.stringify(body),
    signal: options.signal,
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => response.statusText);
    throw new Error(
      `Vercel AI Gateway /image-model failed (${response.status}): ${extractGatewayErrorMessage(errText, response.status)}`,
    );
  }

  const payload = (await response.json()) as {
    images?: unknown[];
    warnings?: unknown[];
    usage?: Record<string, unknown>;
  };

  const images: GeneratedBinaryMedia[] = [];
  for (const item of payload.images ?? []) {
    const decoded = await decodeImageCandidate(item, options.signal);
    if (decoded) images.push(decoded);
  }

  if (images.length === 0) {
    throw new Error(`Model "${modelId}" returned an empty images list.`);
  }

  return {
    images,
    endpoint: "v4/image-model",
    warnings: payload.warnings,
    usage: payload.usage,
  };
}

export async function generateVercelVideo(
  options: VercelVideoGenerationOptions,
): Promise<VercelVideoGenerationResult> {
  const apiKey = assertApiKey(options.apiKey);
  const { v4BaseUrl } = resolveVercelGatewayEndpoints(options.baseUrl);
  const modelId = options.model.trim();
  const pollIntervalMs = Math.max(
    10,
    options.pollIntervalMs ?? DEFAULT_VIDEO_POLL_INTERVAL_MS,
  );
  const timeoutMs = Math.max(
    1_000,
    Math.min(
      options.timeoutMs ?? DEFAULT_VIDEO_TIMEOUT_MS,
      MAX_VIDEO_TIMEOUT_MS,
    ),
  );
  const startTime = Date.now();

  const isHeygen = modelId.toLowerCase().startsWith("heygen/");
  let topLevelResolution = options.resolution?.trim() || undefined;
  let heygenResolution: string | undefined;

  if (isHeygen && topLevelResolution) {
    const tier = topLevelResolution.toLowerCase();
    if (
      tier === "480p" ||
      tier === "768p" ||
      tier === "1080p" ||
      tier === "2k"
    ) {
      heygenResolution = tier;
      topLevelResolution = undefined;
    } else if (tier === "720p") {
      heygenResolution = "768p";
      topLevelResolution = undefined;
    }
  }

  const startBody: Record<string, unknown> = {
    prompt: options.prompt,
    n: Math.max(1, Math.min(options.n ?? 1, 2)),
    ...(options.aspectRatio ? { aspectRatio: options.aspectRatio } : {}),
    ...(topLevelResolution ? { resolution: topLevelResolution } : {}),
    ...(heygenResolution
      ? { providerOptions: { heygen: { resolution: heygenResolution } } }
      : {}),
    ...(options.duration !== undefined ? { duration: options.duration } : {}),
    ...(options.fps !== undefined ? { fps: options.fps } : {}),
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    ...(options.generateAudio !== undefined
      ? { generateAudio: options.generateAudio }
      : {}),
    ...(options.inputImage
      ? {
          image:
            options.inputImage.source === "url"
              ? { type: "url", url: options.inputImage.data }
              : {
                  type: "file",
                  mediaType: options.inputImage.mediaType,
                  data: options.inputImage.data,
                },
        }
      : {}),
  };

  options.onProgress?.(`Submitting video generation request to ${modelId}...`);

  const startResponse = await fetch(`${v4BaseUrl}/video-model/start`, {
    method: "POST",
    headers: buildV4Headers(apiKey, {
      "ai-video-model-specification-version": "4",
      "ai-model-id": modelId,
      "idempotency-key": crypto.randomUUID(),
    }),
    body: JSON.stringify(startBody),
    signal: options.signal,
  });

  if (!startResponse.ok) {
    const errText = await startResponse
      .text()
      .catch(() => startResponse.statusText);
    throw new Error(
      `Vercel AI Gateway /video-model/start failed (${startResponse.status}): ${extractGatewayErrorMessage(errText, startResponse.status)}`,
    );
  }

  const startPayload = (await startResponse.json()) as {
    operation?: unknown;
    warnings?: unknown[];
  };

  if (startPayload.operation == null) {
    throw new Error(
      `Vercel AI Gateway /video-model/start did not return an operation handle for "${modelId}".`,
    );
  }

  const warnings: unknown[] = [...(startPayload.warnings ?? [])];
  let pollCount = 0;

  while (true) {
    const elapsedMs = Date.now() - startTime;
    if (elapsedMs > timeoutMs) {
      throw new Error(
        `Video generation with "${modelId}" timed out after ${Math.round(elapsedMs / 1000)}s.`,
      );
    }

    await sleepWithAbort(pollIntervalMs, options.signal);
    pollCount += 1;

    const statusResponse = await fetch(`${v4BaseUrl}/video-model/status`, {
      method: "POST",
      headers: buildV4Headers(apiKey, {
        "ai-video-model-specification-version": "4",
        "ai-model-id": modelId,
      }),
      body: JSON.stringify({ operation: startPayload.operation }),
      signal: options.signal,
    });

    if (!statusResponse.ok) {
      const errText = await statusResponse
        .text()
        .catch(() => statusResponse.statusText);
      throw new Error(
        `Vercel AI Gateway /video-model/status failed (${statusResponse.status}): ${extractGatewayErrorMessage(errText, statusResponse.status)}`,
      );
    }

    const statusPayload = (await statusResponse.json()) as {
      status?: "pending" | "completed" | "error" | "cancelled";
      videos?: Array<{
        type?: "url" | "base64" | "uploaded";
        url?: string;
        data?: string;
        mediaType?: string;
      }>;
      error?: string;
      warnings?: unknown[];
    };

    if (statusPayload.warnings?.length) {
      warnings.push(...statusPayload.warnings);
    }

    if (statusPayload.status === "pending") {
      const secs = Math.round((Date.now() - startTime) / 1000);
      options.onProgress?.(
        `Rendering video with ${modelId}... (${secs}s elapsed, poll #${pollCount})`,
      );
      continue;
    }

    if (statusPayload.status === "error") {
      throw new Error(
        `Vercel AI Gateway video generation failed: ${statusPayload.error || "Unknown provider error"}`,
      );
    }

    if (statusPayload.status === "cancelled") {
      throw new Error(
        `Video generation with "${modelId}" was cancelled by the provider.`,
      );
    }

    if (statusPayload.status === "completed") {
      const videos: GeneratedBinaryMedia[] = [];
      for (const item of statusPayload.videos ?? []) {
        const mediaType = item.mediaType || "video/mp4";
        if (item.type === "base64" && typeof item.data === "string") {
          videos.push(decodeBase64Media(item.data, mediaType));
        } else if (item.type === "url" && typeof item.url === "string") {
          options.onProgress?.(`Downloading generated video asset...`);
          videos.push(
            await downloadMediaFromUrl(item.url, mediaType, options.signal),
          );
        }
      }

      if (videos.length === 0) {
        throw new Error(
          `Video generation with "${modelId}" completed without downloadable video data.`,
        );
      }

      return {
        videos,
        ...(warnings.length > 0 ? { warnings } : {}),
        pollCount,
        elapsedMs: Date.now() - startTime,
      };
    }

    throw new Error(
      `Unexpected video status response from Vercel AI Gateway: ${JSON.stringify(statusPayload).slice(0, 300)}`,
    );
  }
}

export async function generateVercelSpeech(
  options: VercelSpeechGenerationOptions,
): Promise<VercelSpeechGenerationResult> {
  const apiKey = assertApiKey(options.apiKey);
  const { v4BaseUrl } = resolveVercelGatewayEndpoints(options.baseUrl);
  const modelId = options.model.trim();

  const response = await fetch(`${v4BaseUrl}/speech-model`, {
    method: "POST",
    headers: buildV4Headers(apiKey, {
      "ai-speech-model-specification-version": "4",
      "ai-model-id": modelId,
    }),
    body: JSON.stringify({
      text: options.text,
      ...(options.voice ? { voice: options.voice } : {}),
      ...(options.outputFormat ? { outputFormat: options.outputFormat } : {}),
      ...(options.instructions ? { instructions: options.instructions } : {}),
      ...(options.speed !== undefined ? { speed: options.speed } : {}),
      ...(options.language ? { language: options.language } : {}),
    }),
    signal: options.signal,
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => response.statusText);
    throw new Error(
      `Vercel AI Gateway /speech-model failed (${response.status}): ${extractGatewayErrorMessage(errText, response.status)}`,
    );
  }

  const payload = (await response.json()) as {
    audio?: string;
    warnings?: unknown[];
    usage?: Record<string, unknown>;
  };

  if (typeof payload.audio !== "string" || !payload.audio.trim()) {
    throw new Error(`Model "${modelId}" returned empty audio data.`);
  }

  return {
    audio: decodeBase64Media(
      payload.audio,
      detectAudioMimeType(options.outputFormat),
    ),
    warnings: payload.warnings,
    usage: payload.usage,
  };
}

export async function transcribeVercelAudio(
  options: VercelTranscriptionOptions,
): Promise<VercelTranscriptionResult> {
  const apiKey = assertApiKey(options.apiKey);
  const { v4BaseUrl } = resolveVercelGatewayEndpoints(options.baseUrl);
  const modelId = options.model.trim();

  const response = await fetch(`${v4BaseUrl}/transcription-model`, {
    method: "POST",
    headers: buildV4Headers(apiKey, {
      "ai-transcription-model-specification-version": "4",
      "ai-model-id": modelId,
    }),
    body: JSON.stringify({
      audio: options.audioBase64,
      mediaType: options.mediaType,
    }),
    signal: options.signal,
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => response.statusText);
    throw new Error(
      `Vercel AI Gateway /transcription-model failed (${response.status}): ${extractGatewayErrorMessage(errText, response.status)}`,
    );
  }

  const payload = (await response.json()) as {
    text?: string;
    segments?: Array<{ text: string; startSecond: number; endSecond: number }>;
    words?: Array<{ text: string; startSecond: number; endSecond: number }>;
    language?: string | null;
    durationInSeconds?: number | null;
    warnings?: unknown[];
    usage?: Record<string, unknown>;
  };

  return {
    text: payload.text ?? "",
    segments: payload.segments,
    words: payload.words ?? undefined,
    language: payload.language ?? undefined,
    durationInSeconds: payload.durationInSeconds ?? undefined,
    warnings: payload.warnings,
    usage: payload.usage,
  };
}
