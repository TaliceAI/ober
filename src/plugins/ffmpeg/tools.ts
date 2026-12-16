import { VERCEL_VIDEO_INLINE_IMAGE_MAX_BYTES } from "../../models/vercel-media.ts";
import type { PluginToolDefinition } from "../types.ts";

function shellQuote(arg: string): string {
  if (arg === "") return "''";
  if (/^[a-zA-Z0-9_./:=,@+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

export const ffmpegRenderToolDefinition: PluginToolDefinition = {
  name: "ffmpeg_render",
  description:
    "Run ffmpeg with the provided CLI arguments to render, transcode, trim, concatenate, or composite video, audio, and image assets.",
  inputSchema: {
    type: "object",
    properties: {
      args: {
        type: "array",
        items: { type: "string" },
        description:
          'Array of ffmpeg CLI arguments (excluding the leading \'ffmpeg\' binary name), e.g. ["-y", "-i", "input.mp4", "-t", "5", "output.mp4"] or synthetic lavfi color+tone ["-y", "-f", "lavfi", "-i", "color=c=tomato:s=1280x720:d=5", "-f", "lavfi", "-i", "sine=frequency=440:duration=5", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", "out.mp4"].',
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
    required: ["args"],
  },
  annotations: {
    category: "render",
    sideEffects: "mutating",
    formatSummary(args) {
      if (
        Array.isArray(args.args) &&
        args.args.every((item) => typeof item === "string")
      ) {
        const cmd = `ffmpeg ${args.args.map(shellQuote).join(" ")}`;
        const cwd =
          typeof args.cwd === "string" && args.cwd
            ? `  (cwd: ${args.cwd})`
            : "";
        return `$ ${cmd}${cwd}`;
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
