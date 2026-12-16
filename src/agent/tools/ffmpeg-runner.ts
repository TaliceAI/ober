import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { ToolOutputHandler } from "../tools.ts";

export const DEFAULT_FFMPEG_TIMEOUT_MS = 120_000;
const MAX_FFMPEG_TIMEOUT_MS = 600_000;
const MAX_OUTPUT_CHARS = 32_000;

export interface RunFfmpegOptions {
  cwd: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onOutput?: ToolOutputHandler;
}

export interface RunFfmpegResult {
  exitCode: number;
  cwd: string;
  args: string[];
  stdout: string;
  stderr: string;
}

export function clampFfmpegTimeout(timeoutMs?: number): number {
  return Math.max(
    1000,
    Math.min(timeoutMs ?? DEFAULT_FFMPEG_TIMEOUT_MS, MAX_FFMPEG_TIMEOUT_MS),
  );
}

/**
 * Runs the `ffmpeg` binary, streaming stdout/stderr to `onOutput`. Rejects on
 * spawn failure, non-zero exit, timeout, or abort.
 */
export function runFfmpeg(
  args: string[],
  options: RunFfmpegOptions,
): Promise<RunFfmpegResult> {
  const { cwd, signal, onOutput } = options;
  const timeoutMs = clampFfmpegTimeout(options.timeoutMs);

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("ffmpeg", args, {
      cwd,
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
    signal?.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const pushStdout = (text: string) => {
      if (!text) return;
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += text;
      onOutput?.({ stream: "stdout", chunk: text });
    };

    const pushStderr = (text: string) => {
      if (!text) return;
      if (stderr.length < MAX_OUTPUT_CHARS) stderr += text;
      onOutput?.({ stream: "stderr", chunk: text });
    };

    child.stdout.on("data", (chunk: Buffer) => {
      pushStdout(stdoutDecoder.write(chunk));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      pushStderr(stderrDecoder.write(chunk));
    });

    child.on("error", (err) => {
      cleanup();
      rejectPromise(
        new Error(
          `Failed to run ffmpeg (is ffmpeg installed?): ${err.message}`,
        ),
      );
    });

    child.on("close", (code) => {
      cleanup();
      pushStdout(stdoutDecoder.end());
      pushStderr(stderrDecoder.end());
      if (code !== 0) {
        rejectPromise(
          new Error(
            `ffmpeg exited with code ${code}${timedOut ? " (timed out)" : ""}${aborted ? " (aborted)" : ""}: ${stderr.trim().slice(-2000)}`,
          ),
        );
        return;
      }
      resolvePromise({
        exitCode: code,
        cwd,
        args,
        stdout: stdout.slice(0, MAX_OUTPUT_CHARS),
        stderr: stderr.slice(0, MAX_OUTPUT_CHARS),
      });
    });
  });
}
