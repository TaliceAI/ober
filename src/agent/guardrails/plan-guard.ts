import { readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { assertPathWithinProject } from "./path-guard.ts";

export const LOCKED_PLAN_FILENAME = "PLAN.md";

const TASK_CHECKBOX_RE = /^(\s*(?:[-*+]\s+)?)\[[ xX✓✔]?\](\s+.*)$/;
const HEADING_CHECKBOX_RE = /^(#{1,6}\s+)\[[ xX✓✔]?\](\s+.*)$/;

function normalizeLineForPlanLock(line: string): string {
  const trimmedRight = line.replace(/[ \t]+$/, "");
  const taskMatch = TASK_CHECKBOX_RE.exec(trimmedRight);
  if (taskMatch) {
    return `${taskMatch[1]}[ ]${taskMatch[2]}`;
  }
  const headingMatch = HEADING_CHECKBOX_RE.exec(trimmedRight);
  if (headingMatch) {
    return `${headingMatch[1]}[ ]${headingMatch[2]}`;
  }
  return trimmedRight;
}

function toNormalizedPlanLines(content: string): string[] {
  const lines = content
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map(normalizeLineForPlanLock);

  let start = 0;
  while (start < lines.length && lines[start] === "") {
    start += 1;
  }
  let end = lines.length;
  while (end > start && lines[end - 1] === "") {
    end -= 1;
  }
  return lines.slice(start, end);
}

export interface PlanLockValidationResult {
  allowed: boolean;
  reason?: string;
}

/**
 * Validates that an update to an existing non-empty PLAN.md ONLY toggles
 * task checkboxes ([ ] <-> [x]) without changing any other text or structure.
 */
export function validatePlanCheckboxOnlyUpdate(
  existingContent: string,
  nextContent: string,
  options?: { append?: boolean },
): PlanLockValidationResult {
  if (!existingContent.trim()) {
    return { allowed: true };
  }

  if (options?.append) {
    return {
      allowed: false,
      reason:
        "PLAN.md is locked once created — appending text is forbidden. Only task checkboxes ([ ] <-> [x]) may be updated.",
    };
  }

  const prevLines = toNormalizedPlanLines(existingContent);
  const nextLines = toNormalizedPlanLines(nextContent);

  const maxLen = Math.max(prevLines.length, nextLines.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (prevLines[i] !== nextLines[i]) {
      return {
        allowed: false,
        reason: `PLAN.md is locked once created — only task checkboxes ([ ] <-> [x]) may be updated. Do not modify, add, or remove plan text (first change at line ${i + 1}). Keep all non-checkbox text identical to the existing PLAN.md.`,
      };
    }
  }

  return { allowed: true };
}

export async function isLockedPlanTarget(
  projectDir: string,
  targetPath: string,
): Promise<{ isPlan: boolean; canonicalPath: string }> {
  const canonicalRoot = await assertPathWithinProject(projectDir, ".", {
    allowRoot: true,
    action: "Write",
  });
  const canonicalTarget = await assertPathWithinProject(
    projectDir,
    targetPath,
    {
      allowRoot: false,
      action: "Write",
    },
  );

  const isPlan =
    dirname(canonicalTarget) === canonicalRoot &&
    basename(canonicalTarget) === LOCKED_PLAN_FILENAME;

  return { isPlan, canonicalPath: canonicalTarget };
}

export async function assertPlanWriteAllowed(
  projectDir: string,
  targetPath: string,
  nextContent: string,
  options?: { append?: boolean },
): Promise<void> {
  const resolvedRoot = resolve(projectDir);
  const { isPlan, canonicalPath } = await isLockedPlanTarget(
    resolvedRoot,
    targetPath,
  );
  if (!isPlan) return;

  let existingContent = "";
  try {
    existingContent = await readFile(canonicalPath, "utf8");
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code?: string }).code === "ENOENT"
    ) {
      return;
    }
    throw err;
  }

  const validation = validatePlanCheckboxOnlyUpdate(
    existingContent,
    nextContent,
    options,
  );
  if (!validation.allowed) {
    throw new Error(validation.reason);
  }
}
