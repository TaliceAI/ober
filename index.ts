import { resolve } from "node:path";
import { startTui } from "./src/tui/app.ts";

const RESUME_FLAG = "--resume";

export function resolveProjectDir(
  argv: string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  const launchDir = env.INIT_CWD || env.npm_config_local_prefix || cwd;
  const { projectDirArg } = parseArgs(argv);
  return projectDirArg ? resolve(launchDir, projectDirArg) : resolve(launchDir);
}

/** `--resume` continues the latest session, `--resume <id>` a specific one. */
export function resolveResume(
  argv: string[] = process.argv,
): string | true | undefined {
  return parseArgs(argv).resume;
}

function parseArgs(argv: string[]): {
  projectDirArg?: string;
  resume?: string | true;
} {
  const args = argv.slice(2);
  const flag = args.indexOf(RESUME_FLAG);
  if (flag === -1) return { projectDirArg: args[0] };
  const id = args[flag + 1]?.startsWith("ses_") ? args[flag + 1] : undefined;
  args.splice(flag, id ? 2 : 1);
  return { projectDirArg: args[0], resume: id ?? true };
}

if (import.meta.main) {
  startTui({
    projectDir: resolveProjectDir(),
    resume: resolveResume(),
  }).catch((error) => {
    console.error(
      "Failed to start Talice OBER TUI:",
      error instanceof Error ? error.message : error,
    );
    process.exit(1);
  });
}
