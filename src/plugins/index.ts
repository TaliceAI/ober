import { createFfmpegPlugin } from "./ffmpeg/index.ts";
import { PluginManager, type PluginManagerOptions } from "./manager.ts";
import { createSelectedToolRegistry } from "./tool-selection.ts";
import type { GafferPlugin } from "./types.ts";
import type { ToolRegistry } from "../agent/tools.ts";

export * from "./types.ts";
export * from "./stream.ts";
export * from "./tool-selection.ts";
export * from "./manager.ts";
export * from "./ffmpeg/index.ts";

/** Returns fresh instances of all built-in Gaffer plugins. */
export function createBuiltinPlugins(): GafferPlugin[] {
  return [createFfmpegPlugin()];
}

/** Creates a PluginManager preloaded with all built-in plugins. */
export function createDefaultPluginManager(
  options?: Omit<PluginManagerOptions, "plugins"> & {
    plugins?: readonly GafferPlugin[];
  },
): PluginManager {
  return new PluginManager({
    ...options,
    plugins: options?.plugins ?? createBuiltinPlugins(),
  });
}

/**
 * Convenience helper that builds a ToolRegistry with core tools plus all
 * default-enabled built-in plugins (in-memory, no disk I/O).
 */
export function createDefaultToolRegistryWithPlugins(
  pluginManager?: PluginManager,
): ToolRegistry {
  const manager =
    pluginManager ?? createDefaultPluginManager({ inMemory: true });
  return createSelectedToolRegistry({ pluginManager: manager });
}
