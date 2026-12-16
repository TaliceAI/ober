import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, extname, join, parse, resolve } from "node:path";
import type {
  ConfiguredMediaModel,
  MediaModelCategory,
} from "../../config/types.ts";
import {
  extensionForMimeType,
  generateVercelImage,
  generateVercelSpeech,
  generateVercelVideo,
  inferMimeTypeFromPath,
  transcribeVercelAudio,
  VERCEL_VIDEO_INLINE_IMAGE_MAX_BYTES,
  type MediaInputFile,
} from "../../models/vercel-media.ts";
import { assertPathWithinProject } from "../guardrails/path-guard.ts";
import type { AgentTool } from "../tools.ts";
import {
  resolveConfiguredModelsSnapshot,
  resolveVercelGatewayCredentials,
} from "./get-configured-models.ts";

export type GenerateMediaKind = "image" | "video" | "audio" | "transcription";

const VALID_KINDS = new Set<GenerateMediaKind>([
  "image",
  "video",
  "audio",
  "transcription",
]);

export interface GenerateMediaArgs extends Record<string, unknown> {
  kind: GenerateMediaKind;
  model?: string;
  prompt?: string;
  outputPath?: string;
  aspectRatio?: string;
  size?: string;
  resolution?: string;
  duration?: number;
  fps?: number;
  generateAudio?: boolean;
  n?: number;
  seed?: number;
  inputImage?: string;
  inputImages?: string[];
  voice?: string;
  outputFormat?: string;
  instructions?: string;
  speed?: number;
  language?: string;
  inputAudio?: string;
  pollIntervalMs?: number;
  timeoutMs?: number;
}

function selectConfiguredMediaModel(
  mediaModels: ConfiguredMediaModel[],
  kind: GenerateMediaKind,
  requestedModel?: string,
): ConfiguredMediaModel {
  const category = kind as MediaModelCategory;
  const matchingCategory = mediaModels.filter(
    (item) => item.category === category,
  );

  if (requestedModel?.trim()) {
    const wanted = requestedModel.trim().toLowerCase();
    const exact = mediaModels.find((item) => item.id.toLowerCase() === wanted);
    if (!exact) {
      const configuredList =
        matchingCategory.length > 0
          ? matchingCategory.map((item) => item.id).join(", ")
          : "none";
      throw new Error(
        `Media model "${requestedModel.trim()}" is not configured. Configured ${kind} models: ${configuredList}. Call get_configured_models to see available models.`,
      );
    }
    if (exact.category !== category && exact.category !== "other") {
      throw new Error(
        `Configured model "${exact.id}" has category "${exact.category}", not "${kind}".`,
      );
    }
    return exact;
  }

  const firstMatch = matchingCategory[0];
  if (!firstMatch) {
    throw new Error(
      `No "${kind}" media model is configured. Call get_configured_models to inspect available models, ask the user to add one in Model (m), or use an enabled local media plugin.`,
    );
  }
  return firstMatch;
}

async function resolveInputMediaFile(
  projectDir: string,
  ref: string,
  fallbackMime: string,
  options?: { maxRawBytes?: number },
): Promise<MediaInputFile> {
  const trimmed = ref.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return {
      source: "url",
      mediaType: inferMimeTypeFromPath(trimmed, fallbackMime),
      data: trimmed,
    };
  }

  const resolvedPath = await assertPathWithinProject(projectDir, trimmed, {
    allowRoot: false,
    action: "Read",
  });
  const bytes = await readFile(resolvedPath);
  const mediaType = inferMimeTypeFromPath(resolvedPath, fallbackMime);

  // Local preprocessing is not this tool's job: refuse oversized inline inputs
  // so the agent uses an enabled local image-compression tool explicitly.
  if (options?.maxRawBytes && bytes.byteLength > options.maxRawBytes) {
    const parsed = parse(trimmed);
    const suggestion = join(parsed.dir, `${parsed.name}_small.jpg`);
    throw new Error(
      `Input image "${trimmed}" is ${bytes.byteLength} bytes, over the ${options.maxRawBytes}-byte limit for inline video images (Vercel AI Gateway rejects video requests over 300KB). Compress or downscale "${trimmed}" to <= ${options.maxRawBytes} bytes (e.g. "${suggestion}") using an enabled local image-compression tool, then pass that file as inputImage (or pass an https:// URL).`,
    );
  }

  return {
    source: "file",
    mediaType,
    data: bytes.toString("base64"),
  };
}

function buildIndexedOutputPath(
  baseFilePath: string,
  index: number,
  mimeType: string,
  fallbackExt: string,
): string {
  const parsed = parse(baseFilePath);
  const ext = parsed.ext || `.${extensionForMimeType(mimeType, fallbackExt)}`;
  if (index === 0) {
    return parsed.ext ? baseFilePath : `${baseFilePath}${ext}`;
  }
  return join(parsed.dir, `${parsed.name}_${index + 1}${ext}`);
}

export const generateMediaTool: AgentTool<GenerateMediaArgs> = {
  name: "generate_media",
  description:
    "AI inference only: generate image, video, or speech audio assets, or transcribe audio, using configured Vercel AI Gateway media models, saving outputs inside the project directory. For local processing (resize, compress, trim, concat) use enabled local plugins.",
  category: "media",
  writePathArgs: ["outputPath"],
  formatSummary(args) {
    const kind = typeof args.kind === "string" ? args.kind : "media";
    const model =
      typeof args.model === "string" && args.model ? ` ${args.model}` : "";
    const out =
      typeof args.outputPath === "string" && args.outputPath
        ? ` -> ${args.outputPath}`
        : "";
    return `Generating [${kind}]${model}${out}`;
  },
  parameters: {
    type: "object",
    properties: {
      kind: {
        type: "string",
        enum: ["image", "video", "audio", "transcription"],
        description: "Media modality to execute.",
      },
      model: {
        type: "string",
        description:
          "Configured model ID from get_configured_models (optional; defaults to first configured model for kind).",
      },
      prompt: {
        type: "string",
        description: "Prompt (image/video) or spoken text (audio).",
      },
      outputPath: {
        type: "string",
        description:
          "Output file path inside projectDir (required for image/video/audio; optional for transcription).",
      },
      aspectRatio: {
        type: "string",
        description: "Aspect ratio, e.g. '9:16', '16:9', '1:1'.",
      },
      size: {
        type: "string",
        description: "Image size, e.g. '1024x1024', '1K', '2K'.",
      },
      resolution: {
        type: "string",
        description:
          "Video resolution, e.g. '1280x720', '1920x1080', or tier like '768p'/'1080p' (optional; omit to use the model default).",
      },
      duration: {
        type: "number",
        description:
          "Video duration in seconds (many video models like HeyGen require >= 5s; trim shorter clips locally with an enabled media plugin).",
      },
      fps: {
        type: "number",
        description: "Video FPS.",
      },
      generateAudio: {
        type: "boolean",
        description: "Generate synchronized video audio if supported.",
      },
      n: {
        type: "number",
        description: "Number of outputs (default 1).",
      },
      seed: {
        type: "number",
        description: "Optional random seed.",
      },
      inputImage: {
        type: "string",
        description: `Local project image path or https:// URL for i2v/editing. For video, local images must be <= ${VERCEL_VIDEO_INLINE_IMAGE_MAX_BYTES} bytes; compress larger images first with an enabled local image-compression tool.`,
      },
      inputImages: {
        type: "array",
        items: { type: "string" },
        description: "Multiple local image paths or https:// URLs.",
      },
      voice: {
        type: "string",
        description: "Voice ID/name for audio speech.",
      },
      outputFormat: {
        type: "string",
        description: "Audio format, e.g. 'mp3', 'wav'.",
      },
      instructions: {
        type: "string",
        description: "Speech delivery instructions.",
      },
      speed: {
        type: "number",
        description: "Speech speed multiplier.",
      },
      language: {
        type: "string",
        description: "Speech ISO language code.",
      },
      inputAudio: {
        type: "string",
        description: "Local project audio path (required for transcription).",
      },
      timeoutMs: {
        type: "number",
        description: "Video polling timeout in ms (default 300000).",
      },
    },
    required: ["kind"],
  },
  async execute(args, ctx) {
    if (
      typeof args.kind !== "string" ||
      !VALID_KINDS.has(args.kind as GenerateMediaKind)
    ) {
      throw new Error(
        `Missing or invalid argument: kind must be one of image, video, audio, transcription.`,
      );
    }

    const kind = args.kind as GenerateMediaKind;
    const projectDir = resolve(ctx.projectDir ?? process.cwd());
    const canonicalProjectDir = await assertPathWithinProject(projectDir, ".", {
      allowRoot: true,
      action: "Write",
    });
    const snapshot = await resolveConfiguredModelsSnapshot(ctx);
    const configuredModel = selectConfiguredMediaModel(
      snapshot.mediaModels,
      kind,
      typeof args.model === "string" ? args.model : undefined,
    );

    if (configuredModel.provider !== "vercel") {
      throw new Error(
        `Configured model "${configuredModel.id}" uses provider "${configuredModel.provider}". Only Vercel AI Gateway media models are currently supported by generate_media.`,
      );
    }

    const credentials = await resolveVercelGatewayCredentials(ctx);
    if (!credentials.apiKey?.trim()) {
      throw new Error(
        `Vercel AI Gateway API key is not configured. Ask the user to add a Vercel AI Gateway key in Model (m) before using "${configuredModel.id}".`,
      );
    }

    if (kind === "image") {
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      if (!prompt) {
        throw new Error(
          "Missing required argument: prompt is required for kind='image'.",
        );
      }
      if (typeof args.outputPath !== "string" || !args.outputPath.trim()) {
        throw new Error(
          "Missing required argument: outputPath is required for kind='image'.",
        );
      }

      const targetPath = await assertPathWithinProject(
        projectDir,
        args.outputPath,
        { allowRoot: false, action: "Write" },
      );

      const refPaths: string[] = [];
      if (typeof args.inputImage === "string" && args.inputImage.trim()) {
        refPaths.push(args.inputImage.trim());
      }
      if (Array.isArray(args.inputImages)) {
        for (const item of args.inputImages) {
          if (typeof item === "string" && item.trim()) {
            refPaths.push(item.trim());
          }
        }
      }

      const inputImages =
        refPaths.length > 0
          ? await Promise.all(
              refPaths.map((ref) =>
                resolveInputMediaFile(projectDir, ref, "image/png"),
              ),
            )
          : undefined;

      ctx.onOutput?.({
        stream: "stdout",
        chunk: `Generating image with ${configuredModel.id}...\n`,
      });

      const result = await generateVercelImage({
        model: configuredModel.id,
        prompt,
        apiKey: credentials.apiKey,
        baseUrl: credentials.baseUrl,
        aspectRatio:
          typeof args.aspectRatio === "string" ? args.aspectRatio : undefined,
        size: typeof args.size === "string" ? args.size : undefined,
        n: typeof args.n === "number" ? args.n : undefined,
        seed: typeof args.seed === "number" ? args.seed : undefined,
        inputImages,
        signal: ctx.signal,
      });

      const savedFiles: Array<{
        path: string;
        bytes: number;
        mimeType: string;
      }> = [];

      for (let i = 0; i < result.images.length; i += 1) {
        const img = result.images[i]!;
        const filePath = buildIndexedOutputPath(
          targetPath,
          i,
          img.mimeType,
          "png",
        );
        await assertPathWithinProject(canonicalProjectDir, filePath, {
          allowRoot: false,
          action: "Write",
        });
        await mkdir(dirname(filePath), { recursive: true });
        await writeFile(filePath, img.bytes);
        savedFiles.push({
          path: filePath,
          bytes: img.bytes.byteLength,
          mimeType: img.mimeType,
        });
      }

      ctx.onOutput?.({
        stream: "stdout",
        chunk: `Saved ${savedFiles.length} image(s) to ${savedFiles.map((f) => f.path).join(", ")}\n`,
      });

      return {
        kind: "image",
        model: configuredModel.id,
        endpoint: result.endpoint,
        files: savedFiles,
        ...(result.text ? { text: result.text } : {}),
        ...(result.warnings?.length ? { warnings: result.warnings } : {}),
        ...(result.usage ? { usage: result.usage } : {}),
      };
    }

    if (kind === "video") {
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      if (!prompt) {
        throw new Error(
          "Missing required argument: prompt is required for kind='video'.",
        );
      }
      if (typeof args.outputPath !== "string" || !args.outputPath.trim()) {
        throw new Error(
          "Missing required argument: outputPath is required for kind='video'.",
        );
      }

      const targetPath = await assertPathWithinProject(
        projectDir,
        args.outputPath,
        { allowRoot: false, action: "Write" },
      );

      const inputImageRef =
        typeof args.inputImage === "string" && args.inputImage.trim()
          ? args.inputImage.trim()
          : Array.isArray(args.inputImages) &&
              typeof args.inputImages[0] === "string" &&
              args.inputImages[0].trim()
            ? args.inputImages[0].trim()
            : undefined;

      const inputImage = inputImageRef
        ? await resolveInputMediaFile(projectDir, inputImageRef, "image/png", {
            maxRawBytes: VERCEL_VIDEO_INLINE_IMAGE_MAX_BYTES,
          })
        : undefined;

      const result = await generateVercelVideo({
        model: configuredModel.id,
        prompt,
        apiKey: credentials.apiKey,
        baseUrl: credentials.baseUrl,
        aspectRatio:
          typeof args.aspectRatio === "string" ? args.aspectRatio : undefined,
        resolution:
          typeof args.resolution === "string" ? args.resolution : undefined,
        duration: typeof args.duration === "number" ? args.duration : undefined,
        fps: typeof args.fps === "number" ? args.fps : undefined,
        seed: typeof args.seed === "number" ? args.seed : undefined,
        n: typeof args.n === "number" ? args.n : undefined,
        generateAudio:
          typeof args.generateAudio === "boolean"
            ? args.generateAudio
            : undefined,
        inputImage,
        pollIntervalMs:
          typeof args.pollIntervalMs === "number"
            ? args.pollIntervalMs
            : undefined,
        timeoutMs:
          typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
        signal: ctx.signal,
        onProgress: (message) => {
          ctx.onOutput?.({ stream: "stdout", chunk: `${message}\n` });
        },
      });

      const savedFiles: Array<{
        path: string;
        bytes: number;
        mimeType: string;
      }> = [];

      for (let i = 0; i < result.videos.length; i += 1) {
        const video = result.videos[i]!;
        const filePath = buildIndexedOutputPath(
          targetPath,
          i,
          video.mimeType,
          "mp4",
        );
        await assertPathWithinProject(canonicalProjectDir, filePath, {
          allowRoot: false,
          action: "Write",
        });
        await mkdir(dirname(filePath), { recursive: true });
        await writeFile(filePath, video.bytes);
        savedFiles.push({
          path: filePath,
          bytes: video.bytes.byteLength,
          mimeType: video.mimeType,
        });
      }

      ctx.onOutput?.({
        stream: "stdout",
        chunk: `Saved ${savedFiles.length} video(s) to ${savedFiles.map((f) => f.path).join(", ")}\n`,
      });

      return {
        kind: "video",
        model: configuredModel.id,
        files: savedFiles,
        pollCount: result.pollCount,
        elapsedMs: result.elapsedMs,
        ...(result.warnings?.length ? { warnings: result.warnings } : {}),
      };
    }

    if (kind === "audio") {
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      if (!prompt) {
        throw new Error(
          "Missing required argument: prompt (spoken text) is required for kind='audio'.",
        );
      }
      if (typeof args.outputPath !== "string" || !args.outputPath.trim()) {
        throw new Error(
          "Missing required argument: outputPath is required for kind='audio'.",
        );
      }

      const targetPath = await assertPathWithinProject(
        projectDir,
        args.outputPath,
        { allowRoot: false, action: "Write" },
      );

      const inferredFormat =
        typeof args.outputFormat === "string" && args.outputFormat.trim()
          ? args.outputFormat.trim()
          : extname(targetPath).replace(/^\./, "") || undefined;

      ctx.onOutput?.({
        stream: "stdout",
        chunk: `Generating audio with ${configuredModel.id}...\n`,
      });

      const result = await generateVercelSpeech({
        model: configuredModel.id,
        text: prompt,
        apiKey: credentials.apiKey,
        baseUrl: credentials.baseUrl,
        voice: typeof args.voice === "string" ? args.voice : undefined,
        outputFormat: inferredFormat,
        instructions:
          typeof args.instructions === "string" ? args.instructions : undefined,
        speed: typeof args.speed === "number" ? args.speed : undefined,
        language: typeof args.language === "string" ? args.language : undefined,
        signal: ctx.signal,
      });

      const filePath = buildIndexedOutputPath(
        targetPath,
        0,
        result.audio.mimeType,
        inferredFormat || "mp3",
      );
      await assertPathWithinProject(canonicalProjectDir, filePath, {
        allowRoot: false,
        action: "Write",
      });
      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(filePath, result.audio.bytes);

      ctx.onOutput?.({
        stream: "stdout",
        chunk: `Saved audio to ${filePath} (${result.audio.bytes.byteLength} bytes)\n`,
      });

      return {
        kind: "audio",
        model: configuredModel.id,
        files: [
          {
            path: filePath,
            bytes: result.audio.bytes.byteLength,
            mimeType: result.audio.mimeType,
          },
        ],
        ...(result.warnings?.length ? { warnings: result.warnings } : {}),
        ...(result.usage ? { usage: result.usage } : {}),
      };
    }

    // kind === "transcription"
    if (typeof args.inputAudio !== "string" || !args.inputAudio.trim()) {
      throw new Error(
        "Missing required argument: inputAudio is required for kind='transcription'.",
      );
    }

    const audioPath = await assertPathWithinProject(
      projectDir,
      args.inputAudio,
      { allowRoot: false, action: "Read" },
    );
    const audioBytes = await readFile(audioPath);
    const mediaType = inferMimeTypeFromPath(audioPath, "audio/mpeg");

    ctx.onOutput?.({
      stream: "stdout",
      chunk: `Transcribing ${args.inputAudio} with ${configuredModel.id}...\n`,
    });

    const result = await transcribeVercelAudio({
      model: configuredModel.id,
      audioBase64: audioBytes.toString("base64"),
      mediaType,
      apiKey: credentials.apiKey,
      baseUrl: credentials.baseUrl,
      signal: ctx.signal,
    });

    let savedPath: string | undefined;
    if (typeof args.outputPath === "string" && args.outputPath.trim()) {
      savedPath = await assertPathWithinProject(projectDir, args.outputPath, {
        allowRoot: false,
        action: "Write",
      });
      await mkdir(dirname(savedPath), { recursive: true });
      const content =
        extname(savedPath).toLowerCase() === ".json"
          ? `${JSON.stringify(result, null, 2)}\n`
          : `${result.text}\n`;
      await writeFile(savedPath, content, "utf8");
    }

    return {
      kind: "transcription",
      model: configuredModel.id,
      text: result.text,
      ...(result.segments ? { segments: result.segments } : {}),
      ...(result.language ? { language: result.language } : {}),
      ...(result.durationInSeconds !== undefined
        ? { durationInSeconds: result.durationInSeconds }
        : {}),
      ...(savedPath ? { outputPath: savedPath } : {}),
      ...(result.warnings?.length ? { warnings: result.warnings } : {}),
    };
  },
};
