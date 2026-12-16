import {
  normalizeBaseUrl,
  OpenAiCompatibleProvider,
  type OpenAiModelListEntry,
  type OpenAiModelListResponse,
} from "./openai-compatible.ts";
import type { ModelServiceHealth } from "./types.ts";

/** oMLX: local Apple Silicon MLX inference server with an OpenAI-compatible API. */
export const DEFAULT_OMLX_BASE_URL = "http://127.0.0.1:8000/v1";
export const DEFAULT_OMLX_CONTEXT_WINDOW = 32_768;
export const DEFAULT_OMLX_MAX_OUTPUT_TOKENS = 8_192;

const OMLX_TEXT_MODEL_TYPES = new Set([
  "llm",
  "vlm",
  "chat",
  "text",
  "language",
  "completion",
  "multimodal",
]);

const OMLX_NON_TEXT_MODEL_TYPES = new Set([
  "embedding",
  "embed",
  "rerank",
  "reranker",
  "audio",
  "tts",
  "stt",
  "asr",
  "sts",
  "speech",
  "transcription",
  "whisper",
  "image",
  "diffusion",
]);

const OMLX_NON_TEXT_ID_RE =
  /(?:^|[-_/:])(embed|embedding|bge|e5|gte|minilm|rerank|reranker|arctic-embed|whisper|kokoro|parakeet|cosyvoice|deepfilternet|mossformer|samaudio|f5-tts|tts|asr|stt)(?:$|[-_/:.])/i;

export interface OmlxProviderConfig {
  model: string;
  baseUrl?: string;
  apiKey?: string;
  temperature?: number;
  contextWindow?: number;
  maxOutputTokens?: number;
}

export interface OmlxModelInfo {
  id: string;
  title?: string;
  ownedBy?: string;
  /** Detected or configured oMLX engine type, e.g. "llm", "vlm", "embedding", "audio". */
  modelType?: string;
  contextWindow?: number;
  /** Optional server-reported load state, e.g. "loaded" / "unloaded". */
  state?: string;
  isTextModel: boolean;
}

export interface OmlxDiscoveryResult {
  running: boolean;
  authRequired: boolean;
  baseUrl: string;
  models: OmlxModelInfo[];
  textModels: OmlxModelInfo[];
  detail?: string;
}

export class OmlxAuthError extends Error {
  readonly status: number;

  constructor(status: number, message?: string) {
    super(
      message ??
        `oMLX authentication failed (${status}). Set OMLX_API_KEY or configure omlx.apiKey in ~/.talice/auth.json.`,
    );
    this.name = "OmlxAuthError";
    this.status = status;
  }
}

export function resolveOmlxBaseUrl(
  raw?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidate =
    raw?.trim() || env.OMLX_BASE_URL?.trim() || DEFAULT_OMLX_BASE_URL;
  const normalized = normalizeBaseUrl(candidate);
  if (!normalized) return DEFAULT_OMLX_BASE_URL;
  return /\/v\d+$/i.test(normalized) ? normalized : `${normalized}/v1`;
}

export function resolveOmlxApiKey(
  raw?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (raw !== undefined) {
    return raw.trim();
  }
  return (env.OMLX_API_KEY ?? "").trim();
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function extractModelType(entry: OpenAiModelListEntry): string | undefined {
  const meta = entry.meta ?? {};
  const raw =
    typeof entry.model_type === "string"
      ? entry.model_type
      : typeof entry.type === "string"
        ? entry.type
        : typeof meta.model_type === "string"
          ? meta.model_type
          : undefined;
  const trimmed = raw?.trim().toLowerCase();
  return trimmed || undefined;
}

export function isOmlxTextModel(entry: OpenAiModelListEntry): boolean {
  const modelType = extractModelType(entry);
  if (modelType) {
    if (OMLX_TEXT_MODEL_TYPES.has(modelType)) {
      return true;
    }
    if (OMLX_NON_TEXT_MODEL_TYPES.has(modelType)) {
      return false;
    }
  }

  if (Array.isArray(entry.capabilities) && entry.capabilities.length > 0) {
    const normalized = entry.capabilities.map((cap) => cap.toLowerCase());
    if (normalized.includes("completion") || normalized.includes("chat")) {
      return true;
    }
    if (
      normalized.includes("embedding") ||
      normalized.includes("rerank") ||
      normalized.includes("audio")
    ) {
      return false;
    }
  }

  const id = typeof entry.id === "string" ? entry.id.trim() : "";
  if (id && OMLX_NON_TEXT_ID_RE.test(id)) {
    return false;
  }

  return true;
}

export function toOmlxModelInfo(
  entry: OpenAiModelListEntry,
): OmlxModelInfo | null {
  const id = typeof entry.id === "string" ? entry.id.trim() : "";
  if (!id) return null;
  const meta = entry.meta ?? {};
  const title =
    typeof meta.title === "string" && meta.title.trim()
      ? meta.title.trim()
      : typeof entry.name === "string" && entry.name.trim() && entry.name !== id
        ? entry.name.trim()
        : undefined;
  const ownedBy =
    typeof entry.owned_by === "string" && entry.owned_by.trim()
      ? entry.owned_by.trim()
      : undefined;
  const modelType = extractModelType(entry);
  const state =
    typeof meta.state === "string" && meta.state.trim()
      ? meta.state.trim()
      : undefined;
  const contextWindow =
    positiveInt(entry.context_length) ??
    positiveInt(entry.max_model_len) ??
    positiveInt(entry.context_window) ??
    positiveInt(entry.max_context_length) ??
    positiveInt(meta.context_length) ??
    positiveInt(meta.max_model_len) ??
    positiveInt(meta.context_window);

  return {
    id,
    ...(title ? { title } : {}),
    ...(ownedBy ? { ownedBy } : {}),
    ...(modelType ? { modelType } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(state ? { state } : {}),
    isTextModel: isOmlxTextModel(entry),
  };
}

export async function fetchOmlxModels(options?: {
  baseUrl?: string;
  apiKey?: string;
  signal?: AbortSignal;
}): Promise<OmlxModelInfo[]> {
  const baseUrl = resolveOmlxBaseUrl(options?.baseUrl);
  const apiKey = resolveOmlxApiKey(options?.apiKey);
  const headers: Record<string, string> = apiKey
    ? { Authorization: `Bearer ${apiKey}` }
    : {};
  const response = await fetch(`${baseUrl}/models`, {
    headers,
    signal: options?.signal,
  });
  if (response.status === 401 || response.status === 403) {
    throw new OmlxAuthError(response.status);
  }
  if (!response.ok) {
    throw new Error(`oMLX /models failed (${response.status})`);
  }
  const data = (await response.json()) as OpenAiModelListResponse;
  return (data.data ?? [])
    .map(toOmlxModelInfo)
    .filter((model): model is OmlxModelInfo => model !== null);
}

export async function discoverOmlx(options?: {
  baseUrl?: string;
  apiKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<OmlxDiscoveryResult> {
  const baseUrl = resolveOmlxBaseUrl(options?.baseUrl);
  const timeoutMs = options?.timeoutMs ?? 2500;
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  options?.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer =
    timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    const models = await fetchOmlxModels({
      baseUrl,
      apiKey: options?.apiKey,
      signal: controller.signal,
    });
    const textModels = models.filter((model) => model.isTextModel);
    return {
      running: true,
      authRequired: false,
      baseUrl,
      models,
      textModels,
      detail:
        textModels.length > 0
          ? `${textModels.length} text model${textModels.length === 1 ? "" : "s"} available`
          : models.length > 0
            ? "oMLX running, no text/chat models available"
            : "oMLX running, no models available",
    };
  } catch (err) {
    if (err instanceof OmlxAuthError) {
      return {
        running: true,
        authRequired: true,
        baseUrl,
        models: [],
        textModels: [],
        detail: err.message,
      };
    }
    const reason = err instanceof Error ? err.message : String(err);
    return {
      running: false,
      authRequired: false,
      baseUrl,
      models: [],
      textModels: [],
      detail: `oMLX server not reachable at ${baseUrl} (${reason})`,
    };
  } finally {
    if (timer) clearTimeout(timer);
    options?.signal?.removeEventListener("abort", onExternalAbort);
  }
}

export class OmlxProvider extends OpenAiCompatibleProvider {
  constructor(config: OmlxProviderConfig) {
    super({
      model: config.model,
      baseUrl: resolveOmlxBaseUrl(config.baseUrl),
      apiKey: resolveOmlxApiKey(config.apiKey),
      contextWindow: config.contextWindow ?? DEFAULT_OMLX_CONTEXT_WINDOW,
      maxOutputTokens: config.maxOutputTokens ?? DEFAULT_OMLX_MAX_OUTPUT_TOKENS,
      temperature: config.temperature,
      label: "oMLX",
      namePrefix: "omlx",
      estimatedCostUsd: 0,
    });
  }

  async healthCheck(signal?: AbortSignal): Promise<ModelServiceHealth> {
    const start = performance.now();
    try {
      const models = await fetchOmlxModels({
        baseUrl: this.baseUrl,
        apiKey: this.apiKey,
        signal,
      });
      const available = models.some((model) => model.id === this.model);
      return {
        ok: available,
        latencyMs: Math.round(performance.now() - start),
        detail: available
          ? `Model "${this.model}" available on ${this.baseUrl}`
          : `oMLX reachable, but model "${this.model}" not found (available: ${
              models.map((model) => model.id).join(", ") || "none"
            })`,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Math.round(performance.now() - start),
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
