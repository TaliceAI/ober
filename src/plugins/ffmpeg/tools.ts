import { VERCEL_VIDEO_INLINE_IMAGE_MAX_BYTES } from "../../models/vercel-media.ts";
import type { PluginToolDefinition } from "../types.ts";
import { buildFfmpegArgs } from "./args.ts";

function shellQuote(arg: string): string {
  if (arg === "") return "''";
  if (/^[a-zA-Z0-9_./:=,@+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

export const ffmpegRenderToolDefinition: PluginToolDefinition = {
  name: "ffmpeg_render",
  description:
    "Render, transcode, trim, concatenate, or composite video, audio, and image assets with ffmpeg. List the sources in inputs and set output; the command is assembled in the right order and overwrites output.",
  inputSchema: {
    type: "object",
    properties: {
      inputs: {
        type: "array",
        description:
          'Sources in order (referenced as 0, 1, ... in filter and map), e.g. [{"lavfi": "color=c=tomato:s=1280x720:d=5"}, {"path": "voice.wav"}].',
        items: {
          type: "object",
          properties: {
            path: { type: "string", description: "Media file to read." },
            lavfi: {
              type: "string",
              description:
                "Synthetic source instead of a file, e.g. sine=frequency=440:duration=5.",
            },
            options: {
              type: "array",
              items: { type: "string" },
              description:
                'Options for this input only, e.g. ["-ss", "2"], or ["-loop", "1", "-t", "5"] to hold a still image.',
            },
          },
        },
      },
      filter: {
        type: "string",
        description:
          'Optional filter graph (-filter_complex), e.g. "[0:v][1:v]hstack=inputs=2[v]".',
      },
      map: {
        type: "array",
        items: { type: "string" },
        description:
          'Streams to include, e.g. ["[v]", "1:a"]. Needed when filter outputs are labelled.',
      },
      outputOptions: {
        type: "array",
        items: { type: "string" },
        description:
          'Encoding options, e.g. ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"].',
      },
      output: {
        type: "string",
        description: "File to write, inside the project directory.",
      },
      args: {
        type: "array",
        items: { type: "string" },
        description:
          "Only for commands the other fields cannot express, such as several outputs: the complete ffmpeg arguments, without 'ffmpeg'.",
      },
      cwd: {
        type: "string",
        description:
          "Working directory for resolving relative paths. Defaults to the current working directory.",
      },
      timeoutMs: {
        type: "number",
        description:
          "Timeout in milliseconds before terminating ffmpeg. Defaults to 120000.",
      },
    },
  },
  annotations: {
    category: "render",
    sideEffects: "mutating",
    writePathArgs: ["output"],
    formatSummary(args) {
      const command = buildFfmpegArgs(args);
      if (command.ok) {
        const cwd =
          typeof args.cwd === "string" && args.cwd
            ? `  (cwd: ${args.cwd})`
            : "";
        return `$ ffmpeg ${command.args.map(shellQuote).join(" ")}${cwd}`;
      }
      return "$ ffmpeg";
    },
  },
};

export const ffmpegCompressImageToolDefinition: PluginToolDefinition = {
  name: "ffmpeg_compress_image",
  description: `Downscale and JPEG-compress an image with ffmpeg until it fits a byte budget, writing a new file. Use it to prepare oversized keyframes for generate_media video inputImage (Vercel AI Gateway limit: ${VERCEL_VIDEO_INLINE_IMAGE_MAX_BYTES} bytes, the default maxBytes).`,
  inputSchema: {
    type: "object",
    properties: {
      inputPath: {
        type: "string",
        description: "Source image path inside the project directory.",
      },
      outputPath: {
        type: "string",
        description:
          "Destination .jpg/.jpeg path inside the project directory (must differ from inputPath), e.g. 'keyframes/shot1_small.jpg'.",
      },
      maxBytes: {
        type: "number",
        description: `Target maximum file size in bytes (default ${VERCEL_VIDEO_INLINE_IMAGE_MAX_BYTES}).`,
      },
      timeoutMs: {
        type: "number",
        description: "Timeout per ffmpeg attempt in ms (default 120000).",
      },
    },
    required: ["inputPath", "outputPath"],
  },
  annotations: {
    category: "render",
    sideEffects: "mutating",
    writePathArgs: ["outputPath"],
    formatSummary(args) {
      const input =
        typeof args.inputPath === "string" ? shellQuote(args.inputPath) : "?";
      const output =
        typeof args.outputPath === "string" ? shellQuote(args.outputPath) : "?";
      return `$ ffmpeg compress ${input} -> ${output}`;
    },
  },
};

export const probeMediaToolDefinition: PluginToolDefinition = {
  name: "probe_media",
  description:
    "Inspect a video, audio, or image file using ffprobe and return its format and stream metadata (duration, resolution, codecs, bitrate).",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Path to the media file to inspect.",
      },
    },
    required: ["path"],
  },
  annotations: {
    category: "video",
    sideEffects: "none",
    formatSummary(args) {
      if (typeof args.path === "string") {
        return `$ ffprobe ${shellQuote(args.path)}`;
      }
      return "$ ffprobe";
    },
  },
};

export const FFMPEG_PLUGIN_TOOLS: readonly PluginToolDefinition[] = [
  ffmpegRenderToolDefinition,
  ffmpegCompressImageToolDefinition,
  probeMediaToolDefinition,
];
