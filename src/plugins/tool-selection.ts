import { resolve } from "node:path";
import {
  ToolRegistry,
  type AgentTool,
  type ToolContext,
} from "../agent/tools.ts";
import { coreTools } from "../agent/tools/index.ts";
import type { PluginManager } from "./manager.ts";
import type {
  OberPlugin,
  PluginState,
  PluginStreamEvent,
  PluginToolDefinition,
} from "./types.ts";

function formatProgressChunk(
  event: Extract<PluginStreamEvent, { type: "progress" }>,
): string {
  const prefix =
    event.percent !== undefined ? `[${Math.round(event.percent)}%] ` : "";
  const message = event.message.endsWith("\n")
    ? event.message
    : `${event.message}\n`;
  return `${prefix}${message}`;
}

/**
 * Adapts a streamable MCP-style plugin tool definition + backend execution into
 * an AgentTool executable by ToolRegistry / AgentLoop.
 */
export function adaptPluginTool(
  plugin: OberPlugin,
  definition: PluginToolDefinition,
  options?: { installDir?: string },
): AgentTool {
  const annotations = definition.annotations;

  return {
    name: definition.name,
    description: definition.description,
    category: annotations?.category ?? "system",
    sideEffects: annotations?.sideEffects ?? "mutating",
    pluginId: plugin.id,
    ...(annotations?.writePathArgs
      ? { writePathArgs: annotations.writePathArgs }
      : {}),
    ...(annotations?.formatSummary
      ? { formatSummary: annotations.formatSummary }
      : {}),
    parameters: definition.inputSchema,
    async execute(args: Record<string, unknown>, ctx: ToolContext) {
      const projectDir = resolve(ctx.projectDir ?? process.cwd());
      const stream = plugin.backend.callTool(definition.name, args, {
        sessionId: ctx.sessionId,
        projectDir,
        ...(options?.installDir ? { installDir: options.installDir } : {}),
        signal: ctx.signal,
      });

      let hasResult = false;
      let finalOutput: unknown = null;

      for await (const event of stream) {
        if (event.type === "output") {
          if (event.chunk) {
            ctx.onOutput?.({ stream: event.stream, chunk: event.chunk });
          }
          continue;
        }
        if (event.type === "progress") {
          ctx.onOutput?.({
            stream: "stdout",
            chunk: formatProgressChunk(event),
          });
          continue;
        }
        if (event.type === "error") {
          throw new Error(event.error);
        }
        if (event.type === "result") {
          hasResult = true;
          finalOutput = event.output;
        }
      }

      if (!hasResult) {
        throw new Error(
          `Plugin "${plugin.id}" tool "${definition.name}" ended without yielding a result`,
        );
      }

      return finalOutput;
    },
  };
}

/**
 * Returns the active tool selection combining core harness tools with all
 * selected tools from currently enabled plugins.
 */
export function selectActiveTools(options?: {
  coreTools?: readonly AgentTool[];
  pluginStates?: readonly PluginState[];
}): AgentTool[] {
  const baseTools = options?.coreTools ?? coreTools;
  const selected: AgentTool[] = [...baseTools];
  const seenNames = new Set(selected.map((tool) => tool.name));

  for (const state of options?.pluginStates ?? []) {
    if (!state.enabled) continue;
    for (const toolState of state.tools) {
      if (!toolState.enabled) continue;
      if (seenNames.has(toolState.definition.name)) continue;
      seenNames.add(toolState.definition.name);
      selected.push(adaptPluginTool(state.plugin, toolState.definition));
    }
  }

  return selected;
}

/**
 * Synchronizes a ToolRegistry so its plugin-provided tools exactly match the
 * currently enabled plugins and their selected tools, without disturbing core tools.
 */
export function syncPluginToolsToRegistry(
  registry: ToolRegistry,
  states: readonly PluginState[],
  options?: { getInstallDir?: (pluginId: string) => string },
): ToolRegistry {
  for (const state of states) {
    registry.unregisterByPlugin(state.plugin.id);
  }

  for (const state of states) {
    if (!state.enabled) continue;
    const installDir = options?.getInstallDir?.(state.plugin.id);
    for (const toolState of state.tools) {
      if (!toolState.enabled) continue;
      if (registry.has(toolState.definition.name)) {
        throw new Error(
          `Plugin "${state.plugin.id}" tool "${toolState.definition.name}" conflicts with an already registered tool`,
        );
      }
      registry.register(
        adaptPluginTool(state.plugin, toolState.definition, { installDir }),
      );
    }
  }

  return registry;
}

/**
 * Creates a ToolRegistry populated with core harness tools plus all currently
 * selected tools from the provided PluginManager.
 */
export function createSelectedToolRegistry(options?: {
  pluginManager?: PluginManager;
  coreTools?: readonly AgentTool[];
}): ToolRegistry {
  const registry = new ToolRegistry();
  const baseTools = options?.coreTools ?? coreTools;

  for (const tool of baseTools) {
    if (!registry.has(tool.name)) {
      registry.register(tool);
    }
  }

  if (options?.pluginManager) {
    options.pluginManager.syncToolRegistry(registry);
  }

  return registry;
}
