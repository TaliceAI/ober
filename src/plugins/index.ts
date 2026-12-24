import { createFfmpegPlugin } from "./ffmpeg/index.ts";
import { createStrudelPlugin } from "./strudel/index.ts";
import { PluginManager, type PluginManagerOptions } from "./manager.ts";
import { createSelectedToolRegistry } from "./tool-selection.ts";
import type { OberPlugin } from "./types.ts";
import type { ToolRegistry } from "../agent/tools.ts";

export * from "./types.ts";
export * from "./stream.ts";
export * from "./tool-selection.ts";
export * from "./manager.ts";
export * from "./ffmpeg/index.ts";
export * from "./strudel/index.ts";

/** Returns fresh instances of all built-in OBER plugins. */
export function createBuiltinPlugins(): OberPlugin[] {
  return [createFfmpegPlugin(), createStrudelPlugin()];
}

/** Creates a PluginManager preloaded with all built-in plugins. */
export function createDefaultPluginManager(
  options?: Omit<PluginManagerOptions, "plugins"> & {
    plugins?: readonly OberPlugin[];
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
