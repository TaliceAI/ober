import type {
  EnabledPluginContext,
  PluginRuntimeAccess,
  ToolRegistry,
} from "../agent/tools.ts";
import {
  ConfigStore,
  createDefaultConfig,
  type ConfigStoreOptions,
} from "../config/store.ts";
import type { GafferConfig } from "../config/types.ts";
import { syncPluginToolsToRegistry } from "./tool-selection.ts";
import type {
  GafferPlugin,
  PluginHealthStatus,
  PluginState,
  PluginToolDefinition,
} from "./types.ts";

export interface PluginManagerOptions extends ConfigStoreOptions {
  store?: ConfigStore;
  plugins?: readonly GafferPlugin[];
  /** Skip reading/writing ~/.talice/config.json (useful for isolated tests). */
  inMemory?: boolean;
}

interface InternalPluginRecord {
  plugin: GafferPlugin;
  enabled: boolean;
  tools: readonly PluginToolDefinition[];
  disabledTools: Set<string>;
  health?: PluginHealthStatus;
  activeHookCalled: boolean;
}

export type PluginChangeListener = (states: PluginState[]) => void;

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    "then" in (value as object) &&
    typeof (value as Promise<T>).then === "function"
  );
}

/**
 * Manages registered Gaffer plugins, their persisted enable/disable state,
 * per-tool selection, health inspection, and synchronization into AgentLoop.
 */
export class PluginManager {
  readonly store?: ConfigStore;

  private readonly inMemory: boolean;
  private readonly records = new Map<string, InternalPluginRecord>();
  private readonly listeners = new Set<PluginChangeListener>();
  private config: GafferConfig;

  constructor(options?: PluginManagerOptions) {
    this.inMemory = Boolean(options?.inMemory);
    this.store = this.inMemory
      ? undefined
      : (options?.store ?? new ConfigStore(options));
    this.config = createDefaultConfig(options?.env);

    for (const plugin of options?.plugins ?? []) {
      this.register(plugin);
    }
  }

  register(plugin: GafferPlugin): this {
    if (this.records.has(plugin.id)) {
      throw new Error(`Plugin "${plugin.id}" is already registered`);
    }

    const saved = this.config.plugins[plugin.id];
    const listed = plugin.backend.listTools();
    const initialTools = isPromiseLike(listed) ? [] : listed;

    this.records.set(plugin.id, {
      plugin,
      enabled: saved?.enabled ?? plugin.defaultEnabled,
      tools: initialTools,
      disabledTools: new Set(saved?.disabledTools ?? []),
      activeHookCalled: false,
    });

    return this;
  }

  unregister(pluginId: string): boolean {
    const existed = this.records.delete(pluginId);
    if (existed) {
      this.notifyListeners();
    }
    return existed;
  }

  async initialize(): Promise<PluginState[]> {
    if (!this.inMemory && this.store) {
      this.config = await this.store.loadConfig();
    }

    for (const record of this.records.values()) {
      const saved = this.config.plugins[record.plugin.id];
      record.enabled = saved?.enabled ?? record.plugin.defaultEnabled;
      record.disabledTools = new Set(saved?.disabledTools ?? []);
      record.tools = await record.plugin.backend.listTools();

      if (record.enabled && !record.activeHookCalled) {
        await record.plugin.onEnable?.();
        record.activeHookCalled = true;
      }
    }

    this.notifyListeners();
    return this.getStates();
  }

  onChange(listener: PluginChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getPlugin(pluginId: string): GafferPlugin | undefined {
    return this.records.get(pluginId)?.plugin;
  }

  getState(pluginId: string): PluginState | undefined {
    const record = this.records.get(pluginId);
    return record ? this.toState(record) : undefined;
  }

  getStates(): PluginState[] {
    return Array.from(this.records.values(), (record) => this.toState(record));
  }

  isEnabled(pluginId: string): boolean {
    return this.records.get(pluginId)?.enabled ?? false;
  }

  async setPluginEnabled(
    pluginId: string,
    enabled: boolean,
  ): Promise<PluginState> {
    const record = this.records.get(pluginId);
    if (!record) {
      throw new Error(`Unknown plugin "${pluginId}"`);
    }

    const changed = record.enabled !== enabled;
    record.enabled = enabled;

    if (!this.inMemory && this.store) {
      this.config = await this.store.setPluginEnabled(pluginId, enabled);
    }

    if (changed) {
      if (enabled) {
        record.tools = await record.plugin.backend.listTools();
        await record.plugin.onEnable?.();
        record.activeHookCalled = true;
      } else {
        await record.plugin.onDisable?.();
        record.activeHookCalled = false;
      }
      this.notifyListeners();
    }

    return this.toState(record);
  }

  async togglePlugin(pluginId: string): Promise<PluginState> {
    const record = this.records.get(pluginId);
    if (!record) {
      throw new Error(`Unknown plugin "${pluginId}"`);
    }
    return this.setPluginEnabled(pluginId, !record.enabled);
  }

  async setToolEnabled(
    pluginId: string,
    toolName: string,
    enabled: boolean,
  ): Promise<PluginState> {
    const record = this.records.get(pluginId);
    if (!record) {
      throw new Error(`Unknown plugin "${pluginId}"`);
    }
    const hasTool = record.tools.some((tool) => tool.name === toolName);
    if (!hasTool) {
      throw new Error(
        `Plugin "${pluginId}" does not define tool "${toolName}"`,
      );
    }

    const wasEnabled = !record.disabledTools.has(toolName);
    if (enabled) {
      record.disabledTools.delete(toolName);
    } else {
      record.disabledTools.add(toolName);
    }

    if (!this.inMemory && this.store) {
      this.config = await this.store.setPluginToolEnabled(
        pluginId,
        toolName,
        enabled,
        record.plugin.defaultEnabled,
      );
    }

    if (wasEnabled !== enabled) {
      this.notifyListeners();
    }

    return this.toState(record);
  }

  async toggleTool(pluginId: string, toolName: string): Promise<PluginState> {
    const record = this.records.get(pluginId);
    if (!record) {
      throw new Error(`Unknown plugin "${pluginId}"`);
    }
    const currentlyEnabled = !record.disabledTools.has(toolName);
    return this.setToolEnabled(pluginId, toolName, !currentlyEnabled);
  }

  async checkHealth(
    pluginId: string,
    signal?: AbortSignal,
  ): Promise<PluginHealthStatus> {
    const record = this.records.get(pluginId);
    if (!record) {
      return {
        available: false,
        detail: `Plugin "${pluginId}" is not registered`,
      };
    }

    const health: PluginHealthStatus = record.plugin.backend.checkHealth
      ? await record.plugin.backend.checkHealth(signal)
      : { available: true, detail: "Ready" };

    record.health = health;
    return health;
  }

  async checkAllHealth(
    signal?: AbortSignal,
  ): Promise<Record<string, PluginHealthStatus>> {
    const entries = await Promise.all(
      Array.from(this.records.keys()).map(
        async (id) => [id, await this.checkHealth(id, signal)] as const,
      ),
    );
    return Object.fromEntries(entries);
  }

  /**
   * Returns agent-discoverable descriptors for all enabled plugins and their
   * active tools, ready for LLM system prompt context injection.
   */
  getEnabledPluginDescriptors(): EnabledPluginContext[] {
    const descriptors: EnabledPluginContext[] = [];
    for (const record of this.records.values()) {
      if (!record.enabled) continue;
      const activeTools = record.tools
        .filter((tool) => !record.disabledTools.has(tool.name))
        .map((tool) => ({
          name: tool.name,
          description: tool.description,
        }));

      descriptors.push({
        id: record.plugin.id,
        name: record.plugin.name,
        version: record.plugin.version,
        description: record.plugin.description,
        ...(record.plugin.instructions
          ? { instructions: record.plugin.instructions }
          : {}),
        tools: activeTools,
      });
    }
    return descriptors;
  }

  syncToolRegistry(registry: ToolRegistry): void {
    syncPluginToolsToRegistry(registry, this.getStates());
  }

  getPluginRuntimeAccess(): PluginRuntimeAccess {
    return {
      getEnabledPlugins: () => this.getEnabledPluginDescriptors(),
      syncToolRegistry: (registry) => this.syncToolRegistry(registry),
      onChange: (listener) => this.onChange(() => listener()),
    };
  }

  private toState(record: InternalPluginRecord): PluginState {
    return {
      plugin: record.plugin,
      enabled: record.enabled,
      tools: record.tools.map((definition) => ({
        definition,
        enabled: !record.disabledTools.has(definition.name),
      })),
      ...(record.health ? { health: { ...record.health } } : {}),
    };
  }

  private notifyListeners(): void {
    const snapshot = this.getStates();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}
