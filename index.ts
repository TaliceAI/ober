import { resolve } from "node:path";
import { startTui } from "./src/tui/app.ts";

export function resolveProjectDir(
  argv: string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  const launchDir = env.INIT_CWD || env.npm_config_local_prefix || cwd;
  const projectDirArg = argv[2];
  return projectDirArg ? resolve(launchDir, projectDirArg) : resolve(launchDir);
}

if (import.meta.main) {
  const projectDir = resolveProjectDir();

  startTui({ projectDir }).catch((error) => {
    console.error("Failed to start Talice Gaffer TUI:", error);
    process.exit(1);
  });
}
