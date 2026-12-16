import { resolve } from "node:path";
import { assertPathWithinProject } from "../guardrails/path-guard.ts";
import type { AgentTool } from "../tools.ts";
import { runFfmpeg } from "./ffmpeg-runner.ts";

export interface FfmpegRenderArgs extends Record<string, unknown> {
  args: string[];
  cwd?: string;
  timeoutMs?: number;
}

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
    return runFfmpeg(input.args, {
      cwd,
      timeoutMs: input.timeoutMs,
      signal: ctx.signal,
      onOutput: ctx.onOutput,
    });
  },
};
