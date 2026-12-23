import { spawn } from "node:child_process";
import { mkdir, stat } from "node:fs/promises";
import { dirname, extname, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { assertPathWithinProject } from "../../agent/guardrails/path-guard.ts";
import { VERCEL_VIDEO_INLINE_IMAGE_MAX_BYTES } from "../../models/vercel-media.ts";
import { AsyncStreamChannel } from "../stream.ts";
import type {
  PluginBackend,
  PluginExecutionContext,
  PluginHealthStatus,
  PluginStreamEvent,
  PluginToolDefinition,
} from "../types.ts";
import { buildFfmpegArgs, ffmpegErrorHint } from "./args.ts";
import { FFMPEG_PLUGIN_TOOLS } from "./tools.ts";

export const DEFAULT_FFMPEG_TIMEOUT_MS = 120_000;
const MAX_FFMPEG_TIMEOUT_MS = 600_000;
const MAX_OUTPUT_CHARS = 32_000;
const HEALTH_CHECK_TIMEOUT_MS = 3_000;

/** [maxWidth, mjpeg qscale] tried in order until the output fits `maxBytes`. */
const COMPRESSION_PRESETS: ReadonlyArray<readonly [number, number]> = [
  [1280, 5],
  [1024, 7],
  [896, 10],
  [768, 14],
  [640, 18],
];

const JPEG_EXTENSIONS = new Set([".jpg", ".jpeg"]);

export interface FfmpegRenderOutput {
  exitCode: number;
  cwd: string;
  args: string[];
  stdout: string;
  stderr: string;
}

export interface FfmpegPluginBackendOptions {
  ffmpegBinary?: string;
  ffprobeBinary?: string;
  checkHealthFn?: (signal?: AbortSignal) => Promise<PluginHealthStatus>;
}

export function clampFfmpegTimeout(timeoutMs?: number): number {
  return Math.max(
    1_000,
    Math.min(timeoutMs ?? DEFAULT_FFMPEG_TIMEOUT_MS, MAX_FFMPEG_TIMEOUT_MS),
  );
}

function probeBinaryVersion(
  binary: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; version?: string; error?: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(binary, ["-version"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const decoder = new StringDecoder("utf8");
    let stdout = "";
    let settled = false;

    const finish = (res: { ok: boolean; version?: string; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolvePromise(res);
    };

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish({ ok: false, error: `${binary} -version timed out` });
    }, HEALTH_CHECK_TIMEOUT_MS);

    const onAbort = () => {
      child.kill("SIGTERM");
      finish({ ok: false, error: "aborted" });
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < 1_024) stdout += decoder.write(chunk);
    });

    child.on("error", (err) => {
      finish({ ok: false, error: err.message });
    });

    child.on("close", (code) => {
      stdout += decoder.end();
      if (code !== 0) {
        finish({ ok: false, error: `${binary} exited with code ${code}` });
        return;
      }
      const firstLine = stdout.split(/\r?\n/, 1)[0]?.trim() ?? "";
      const match = firstLine.match(/version\s+([^\s]+)/i);
      finish({ ok: true, version: match?.[1] ?? firstLine });
    });
  });
}

export class FfmpegPluginBackend implements PluginBackend {
  private readonly ffmpegBinary: string;
  private readonly ffprobeBinary: string;
  private readonly checkHealthFn?: (
    signal?: AbortSignal,
  ) => Promise<PluginHealthStatus>;

  constructor(options?: FfmpegPluginBackendOptions) {
    this.ffmpegBinary = options?.ffmpegBinary ?? "ffmpeg";
    this.ffprobeBinary = options?.ffprobeBinary ?? "ffprobe";
    this.checkHealthFn = options?.checkHealthFn;
  }

  listTools(): readonly PluginToolDefinition[] {
    return FFMPEG_PLUGIN_TOOLS;
  }

  async checkHealth(signal?: AbortSignal): Promise<PluginHealthStatus> {
    if (this.checkHealthFn) {
      return this.checkHealthFn(signal);
    }

    const [ffmpeg, ffprobe] = await Promise.all([
      probeBinaryVersion(this.ffmpegBinary, signal),
      probeBinaryVersion(this.ffprobeBinary, signal),
    ]);

    if (!ffmpeg.ok) {
      return {
        available: false,
        detail: `ffmpeg not found in PATH (${ffmpeg.error ?? "unavailable"})`,
      };
    }

    if (!ffprobe.ok) {
      return {
        available: true,
        version: ffmpeg.version,
        detail: `ffmpeg ${ffmpeg.version ?? "ready"} (ffprobe unavailable)`,
      };
    }

    return {
      available: true,
      version: ffmpeg.version,
      detail: `ffmpeg & ffprobe ready${ffmpeg.version ? ` (${ffmpeg.version})` : ""}`,
    };
  }

  async *callTool(
    name: string,
    args: Record<string, unknown>,
    ctx: PluginExecutionContext,
  ): AsyncIterable<PluginStreamEvent> {
    if (name === "ffmpeg_render") {
      yield* this.executeRender(args, ctx);
      return;
    }
    if (name === "ffmpeg_compress_image") {
      yield* this.executeCompressImage(args, ctx);
      return;
    }
    if (name === "probe_media") {
      yield* this.executeProbeMedia(args, ctx);
      return;
    }
    yield {
      type: "error",
      error: `FFmpeg plugin does not provide tool "${name}"`,
    };
  }

  private streamFfmpeg(
    ffmpegArgs: string[],
    options: { cwd: string; timeoutMs?: number; signal?: AbortSignal },
  ): AsyncIterable<PluginStreamEvent> {
    const channel = new AsyncStreamChannel<PluginStreamEvent>();
    const timeoutMs = clampFfmpegTimeout(options.timeoutMs);
    const child = spawn(this.ffmpegBinary, ["-hide_banner", ...ffmpegArgs], {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);

    const onAbort = () => {
      aborted = true;
      child.kill("SIGTERM");
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const pushStdout = (text: string) => {
      if (!text) return;
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += text;
      channel.push({ type: "output", stream: "stdout", chunk: text });
    };

    const pushStderr = (text: string) => {
      if (!text) return;
      if (stderr.length < MAX_OUTPUT_CHARS) stderr += text;
      channel.push({ type: "output", stream: "stderr", chunk: text });
    };

    child.stdout.on("data", (chunk: Buffer) => {
      pushStdout(stdoutDecoder.write(chunk));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      pushStderr(stderrDecoder.write(chunk));
    });

    child.on("error", (err) => {
      cleanup();
      channel.push({
        type: "error",
        error: `Failed to run ffmpeg (is ffmpeg installed?): ${err.message}`,
      });
      channel.close();
    });

    child.on("close", (code) => {
      cleanup();
      pushStdout(stdoutDecoder.end());
      pushStderr(stderrDecoder.end());
      if (code !== 0) {
        const hint = ffmpegErrorHint(stderr);
        channel.push({
          type: "error",
          error: `ffmpeg exited with code ${code}${timedOut ? " (timed out)" : ""}${aborted ? " (aborted)" : ""}: ${stderr.trim().slice(-2000)}${hint ? `\n${hint}` : ""}`,
        });
        channel.close();
        return;
      }
      const output: FfmpegRenderOutput = {
        exitCode: code,
        cwd: options.cwd,
        args: ffmpegArgs,
        stdout: stdout.slice(0, MAX_OUTPUT_CHARS),
        stderr: stderr.slice(0, MAX_OUTPUT_CHARS),
      };
      channel.push({ type: "result", output });
      channel.close();
    });

    return channel;
  }

  private async *executeRender(
    input: Record<string, unknown>,
    ctx: PluginExecutionContext,
  ): AsyncIterable<PluginStreamEvent> {
    const command = buildFfmpegArgs(input);
    if (!command.ok) {
      yield { type: "error", error: command.error };
      return;
    }

    const projectDir = resolve(ctx.projectDir);
    const cwd =
      typeof input.cwd === "string" && input.cwd
        ? await assertPathWithinProject(projectDir, input.cwd, {
            allowRoot: true,
            action: "Render",
          })
        : projectDir;

    if (command.output) {
      const outputPath = await assertPathWithinProject(
        projectDir,
        resolve(cwd, command.output),
        { action: "Render" },
      );
      await mkdir(dirname(outputPath), { recursive: true });
    }

    yield* this.streamFfmpeg(command.args, {
      cwd,
      timeoutMs:
        typeof input.timeoutMs === "number" ? input.timeoutMs : undefined,
      signal: ctx.signal,
    });
  }

  private async *executeCompressImage(
    args: Record<string, unknown>,
    ctx: PluginExecutionContext,
  ): AsyncIterable<PluginStreamEvent> {
    if (typeof args.inputPath !== "string" || !args.inputPath.trim()) {
      yield { type: "error", error: "Missing required argument: inputPath" };
      return;
    }
    if (typeof args.outputPath !== "string" || !args.outputPath.trim()) {
      yield { type: "error", error: "Missing required argument: outputPath" };
      return;
    }
    if (!JPEG_EXTENSIONS.has(extname(args.outputPath).toLowerCase())) {
      yield {
        type: "error",
        error: "outputPath must end with .jpg or .jpeg",
      };
      return;
    }

    const maxBytes =
      typeof args.maxBytes === "number" && args.maxBytes > 0
        ? Math.floor(args.maxBytes)
        : VERCEL_VIDEO_INLINE_IMAGE_MAX_BYTES;

    const projectDir = resolve(ctx.projectDir);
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
      yield { type: "error", error: "outputPath must differ from inputPath" };
      return;
    }

    const originalBytes = (await stat(inputPath)).size;
    await mkdir(dirname(outputPath), { recursive: true });

    let bytes = 0;
    let preset = COMPRESSION_PRESETS[0]!;
    for (let i = 0; i < COMPRESSION_PRESETS.length; i += 1) {
      const candidate = COMPRESSION_PRESETS[i]!;
      preset = candidate;
      const [maxWidth, quality] = candidate;
      yield {
        type: "progress",
        message: `Compressing image (preset ${i + 1}/${COMPRESSION_PRESETS.length}: maxWidth=${maxWidth}px, q=${quality})...`,
        percent: Math.round(((i + 1) / COMPRESSION_PRESETS.length) * 100),
      };

      for await (const event of this.streamFfmpeg(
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
          timeoutMs:
            typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
          signal: ctx.signal,
        },
      )) {
        if (event.type === "output") {
          yield event;
        } else if (event.type === "error") {
          yield event;
          return;
        }
      }

      bytes = (await stat(outputPath)).size;
      if (bytes <= maxBytes) break;
    }

    const withinLimit = bytes <= maxBytes;
    yield {
      type: "result",
      output: {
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
      },
    };
  }

  private executeProbeMedia(
    args: Record<string, unknown>,
    ctx: PluginExecutionContext,
  ): AsyncIterable<PluginStreamEvent> {
    const channel = new AsyncStreamChannel<PluginStreamEvent>();

    if (!args.path || typeof args.path !== "string") {
      channel.push({
        type: "error",
        error: "Missing required argument: path",
      });
      channel.close();
      return channel;
    }

    const projectDir = resolve(ctx.projectDir);
    const filePath = resolve(projectDir, args.path);

    const child = spawn(
      this.ffprobeBinary,
      [
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        filePath,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    let stdout = "";
    let stderr = "";

    const onAbort = () => child.kill("SIGTERM");
    ctx.signal?.addEventListener("abort", onAbort, { once: true });

    const pushStderr = (text: string) => {
      if (!text) return;
      stderr += text;
      channel.push({ type: "output", stream: "stderr", chunk: text });
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += stdoutDecoder.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      pushStderr(stderrDecoder.write(chunk));
    });

    child.on("error", (err) => {
      ctx.signal?.removeEventListener("abort", onAbort);
      channel.push({
        type: "error",
        error: `Failed to run ffprobe (is ffmpeg installed?): ${err.message}`,
      });
      channel.close();
    });

    child.on("close", (code) => {
      ctx.signal?.removeEventListener("abort", onAbort);
      stdout += stdoutDecoder.end();
      pushStderr(stderrDecoder.end());
      if (code !== 0) {
        channel.push({
          type: "error",
          error: `ffprobe exited with code ${code}: ${stderr.trim() || "Unable to probe media"}`,
        });
        channel.close();
        return;
      }

      try {
        const metadata = JSON.parse(stdout) as Record<string, unknown>;
        channel.push({
          type: "result",
          output: { path: filePath, metadata },
        });
      } catch (err) {
        channel.push({
          type: "error",
          error: `Failed to parse ffprobe JSON output: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      channel.close();
    });

    return channel;
  }
}
