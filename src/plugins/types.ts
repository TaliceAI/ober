import type { ToolCategory, ToolSideEffects } from "../agent/tools.ts";
import type { ToolOutputStream } from "../agent/types.ts";

/**
 * MCP-inspired local plugin protocol types.
 *
 * A OBER plugin mirrors an MCP server without a network or REST transport:
 * - Manifest metadata (agent-discoverable description, instructions, capabilities)
 * - Tool schema catalog (`listTools`)
 * - Local execution backend (`callTool`) with real-time streaming events
 */

export interface PluginCapabilities {
  /** Whether tool execution streams incremental output/progress events. */
  streaming?: boolean;
  /** Whether the backend supports runtime health/dependency checks. */
  healthCheck?: boolean;
  /** Whether the plugin must be installed before it can be enabled. */
  installable?: boolean;
}

export interface PluginInstallStatus {
  installed: boolean;
  installDir?: string;
  detail?: string;
}

export interface PluginInstallOptions {
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}

export interface PluginInstallResult {
  ok: boolean;
  installDir: string;
  detail: string;
}

export interface PluginToolAnnotations {
  category?: ToolCategory;
  /**
   * How this tool affects project state:
   * - `none`: read-only (allowed before plan approval; duplicate reads flagged)
   * - `interactive`: talks to the user
   * - `mutating` (default): creates/modifies files or runs side effects
   */
  sideEffects?: ToolSideEffects;
  /** Argument keys holding destination write paths checked against projectDir. */
  writePathArgs?: readonly string[];
  /** Optional concise command/action formatter for TUI tool execution cards. */
  formatSummary?: (args: Record<string, unknown>) => string;
}

export interface PluginToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: PluginToolAnnotations;
}

export interface PluginExecutionContext {
  sessionId: string;
  projectDir: string;
  /** Install directory for installable plugins (`~/.talice/ober/plugins/<id>`). */
  installDir?: string;
  signal?: AbortSignal;
}

export type PluginStreamEvent =
  | {
      type: "output";
      stream: ToolOutputStream;
      chunk: string;
    }
  | {
      type: "progress";
      message: string;
      percent?: number;
      step?: string;
    }
  | {
      type: "result";
      output: unknown;
    }
  | {
      type: "error";
      error: string;
    };

export interface PluginHealthStatus {
  available: boolean;
  detail: string;
  version?: string;
}

export interface PluginBackend {
  /** Returns all tools exposed by this plugin (analogous to MCP `tools/list`). */
  listTools():
    readonly PluginToolDefinition[] | Promise<readonly PluginToolDefinition[]>;
  /**
   * Executes a tool on the local backend, yielding incremental output/progress
   * events and terminating with a `result` or `error` event (analogous to MCP
   * `tools/call` + streaming progress notifications).
   */
  callTool(
    name: string,
    args: Record<string, unknown>,
    ctx: PluginExecutionContext,
  ): AsyncIterable<PluginStreamEvent>;
  /** Optional local runtime check (e.g. verifying required binaries exist). */
  checkHealth?(signal?: AbortSignal): Promise<PluginHealthStatus>;
  /** Optional check verifying whether the plugin is installed in `installDir`. */
  checkInstalled?(
    installDir: string,
    signal?: AbortSignal,
  ): Promise<PluginInstallStatus>;
  /** Optional installer invoked when the user installs the plugin into `installDir`. */
  install?(
    installDir: string,
    options?: PluginInstallOptions,
  ): Promise<PluginInstallResult>;
}

export interface OberPlugin {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  /** Agent-discoverable description explaining what this plugin does. */
  readonly description: string;
  /** Optional extended usage guidance injected into LLM context when enabled. */
  readonly instructions?: string;
  /** Optional detailed skill guide (markdown) injected when enabled so less capable models use it accurately. */
  readonly skill?: string;
  /** Whether the plugin is enabled by default when no user preference exists. */
  readonly defaultEnabled: boolean;
  readonly capabilities?: PluginCapabilities;
  readonly backend: PluginBackend;
  onEnable?: () => void | Promise<void>;
  onDisable?: () => void | Promise<void>;
}

export interface PluginToolState {
  definition: PluginToolDefinition;
  /** Whether this individual tool is selected (only active while its plugin is enabled). */
  enabled: boolean;
}

export interface PluginState {
  plugin: OberPlugin;
  enabled: boolean;
  tools: PluginToolState[];
  health?: PluginHealthStatus;
  installStatus?: PluginInstallStatus;
}
