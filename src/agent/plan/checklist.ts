/**
 * Pure PLAN.md checklist logic: parsing task checkboxes, toggling them, and
 * validating that an edit only toggles checkboxes. No file I/O here.
 */

const TASK_CHECKBOX_RE =
  /^(\s*(?:(?:[-*+]|\d+[.)])\s+)?)\[([ xX✓✔]?)\](\s+.*)$/;
const HEADING_CHECKBOX_RE = /^(#{1,6}\s+)\[([ xX✓✔]?)\](\s+.*)$/;

interface CheckboxLine {
  prefix: string;
  marker: string;
  rest: string;
}

function matchCheckboxLine(line: string): CheckboxLine | null {
  const match = TASK_CHECKBOX_RE.exec(line) ?? HEADING_CHECKBOX_RE.exec(line);
  if (!match) return null;
  return { prefix: match[1]!, marker: match[2] ?? "", rest: match[3]! };
}

function withMarker(line: CheckboxLine, mark: string): string {
  return `${line.prefix}[${mark}]${line.rest}`;
}

function splitLines(content: string): string[] {
  return content.replace(/\r\n/g, "\n").split("\n");
}

export interface PlanCheckboxEntry {
  /** 1-based task index in PLAN.md order. */
  index: number;
  /** 0-based line index in the raw file. */
  lineIndex: number;
  checked: boolean;
  text: string;
}

export interface PlanTaskUpdate {
  /** 1-based task index in PLAN.md. */
  taskIndex?: number;
  /** Case-insensitive substring matching a task's text. */
  match?: string;
  completed: boolean;
}

export function parsePlanCheckboxes(content: string): PlanCheckboxEntry[] {
  const entries: PlanCheckboxEntry[] = [];
  splitLines(content).forEach((line, lineIndex) => {
    const checkbox = matchCheckboxLine(line);
    if (!checkbox) return;
    entries.push({
      index: entries.length + 1,
      lineIndex,
      checked: checkbox.marker !== "" && checkbox.marker !== " ",
      text: checkbox.rest.trim(),
    });
  });
  return entries;
}

/**
 * Unticks tasks that `next` marks as done but `existing` does not. Writing a
 * plan completes no work, so ticks must come from `update_plan_tasks`.
 */
export function dropNewTicks(
  existing: string | null,
  next: string,
): { content: string; dropped: number } {
  const done = new Set(
    parsePlanCheckboxes(existing ?? "")
      .filter((task) => task.checked)
      .map((task) => task.text),
  );
  const lines = next.split("\n");
  let dropped = 0;
  for (const { checked, text, lineIndex } of parsePlanCheckboxes(next)) {
    if (!checked || done.has(text)) continue;
    const line = lines[lineIndex]!;
    const checkbox = matchCheckboxLine(line.replace(/\r$/, ""))!;
    lines[lineIndex] =
      withMarker(checkbox, " ") + (line.endsWith("\r") ? "\r" : "");
    dropped += 1;
  }
  return { content: lines.join("\n"), dropped };
}

const MAX_LISTED_TASKS = 20;
const MAX_DETAIL_CHARS = 1_200;

/**
 * Lists the tasks with the next open one marked, followed by the plan's other
 * text, so results can be checked against it. Undefined without tasks.
 */
export function formatPlanProgress(content: string): string | undefined {
  const all = parsePlanCheckboxes(content);
  if (all.length === 0) return undefined;
  const open = all.filter((task) => !task.checked);
  const listed =
    all.length <= MAX_LISTED_TASKS ? all : open.slice(0, MAX_LISTED_TASKS);
  const taskLines = new Set(all.map((task) => task.lineIndex));
  const details = splitLines(content)
    .filter(
      (line, i) =>
        !taskLines.has(i) && line.trim() && !/^\s*-{3,}\s*$/.test(line),
    )
    .join("\n");
  const shownDetails =
    details.length > MAX_DETAIL_CHARS
      ? `${details.slice(0, MAX_DETAIL_CHARS)}… (read PLAN.md for the rest)`
      : details;
  return [
    `[Plan progress, added automatically: ${all.length - open.length} of ${all.length} tasks done]`,
    ...listed.map(
      ({ index, checked, text }) =>
        `${index}. [${checked ? "x" : " "}] ${text.slice(0, 200)}${index === open[0]?.index ? "  <- next" : ""}`,
    ),
    ...(shownDetails ? [`Plan details:\n${shownDetails}`] : []),
    open.length > 0
      ? "Work on the next open task. Tick it with update_plan_tasks only after a tool result shows that it is done and matches the plan details. If a ticked task turns out to be wrong, untick it."
      : "All tasks are ticked. Before finishing, make sure the final file matches the plan. If it does not, untick the task and fix it.",
  ].join("\n");
}

export interface ApplyPlanTaskUpdatesResult {
  content: string;
  updated: Array<{ index: number; text: string; completed: boolean }>;
  totalTasks: number;
  completedTasks: number;
  remainingTasks: Array<{ index: number; text: string }>;
}

function formatTaskList(entries: PlanCheckboxEntry[]): string {
  return entries.map((e) => `${e.index}. ${e.text}`).join(" | ");
}

function resolveUpdateTarget(
  entries: PlanCheckboxEntry[],
  update: PlanTaskUpdate,
): PlanCheckboxEntry {
  if (
    typeof update.taskIndex === "number" &&
    Number.isInteger(update.taskIndex)
  ) {
    const target = entries.find((e) => e.index === update.taskIndex);
    if (!target) {
      throw new Error(
        `Task index ${update.taskIndex} is out of range (PLAN.md has ${entries.length} task(s)).`,
      );
    }
    return target;
  }

  if (typeof update.match === "string" && update.match.trim()) {
    const query = update.match.trim();
    const needle = query.toLowerCase();
    const matches = entries.filter((e) =>
      e.text.toLowerCase().includes(needle),
    );
    if (matches.length === 0) {
      throw new Error(
        `No task in PLAN.md matched "${query}". Available tasks: ${formatTaskList(entries)}`,
      );
    }
    if (matches.length > 1) {
      throw new Error(
        `Multiple tasks in PLAN.md matched "${query}": ${formatTaskList(matches)}. Use taskIndex or a more specific match.`,
      );
    }
    return matches[0]!;
  }

  throw new Error(
    "Each task update must provide either taskIndex (1-based) or a non-empty match string.",
  );
}

/**
 * Surgically toggles task checkboxes (`[ ]` <-> `[x]`) in PLAN.md without
 * altering any other text, punctuation, or formatting.
 */
export function applyPlanTaskUpdates(
  content: string,
  updates: PlanTaskUpdate[],
): ApplyPlanTaskUpdatesResult {
  if (!Array.isArray(updates) || updates.length === 0) {
    throw new Error("updates must be a non-empty array of task updates");
  }

  const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
  const rawLines = splitLines(content);
  const entries = parsePlanCheckboxes(content);

  if (entries.length === 0) {
    throw new Error("PLAN.md does not contain any checklist tasks (- [ ] ...)");
  }

  const updated: ApplyPlanTaskUpdatesResult["updated"] = [];

  for (const update of updates) {
    const target = resolveUpdateTarget(entries, update);
    const checkbox = matchCheckboxLine(rawLines[target.lineIndex]!);
    if (checkbox) {
      rawLines[target.lineIndex] = withMarker(
        checkbox,
        update.completed ? "x" : " ",
      );
    }
    target.checked = Boolean(update.completed);
    updated.push({
      index: target.index,
      text: target.text,
      completed: target.checked,
    });
  }

  return {
    content: rawLines.join(lineEnding),
    updated,
    totalTasks: entries.length,
    completedTasks: entries.filter((e) => e.checked).length,
    remainingTasks: entries
      .filter((e) => !e.checked)
      .map((e) => ({ index: e.index, text: e.text })),
  };
}

export interface PlanLockValidationResult {
  allowed: boolean;
  reason?: string;
}

/** Normalizes a line so that only checkbox state differences are ignored. */
function normalizeLineForPlanLock(line: string): string {
  const trimmedRight = line.replace(/[ \t]+$/, "");
  const checkbox = matchCheckboxLine(trimmedRight);
  return checkbox ? withMarker(checkbox, " ") : trimmedRight;
}

function toNormalizedPlanLines(content: string): string[] {
  return splitLines(content)
    .map(normalizeLineForPlanLock)
    .filter((line) => line !== "");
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
        "PLAN.md is locked once created — appending text is forbidden. Only task checkboxes ([ ] <-> [x]) may be updated (prefer the update_plan_tasks tool).",
    };
  }

  const prevLines = toNormalizedPlanLines(existingContent);
  const nextLines = toNormalizedPlanLines(nextContent);

  const maxLen = Math.max(prevLines.length, nextLines.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (prevLines[i] !== nextLines[i]) {
      return {
        allowed: false,
        reason: `PLAN.md is locked once created — only task checkboxes ([ ] <-> [x]) may be updated (prefer the update_plan_tasks tool). Do not modify, add, or remove plan text (first change at line ${i + 1}). Keep all non-checkbox text identical to the existing PLAN.md unless the user requests edits.`,
      };
    }
  }

  return { allowed: true };
}
