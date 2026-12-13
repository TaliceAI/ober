import type {
  AgentMessage,
  ModelProvider,
  ModelResponse,
  ToolCall,
} from "../agent/types.ts";
import type { ModelServiceHealth } from "./types.ts";

export const DEFAULT_OLLAMA_HOST = "http://127.0.0.1:11434";
export const DEFAULT_OLLAMA_MODEL = "ornith-1.5:9b";
export const DEFAULT_OLLAMA_NUM_CTX = 32_768;
export const DEFAULT_OLLAMA_MAX_OUTPUT_TOKENS = 8_192;
export type OllamaThinkingLevel = boolean | "low" | "medium" | "high";
export const DEFAULT_OLLAMA_THINK: OllamaThinkingLevel = "low";

export interface OllamaProviderConfig {
  model?: string;
  baseUrl?: string;
  temperature?: number;
  think?: OllamaThinkingLevel;
  numCtx?: number;
  maxOutputTokens?: number;
}

function resolveNumCtx(configured?: number): number {
  if (
    typeof configured === "number" &&
    Number.isFinite(configured) &&
    configured > 0
  ) {
    return Math.floor(configured);
  }
  const fromEnv = process.env.OLLAMA_NUM_CTX
    ? Number.parseInt(process.env.OLLAMA_NUM_CTX, 10)
    : Number.NaN;
  if (Number.isFinite(fromEnv) && fromEnv > 0) {
    return fromEnv;
  }
  return DEFAULT_OLLAMA_NUM_CTX;
}

function resolveMaxOutputTokens(numCtx: number, configured?: number): number {
  const maxAllowed = Math.max(256, Math.floor(numCtx * 0.5));
  if (
    typeof configured === "number" &&
    Number.isFinite(configured) &&
    configured > 0
  ) {
    return Math.min(Math.floor(configured), maxAllowed);
  }
  const fromEnv = process.env.OLLAMA_NUM_PREDICT
    ? Number.parseInt(process.env.OLLAMA_NUM_PREDICT, 10)
    : Number.NaN;
  if (Number.isFinite(fromEnv) && fromEnv > 0) {
    return Math.min(fromEnv, maxAllowed);
  }
  return Math.min(DEFAULT_OLLAMA_MAX_OUTPUT_TOKENS, maxAllowed);
}

interface OllamaToolCall {
  function: {
    name: string;
    arguments?: Record<string, unknown> | string;
  };
}

interface OllamaChatResponse {
  message?: {
    role: string;
    content?: string;
    thinking?: string;
    tool_calls?: OllamaToolCall[];
  };
  done?: boolean;
  done_reason?: string;
  error?: string;
  prompt_eval_count?: number;
  eval_count?: number;
}

interface OllamaTagsResponse {
  models?: Array<{
    name: string;
    model?: string;
  }>;
}

export class OllamaProvider implements ModelProvider {
  readonly name: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly numCtx: number;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  private readonly temperature?: number;
  private readonly think: OllamaThinkingLevel;

  constructor(config?: OllamaProviderConfig) {
    this.model = config?.model ?? DEFAULT_OLLAMA_MODEL;
    const rawHost =
      config?.baseUrl ?? process.env.OLLAMA_HOST ?? DEFAULT_OLLAMA_HOST;
    this.baseUrl = rawHost.replace(/\/+$/, "");
    this.numCtx = resolveNumCtx(config?.numCtx);
    this.contextWindow = this.numCtx;
    this.maxOutputTokens = resolveMaxOutputTokens(
      this.numCtx,
      config?.maxOutputTokens,
    );
    this.temperature = config?.temperature;
    this.think = config?.think ?? DEFAULT_OLLAMA_THINK;
    this.name = `ollama:${this.model}`;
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
    const messages = [
      { role: "system", content: input.systemPrompt },
      ...input.messages.map((msg) => ({
        role: msg.role,
        content: msg.content,
        ...(msg.toolName ? { tool_name: msg.toolName } : {}),
        ...(msg.role === "assistant" && msg.toolCalls?.length
          ? {
              tool_calls: msg.toolCalls.map((call) => ({
                function: {
                  name: call.name,
                  arguments: call.args,
                },
              })),
            }
          : {}),
      })),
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

    const options: Record<string, unknown> = {
      num_ctx: this.numCtx,
      num_predict: this.maxOutputTokens,
      ...(this.temperature !== undefined
        ? { temperature: this.temperature }
        : {}),
    };

    const body: Record<string, unknown> = {
      model: this.model,
      messages,
      stream: shouldStream,
      options,
      ...(tools ? { tools } : {}),
      ...(this.think !== undefined ? { think: this.think } : {}),
    };

    const response = await fetch(`${this.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: input.signal,
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => response.statusText);
      throw new Error(
        `Ollama /api/chat failed (${response.status}): ${errorText}`,
      );
    }

    if (!shouldStream || !response.body) {
      const data = (await response.json()) as OllamaChatResponse;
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
    const rawToolCalls: OllamaToolCall[] = [];
    let receivedDone = false;
    let doneReason: string | undefined;
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;

    const processLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const chunk = JSON.parse(trimmed) as OllamaChatResponse;

      if (chunk.error) {
        throw new Error(`Ollama /api/chat stream error: ${chunk.error}`);
      }

      const thinkingDelta = chunk.message?.thinking;
      if (thinkingDelta) {
        fullThinking += thinkingDelta;
      }

      const delta = chunk.message?.content;
      if (delta) {
        fullText += delta;
        onToken(delta);
      }

      if (chunk.message?.tool_calls?.length) {
        rawToolCalls.push(...chunk.message.tool_calls);
      }

      if (chunk.done === true) {
        receivedDone = true;
      }
      if (chunk.done_reason !== undefined) {
        doneReason = chunk.done_reason;
      }
      if (chunk.prompt_eval_count !== undefined) {
        inputTokens = chunk.prompt_eval_count;
      }
      if (chunk.eval_count !== undefined) {
        outputTokens = chunk.eval_count;
      }
    };

    try {
      while (true) {
        const { value, done: streamDone } = await reader.read();
        if (streamDone) break;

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

    const toolCalls = this.mapToolCalls(rawToolCalls);
    return {
      text: fullText,
      ...(fullThinking ? { thinking: fullThinking } : {}),
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      done: toolCalls.length === 0 && receivedDone,
      doneReason: doneReason ?? (receivedDone ? undefined : "incomplete"),
      usage: {
        inputTokens,
        outputTokens,
        estimatedCostUsd: 0,
      },
    };
  }

  private toModelResponse(data: OllamaChatResponse): ModelResponse {
    if (data.error) {
      throw new Error(`Ollama /api/chat error: ${data.error}`);
    }
    const toolCalls = this.mapToolCalls(data.message?.tool_calls ?? []);
    const thinking = data.message?.thinking;
    return {
      text: data.message?.content ?? "",
      ...(thinking ? { thinking } : {}),
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      done: toolCalls.length === 0 && (data.done ?? true),
      doneReason: data.done_reason,
      usage: {
        inputTokens: data.prompt_eval_count,
        outputTokens: data.eval_count,
        estimatedCostUsd: 0,
      },
    };
  }

  private mapToolCalls(calls: OllamaToolCall[]): ToolCall[] {
    return calls.map((call, index) => {
      const rawArgs = call.function.arguments;
      const parsedArgs =
        typeof rawArgs === "string"
          ? (JSON.parse(rawArgs) as Record<string, unknown>)
          : (rawArgs ?? {});

      return {
        id: `ollama_tc_${Date.now()}_${index}`,
        name: call.function.name,
        args: parsedArgs,
      };
    });
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const response = await fetch(`${this.baseUrl}/api/tags`, { signal });
    if (!response.ok) {
      throw new Error(`Ollama /api/tags failed (${response.status})`);
    }
    const data = (await response.json()) as OllamaTagsResponse;
    return (data.models ?? []).map((m) => m.name);
  }

  async healthCheck(signal?: AbortSignal): Promise<ModelServiceHealth> {
    const start = performance.now();
    try {
      const models = await this.listModels(signal);
      const installed = models.some(
        (name) => name === this.model || name.startsWith(`${this.model}:`),
      );
      return {
        ok: installed,
        latencyMs: Math.round(performance.now() - start),
        detail: installed
          ? `Model "${this.model}" available on ${this.baseUrl}`
          : `Ollama reachable, but model "${this.model}" not found (installed: ${
              models.join(", ") || "none"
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
