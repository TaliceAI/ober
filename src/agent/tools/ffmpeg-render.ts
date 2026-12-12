import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { assertPathWithinProject } from "../guardrails/path-guard.ts";
import type { AgentTool } from "../tools.ts";

export interface FfmpegRenderArgs extends Record<string, unknown> {
  args: string[];
  cwd?: string;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_CHARS = 32_000;

export const ffmpegRenderTool: AgentTool<FfmpegRenderArgs> = {
  name: "ffmpeg_render",
  description:
    "Run ffmpeg with the provided CLI arguments to render, transcode, trim, concatenate, or composite video, audio, and image assets.",
  category: "render",
  parameters: {
    type: "object",
    properties: {
      args: {
        type: "array",
        items: { type: "string" },
        description:
          'Array of ffmpeg CLI arguments (excluding the leading \'ffmpeg\' binary name), e.g. ["-y", "-i", "input.mp4", "-t", "5", "output.mp4"].',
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
  async execute(input, ctx) {
    if (
      !Array.isArray(input.args) ||
      input.args.some((item) => typeof item !== "string")
    ) {
      throw new Error(
        "Missing or invalid argument: args must be an array of strings",
      );
    }

    const projectDir = resolve(ctx.projectDir ?? process.cwd());
    const cwd = input.cwd
      ? await assertPathWithinProject(projectDir, input.cwd, {
          allowRoot: true,
          action: "Render",
        })
      : projectDir;
    const timeoutMs = Math.max(
      1000,
      Math.min(input.timeoutMs ?? DEFAULT_TIMEOUT_MS, 600_000),
    );

    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn("ffmpeg", input.args, {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
      });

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
      ctx.signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout.on("data", (chunk: Buffer) => {
        if (stdout.length < MAX_OUTPUT_CHARS) {
          stdout += chunk.toString("utf8");
        }
      });

      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < MAX_OUTPUT_CHARS) {
          stderr += chunk.toString("utf8");
        }
      });

      child.on("error", (err) => {
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", onAbort);
        rejectPromise(
          new Error(
            `Failed to run ffmpeg (is ffmpeg installed?): ${err.message}`,
          ),
        );
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", onAbort);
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
          args: input.args,
          stdout: stdout.slice(0, MAX_OUTPUT_CHARS),
          stderr: stderr.slice(0, MAX_OUTPUT_CHARS),
        });
      });
    });
  },
};
