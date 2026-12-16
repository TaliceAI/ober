import { spawn } from "node:child_process";
import { dirname } from "node:path";

/**
 * Opens project files with the OS default handler. Directories open in the
 * system file explorer; files open in their default viewer, and when no viewer
 * is available the file is revealed (selected) in the file explorer instead.
 */

export type SystemOpenAction = "opened" | "revealed" | "failed";

export interface SystemOpenResult {
  action: SystemOpenAction;
  detail?: string;
}

/** Runs a command and resolves to its exit code (0 = success). */
export type CommandRunner = (cmd: string, args: string[]) => Promise<number>;

interface Command {
  cmd: string;
  args: string[];
  /** Exit code is meaningless (e.g. explorer.exe returns 1 on success). */
  ignoreExitCode?: boolean;
}

/** Launchers return quickly; a slow one has most likely started the app. */
const LAUNCH_TIMEOUT_MS = 5_000;

export const defaultCommandRunner: CommandRunner = (cmd, args) =>
  new Promise((resolve) => {
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(code);
    };
    const timer = setTimeout(() => finish(0), LAUNCH_TIMEOUT_MS);
    try {
      const child = spawn(cmd, args, { stdio: "ignore", detached: true });
      child.once("error", () => finish(127));
      child.once("exit", (code) => finish(code ?? 1));
      child.unref();
    } catch {
      finish(127);
    }
  });

export function openCommands(
  absPath: string,
  isDirectory: boolean,
  platform: NodeJS.Platform = process.platform,
): { open: Command; reveal?: Command } {
  if (platform === "darwin") {
    return {
      open: { cmd: "open", args: [absPath] },
      ...(isDirectory
        ? {}
        : { reveal: { cmd: "open", args: ["-R", absPath] } }),
    };
  }
  if (platform === "win32") {
    if (isDirectory) {
      return {
        open: { cmd: "explorer.exe", args: [absPath], ignoreExitCode: true },
      };
    }
    // rundll32 avoids cmd.exe, so `&` etc. in file names are never parsed by a
    // shell. Windows shows its own "Open with" dialog when no viewer exists.
    return {
      open: {
        cmd: "rundll32.exe",
        args: ["url.dll,FileProtocolHandler", absPath],
      },
      reveal: {
        cmd: "explorer.exe",
        args: [`/select,${absPath}`],
        ignoreExitCode: true,
      },
    };
  }
  // Linux / BSD: xdg-open cannot select a file, so reveal opens its folder.
  return {
    open: { cmd: "xdg-open", args: [absPath] },
    ...(isDirectory
      ? {}
      : { reveal: { cmd: "xdg-open", args: [dirname(absPath)] } }),
  };
}

async function runCommand(
  command: Command,
  run: CommandRunner,
): Promise<boolean> {
  const code = await run(command.cmd, command.args);
  return command.ignoreExitCode ? code !== 127 : code === 0;
}

export async function openWithSystem(
  absPath: string,
  isDirectory: boolean,
  options?: { platform?: NodeJS.Platform; run?: CommandRunner },
): Promise<SystemOpenResult> {
  const run = options?.run ?? defaultCommandRunner;
  const { open, reveal } = openCommands(
    absPath,
    isDirectory,
    options?.platform,
  );

  if (await runCommand(open, run)) {
    return { action: "opened" };
  }
  if (reveal && (await runCommand(reveal, run))) {
    return { action: "revealed", detail: "no default viewer" };
  }
  return {
    action: "failed",
    detail: `could not open with ${open.cmd}`,
  };
}
