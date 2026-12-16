import type {
  ConfiguredMediaModel,
  CredentialSource,
  HarnessProviderType,
} from "../config/types.ts";
import type {
  AskQuestionHandler,
  PlanApprovalStatus,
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
    ping: {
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

/** Plan workflow controls exposed to tools (implemented by PlanWorkflowController). */
export interface PlanToolAccess {
  readonly status: PlanApprovalStatus;
  canModifyPlanText(): boolean;
  markApproved(): unknown;
  markChangesRequested(): unknown;
}

/** Agent-discoverable description of an enabled plugin and its active tools. */
export interface EnabledPluginContext {
  id: string;
  name: string;
  version: string;
  description: string;
  instructions?: string;
  tools: Array<{
    name: string;
    description: string;
  }>;
}

/** Generic plugin runtime contract consumed by AgentLoop and built-in tools. */
export interface PluginRuntimeAccess {
  getEnabledPlugins(): EnabledPluginContext[];
  syncToolRegistry(registry: ToolRegistry): void;
  onChange?(listener: () => void): () => void;
}

/**
 * How a tool affects project state:
 * - `none`: read-only; repeated identical calls are flagged as duplicates.
 * - `interactive`: talks to the user; neither read-only nor mutating.
 * - `mutating` (default): may change files, which invalidates earlier reads.
 */
export type ToolSideEffects = "none" | "interactive" | "mutating";

export interface ToolContext {
  sessionId: string;
  projectDir?: string;
  signal?: AbortSignal;
  askQuestion?: AskQuestionHandler;
  onOutput?: ToolOutputHandler;
  mediaRuntime?: MediaRuntimeAccess;
  pluginRuntime?: PluginRuntimeAccess;
  planControl?: PlanToolAccess;
}

export interface AgentTool<
  TArgs extends Record<string, unknown> = Record<string, unknown>,
> {
  name: string;
  description: string;
  category: ToolCategory;
  /** Defaults to `mutating` when omitted. */
  sideEffects?: ToolSideEffects;
  /** Plugin ID when this tool is supplied by a plugin (undefined for core tools). */
  pluginId?: string;
  /** Argument names holding destination write paths enforced within projectDir. */
  writePathArgs?: readonly string[];
  /** Optional concise formatter for TUI tool execution headers. */
  formatSummary?: (args: Record<string, unknown>) => string;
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

  unregisterByPlugin(pluginId: string): number {
    let removed = 0;
    for (const [name, tool] of this.tools.entries()) {
      if (tool.pluginId === pluginId) {
        this.tools.delete(name);
        removed += 1;
      }
    }
    return removed;
  }

  get(name: string): AgentTool | undefined {
    return this.tools.get(name);
  }

  sideEffectsOf(name: string): ToolSideEffects {
    return this.tools.get(name)?.sideEffects ?? "mutating";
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
