import type {
  AgentMessage,
  ModelProvider,
  ModelResponse,
  ToolCall,
} from "../agent/types.ts";
import type {
  ConfiguredMediaModel,
  MediaModelCategory,
} from "../config/types.ts";
import { DEFAULT_VERCEL_GATEWAY_URL } from "../config/store.ts";
import type { ModelServiceHealth } from "./types.ts";

export { DEFAULT_VERCEL_GATEWAY_URL };

export const DEFAULT_VERCEL_CONTEXT_WINDOW = 128_000;
export const DEFAULT_VERCEL_MAX_OUTPUT_TOKENS = 16_384;

export interface VercelGatewayProviderConfig {
  model: string;
  apiKey?: string;
  baseUrl?: string;
  temperature?: number;
  contextWindow?: number;
  maxOutputTokens?: number;
}

export interface VercelCatalogModel {
  id: string;
  name: string;
  ownedBy: string;
  type: string;
  description?: string;
  contextWindow?: number;
  maxTokens?: number;
  tags?: string[];
  outputModalities?: string[];
}

export type VercelHarnessGroupId = "deepseek" | "gpt-5" | "gemini";

export interface VercelHarnessGroup {
  id: VercelHarnessGroupId;
  label: string;
  models: VercelCatalogModel[];
}

export interface MediaCatalogItem {
  id: string;
  name: string;
  ownedBy: string;
  category: MediaModelCategory;
  description?: string;
  provider: "vercel";
}

export interface GroupedMediaModels {
  category: MediaModelCategory;
  label: string;
  models: ConfiguredMediaModel[];
}

interface RawVercelModelsResponse {
  data?: Array<{
    id?: string;
    name?: string;
    owned_by?: string;
    type?: string;
    description?: string;
    context_window?: number;
    max_tokens?: number;
    tags?: string[];
    modalities?: {
      input?: string[];
      output?: string[];
    };
  }>;
}

interface OpenAiToolCall {
  id?: string;
  type?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

interface OpenAiStreamToolCallDelta {
  index?: number;
  id?: string;
  type?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

interface OpenAiChatResponse {
  choices?: Array<{
    message?: {
      role?: string;
      content?: string | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
      tool_calls?: OpenAiToolCall[];
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
  };
  error?: {
    message?: string;
  };
}

interface OpenAiStreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
      tool_calls?: OpenAiStreamToolCallDelta[];
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
  };
  error?: {
    message?: string;
  };
}

export const FALLBACK_VERCEL_MODELS: VercelCatalogModel[] = [
  // DeepSeek harness models
  {
    id: "deepseek/deepseek-v4-pro",
    name: "DeepSeek V4 Pro",
    ownedBy: "deepseek",
    type: "language",
    contextWindow: 128_000,
    maxTokens: 16_384,
    outputModalities: ["text"],
  },
  {
    id: "deepseek/deepseek-v4-flash",
    name: "DeepSeek V4 Flash",
    ownedBy: "deepseek",
    type: "language",
    contextWindow: 128_000,
    maxTokens: 16_384,
    outputModalities: ["text"],
  },
  {
    id: "deepseek/deepseek-v3.2",
    name: "DeepSeek V3.2",
    ownedBy: "deepseek",
    type: "language",
    contextWindow: 128_000,
    maxTokens: 16_384,
    outputModalities: ["text"],
  },
  {
    id: "deepseek/deepseek-r1",
    name: "DeepSeek R1",
    ownedBy: "deepseek",
    type: "language",
    contextWindow: 128_000,
    maxTokens: 16_384,
    outputModalities: ["text"],
  },
  // OpenAI GPT 5.x harness models
  {
    id: "openai/gpt-5.5",
    name: "GPT-5.5",
    ownedBy: "openai",
    type: "language",
    contextWindow: 400_000,
    maxTokens: 128_000,
    outputModalities: ["text"],
  },
  {
    id: "openai/gpt-5.4",
    name: "GPT-5.4",
    ownedBy: "openai",
    type: "language",
    contextWindow: 400_000,
    maxTokens: 128_000,
    outputModalities: ["text"],
  },
  {
    id: "openai/gpt-5.4-mini",
    name: "GPT-5.4 Mini",
    ownedBy: "openai",
    type: "language",
    contextWindow: 400_000,
    maxTokens: 128_000,
    outputModalities: ["text"],
  },
  {
    id: "openai/gpt-5",
    name: "GPT-5",
    ownedBy: "openai",
    type: "language",
    contextWindow: 400_000,
    maxTokens: 128_000,
    outputModalities: ["text"],
  },
  {
    id: "openai/gpt-5-mini",
    name: "GPT-5 Mini",
    ownedBy: "openai",
    type: "language",
    contextWindow: 400_000,
    maxTokens: 128_000,
    outputModalities: ["text"],
  },
  // Google Gemini harness models
  {
    id: "google/gemini-4-neon",
    name: "Gemini 4 Neon",
    ownedBy: "google",
    type: "language",
    contextWindow: 1_000_000,
    maxTokens: 65_536,
    outputModalities: ["text"],
  },
  {
    id: "google/gemini-3.7-flash",
    name: "Gemini 3.7 Flash",
    ownedBy: "google",
    type: "language",
    contextWindow: 1_000_000,
    maxTokens: 65_536,
    outputModalities: ["text"],
  },
  {
    id: "google/gemini-2.5-pro",
    name: "Gemini 2.5 Pro",
    ownedBy: "google",
    type: "language",
    contextWindow: 1_000_000,
    maxTokens: 65_536,
    outputModalities: ["text"],
  },
  {
    id: "google/gemini-2.5-flash",
    name: "Gemini 2.5 Flash",
    ownedBy: "google",
    type: "language",
    contextWindow: 1_000_000,
    maxTokens: 65_536,
    outputModalities: ["text"],
  },
  // Media generation fallback catalog (video, image, audio, transcription)
  {
    id: "bytedance/seedance-2.0",
    name: "Seedance 2.0",
    ownedBy: "bytedance",
    type: "video",
    outputModalities: ["video"],
  },
  {
    id: "bytedance/seedance-2.5",
    name: "Seedance 2.5",
    ownedBy: "bytedance",
    type: "video",
    outputModalities: ["video"],
  },
  {
    id: "google/veo-3.1-generate-001",
    name: "Veo 3.1",
    ownedBy: "google",
    type: "video",
    outputModalities: ["video"],
  },
  {
    id: "klingai/kling-v3.0-t2v",
    name: "Kling v3.0 Text-to-Video",
    ownedBy: "klingai",
    type: "video",
    outputModalities: ["video"],
  },
  {
    id: "alibaba/wan-v3.0-video",
    name: "Wan v3.0 Video",
    ownedBy: "alibaba",
    type: "video",
    outputModalities: ["video"],
  },
  {
    id: "bfl/flux-2-pro",
    name: "FLUX.2 Pro",
    ownedBy: "bfl",
    type: "image",
    outputModalities: ["image"],
  },
  {
    id: "bfl/flux-3.1-image",
    name: "FLUX 3.1 Image",
    ownedBy: "bfl",
    type: "image",
    outputModalities: ["image"],
  },
  {
    id: "google/gemini-2.5-flash-image",
    name: "Gemini 2.5 Flash Image",
    ownedBy: "google",
    type: "image",
    outputModalities: ["image"],
  },
  {
    id: "elevenlabs/eleven-v3",
    name: "ElevenLabs v3",
    ownedBy: "elevenlabs",
    type: "speech",
    outputModalities: ["audio"],
  },
  {
    id: "elevenlabs/eleven-multilingual-v2",
    name: "ElevenLabs Multilingual v2",
    ownedBy: "elevenlabs",
    type: "speech",
    outputModalities: ["audio"],
  },
  {
    id: "elevenlabs/scribe-v2",
    name: "ElevenLabs Scribe v2",
    ownedBy: "elevenlabs",
    type: "transcription",
    outputModalities: ["text"],
  },
];

export const MEDIA_CATEGORY_ORDER: MediaModelCategory[] = [
  "video",
  "image",
  "audio",
  "transcription",
  "other",
];

export const MEDIA_CATEGORY_LABELS: Record<MediaModelCategory, string> = {
  video: "Video",
  image: "Image",
  audio: "Audio / Speech",
  transcription: "Transcription",
  other: "Other",
};

const catalogCache = new Map<
  string,
  { models: VercelCatalogModel[]; fetchedAt: number }
>();
const CATALOG_CACHE_TTL_MS = 5 * 60_000;

export function clearVercelCatalogCache(): void {
  catalogCache.clear();
}

export async function fetchVercelModels(options?: {
  baseUrl?: string;
  apiKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  forceRefresh?: boolean;
}): Promise<{
  models: VercelCatalogModel[];
  source: "live" | "cache" | "fallback";
  error?: string;
}> {
  const baseUrl = (options?.baseUrl ?? DEFAULT_VERCEL_GATEWAY_URL).replace(
    /\/+$/,
    "",
  );
  const cached = catalogCache.get(baseUrl);
  if (
    !options?.forceRefresh &&
    cached &&
    Date.now() - cached.fetchedAt < CATALOG_CACHE_TTL_MS
  ) {
    return { models: cached.models, source: "cache" };
  }

  const timeoutMs = options?.timeoutMs ?? 5000;
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  options?.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer =
    timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    const headers: Record<string, string> = {};
    if (options?.apiKey?.trim()) {
      headers.Authorization = `Bearer ${options.apiKey.trim()}`;
    }
    const response = await fetch(`${baseUrl}/models`, {
      headers,
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Vercel AI Gateway /models failed (${response.status})`);
    }
    const payload = (await response.json()) as RawVercelModelsResponse;
    const models: VercelCatalogModel[] = [];
    for (const item of payload.data ?? []) {
      if (!item?.id || typeof item.id !== "string") continue;
      const ownedBy =
        item.owned_by ??
        (item.id.includes("/") ? item.id.split("/")[0]! : "vercel");
      models.push({
        id: item.id,
        name: item.name || item.id,
        ownedBy,
        type: item.type || "language",
        description: item.description,
        contextWindow:
          typeof item.context_window === "number" && item.context_window > 0
            ? item.context_window
            : undefined,
        maxTokens:
          typeof item.max_tokens === "number" && item.max_tokens > 0
            ? item.max_tokens
            : undefined,
        tags: item.tags,
        outputModalities: item.modalities?.output,
      });
    }

    if (models.length === 0) {
      return {
        models: FALLBACK_VERCEL_MODELS,
        source: "fallback",
        error: "Gateway returned empty model list",
      };
    }

    catalogCache.set(baseUrl, { models, fetchedAt: Date.now() });
    return { models, source: "live" };
  } catch (err) {
    return {
      models: FALLBACK_VERCEL_MODELS,
      source: "fallback",
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (timer) clearTimeout(timer);
    options?.signal?.removeEventListener("abort", onExternalAbort);
  }
}

export function buildVercelHarnessGroups(
  models: VercelCatalogModel[],
): VercelHarnessGroup[] {
  const languageModels = models.filter(
    (model) =>
      model.type === "language" && !model.id.toLowerCase().endsWith("-batch"),
  );

  const byId = (a: VercelCatalogModel, b: VercelCatalogModel) =>
    a.id.localeCompare(b.id);

  const deepseek = languageModels
    .filter((model) => model.id.toLowerCase().startsWith("deepseek/"))
    .sort(byId);

  const gpt5 = languageModels
    .filter((model) => model.id.toLowerCase().startsWith("openai/gpt-5"))
    .sort(byId);

  const gemini = languageModels
    .filter((model) => model.id.toLowerCase().startsWith("google/gemini"))
    .sort(byId);

  return [
    { id: "deepseek", label: "DeepSeek", models: deepseek },
    { id: "gpt-5", label: "GPT 5.x", models: gpt5 },
    { id: "gemini", label: "Gemini", models: gemini },
  ];
}

export function classifyMediaCategory(
  model: Pick<VercelCatalogModel, "type" | "outputModalities" | "id">,
): MediaModelCategory | null {
  const type = model.type.toLowerCase();
  const outputs = (model.outputModalities ?? []).map((item) =>
    item.toLowerCase(),
  );

  if (type === "video" || outputs.includes("video")) {
    return "video";
  }
  if (type === "image" || outputs.includes("image")) {
    return "image";
  }
  if (type === "speech" || type === "audio" || outputs.includes("audio")) {
    return "audio";
  }
  if (type === "transcription") {
    return "transcription";
  }
  return null;
}

export function inferMediaCategoryFromId(modelId: string): MediaModelCategory {
  const lower = modelId.toLowerCase();
  if (
    /(video|t2v|i2v|r2v|veo|seedance|kling|wan|sora|runway|luma|pika|happywan|minimax-h)/.test(
      lower,
    )
  ) {
    return "video";
  }
  if (
    /(image|flux|imagen|dall-e|gpt-image|recraft|ideogram|nano-banana|sdxl|stable-diffusion|midjourney)/.test(
      lower,
    )
  ) {
    return "image";
  }
  if (/(transcribe|stt|whisper|scribe|asr)/.test(lower)) {
    return "transcription";
  }
  if (/(tts|speech|audio|eleven|music|suno|udio|voice|lyria)/.test(lower)) {
    return "audio";
  }
  return "other";
}

export function buildMediaGenerationCatalog(
  models: VercelCatalogModel[],
): MediaCatalogItem[] {
  const items: MediaCatalogItem[] = [];
  for (const model of models) {
    const category = classifyMediaCategory(model);
    if (!category) continue;
    items.push({
      id: model.id,
      name: model.name,
      ownedBy: model.ownedBy,
      category,
      description: model.description,
      provider: "vercel",
    });
  }
  return items.sort((a, b) => {
    const catDiff =
      MEDIA_CATEGORY_ORDER.indexOf(a.category) -
      MEDIA_CATEGORY_ORDER.indexOf(b.category);
    if (catDiff !== 0) return catDiff;
    return a.id.localeCompare(b.id);
  });
}

export function searchMediaCatalog(
  catalog: MediaCatalogItem[],
  query: string,
  limit = 40,
): MediaCatalogItem[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) {
    return catalog.slice(0, limit);
  }

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const scored: Array<{ item: MediaCatalogItem; score: number }> = [];

  for (const item of catalog) {
    const idLower = item.id.toLowerCase();
    const nameLower = item.name.toLowerCase();
    const catLabel = MEDIA_CATEGORY_LABELS[item.category].toLowerCase();
    const haystack = `${idLower} ${nameLower} ${item.ownedBy.toLowerCase()} ${item.category} ${catLabel}`;

    const matchesAll = tokens.every((token) => haystack.includes(token));
    if (!matchesAll) continue;

    let score = 0;
    if (idLower === trimmed) score += 100;
    else if (idLower.startsWith(trimmed)) score += 60;
    else if (idLower.includes(trimmed)) score += 40;

    if (nameLower.includes(trimmed)) score += 25;
    if (item.category === trimmed || catLabel.includes(trimmed)) score += 20;

    scored.push({ item, score });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.item.id.localeCompare(b.item.id);
  });

  return scored.slice(0, limit).map((entry) => entry.item);
}

export function groupConfiguredMediaModels(
  models: ConfiguredMediaModel[],
): GroupedMediaModels[] {
  const grouped = new Map<MediaModelCategory, ConfiguredMediaModel[]>();
  for (const model of models) {
    const list = grouped.get(model.category) ?? [];
    list.push(model);
    grouped.set(model.category, list);
  }

  const result: GroupedMediaModels[] = [];
  for (const category of MEDIA_CATEGORY_ORDER) {
    const list = grouped.get(category);
    if (!list || list.length === 0) continue;
    result.push({
      category,
      label: MEDIA_CATEGORY_LABELS[category],
      models: [...list].sort((a, b) => a.id.localeCompare(b.id)),
    });
  }
  return result;
}

function parseJsonObjectSafe(raw: string | undefined): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { _raw: raw };
  }
}

export async function verifyVercelApiKey(options: {
  apiKey: string;
  baseUrl?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<ModelServiceHealth> {
  const apiKey = options.apiKey.trim();
  const baseUrl = (options.baseUrl ?? DEFAULT_VERCEL_GATEWAY_URL).replace(
    /\/+$/,
    "",
  );
  if (!apiKey) {
    return {
      ok: false,
      latencyMs: 0,
      detail: "Vercel AI Gateway API key is not configured",
    };
  }

  const start = performance.now();
  const timeoutMs = options.timeoutMs ?? 5000;
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer =
    timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    const response = await fetch(`${baseUrl}/credits`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: controller.signal,
    });
    const latencyMs = Math.round(performance.now() - start);

    if (response.ok) {
      return {
        ok: true,
        latencyMs,
        detail: `Authenticated with Vercel AI Gateway (${baseUrl})`,
      };
    }

    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        latencyMs,
        detail: "Vercel AI Gateway authentication failed (invalid API key)",
      };
    }

    if (response.status === 404) {
      const modelsResp = await fetch(`${baseUrl}/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: controller.signal,
      });
      const fallbackLatency = Math.round(performance.now() - start);
      return modelsResp.ok
        ? {
            ok: true,
            latencyMs: fallbackLatency,
            detail: `Connected to Vercel AI Gateway (${baseUrl})`,
          }
        : {
            ok: false,
            latencyMs: fallbackLatency,
            detail: `Vercel AI Gateway returned HTTP ${modelsResp.status}`,
          };
    }

    return {
      ok: false,
      latencyMs,
      detail: `Vercel AI Gateway health check failed (${response.status})`,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Math.round(performance.now() - start),
      detail: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener("abort", onExternalAbort);
  }
}

export class VercelGatewayProvider implements ModelProvider {
  readonly name: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  private readonly apiKey: string;
  private readonly temperature?: number;

  constructor(config: VercelGatewayProviderConfig) {
    this.model = config.model.trim();
    this.apiKey = (
      config.apiKey ??
      process.env.AI_GATEWAY_API_KEY ??
      ""
    ).trim();
    this.baseUrl = (
      config.baseUrl ??
      process.env.AI_GATEWAY_BASE_URL ??
      DEFAULT_VERCEL_GATEWAY_URL
    ).replace(/\/+$/, "");
    this.contextWindow = config.contextWindow ?? DEFAULT_VERCEL_CONTEXT_WINDOW;
    const maxAllowedOutput = Math.max(
      256,
      Math.floor(this.contextWindow * 0.5),
    );
    this.maxOutputTokens = Math.min(
      config.maxOutputTokens ?? DEFAULT_VERCEL_MAX_OUTPUT_TOKENS,
      maxAllowedOutput,
    );
    this.temperature = config.temperature;
    this.name = `vercel:${this.model}`;
  }

  async generate(input: {
    messages: AgentMessage[];
    systemPrompt: string;
    tools: Array<{
      name: string;
      description: string;
      parameters?: Record<string, unknown>;
    }>;
    signal?: AbortSignal;
    onToken?: (token: string) => void;
  }): Promise<ModelResponse> {
    if (!this.apiKey) {
      throw new Error(
        "Vercel AI Gateway API key is not configured. Open Model (m) to add your API key.",
      );
    }

    const messages = [
      { role: "system", content: input.systemPrompt },
      ...input.messages.map((msg) => {
        if (msg.role === "tool") {
          return {
            role: "tool",
            tool_call_id: msg.toolCallId ?? `tool_${msg.id}`,
            content: msg.content,
            ...(msg.toolName ? { name: msg.toolName } : {}),
          };
        }
        if (msg.role === "assistant" && msg.toolCalls?.length) {
          return {
            role: "assistant",
            content: msg.content || null,
            tool_calls: msg.toolCalls.map((call) => ({
              id: call.id,
              type: "function",
              function: {
                name: call.name,
                arguments: JSON.stringify(call.args ?? {}),
              },
            })),
          };
        }
        return {
          role: msg.role,
          content: msg.content,
        };
      }),
    ];

    const tools =
      input.tools.length > 0
        ? input.tools.map((tool) => ({
            type: "function",
            function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters ?? { type: "object", properties: {} },
            },
          }))
        : undefined;

    const shouldStream = Boolean(input.onToken);
    const body: Record<string, unknown> = {
      model: this.model,
      messages,
      stream: shouldStream,
      max_tokens: this.maxOutputTokens,
      ...(shouldStream ? { stream_options: { include_usage: true } } : {}),
      ...(this.temperature !== undefined
        ? { temperature: this.temperature }
        : {}),
      ...(tools ? { tools } : {}),
    };

    const response = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: input.signal,
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => response.statusText);
      throw new Error(
        `Vercel AI Gateway /chat/completions failed (${response.status}): ${errorText}`,
      );
    }

    if (!shouldStream || !response.body) {
      const data = (await response.json()) as OpenAiChatResponse;
      return this.toModelResponse(data);
    }

    return this.consumeStream(response.body, input.onToken!);
  }

  private async consumeStream(
    body: ReadableStream<Uint8Array>,
    onToken: (token: string) => void,
  ): Promise<ModelResponse> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let fullText = "";
    let fullThinking = "";
    let receivedDone = false;
    let finishReason: string | undefined;
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;

    const toolCallAccum = new Map<
      number,
      { id: string; name: string; arguments: string }
    >();

    const processLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("data:")) return;
      const dataStr = trimmed.slice(5).trim();
      if (!dataStr) return;
      if (dataStr === "[DONE]") {
        receivedDone = true;
        return;
      }

      const chunk = JSON.parse(dataStr) as OpenAiStreamChunk;
      if (chunk.error?.message) {
        throw new Error(
          `Vercel AI Gateway stream error: ${chunk.error.message}`,
        );
      }

      const choice = chunk.choices?.[0];
      const delta = choice?.delta;
      if (delta?.content) {
        fullText += delta.content;
        onToken(delta.content);
      }
      const reasoning = delta?.reasoning ?? delta?.reasoning_content;
      if (reasoning) {
        fullThinking += reasoning;
      }

      if (delta?.tool_calls?.length) {
        for (const tc of delta.tool_calls) {
          const index = tc.index ?? 0;
          const existing = toolCallAccum.get(index) ?? {
            id: tc.id || `vercel_tc_${Date.now()}_${index}`,
            name: "",
            arguments: "",
          };
          if (tc.id) existing.id = tc.id;
          if (tc.function?.name) existing.name += tc.function.name;
          if (tc.function?.arguments) {
            existing.arguments += tc.function.arguments;
          }
          toolCallAccum.set(index, existing);
        }
      }

      if (choice?.finish_reason) {
        finishReason = choice.finish_reason;
        receivedDone = true;
      }

      if (chunk.usage) {
        if (chunk.usage.prompt_tokens !== undefined) {
          inputTokens = chunk.usage.prompt_tokens;
        }
        if (chunk.usage.completion_tokens !== undefined) {
          outputTokens = chunk.usage.completion_tokens;
        }
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        let newlineIdx = buffer.indexOf("\n");
        while (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx);
          buffer = buffer.slice(newlineIdx + 1);
          processLine(line);
          newlineIdx = buffer.indexOf("\n");
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        processLine(buffer);
      }
    } finally {
      reader.releaseLock();
    }

    const toolCalls: ToolCall[] = Array.from(toolCallAccum.entries())
      .sort(([a], [b]) => a - b)
      .filter(([, tc]) => Boolean(tc.name))
      .map(([, tc]) => ({
        id: tc.id,
        name: tc.name,
        args: parseJsonObjectSafe(tc.arguments),
      }));

    return {
      text: fullText,
      ...(fullThinking ? { thinking: fullThinking } : {}),
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      done: toolCalls.length === 0 && receivedDone,
      doneReason: finishReason ?? (receivedDone ? undefined : "incomplete"),
      usage: {
        inputTokens,
        outputTokens,
      },
    };
  }

  private toModelResponse(data: OpenAiChatResponse): ModelResponse {
    if (data.error?.message) {
      throw new Error(`Vercel AI Gateway error: ${data.error.message}`);
    }
    const choice = data.choices?.[0];
    const message = choice?.message;
    const thinking =
      message?.reasoning ?? message?.reasoning_content ?? undefined;
    const toolCalls: ToolCall[] = (message?.tool_calls ?? [])
      .filter((tc) => Boolean(tc.function?.name))
      .map((tc, index) => ({
        id: tc.id || `vercel_tc_${Date.now()}_${index}`,
        name: tc.function!.name!,
        args: parseJsonObjectSafe(tc.function?.arguments),
      }));

    return {
      text: message?.content ?? "",
      ...(thinking ? { thinking } : {}),
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      done: toolCalls.length === 0,
      doneReason: choice?.finish_reason ?? undefined,
      usage: {
        inputTokens: data.usage?.prompt_tokens,
        outputTokens: data.usage?.completion_tokens,
      },
    };
  }

  async healthCheck(signal?: AbortSignal): Promise<ModelServiceHealth> {
    const result = await verifyVercelApiKey({
      apiKey: this.apiKey,
      baseUrl: this.baseUrl,
      signal,
    });
    if (result.ok) {
      return {
        ...result,
        detail: `Connected to Vercel AI Gateway (${this.model})`,
      };
    }
    return result;
  }
}
