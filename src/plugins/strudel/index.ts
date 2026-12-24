import type { OberPlugin } from "../types.ts";
import {
  StrudelPluginBackend,
  type StrudelPluginBackendOptions,
} from "./backend.ts";
import { STRUDEL_SKILL } from "./skill.ts";

export const STRUDEL_PLUGIN_ID = "strudel";

export {
  clampStrudelTimeout,
  DEFAULT_STRUDEL_TIMEOUT_MS,
  defaultAdapterSourceDir,
  resolveChromeExecutable,
  StrudelPluginBackend,
  type StrudelPluginBackendOptions,
  type StrudelRenderOutput,
} from "./backend.ts";
export { STRUDEL_SKILL } from "./skill.ts";
export { STRUDEL_PLUGIN_TOOLS, strudelRenderToolDefinition } from "./tools.ts";

export function createStrudelPlugin(
  options?: StrudelPluginBackendOptions,
): OberPlugin {
  return {
    id: STRUDEL_PLUGIN_ID,
    name: "Strudel Music",
    version: "1.0.0",
    description:
      "Create music in any style with generating code and traslating that to audio files",
    instructions:
      "Write a .strudel script with write_file, then call strudel_render to render it to a WAV file inside the project directory. Follow the Strudel skill guide below carefully.",
    skill: STRUDEL_SKILL,
    defaultEnabled: false,
    capabilities: {
      streaming: true,
      healthCheck: true,
      installable: true,
    },
    backend: new StrudelPluginBackend(options),
  };
}

export const strudelPlugin: OberPlugin = createStrudelPlugin();
