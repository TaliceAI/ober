import { mkdir, stat } from "node:fs/promises";
import { dirname, extname, resolve } from "node:path";
import { VERCEL_VIDEO_INLINE_IMAGE_MAX_BYTES } from "../../models/vercel-media.ts";
import { assertPathWithinProject } from "../guardrails/path-guard.ts";
import type { AgentTool } from "../tools.ts";
import { runFfmpeg } from "./ffmpeg-runner.ts";

export interface FfmpegCompressImageArgs extends Record<string, unknown> {
  inputPath: string;
  outputPath: string;
  maxBytes?: number;
  timeoutMs?: number;
}

/** [maxWidth, mjpeg qscale] tried in order until the output fits `maxBytes`. */
const COMPRESSION_PRESETS: ReadonlyArray<readonly [number, number]> = [
  [1280, 5],
  [1024, 7],
  [896, 10],
  [768, 14],
  [640, 18],
];

const JPEG_EXTENSIONS = new Set([".jpg", ".jpeg"]);

export const ffmpegCompressImageTool: AgentTool<FfmpegCompressImageArgs> = {
  name: "ffmpeg_compress_image",
  description: `Downscale and JPEG-compress an image with ffmpeg until it fits a byte budget, writing a new file. Use it to prepare oversized keyframes for generate_media video inputImage (Vercel AI Gateway limit: ${VERCEL_VIDEO_INLINE_IMAGE_MAX_BYTES} bytes, the default maxBytes).`,
  category: "render",
  parameters: {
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
  async execute(args, ctx) {
    if (typeof args.inputPath !== "string" || !args.inputPath.trim()) {
      throw new Error("Missing required argument: inputPath");
    }
    if (typeof args.outputPath !== "string" || !args.outputPath.trim()) {
      throw new Error("Missing required argument: outputPath");
    }
    if (!JPEG_EXTENSIONS.has(extname(args.outputPath).toLowerCase())) {
      throw new Error("outputPath must end with .jpg or .jpeg");
    }
    const maxBytes =
      typeof args.maxBytes === "number" && args.maxBytes > 0
        ? Math.floor(args.maxBytes)
        : VERCEL_VIDEO_INLINE_IMAGE_MAX_BYTES;

    const projectDir = resolve(ctx.projectDir ?? process.cwd());
    const inputPath = await assertPathWithinProject(
      projectDir,
      args.inputPath.trim(),
      { allowRoot: false, action: "Read" },
    );
    const outputPath = await assertPathWithinProject(
      projectDir,
      args.outputPath.trim(),
      { allowRoot: false, action: "Write" },
    );
    if (inputPath === outputPath) {
      throw new Error("outputPath must differ from inputPath");
    }

    const originalBytes = (await stat(inputPath)).size;
    await mkdir(dirname(outputPath), { recursive: true });

    let bytes = 0;
    let preset = COMPRESSION_PRESETS[0]!;
    for (const candidate of COMPRESSION_PRESETS) {
      preset = candidate;
      const [maxWidth, quality] = candidate;
      await runFfmpeg(
        [
          "-y",
          "-v",
          "error",
          "-i",
          inputPath,
          "-vf",
          `scale='min(${maxWidth},iw)':-2`,
          "-frames:v",
          "1",
          "-q:v",
          String(quality),
          outputPath,
        ],
        {
          cwd: projectDir,
          timeoutMs: args.timeoutMs,
          signal: ctx.signal,
          onOutput: ctx.onOutput,
        },
      );
      bytes = (await stat(outputPath)).size;
      if (bytes <= maxBytes) break;
    }

    const withinLimit = bytes <= maxBytes;
    return {
      path: outputPath,
      bytes,
      originalBytes,
      maxBytes,
      withinLimit,
      maxWidth: preset[0],
      quality: preset[1],
      ...(withinLimit
        ? {}
        : {
            note: "Could not reach maxBytes even at the smallest preset; crop or simplify the image, or pass an https:// URL instead.",
          }),
    };
  },
};
