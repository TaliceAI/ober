import { spawn } from "node:child_process";
import { resolve } from "node:path";
import type { AgentTool } from "../tools.ts";

export interface ProbeMediaArgs extends Record<string, unknown> {
  path: string;
}

export const probeMediaTool: AgentTool<ProbeMediaArgs> = {
  name: "probe_media",
  description:
    "Inspect a video, audio, or image file using ffprobe and return its format and stream metadata (duration, resolution, codecs, bitrate).",
  category: "video",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Path to the media file to inspect.",
      },
    },
    required: ["path"],
  },
  async execute(args, ctx) {
    if (!args.path || typeof args.path !== "string") {
      throw new Error("Missing required argument: path");
    }

    const projectDir = resolve(ctx.projectDir ?? process.cwd());
    const filePath = resolve(projectDir, args.path);

    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(
        "ffprobe",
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

      let stdout = "";
      let stderr = "";

      const onAbort = () => child.kill("SIGTERM");
      ctx.signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });

      child.on("error", (err) => {
        ctx.signal?.removeEventListener("abort", onAbort);
        rejectPromise(
          new Error(
            `Failed to run ffprobe (is ffmpeg installed?): ${err.message}`,
          ),
        );
      });

      child.on("close", (code) => {
        ctx.signal?.removeEventListener("abort", onAbort);
        if (code !== 0) {
          rejectPromise(
            new Error(
              `ffprobe exited with code ${code}: ${stderr.trim() || "Unable to probe media"}`,
            ),
          );
          return;
        }

        try {
          const metadata = JSON.parse(stdout) as Record<string, unknown>;
          resolvePromise({ path: filePath, metadata });
        } catch (err) {
          rejectPromise(
            new Error(
              `Failed to parse ffprobe JSON output: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
        }
      });
    });
  },
};
