import type { PluginToolDefinition } from "../types.ts";

export const strudelRenderToolDefinition: PluginToolDefinition = {
  name: "strudel_render",
  description:
    "Render a .strudel live-coding music script inside the project directory to a WAV audio file using headless Chrome and the installed Strudel adapter.",
  inputSchema: {
    type: "object",
    properties: {
      inputPath: {
        type: "string",
        description:
          "Path to the .strudel script file inside the project directory (e.g. 'audio/track.strudel').",
      },
      outputPath: {
        type: "string",
        description:
          "Optional output .wav path inside the project directory (defaults to the input path with a .wav extension).",
      },
      cycles: {
        type: "number",
        description:
          "Number of cycles (bars in 4/4) to render. Must be > 0. Default: 8.",
      },
      from: {
        type: "number",
        description: "Starting cycle offset (>= 0). Default: 0.",
      },
      sampleRate: {
        type: "number",
        description: "Output sample rate in Hz. Default: 48000.",
      },
      timeoutMs: {
        type: "number",
        description: "Execution timeout in milliseconds. Default: 180000.",
      },
    },
    required: ["inputPath"],
  },
  annotations: {
    category: "audio",
    sideEffects: "mutating",
    writePathArgs: ["outputPath"],
    formatSummary: (args) => {
      const input = String(args.inputPath ?? "");
      const output = args.outputPath ? ` -> ${String(args.outputPath)}` : "";
      const cycles =
        args.cycles !== undefined ? ` (${args.cycles} cycles)` : "";
      return `$ strudel_render ${input}${output}${cycles}`;
    },
  },
};

export const STRUDEL_PLUGIN_TOOLS: readonly PluginToolDefinition[] = [
  strudelRenderToolDefinition,
];
