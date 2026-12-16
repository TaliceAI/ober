import type { GafferPlugin } from "../types.ts";
import {
  FfmpegPluginBackend,
  type FfmpegPluginBackendOptions,
} from "./backend.ts";

export const FFMPEG_PLUGIN_ID = "ffmpeg";

export {
  clampFfmpegTimeout,
  DEFAULT_FFMPEG_TIMEOUT_MS,
  FfmpegPluginBackend,
  type FfmpegPluginBackendOptions,
  type FfmpegRenderOutput,
} from "./backend.ts";
export {
  FFMPEG_PLUGIN_TOOLS,
  ffmpegCompressImageToolDefinition,
  ffmpegRenderToolDefinition,
  probeMediaToolDefinition,
} from "./tools.ts";

export function createFfmpegPlugin(
  options?: FfmpegPluginBackendOptions,
): GafferPlugin {
  return {
    id: FFMPEG_PLUGIN_ID,
    name: "FFmpeg",
    version: "1.0.0",
    description:
      "Local media rendering, transcoding, image compression, and stream inspection powered by FFmpeg and FFprobe.",
    instructions:
      "Use ffmpeg_render for video/audio compositing, trimming, concatenation, scaling, encoding, and synthetic lavfi sources (`-f lavfi -i color=c=...:s=...:d=...` and `-f lavfi -i sine=frequency=...:duration=...`); ffmpeg_compress_image to downscale and JPEG-compress oversized keyframes before passing them to video models; and probe_media to inspect duration, resolution, codecs, and streams.",
    defaultEnabled: true,
    capabilities: {
      streaming: true,
      healthCheck: true,
    },
    backend: new FfmpegPluginBackend(options),
  };
}

export const ffmpegPlugin: GafferPlugin = createFfmpegPlugin();
