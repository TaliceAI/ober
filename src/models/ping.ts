import {
  normalizeBaseUrl,
  OpenAiCompatibleProvider,
  type OpenAiModelListEntry,
  type OpenAiModelListResponse,
} from "./openai-compatible.ts";
import type { ModelServiceHealth } from "./types.ts";

/** Ping: local LLM server with an OpenAI-compatible API. */
export const DEFAULT_PING_BASE_URL = "http://127.0.0.1:7464/v1";
export const DEFAULT_PING_CONTEXT_WINDOW = 32_768;
export const DEFAULT_PING_MAX_OUTPUT_TOKENS = 8_192;

export interface PingProviderConfig {
  model: string;
  baseUrl?: string;
  temperature?: number;
  contextWindow?: number;
  maxOutputTokens?: number;
}

export interface PingModelInfo {
  id: string;
  title?: string;
  contextWindow?: number;
  /** Server-reported load state, e.g. "loaded" / "unloaded". */
  state?: string;
}

export interface PingDiscoveryResult {
  running: boolean;
  baseUrl: string;
  models: PingModelInfo[];
  detail?: string;
}

export function resolvePingBaseUrl(raw?: string): string {
  return normalizeBaseUrl(
    raw ?? process.env.PING_BASE_URL ?? DEFAULT_PING_BASE_URL,
  );
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

export function toPingModelInfo(
  entry: OpenAiModelListEntry,
): PingModelInfo | null {
  const id = typeof entry.id === "string" ? entry.id.trim() : "";
  if (!id) return null;
  const meta = entry.meta ?? {};
  const title = typeof meta.title === "string" ? meta.title : undefined;
  const state = typeof meta.state === "string" ? meta.state : undefined;
  const contextWindow =
    positiveInt(entry.context_length) ??
    positiveInt(entry.max_model_len) ??
    positiveInt(entry.context_window);
  return {
    id,
    ...(title ? { title } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(state ? { state } : {}),
  };
}

export async function fetchPingModels(options?: {
  baseUrl?: string;
  signal?: AbortSignal;
}): Promise<PingModelInfo[]> {
  const baseUrl = resolvePingBaseUrl(options?.baseUrl);
  const response = await fetch(`${baseUrl}/models`, {
    signal: options?.signal,
  });
  if (!response.ok) {
    throw new Error(`Ping /models failed (${response.status})`);
  }
  const data = (await response.json()) as OpenAiModelListResponse;
  return (data.data ?? [])
    .map(toPingModelInfo)
    .filter((model): model is PingModelInfo => model !== null);
}

export async function discoverPing(options?: {
  baseUrl?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<PingDiscoveryResult> {
  const baseUrl = resolvePingBaseUrl(options?.baseUrl);
  const timeoutMs = options?.timeoutMs ?? 2500;
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  options?.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer =
    timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    const models = await fetchPingModels({
      baseUrl,
      signal: controller.signal,
    });
    return {
      running: true,
      baseUrl,
      models,
      detail:
        models.length > 0
          ? `${models.length} model${models.length === 1 ? "" : "s"} available`
          : "Ping running, no models available",
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      running: false,
      baseUrl,
      models: [],
      detail: `Ping server not reachable at ${baseUrl} (${reason})`,
    };
  } finally {
    if (timer) clearTimeout(timer);
    options?.signal?.removeEventListener("abort", onExternalAbort);
  }
}

export class PingProvider extends OpenAiCompatibleProvider {
  constructor(config: PingProviderConfig) {
    super({
      model: config.model,
      baseUrl: resolvePingBaseUrl(config.baseUrl),
      contextWindow: config.contextWindow ?? DEFAULT_PING_CONTEXT_WINDOW,
      maxOutputTokens: config.maxOutputTokens ?? DEFAULT_PING_MAX_OUTPUT_TOKENS,
      temperature: config.temperature,
      label: "Ping",
      namePrefix: "ping",
      estimatedCostUsd: 0,
    });
  }

  async healthCheck(signal?: AbortSignal): Promise<ModelServiceHealth> {
    const start = performance.now();
    try {
      const models = await fetchPingModels({ baseUrl: this.baseUrl, signal });
      const available = models.some((model) => model.id === this.model);
      return {
        ok: available,
        latencyMs: Math.round(performance.now() - start),
        detail: available
          ? `Model "${this.model}" available on ${this.baseUrl}`
          : `Ping reachable, but model "${this.model}" not found (available: ${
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
