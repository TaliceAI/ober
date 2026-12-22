import type {
  AgentMessage,
  ModelProvider,
  ModelResponse,
  ToolCall,
} from "../agent/types.ts";

/**
 * Shared chat client for servers that speak the OpenAI `/chat/completions`
 * protocol (Vercel AI Gateway, Ping, oMLX, ...). Subclasses add
 * provider-specific auth checks, defaults and health checks.
 */

export interface OpenAiCompatibleProviderConfig {
  model: string;
  /** Base URL including the API version segment, e.g. `http://host/v1`. */
  baseUrl: string;
  /** Sent as a Bearer token when set. */
  apiKey?: string;
  /** Undefined when the server does not report one. */
  contextWindow?: number;
  maxOutputTokens: number;
  temperature?: number;
  /** Human-readable provider name used in error messages. */
  label: string;
  /** Prefix for `ModelProvider.name` and generated tool-call ids. */
  namePrefix: string;
  /** Fixed per-request cost to report (e.g. 0 for local servers). */
  estimatedCostUsd?: number;
}

export interface OpenAiModelListEntry {
  id?: string;
  name?: string;
  owned_by?: string;
  type?: string;
  model_type?: string;
  context_length?: number;
  context_window?: number;
  max_model_len?: number;
  max_context_length?: number;
  max_tokens?: number;
  capabilities?: string[];
  meta?: Record<string, unknown>;
}

export interface OpenAiModelListResponse {
  data?: OpenAiModelListEntry[];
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

export function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

/** Caps output tokens at half the context window (min 256), when it is known. */
export function clampMaxOutputTokens(
  contextWindow: number | undefined,
  requested: number,
): number {
  if (contextWindow === undefined) return requested;
  const maxAllowed = Math.max(256, Math.floor(contextWindow * 0.5));
  return Math.min(requested, maxAllowed);
}

export function parseJsonObjectSafe(
  raw: string | undefined,
): Record<string, unknown> {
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

export class OpenAiCompatibleProvider implements ModelProvider {
  readonly name: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens: number;
  protected readonly apiKey: string;
  protected readonly label: string;
  private readonly namePrefix: string;
  private readonly temperature?: number;
  private readonly estimatedCostUsd?: number;

  constructor(config: OpenAiCompatibleProviderConfig) {
    this.model = config.model.trim();
    this.apiKey = (config.apiKey ?? "").trim();
    this.baseUrl = normalizeBaseUrl(config.baseUrl);
    this.contextWindow = config.contextWindow;
    this.maxOutputTokens = clampMaxOutputTokens(
      config.contextWindow,
      config.maxOutputTokens,
    );
    this.temperature = config.temperature;
    this.label = config.label;
    this.namePrefix = config.namePrefix;
    this.estimatedCostUsd = config.estimatedCostUsd;
    this.name = `${config.namePrefix}:${this.model}`;
  }

  protected authHeaders(): Record<string, string> {
    return this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {};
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
    onThinking?: (delta: string) => void;
    onToolCallDelta?: (delta: { index: number; name?: string }) => void;
  }): Promise<ModelResponse> {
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

    const shouldStream = Boolean(
      input.onToken || input.onThinking || input.onToolCallDelta,
    );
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
        ...this.authHeaders(),
      },
      body: JSON.stringify(body),
      signal: input.signal,
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => response.statusText);
      throw new Error(
        `${this.label} /chat/completions failed (${response.status}): ${errorText}`,
      );
    }

    if (!shouldStream || !response.body) {
      const data = (await response.json()) as OpenAiChatResponse;
      return this.toModelResponse(data);
    }

    return this.consumeStream(response.body, {
      onToken: input.onToken,
      onThinking: input.onThinking,
      onToolCallDelta: input.onToolCallDelta,
    });
  }

  private toolCallId(index: number): string {
    return `${this.namePrefix}_tc_${Date.now()}_${index}`;
  }

  private usage(inputTokens?: number, outputTokens?: number) {
    return {
      inputTokens,
      outputTokens,
      ...(this.estimatedCostUsd !== undefined
        ? { estimatedCostUsd: this.estimatedCostUsd }
        : {}),
    };
  }

  private async consumeStream(
    body: ReadableStream<Uint8Array>,
    callbacks: {
      onToken?: (token: string) => void;
      onThinking?: (delta: string) => void;
      onToolCallDelta?: (delta: { index: number; name?: string }) => void;
    },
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
        throw new Error(`${this.label} stream error: ${chunk.error.message}`);
      }

      const choice = chunk.choices?.[0];
      const delta = choice?.delta;
      if (delta?.content) {
        fullText += delta.content;
        callbacks.onToken?.(delta.content);
      }
      const reasoning = delta?.reasoning ?? delta?.reasoning_content;
      if (reasoning) {
        fullThinking += reasoning;
        callbacks.onThinking?.(reasoning);
      }

      if (delta?.tool_calls?.length) {
        for (const tc of delta.tool_calls) {
          const index = tc.index ?? 0;
          const existing = toolCallAccum.get(index) ?? {
            id: tc.id || this.toolCallId(index),
            name: "",
            arguments: "",
          };
          const prevName = existing.name;
          if (tc.id) existing.id = tc.id;
          if (tc.function?.name) existing.name += tc.function.name;
          if (tc.function?.arguments) {
            existing.arguments += tc.function.arguments;
          }
          toolCallAccum.set(index, existing);
          if (existing.name && existing.name !== prevName) {
            callbacks.onToolCallDelta?.({ index, name: existing.name });
          }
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
      usage: this.usage(inputTokens, outputTokens),
    };
  }

  private toModelResponse(data: OpenAiChatResponse): ModelResponse {
    if (data.error?.message) {
      throw new Error(`${this.label} error: ${data.error.message}`);
    }
    const choice = data.choices?.[0];
    const message = choice?.message;
    const thinking =
      message?.reasoning ?? message?.reasoning_content ?? undefined;
    const toolCalls: ToolCall[] = (message?.tool_calls ?? [])
      .filter((tc) => Boolean(tc.function?.name))
      .map((tc, index) => ({
        id: tc.id || this.toolCallId(index),
        name: tc.function!.name!,
        args: parseJsonObjectSafe(tc.function?.arguments),
      }));

    return {
      text: message?.content ?? "",
      ...(thinking ? { thinking } : {}),
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      done: toolCalls.length === 0,
      doneReason: choice?.finish_reason ?? undefined,
      usage: this.usage(
        data.usage?.prompt_tokens,
        data.usage?.completion_tokens,
      ),
    };
  }
}
