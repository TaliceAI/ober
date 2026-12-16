import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { assertSafeCommandExecution } from "../guardrails/command-guard.ts";
import type { AgentTool } from "../tools.ts";

export interface RunCommandArgs extends Record<string, unknown> {
  command: string;
  cwd?: string;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_CHARS = 32_000;

export const runCommandTool: AgentTool<RunCommandArgs> = {
  name: "run_command",
  description:
    "Execute a shell command and return its exit code, stdout, and stderr.",
  category: "system",
  formatSummary(args) {
    if (typeof args.command === "string") {
      const cwd =
        typeof args.cwd === "string" && args.cwd ? `  (cwd: ${args.cwd})` : "";
      return `$ ${args.command}${cwd}`;
    }
    return "$ sh";
  },
  parameters: {
    type: "object",
    properties: {
      command: {
        type: "string",
        description: "Shell command to execute.",
      },
      cwd: {
        type: "string",
        description:
          "Working directory for the command. Defaults to the current working directory.",
      },
      timeoutMs: {
        type: "number",
        description:
          "Timeout in milliseconds before terminating the process. Defaults to 30000.",
      },
    },
    required: ["command"],
  },
  async execute(args, ctx) {
    if (!args.command || typeof args.command !== "string") {
      throw new Error("Missing required argument: command");
    }

    const projectDir = resolve(ctx.projectDir ?? process.cwd());
    await assertSafeCommandExecution(projectDir, args.command, args.cwd);
    const cwd = args.cwd ? resolve(projectDir, args.cwd) : projectDir;
    const timeoutMs = Math.max(
      100,
      Math.min(args.timeoutMs ?? DEFAULT_TIMEOUT_MS, 300_000),
    );

    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn("sh", ["-c", args.command], {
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
      ctx.signal?.addEventListener("abort", onAbort, { once: true });

      const pushStdout = (text: string) => {
        if (!text) return;
        if (stdout.length < MAX_OUTPUT_CHARS) {
          stdout += text;
        }
        ctx.onOutput?.({ stream: "stdout", chunk: text });
      };

      const pushStderr = (text: string) => {
        if (!text) return;
        if (stderr.length < MAX_OUTPUT_CHARS) {
          stderr += text;
        }
        ctx.onOutput?.({ stream: "stderr", chunk: text });
      };

      child.stdout.on("data", (chunk: Buffer) => {
        pushStdout(stdoutDecoder.write(chunk));
      });

      child.stderr.on("data", (chunk: Buffer) => {
        pushStderr(stderrDecoder.write(chunk));
      });

      child.on("error", (err) => {
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", onAbort);
        rejectPromise(err);
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", onAbort);
        pushStdout(stdoutDecoder.end());
        pushStderr(stderrDecoder.end());
        resolvePromise({
          command: args.command,
          cwd,
          exitCode: code ?? -1,
          timedOut,
          aborted,
          stdout: stdout.slice(0, MAX_OUTPUT_CHARS),
          stderr: stderr.slice(0, MAX_OUTPUT_CHARS),
        });
      });
    });
  },
};
