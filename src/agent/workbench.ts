import type { ToolDescriptorLike } from "./context/estimate.ts";
import {
  DISPOSE_TOOL_NAME,
  isWorkbenchToolName,
  SEARCH_TOOL_NAME,
  WORKBENCH_TOOL_NAMES,
  type AgentTool,
  type EnabledPluginContext,
  type ToolContext,
  type ToolRegistry,
} from "./tools.ts";
import type { ToolCall, ToolResult } from "./types.ts";

export {
  DISPOSE_TOOL_NAME,
  isWorkbenchToolName,
  SEARCH_TOOL_NAME,
  WORKBENCH_TOOL_NAMES,
};

export interface ToolWorkbenchOptions {
  /** Enable on-demand workbench tool loading. Defaults to true. */
  enabled?: boolean;
  /** Tool names pre-loaded on the workbench at startup. Defaults to []. */
  initialTools?: readonly string[];
  /** Reject calls to registered tools not currently loaded on the workbench. Defaults to true. */
  enforceLoaded?: boolean;
  /** Clear loaded tools at the start of each new user turn. Defaults to false. */
  resetOnTurn?: boolean;
}

export interface WorkbenchChangeEvent {
  loadedTools: string[];
  added: string[];
  removed: string[];
}

export interface WorkbenchToolCatalog {
  core: string[];
  plugins: Array<{ pluginId: string; tools: string[] }>;
  allPluginTools: string[];
}

export interface WorkbenchLoadedToolDetail {
  name: string;
  source: "core" | `plugin:${string}`;
  description: string;
  requiredParams?: string[];
  optionalParams?: string[];
}

export interface WorkbenchPluginDetail {
  id: string;
  name: string;
  description: string;
  instructions?: string;
  skill?: string;
}

export interface SearchToolsArgs extends Record<string, unknown> {
  tools?: string[] | string;
}

export interface DisposeToolsArgs extends Record<string, unknown> {
  tools?: string[] | string;
}

export interface SearchToolsResult {
  loaded?: WorkbenchLoadedToolDetail[];
  plugins?: WorkbenchPluginDetail[];
  alreadyLoaded?: string[];
  notFound?: string[];
  activeTools: string[];
  note?: string;
}

export interface DisposeToolsResult {
  disposed?: string[];
  notLoaded?: string[];
  cannotDispose?: string[];
  activeTools: string[];
  note?: string;
}

export interface ToolWorkbenchDeps {
  registry: ToolRegistry;
  options?: boolean | ToolWorkbenchOptions;
  /** Checked on each use: while true, all tools are sent and none are loaded on demand. */
  sendAllTools?: () => boolean;
  /** Optional predicate to exclude guardrail-blocked tools from discovery/loading. */
  isToolAllowed?: (name: string) => boolean;
  /** Optional plugin metadata lookup used to attach plugin guidance on search. */
  getEnabledPlugins?: () => EnabledPluginContext[];
  /** Invoked whenever the active workbench tool set changes. */
  onChange?: (event: WorkbenchChangeEvent) => void;
}

const DISPOSE_ALL_TOKENS = new Set(["*", "all"]);

function normalizeToolName(raw: string): string {
  return raw
    .trim()
    .replace(/^`+|`+$/g, "")
    .replace(/^['"]+|['"]+$/g, "")
    .trim();
}

/**
 * Accepts an array of tool names or a single/comma-separated string (defensive
 * normalization for smaller local models).
 */
export function normalizeToolNameList(raw: unknown): string[] {
  const parts: string[] = [];
  if (typeof raw === "string") {
    parts.push(...raw.split(","));
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") {
        parts.push(...item.split(","));
      }
    }
  }

  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const clean = normalizeToolName(part);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    normalized.push(clean);
  }
  return normalized;
}

function extractParameterSummary(parameters?: Record<string, unknown>): {
  requiredParams?: string[];
  optionalParams?: string[];
} {
  if (!parameters || typeof parameters !== "object") return {};
  const properties = parameters.properties;
  if (
    !properties ||
    typeof properties !== "object" ||
    Array.isArray(properties)
  ) {
    return {};
  }
  const allKeys = Object.keys(properties as Record<string, unknown>);
  if (allKeys.length === 0) return {};

  const requiredSet = new Set(
    Array.isArray(parameters.required)
      ? parameters.required.filter((k): k is string => typeof k === "string")
      : [],
  );
  const requiredParams = allKeys.filter((k) => requiredSet.has(k));
  const optionalParams = allKeys.filter((k) => !requiredSet.has(k));
  return {
    ...(requiredParams.length > 0 ? { requiredParams } : {}),
    ...(optionalParams.length > 0 ? { optionalParams } : {}),
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractRequestedNames(
  args: Record<string, unknown>,
  fallbackKey: string,
): string[] {
  return normalizeToolNameList(
    args.tools ?? args.tool ?? args.names ?? args.name ?? args[fallbackKey],
  );
}

export function resolveWorkbenchOptions(
  config?: boolean | ToolWorkbenchOptions,
): Required<ToolWorkbenchOptions> {
  if (config === false) {
    return {
      enabled: false,
      initialTools: [],
      enforceLoaded: false,
      resetOnTurn: false,
    };
  }
  if (config === true || config === undefined) {
    return {
      enabled: true,
      initialTools: [],
      enforceLoaded: true,
      resetOnTurn: false,
    };
  }
  const enabled = config.enabled ?? true;
  return {
    enabled,
    initialTools: config.initialTools ?? [],
    enforceLoaded: enabled ? (config.enforceLoaded ?? true) : false,
    resetOnTurn: config.resetOnTurn ?? false,
  };
}

/**
 * Manages the active tool "workbench" on top of `ToolRegistry`.
 *
 * By default only the `search` tool descriptor is sent to the model while
 * available core/plugin tool names appear as comma-separated lists at the end
 * of the system prompt. Calling `search` returns full tool usage details and
 * loads those tools (plus `dispose`) into `toModelDescriptors()` for the next
 * request; calling `dispose` puts unneeded tools back to keep context lean.
 */
export class ToolWorkbench {
  readonly enforceLoaded: boolean;
  readonly resetOnTurn: boolean;
  readonly searchTool: AgentTool<SearchToolsArgs>;
  readonly disposeTool: AgentTool<DisposeToolsArgs>;

  private readonly configuredEnabled: boolean;
  private readonly sendAllTools: () => boolean;
  private readonly registry: ToolRegistry;
  private readonly isToolAllowed: (name: string) => boolean;
  private readonly getEnabledPlugins?: () => EnabledPluginContext[];
  private readonly onChange?: (event: WorkbenchChangeEvent) => void;
  private readonly loaded = new Set<string>();

  constructor(deps: ToolWorkbenchDeps) {
    const resolved = resolveWorkbenchOptions(deps.options);
    this.configuredEnabled = resolved.enabled;
    this.sendAllTools = deps.sendAllTools ?? (() => false);
    this.enforceLoaded = resolved.enforceLoaded;
    this.resetOnTurn = resolved.resetOnTurn;
    this.registry = deps.registry;
    this.isToolAllowed = deps.isToolAllowed ?? (() => true);
    this.getEnabledPlugins = deps.getEnabledPlugins;
    this.onChange = deps.onChange;

    for (const name of resolved.initialTools) {
      const clean = normalizeToolName(name);
      if (
        clean &&
        !isWorkbenchToolName(clean) &&
        this.registry.has(clean) &&
        this.isToolAllowed(clean)
      ) {
        this.loaded.add(clean);
      }
    }

    this.searchTool = this.createSearchTool();
    this.disposeTool = this.createDisposeTool();
  }

  /** Whether tools are loaded on demand. Can change with the model. */
  get enabled(): boolean {
    return this.configuredEnabled && !this.sendAllTools();
  }

  isWorkbenchTool(name: string): boolean {
    return this.enabled && isWorkbenchToolName(name);
  }

  getMetaTool(name: string): AgentTool | undefined {
    if (!this.enabled) return undefined;
    if (name === SEARCH_TOOL_NAME) {
      return this.searchTool as unknown as AgentTool;
    }
    if (name === DISPOSE_TOOL_NAME) {
      return this.disposeTool as unknown as AgentTool;
    }
    return undefined;
  }

  isLoaded(name: string): boolean {
    if (!this.enabled) return this.registry.has(name);
    if (name === SEARCH_TOOL_NAME) return true;
    if (name === DISPOSE_TOOL_NAME) return this.getLoadedTools().length > 0;
    return this.loaded.has(name) && this.registry.has(name);
  }

  getLoadedTools(): string[] {
    if (!this.enabled) {
      return this.registry
        .list()
        .filter((tool) => this.isToolAllowed(tool.name))
        .map((tool) => tool.name);
    }
    const active: string[] = [];
    for (const name of this.loaded) {
      if (this.registry.has(name) && this.isToolAllowed(name)) {
        active.push(name);
      }
    }
    return active;
  }

  /**
   * Lists all discoverable tools in the backing registry separated into core
   * system tools and plugin-provided tools (excluding guardrail-blocked tools).
   */
  getCatalog(): WorkbenchToolCatalog {
    const core: string[] = [];
    const pluginMap = new Map<string, string[]>();
    const allPluginTools: string[] = [];

    for (const tool of this.registry.list()) {
      if (!this.isToolAllowed(tool.name)) continue;
      if (!tool.pluginId) {
        core.push(tool.name);
        continue;
      }
      allPluginTools.push(tool.name);
      const bucket = pluginMap.get(tool.pluginId);
      if (bucket) {
        bucket.push(tool.name);
      } else {
        pluginMap.set(tool.pluginId, [tool.name]);
      }
    }

    const plugins = Array.from(pluginMap.entries()).map(
      ([pluginId, tools]) => ({ pluginId, tools }),
    );
    return { core, plugins, allPluginTools };
  }

  /**
   * Formats the compact comma-separated tool catalog appended to the very end
   * of the system prompt, separating core system tools and plugin tools.
   */
  formatSystemPromptSection(): string | undefined {
    if (!this.enabled) return undefined;
    const catalog = this.getCatalog();
    if (catalog.core.length === 0 && catalog.allPluginTools.length === 0) {
      return undefined;
    }

    const lines: string[] = [
      `Available tools (use \`${SEARCH_TOOL_NAME}\` to inspect/load tools before calling them, and \`${DISPOSE_TOOL_NAME}\` to put unneeded tools back):`,
    ];
    if (catalog.core.length > 0) {
      lines.push(`Core tools: ${catalog.core.join(", ")}`);
    }
    if (catalog.allPluginTools.length > 0) {
      lines.push(`Plugin tools: ${catalog.allPluginTools.join(", ")}`);
    }
    return lines.join("\n");
  }

  /**
   * Returns the exact tool descriptors to send on the next LLM request:
   * - When disabled: all allowed tools in the registry (legacy eager mode).
   * - When enabled with no discoverable tools: `[]`.
   * - When enabled with 0 loaded tools: `[search]` (single tool by default).
   * - When enabled with >=1 loaded tools: `[search, dispose, ...loadedTools]`.
   */
  toModelDescriptors(): ToolDescriptorLike[] {
    if (!this.enabled) {
      const allowedNames = this.registry
        .list()
        .filter((tool) => this.isToolAllowed(tool.name))
        .map((tool) => tool.name);
      return this.registry.toModelDescriptors(allowedNames);
    }

    const catalog = this.getCatalog();
    if (catalog.core.length === 0 && catalog.allPluginTools.length === 0) {
      return [];
    }

    const descriptors: ToolDescriptorLike[] = [
      {
        name: this.searchTool.name,
        description: this.searchTool.description,
        parameters: this.searchTool.parameters,
      },
    ];

    const activeTools = this.getLoadedTools();
    if (activeTools.length > 0) {
      descriptors.push({
        name: this.disposeTool.name,
        description: this.disposeTool.description,
        parameters: this.disposeTool.parameters,
      });
      descriptors.push(...this.registry.toModelDescriptors(activeTools));
    }

    return descriptors;
  }

  /**
   * Returns true when `name` is a registered domain tool that is NOT currently
   * loaded on the workbench (so ToolExecutor should ask the model to search it).
   */
  shouldBlockUnloaded(name: string): boolean {
    if (!this.enabled || !this.enforceLoaded) return false;
    if (isWorkbenchToolName(name)) return false;
    if (!this.registry.has(name) || !this.isToolAllowed(name)) return false;
    return !this.loaded.has(name);
  }

  unloadedToolError(name: string): string {
    return `Tool "${name}" is not loaded yet. Call ${SEARCH_TOOL_NAME} with {"tools": ["${name}"]} first to inspect its usage and load it for the next step.`;
  }

  /**
   * Finds any registered, allowed, currently unloaded tool names referenced in
   * `text` (such as a model's `thinking` trace when a local server silently
   * drops an undeclared tool call).
   */
  findMentionedUnloadedTools(text?: string): string[] {
    if (!this.enabled || !text?.trim()) return [];
    const mentioned: string[] = [];
    for (const tool of this.registry.list()) {
      if (
        !this.isToolAllowed(tool.name) ||
        this.loaded.has(tool.name) ||
        isWorkbenchToolName(tool.name)
      ) {
        continue;
      }
      const pattern = new RegExp(`\\b${escapeRegExp(tool.name)}\\b`);
      if (pattern.test(text)) {
        mentioned.push(tool.name);
      }
    }
    return mentioned;
  }

  /**
   * Builds a concise recovery instruction when a provider returns an empty
   * `stop` response (e.g. after dropping a malformed or undeclared tool call).
   */
  buildEmptyResponseRecoveryHint(thinking?: string): string {
    if (!this.enabled) {
      return "Your previous response contained no text and no valid tool call (some local servers drop malformed tool calls). Please retry with a valid JSON tool call or a concise text reply.";
    }

    const callable = this.toModelDescriptors().map((d) => d.name);
    const mentionedUnloaded = this.findMentionedUnloadedTools(thinking);
    const lines = [
      "Your previous response contained no text and no valid tool call (some local servers drop malformed tool calls or calls to tools that are not loaded yet).",
      `Currently callable tools: ${callable.join(", ")}.`,
    ];
    if (mentionedUnloaded.length > 0) {
      lines.push(
        `You mentioned unloaded tool(s): ${mentionedUnloaded.join(", ")}. Call \`${SEARCH_TOOL_NAME}\` with ${JSON.stringify({ tools: mentionedUnloaded })} first so they are loaded for the next step.`,
      );
    } else {
      lines.push(
        `To use any other tool from Available tools, call \`${SEARCH_TOOL_NAME}\` with {"tools": ["<tool_name>"]} first. Otherwise emit a valid JSON call to a currently callable tool or reply with concise text.`,
      );
    }
    return lines.join("\n");
  }

  /** Imperatively pre-load one or more registered tools onto the workbench. */
  load(names: readonly string[]): string[] {
    const added: string[] = [];
    for (const raw of names) {
      const name = normalizeToolName(raw);
      if (
        !name ||
        isWorkbenchToolName(name) ||
        this.loaded.has(name) ||
        !this.registry.has(name) ||
        !this.isToolAllowed(name)
      ) {
        continue;
      }
      this.loaded.add(name);
      added.push(name);
    }
    if (added.length > 0) {
      this.emitChange(added, []);
    }
    return added;
  }

  /** Imperatively dispose one or more loaded tools from the workbench. */
  dispose(names: readonly string[]): string[] {
    const removed: string[] = [];
    for (const raw of names) {
      const name = normalizeToolName(raw);
      if (!name || isWorkbenchToolName(name)) continue;
      if (DISPOSE_ALL_TOKENS.has(name.toLowerCase())) {
        removed.push(...this.clear());
        return removed;
      }
      if (this.loaded.delete(name)) {
        removed.push(name);
      }
    }
    if (removed.length > 0) {
      this.emitChange([], removed);
    }
    return removed;
  }

  /** Removes all loaded tools from the workbench (leaving only `search` active). */
  clear(): string[] {
    if (this.loaded.size === 0) return [];
    const removed = Array.from(this.loaded);
    this.loaded.clear();
    this.emitChange([], removed);
    return removed;
  }

  /**
   * Removes any loaded tool names that were unregistered (e.g. plugin or plugin
   * tool disabled live) or blocked by guardrails.
   */
  pruneUnavailable(): string[] {
    const removed: string[] = [];
    for (const name of Array.from(this.loaded)) {
      if (!this.registry.has(name) || !this.isToolAllowed(name)) {
        this.loaded.delete(name);
        removed.push(name);
      }
    }
    if (removed.length > 0) {
      this.emitChange([], removed);
    }
    return removed;
  }

  /** Executes a `search` or `dispose` tool call and wraps it in a ToolResult. */
  async execute(call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
    const start = performance.now();
    const metaTool = this.getMetaTool(call.name);
    if (!metaTool) {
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
      const output = await metaTool.execute(call.args, ctx);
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

  private emitChange(added: string[], removed: string[]): void {
    this.onChange?.({
      loadedTools: this.getLoadedTools(),
      added,
      removed,
    });
  }

  private createSearchTool(): AgentTool<SearchToolsArgs> {
    return {
      name: SEARCH_TOOL_NAME,
      description:
        "Request full usage details for the selected tools and load them so they are available on the next request.",
      category: "system",
      sideEffects: "none",
      formatSummary(args) {
        const names = extractRequestedNames(args, "search");
        return names.length > 0
          ? `Search tools: ${names.join(", ")}`
          : "Search tools";
      },
      parameters: {
        type: "object",
        properties: {
          tools: {
            type: "array",
            items: { type: "string" },
            description:
              "Tool names from Available tools to inspect and load for the next step.",
          },
        },
        required: ["tools"],
      },
      execute: async (args, ctx) => this.handleSearchCall(args, ctx),
    };
  }

  private createDisposeTool(): AgentTool<DisposeToolsArgs> {
    return {
      name: DISPOSE_TOOL_NAME,
      description:
        "Put back loaded tools that are no longer needed so they are unloaded from the next request and free context.",
      category: "system",
      sideEffects: "none",
      formatSummary(args) {
        const names = extractRequestedNames(args, "dispose");
        return names.length > 0
          ? `Dispose tools: ${names.join(", ")}`
          : "Dispose tools";
      },
      parameters: {
        type: "object",
        properties: {
          tools: {
            type: "array",
            items: { type: "string" },
            description:
              "Loaded tool names to put back (or ['*'] to dispose all loaded tools).",
          },
        },
        required: ["tools"],
      },
      execute: async (args) => this.handleDisposeCall(args),
    };
  }

  private handleSearchCall(
    args: SearchToolsArgs,
    ctx: ToolContext,
  ): SearchToolsResult {
    const searchNames = extractRequestedNames(args, "search");
    if (searchNames.length === 0) {
      throw new Error(
        `Provide at least one tool name in "tools". Example: {"tools": ["list_files"]}.`,
      );
    }

    const loaded: WorkbenchLoadedToolDetail[] = [];
    const alreadyLoaded: string[] = [];
    const notFound: string[] = [];
    const addedNames: string[] = [];
    const loadedPluginIds = new Set<string>();

    for (const name of searchNames) {
      if (isWorkbenchToolName(name)) {
        alreadyLoaded.push(name);
        continue;
      }
      const tool = this.registry.get(name);
      if (!tool || !this.isToolAllowed(name)) {
        notFound.push(name);
        continue;
      }
      if (this.loaded.has(name)) {
        alreadyLoaded.push(name);
        continue;
      }

      this.loaded.add(name);
      addedNames.push(name);
      const source: WorkbenchLoadedToolDetail["source"] = tool.pluginId
        ? `plugin:${tool.pluginId}`
        : "core";
      if (tool.pluginId) {
        loadedPluginIds.add(tool.pluginId);
      }
      const paramSummary = extractParameterSummary(tool.parameters);
      loaded.push({
        name: tool.name,
        source,
        description: tool.description,
        ...paramSummary,
      });
    }

    const plugins: WorkbenchPluginDetail[] = [];
    if (loadedPluginIds.size > 0) {
      const enabledPlugins =
        this.getEnabledPlugins?.() ??
        ctx.pluginRuntime?.getEnabledPlugins() ??
        [];
      for (const plugin of enabledPlugins) {
        if (!loadedPluginIds.has(plugin.id)) continue;
        plugins.push({
          id: plugin.id,
          name: plugin.name,
          description: plugin.description,
          ...(plugin.instructions ? { instructions: plugin.instructions } : {}),
          ...(plugin.skill ? { skill: plugin.skill } : {}),
        });
      }
    }

    if (addedNames.length > 0) {
      this.emitChange(addedNames, []);
    }

    const notes: string[] = [];
    if (loaded.length > 0) {
      notes.push(
        "Loaded tools are now available in your tool list for the next step (see their full parameter schemas there).",
      );
    }
    if (notFound.length > 0) {
      notes.push(
        "Check Available tools at the end of the system prompt for valid tool names.",
      );
    }

    return {
      ...(loaded.length > 0 ? { loaded } : {}),
      ...(plugins.length > 0 ? { plugins } : {}),
      ...(alreadyLoaded.length > 0 ? { alreadyLoaded } : {}),
      ...(notFound.length > 0 ? { notFound } : {}),
      activeTools: this.getLoadedTools(),
      ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
    };
  }

  private handleDisposeCall(args: DisposeToolsArgs): DisposeToolsResult {
    const disposeNames = extractRequestedNames(args, "dispose");
    if (disposeNames.length === 0) {
      throw new Error(
        `Provide at least one loaded tool name in "tools" (or ["*"] to dispose all).`,
      );
    }

    const disposed: string[] = [];
    const notLoaded: string[] = [];
    const cannotDispose: string[] = [];

    for (const name of disposeNames) {
      if (isWorkbenchToolName(name)) {
        cannotDispose.push(name);
        continue;
      }
      if (DISPOSE_ALL_TOKENS.has(name.toLowerCase())) {
        for (const existing of Array.from(this.loaded)) {
          this.loaded.delete(existing);
          if (!disposed.includes(existing)) disposed.push(existing);
        }
        continue;
      }
      if (this.loaded.delete(name)) {
        disposed.push(name);
      } else {
        notLoaded.push(name);
      }
    }

    if (disposed.length > 0) {
      this.emitChange([], disposed);
    }

    const notes: string[] = [];
    if (cannotDispose.length > 0) {
      notes.push(
        `Built-in workbench tools (${WORKBENCH_TOOL_NAMES.join(", ")}) cannot be disposed.`,
      );
    }

    return {
      ...(disposed.length > 0 ? { disposed } : {}),
      ...(notLoaded.length > 0 ? { notLoaded } : {}),
      ...(cannotDispose.length > 0 ? { cannotDispose } : {}),
      activeTools: this.getLoadedTools(),
      ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
    };
  }
}
