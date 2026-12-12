import { lstat, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const MAX_SYMLINK_HOPS = 40;

function isOutside(
  baseDir: string,
  targetPath: string,
  allowRoot: boolean,
): boolean {
  const rel = relative(baseDir, targetPath);
  if (rel === "") {
    return !allowRoot;
  }
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

async function resolveCanonicalPath(targetPath: string): Promise<string> {
  const pendingSegments: string[] = [];
  let current = resolve(targetPath);
  let symlinkHops = 0;

  while (true) {
    try {
      const canonical = await realpath(current);
      return pendingSegments.length > 0
        ? join(canonical, ...pendingSegments.reverse())
        : canonical;
    } catch {
      try {
        const stats = await lstat(current);
        if (stats.isSymbolicLink()) {
          symlinkHops += 1;
          if (symlinkHops > MAX_SYMLINK_HOPS) {
            throw new Error(
              `Too many symbolic links while resolving "${targetPath}"`,
            );
          }
          const linkTarget = await readlink(current);
          current = resolve(dirname(current), linkTarget);
          continue;
        }
      } catch (err) {
        if (
          err instanceof Error &&
          err.message.startsWith("Too many symbolic links")
        ) {
          throw err;
        }
      }

      const parent = dirname(current);
      if (parent === current) {
        return pendingSegments.length > 0
          ? join(current, ...pendingSegments.reverse())
          : current;
      }
      pendingSegments.push(current.slice(parent.length).replace(/^[/\\]+/, ""));
      current = parent;
    }
  }
}

export async function assertPathWithinProject(
  projectDir: string,
  targetPath: string,
  options?: { allowRoot?: boolean; action?: string },
): Promise<string> {
  const allowRoot = options?.allowRoot ?? false;
  const action = options?.action ?? "Write";

  const resolvedRoot = resolve(projectDir);
  const resolvedTarget = resolve(resolvedRoot, targetPath);

  if (isOutside(resolvedRoot, resolvedTarget, allowRoot)) {
    throw new Error(
      `${action} forbidden: "${targetPath}" resolves outside project directory "${resolvedRoot}"`,
    );
  }

  const canonicalRoot = await resolveCanonicalPath(resolvedRoot);
  const canonicalTarget = await resolveCanonicalPath(resolvedTarget);

  if (isOutside(canonicalRoot, canonicalTarget, allowRoot)) {
    throw new Error(
      `${action} forbidden: "${targetPath}" resolves outside project directory "${resolvedRoot}"`,
    );
  }

  return canonicalTarget;
}
