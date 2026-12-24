import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, stat } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { assertPathWithinProject } from "../../agent/guardrails/path-guard.ts";
import { AsyncStreamChannel } from "../stream.ts";
import type {
  PluginBackend,
  PluginExecutionContext,
  PluginHealthStatus,
  PluginInstallOptions,
  PluginInstallResult,
  PluginInstallStatus,
  PluginStreamEvent,
  PluginToolDefinition,
} from "../types.ts";
import { STRUDEL_PLUGIN_TOOLS } from "./tools.ts";

export const DEFAULT_STRUDEL_TIMEOUT_MS = 180_000;
const MAX_STRUDEL_TIMEOUT_MS = 600_000;
const HEALTH_CHECK_TIMEOUT_MS = 5_000;
const MAX_OUTPUT_CHARS = 32_000;

const ADAPTER_FILES = ["package.json", "browser.mjs", "render.mjs"] as const;

const CHROME_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
] as const;

export interface StrudelRenderOutput {
  exitCode: number;
  inputPath: string;
  outputPath: string;
  cycles: number;
  from: number;
  sampleRate: number;
  bytesWritten: number;
  stdout: string;
  stderr: string;
}

export interface StrudelPluginBackendOptions {
  nodeBinary?: string;
  npmBinary?: string;
  chromePath?: string;
  adapterSourceDir?: string;
  checkNodeFn?: (
    signal?: AbortSignal,
  ) => Promise<{ ok: boolean; version?: string; error?: string }>;
  checkHealthFn?: (signal?: AbortSignal) => Promise<PluginHealthStatus>;
  runNpmInstallFn?: (
    installDir: string,
    options?: PluginInstallOptions,
  ) => Promise<{ ok: boolean; error?: string }>;
}

export function clampStrudelTimeout(timeoutMs?: number): number {
  return Math.max(
    1_000,
    Math.min(timeoutMs ?? DEFAULT_STRUDEL_TIMEOUT_MS, MAX_STRUDEL_TIMEOUT_MS),
  );
}

export function resolveChromeExecutable(
  explicitPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (explicitPath) {
    return existsSync(explicitPath) ? explicitPath : undefined;
  }
  const fromEnv = env.CHROME_PATH?.trim();
  if (fromEnv && existsSync(fromEnv)) {
    return fromEnv;
  }
  return CHROME_CANDIDATES.find((candidate) => existsSync(candidate));
}

export function defaultAdapterSourceDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "adapter");
}

function probeBinary(
  binary: string,
  args: string[],
  signal?: AbortSignal,
): Promise<{ ok: boolean; version?: string; error?: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(binary, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const decoder = new StringDecoder("utf8");
    let stdout = "";
    let stderr = "";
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
      finish({ ok: false, error: `${binary} ${args.join(" ")} timed out` });
    }, HEALTH_CHECK_TIMEOUT_MS);

    const onAbort = () => {
      child.kill("SIGTERM");
      finish({ ok: false, error: "aborted" });
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < 512) stdout += decoder.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 512) stderr += decoder.write(chunk);
    });
    child.on("error", (err) => {
      finish({ ok: false, error: err.message });
    });
    child.on("close", (code) => {
      stdout += decoder.end();
      stderr += decoder.end();
      if (code !== 0) {
        finish({
          ok: false,
          error:
            stderr.trim() || `${binary} exited with code ${code ?? "unknown"}`,
        });
        return;
      }
      const firstLine = stdout.split(/\r?\n/, 1)[0]?.trim() ?? "";
      finish({ ok: true, version: firstLine || undefined });
    });
  });
}

function runNpmInstall(
  npmBinary: string,
  installDir: string,
  options?: PluginInstallOptions,
): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(npmBinary, ["install", "--no-audit", "--no-fund"], {
      cwd: installDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutDec = new StringDecoder("utf8");
    const stderrDec = new StringDecoder("utf8");
    let stderr = "";
    let settled = false;

    const finish = (res: { ok: boolean; error?: string }) => {
      if (settled) return;
      settled = true;
      options?.signal?.removeEventListener("abort", onAbort);
      resolvePromise(res);
    };

    const onAbort = () => {
      child.kill("SIGTERM");
      finish({ ok: false, error: "Installation aborted" });
    };
    options?.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      const text = stdoutDec.write(chunk).trim();
      if (text) options?.onProgress?.(text);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const text = stderrDec.write(chunk);
      if (stderr.length < 4_000) stderr += text;
      const line = text.trim();
      if (line) options?.onProgress?.(line);
    });
    child.on("error", (err) => {
      finish({ ok: false, error: err.message });
    });
    child.on("close", (code) => {
      stderr += stderrDec.end();
      if (code !== 0) {
        finish({
          ok: false,
          error: `npm install failed (exit ${code}): ${stderr.trim().slice(-1_000)}`,
        });
        return;
      }
      finish({ ok: true });
    });
  });
}

function defaultOutputPath(inputPath: string): string {
  const ext = extname(inputPath);
  return ext ? `${inputPath.slice(0, -ext.length)}.wav` : `${inputPath}.wav`;
}

function appendBounded(current: string, chunk: string): string {
  const next = current + chunk;
  return next.length > MAX_OUTPUT_CHARS ? next.slice(-MAX_OUTPUT_CHARS) : next;
}

export class StrudelPluginBackend implements PluginBackend {
  private readonly nodeBinary: string;
  private readonly npmBinary: string;
  private readonly chromePath?: string;
  private readonly adapterSourceDir: string;
  private readonly checkNodeFn?: StrudelPluginBackendOptions["checkNodeFn"];
  private readonly checkHealthFn?: StrudelPluginBackendOptions["checkHealthFn"];
  private readonly runNpmInstallFn?: StrudelPluginBackendOptions["runNpmInstallFn"];

  constructor(options?: StrudelPluginBackendOptions) {
    this.nodeBinary = options?.nodeBinary ?? "node";
    this.npmBinary = options?.npmBinary ?? "npm";
    this.chromePath = options?.chromePath;
    this.adapterSourceDir =
      options?.adapterSourceDir ?? defaultAdapterSourceDir();
    this.checkNodeFn = options?.checkNodeFn;
    this.checkHealthFn = options?.checkHealthFn;
    this.runNpmInstallFn = options?.runNpmInstallFn;
  }

  listTools(): readonly PluginToolDefinition[] {
    return STRUDEL_PLUGIN_TOOLS;
  }

  async checkInstalled(installDir: string): Promise<PluginInstallStatus> {
    const required = [
      ...ADAPTER_FILES,
      join("node_modules", "@strudel", "web"),
    ];
    const missing = required.filter(
      (rel) => !existsSync(join(installDir, rel)),
    );
    if (missing.length > 0) {
      return {
        installed: false,
        installDir,
        detail: `Not installed yet (${installDir}). Press i to install.`,
      };
    }
    return {
      installed: true,
      installDir,
      detail: `Installed in ${installDir}`,
    };
  }

  async install(
    installDir: string,
    options?: PluginInstallOptions,
  ): Promise<PluginInstallResult> {
    options?.onProgress?.("Checking for Node.js...");
    const nodeCheck = this.checkNodeFn
      ? await this.checkNodeFn(options?.signal)
      : await probeBinary(this.nodeBinary, ["--version"], options?.signal);

    if (!nodeCheck.ok) {
      return {
        ok: false,
        installDir,
        detail: `Node.js is required before installing Strudel (${nodeCheck.error ?? "node not found in PATH"}). Install Node.js (v20+) and try again.`,
      };
    }

    options?.onProgress?.(
      `Found Node.js${nodeCheck.version ? ` ${nodeCheck.version}` : ""}. Preparing ${installDir}...`,
    );
    await mkdir(installDir, { recursive: true });

    for (const file of ADAPTER_FILES) {
      await copyFile(join(this.adapterSourceDir, file), join(installDir, file));
    }

    options?.onProgress?.("Installing Strudel adapter dependencies...");
    const installRes = this.runNpmInstallFn
      ? await this.runNpmInstallFn(installDir, options)
      : await runNpmInstall(this.npmBinary, installDir, options);

    if (!installRes.ok) {
      return {
        ok: false,
        installDir,
        detail: installRes.error ?? "Failed to install Strudel dependencies.",
      };
    }

    return {
      ok: true,
      installDir,
      detail: `Installed Strudel adapter in ${installDir}`,
    };
  }

  async checkHealth(signal?: AbortSignal): Promise<PluginHealthStatus> {
    if (this.checkHealthFn) {
      return this.checkHealthFn(signal);
    }

    const nodeCheck = this.checkNodeFn
      ? await this.checkNodeFn(signal)
      : await probeBinary(this.nodeBinary, ["--version"], signal);
    if (!nodeCheck.ok) {
      return {
        available: false,
        detail: `Node.js not found (${nodeCheck.error ?? "missing"}). Node.js is required to install and run Strudel.`,
      };
    }

    const chrome = resolveChromeExecutable(this.chromePath);
    if (!chrome) {
      return {
        available: false,
        version: nodeCheck.version,
        detail:
          "Google Chrome / Chromium not found. Install Chrome or set CHROME_PATH to render Strudel audio.",
      };
    }

    return {
      available: true,
      version: nodeCheck.version,
      detail: `Node.js ${nodeCheck.version ?? "ready"} · Chrome found`,
    };
  }

  async *callTool(
    name: string,
    args: Record<string, unknown>,
    ctx: PluginExecutionContext,
  ): AsyncIterable<PluginStreamEvent> {
    if (name !== "strudel_render") {
      yield {
        type: "error",
        error: `Unknown Strudel plugin tool: "${name}"`,
      };
      return;
    }

    yield* this.executeRender(args, ctx);
  }

  private async *executeRender(
    input: Record<string, unknown>,
    ctx: PluginExecutionContext,
  ): AsyncIterable<PluginStreamEvent> {
    if (typeof input.inputPath !== "string" || !input.inputPath.trim()) {
      yield {
        type: "error",
        error:
          "Missing or invalid argument: inputPath must be a non-empty string",
      };
      return;
    }

    const installDir = ctx.installDir;
    if (!installDir) {
      yield {
        type: "error",
        error:
          "Strudel plugin install directory is not available. Install Strudel first.",
      };
      return;
    }

    const installStatus = await this.checkInstalled(installDir);
    if (!installStatus.installed) {
      yield {
        type: "error",
        error: `Strudel plugin is not installed in ${installDir}. Open Plugins (p) and install Strudel first.`,
      };
      return;
    }

    const cycles =
      typeof input.cycles === "number" && Number.isFinite(input.cycles)
        ? input.cycles
        : 8;
    const from =
      typeof input.from === "number" && Number.isFinite(input.from)
        ? input.from
        : 0;
    const sampleRate =
      typeof input.sampleRate === "number" && Number.isFinite(input.sampleRate)
        ? Math.round(input.sampleRate)
        : 48_000;

    if (!(cycles > 0)) {
      yield { type: "error", error: "cycles must be greater than 0" };
      return;
    }
    if (!(from >= 0)) {
      yield { type: "error", error: "from must be 0 or greater" };
      return;
    }
    if (!(sampleRate > 0)) {
      yield { type: "error", error: "sampleRate must be greater than 0" };
      return;
    }

    const projectDir = resolve(ctx.projectDir);
    const inputPath = await assertPathWithinProject(
      projectDir,
      input.inputPath.trim(),
      { action: "Read" },
    );
    if (!existsSync(inputPath)) {
      yield {
        type: "error",
        error: `Strudel input file not found: ${input.inputPath}`,
      };
      return;
    }

    const rawOutput =
      typeof input.outputPath === "string" && input.outputPath.trim()
        ? input.outputPath.trim()
        : defaultOutputPath(input.inputPath.trim());
    const outputPath = await assertPathWithinProject(projectDir, rawOutput, {
      action: "Write",
    });

    if (resolve(outputPath) === resolve(inputPath)) {
      yield {
        type: "error",
        error: "outputPath would overwrite inputPath",
      };
      return;
    }

    await mkdir(dirname(outputPath), { recursive: true });

    const renderScript = join(installDir, "render.mjs");
    const chrome = resolveChromeExecutable(this.chromePath);
    const nodeArgs = [
      renderScript,
      inputPath,
      outputPath,
      "--cycles",
      String(cycles),
      "--from",
      String(from),
      "--rate",
      String(sampleRate),
      ...(chrome ? ["--chrome", chrome] : []),
    ];

    const channel = new AsyncStreamChannel<PluginStreamEvent>();
    const timeoutMs = clampStrudelTimeout(
      typeof input.timeoutMs === "number" ? input.timeoutMs : undefined,
    );

    const child = spawn(this.nodeBinary, nodeArgs, {
      cwd: projectDir,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutDec = new StringDecoder("utf8");
    const stderrDec = new StringDecoder("utf8");
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);

    const onAbort = () => {
      aborted = true;
      child.kill("SIGTERM");
    };
    ctx.signal?.addEventListener("abort", onAbort, { once: true });

    const pushChunk = (stream: "stdout" | "stderr", chunk: string) => {
      if (!chunk) return;
      if (stream === "stdout") stdout = appendBounded(stdout, chunk);
      else stderr = appendBounded(stderr, chunk);
      channel.push({ type: "output", stream, chunk });
    };

    child.stdout.on("data", (chunk: Buffer) => {
      pushChunk("stdout", stdoutDec.write(chunk));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      pushChunk("stderr", stderrDec.write(chunk));
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onAbort);
      channel.push({
        type: "error",
        error: `Failed to spawn ${this.nodeBinary}: ${err.message}`,
      });
      channel.close();
    });

    child.on("close", async (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onAbort);
      pushChunk("stdout", stdoutDec.end());
      pushChunk("stderr", stderrDec.end());

      if (code !== 0) {
        const suffix = timedOut ? " (timed out)" : aborted ? " (aborted)" : "";
        channel.push({
          type: "error",
          error: `Strudel render exited with code ${code}${suffix}: ${stderr.trim().slice(-2_000)}`,
        });
        channel.close();
        return;
      }

      try {
        const info = await stat(outputPath);
        const result: StrudelRenderOutput = {
          exitCode: 0,
          inputPath,
          outputPath,
          cycles,
          from,
          sampleRate,
          bytesWritten: info.size,
          stdout,
          stderr,
        };
        channel.push({ type: "result", output: result });
      } catch (err) {
        channel.push({
          type: "error",
          error: `Strudel render finished but output file was not found at ${outputPath}: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      channel.close();
    });

    yield* channel;
  }
}
