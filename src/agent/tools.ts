import type {
  ConfiguredMediaModel,
  CredentialSource,
  HarnessProviderType,
} from "../config/types.ts";
import type {
  AskQuestionHandler,
  ToolCall,
  ToolOutputStream,
  ToolResult,
} from "./types.ts";

export type ToolCategory =
  | "video"
  | "image"
  | "audio"
  | "media"
  | "text"
  | "render"
  | "filesystem"
  | "system"
  | "interaction";

export interface ConfiguredModelsSnapshot {
  harnessModel: {
    provider: HarnessProviderType;
    model: string;
    locality: "local" | "remote";
  };
  providers: {
    ollama: {
      baseUrl: string;
    };
    vercel: {
      baseUrl: string;
      configured: boolean;
      keySource: CredentialSource;
    };
  };
  mediaModels: ConfiguredMediaModel[];
}

export interface MediaRuntimeAccess {
  getConfiguredModels: () =>
    ConfiguredModelsSnapshot | Promise<ConfiguredModelsSnapshot>;
  getVercelCredentials?: () =>
    | { apiKey?: string; baseUrl: string }
    | Promise<{ apiKey?: string; baseUrl: string }>;
}

export interface ToolOutputChunk {
  stream: ToolOutputStream;
  chunk: string;
}

export type ToolOutputHandler = (chunk: ToolOutputChunk) => void;

export interface ToolContext {
  sessionId: string;
  projectDir?: string;
  signal?: AbortSignal;
  askQuestion?: AskQuestionHandler;
  onOutput?: ToolOutputHandler;
  mediaRuntime?: MediaRuntimeAccess;
}

export interface AgentTool<
  TArgs extends Record<string, unknown> = Record<string, unknown>,
> {
  name: string;
  description: string;
  category: ToolCategory;
  parameters?: Record<string, unknown>;
  execute: (args: TArgs, ctx: ToolContext) => Promise<unknown>;
}

export class ToolRegistry {
  private readonly tools = new Map<string, AgentTool>();

  register<TArgs extends Record<string, unknown>>(
    tool: AgentTool<TArgs>,
  ): this {
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool "${tool.name}" is already registered`);
    }
    this.tools.set(tool.name, tool as unknown as AgentTool);
    return this;
  }

  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  get(name: string): AgentTool | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  list(category?: ToolCategory): AgentTool[] {
    const all = Array.from(this.tools.values());
    return category ? all.filter((tool) => tool.category === category) : all;
  }

  toModelDescriptors(): Array<{
    name: string;
    description: string;
    parameters?: Record<string, unknown>;
  }> {
    return this.list().map(({ name, description, parameters }) => ({
      name,
      description,
      parameters,
    }));
  }

  async execute(call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
    const start = performance.now();
    const tool = this.tools.get(call.name);

    if (!tool) {
      return {
        toolCallId: call.id,
        name: call.name,
        ok: false,
        output: null,
        error: `Unknown tool "${call.name}"`,
        durationMs: Math.round(performance.now() - start),
      };
    }

    try {
      const output = await tool.execute(call.args, ctx);
      return {
        toolCallId: call.id,
        name: call.name,
        ok: true,
        output,
        durationMs: Math.round(performance.now() - start),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        toolCallId: call.id,
        name: call.name,
        ok: false,
        output: null,
        error: message,
        durationMs: Math.round(performance.now() - start),
      };
    }
  }
}
