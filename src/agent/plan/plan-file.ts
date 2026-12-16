import { readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { assertPathWithinProject } from "../guardrails/path-guard.ts";
import { isEnoent } from "../util.ts";
import { validatePlanCheckboxOnlyUpdate } from "./checklist.ts";

export const LOCKED_PLAN_FILENAME = "PLAN.md";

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
    { allowRoot: false, action: "Write" },
  );

  const isPlan =
    dirname(canonicalTarget) === canonicalRoot &&
    basename(canonicalTarget) === LOCKED_PLAN_FILENAME;

  return { isPlan, canonicalPath: canonicalTarget };
}

/** Returns PLAN.md content, or null when it is missing or blank. */
export async function readExistingPlanContent(
  projectDir: string,
): Promise<string | null> {
  try {
    const content = await readFile(
      resolve(projectDir, LOCKED_PLAN_FILENAME),
      "utf8",
    );
    return content.trim() ? content : null;
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
}

export interface PlanWriteInspection {
  /** True when the write targets the project's root PLAN.md. */
  isPlan: boolean;
  /** Current PLAN.md content (null when missing/blank, or not a plan write). */
  existing: string | null;
}

/**
 * Classifies a `write_file` target once per call so guard rules, the loop and
 * the tool don't each re-resolve and re-read PLAN.md. Invalid paths are
 * reported as non-plan writes; the path guard rejects them separately.
 */
export async function inspectPlanWrite(
  projectDir: string,
  targetPath: unknown,
): Promise<PlanWriteInspection> {
  if (typeof targetPath !== "string" || !targetPath) {
    return { isPlan: false, existing: null };
  }
  try {
    const { isPlan } = await isLockedPlanTarget(projectDir, targetPath);
    if (!isPlan) return { isPlan: false, existing: null };
    return {
      isPlan: true,
      existing: await readExistingPlanContent(projectDir),
    };
  } catch {
    return { isPlan: false, existing: null };
  }
}

/**
 * Throws when a write to PLAN.md would change anything other than checkbox
 * state, unless `allowPlanMutation` is set (plan unlocked for drafting/edits).
 */
export async function assertPlanWriteAllowed(
  projectDir: string,
  targetPath: string,
  nextContent: string,
  options?: { append?: boolean; allowPlanMutation?: boolean },
): Promise<void> {
  if (options?.allowPlanMutation) return;

  const { isPlan, existing } = await inspectPlanWrite(
    resolve(projectDir),
    targetPath,
  );
  if (!isPlan || !existing) return;

  const validation = validatePlanCheckboxOnlyUpdate(
    existing,
    nextContent,
    options,
  );
  if (!validation.allowed) {
    throw new Error(validation.reason);
  }
}
