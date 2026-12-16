import { isWorkbenchToolName } from "../tools.ts";
import type { AgentMessage, ToolCall } from "../types.ts";
import {
  isBareContinuationPrompt,
  newMessageId,
  parseJsonObject,
  safeJsonStringify,
} from "../util.ts";
import { truncateHeadTail } from "./truncate.ts";

export const SUMMARY_HEADER = "[Compacted conversation summary]";

const COMPACT_OLD_TOOL_MAX_CHARS = 360;
const COMPACT_OLD_ARG_MAX_CHARS = 240;
const MAX_REMEMBERED_USER_ITEMS = 8;
const MAX_RENDERED_USER_ITEMS = 6;

/** Tool results that carry user decisions and must never be compacted. */
const PRESERVED_INTERACTION_TOOLS = new Set([
  "ask_question",
  "request_plan_approval",
]);

/** Output keys worth keeping when an old tool result is compacted. */
const COMPACT_OUTPUT_KEYS = [
  "path",
  "outputPath",
  "directory",
  "mode",
  "bytes",
  "bytesWritten",
  "count",
  "exitCode",
  "kind",
  "model",
  "completedTasks",
  "totalTasks",
  "approved",
  "status",
] as const;

export function isSummaryMessage(msg: AgentMessage): boolean {
  return (
    msg.metadata?.compactedSummary === true ||
    msg.content.startsWith(SUMMARY_HEADER)
  );
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function filePathsOf(files: unknown[], limit: number): unknown[] {
  return files
    .slice(0, limit)
    .map((item) =>
      item && typeof item === "object" && "path" in item
        ? (item as { path: unknown }).path
        : item,
    );
}

function workbenchLoadedNames(loaded: unknown): string[] {
  if (!Array.isArray(loaded)) return [];
  const names: string[] = [];
  for (const item of loaded) {
    if (typeof item === "string") {
      names.push(item);
    } else if (
      item &&
      typeof item === "object" &&
      "name" in item &&
      typeof (item as { name: unknown }).name === "string"
    ) {
      names.push((item as { name: string }).name);
    }
  }
  return names;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

/** Shrinks a bulky old tool result to its key facts (path, status, counts...). */
export function compactOldToolMessage(
  msg: AgentMessage,
  maxChars = COMPACT_OLD_TOOL_MAX_CHARS,
): AgentMessage {
  if (msg.role !== "tool") return msg;
  if (msg.toolName && PRESERVED_INTERACTION_TOOLS.has(msg.toolName)) {
    return msg;
  }
  if (msg.content.length <= maxChars) return msg;

  const truncated = {
    ...msg,
    content: truncateHeadTail(msg.content, maxChars),
  };
  const parsed = parseJsonObject(msg.content);
  if (!parsed) return truncated;

  const previewChars = Math.max(80, maxChars - 140);
  const compact: Record<string, unknown> = {};
  for (const key of ["toolCallId", "name", "ok", "error"] as const) {
    if (parsed[key] !== undefined) compact[key] = parsed[key];
  }
  compact.compacted = true;

  const output = parsed.output;
  if (output && typeof output === "object" && !Array.isArray(output)) {
    const outObj = output as Record<string, unknown>;
    const summary: Record<string, unknown> = {};
    if (
      (msg.toolName && isWorkbenchToolName(msg.toolName)) ||
      (typeof parsed.name === "string" && isWorkbenchToolName(parsed.name))
    ) {
      const loaded = workbenchLoadedNames(outObj.loaded);
      const alreadyLoaded = stringList(outObj.alreadyLoaded);
      const disposed = stringList(outObj.disposed);
      const notFound = stringList(outObj.notFound);
      const activeTools = stringList(outObj.activeTools);
      if (loaded.length > 0) summary.loaded = loaded;
      if (alreadyLoaded.length > 0) summary.alreadyLoaded = alreadyLoaded;
      if (disposed.length > 0) summary.disposed = disposed;
      if (notFound.length > 0) summary.notFound = notFound;
      summary.activeTools = activeTools;
    } else {
      for (const key of COMPACT_OUTPUT_KEYS) {
        if (outObj[key] !== undefined) summary[key] = outObj[key];
      }
      if (Array.isArray(outObj.files)) {
        summary.files = filePathsOf(outObj.files, 6);
      }
    }
    if (Object.keys(summary).length > 0) {
      compact.summary = summary;
    } else {
      compact.outputPreview = truncateHeadTail(
        safeJsonStringify(output),
        previewChars,
      );
    }
  } else if (typeof parsed.outputPreview === "string") {
    compact.outputPreview = truncateHeadTail(
      parsed.outputPreview,
      previewChars,
    );
  } else if (output !== undefined) {
    compact.outputPreview = truncateHeadTail(
      safeJsonStringify(output),
      previewChars,
    );
  }

  const serialized = safeJsonStringify(compact);
  return serialized.length >= msg.content.length
    ? truncated
    : { ...msg, content: serialized };
}

/** Truncates long string arguments (e.g. write_file content) inside tool calls. */
export function truncateToolCallArgs(
  calls: ToolCall[],
  maxChars: number,
): { calls: ToolCall[]; changed: boolean } {
  let changed = false;
  const next = calls.map((call) => {
    let callChanged = false;
    const args: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(call.args ?? {})) {
      if (typeof value === "string" && value.length > maxChars) {
        args[key] = truncateHeadTail(value, maxChars);
        callChanged = true;
      } else {
        args[key] = value;
      }
    }
    if (!callChanged) return call;
    changed = true;
    return { ...call, args };
  });
  return { calls: changed ? next : calls, changed };
}

/**
 * Old assistant tool calls keep their full arguments in history (e.g. the
 * whole content of every `write_file`). Once a call is old, the arguments are
 * no longer needed verbatim: the tool result records what happened.
 */
export function compactOldToolCallArgs(
  msg: AgentMessage,
  maxChars = COMPACT_OLD_ARG_MAX_CHARS,
): AgentMessage {
  if (msg.role !== "assistant" || !msg.toolCalls?.length) return msg;
  const { calls, changed } = truncateToolCallArgs(msg.toolCalls, maxChars);
  return changed ? { ...msg, toolCalls: calls } : msg;
}

function summarizeDroppedToolMessage(msg: AgentMessage): {
  line?: string;
  userAnswer?: string;
} {
  const parsed = parseJsonObject(msg.content);
  const name =
    msg.toolName ?? (typeof parsed?.name === "string" ? parsed.name : "tool");
  if (!parsed) {
    return {
      line: `- tool(${name}): ${truncateHeadTail(oneLine(msg.content), 160)}`,
    };
  }

  if (parsed.ok === false) {
    const err =
      typeof parsed.error === "string"
        ? parsed.error
        : safeJsonStringify(parsed.error ?? "failed");
    return {
      line: `- tool(${name}): error — ${truncateHeadTail(oneLine(err), 180)}`,
    };
  }

  const out =
    parsed.output && typeof parsed.output === "object"
      ? (parsed.output as Record<string, unknown>)
      : parsed.summary && typeof parsed.summary === "object"
        ? (parsed.summary as Record<string, unknown>)
        : undefined;

  if (name === "ask_question" && out) {
    const q = typeof out.question === "string" ? out.question : "";
    const a = typeof out.answer === "string" ? out.answer : "";
    const entry = out.cancelled
      ? `Q: "${truncateHeadTail(q, 100)}" -> (cancelled)`
      : `Q: "${truncateHeadTail(q, 100)}" -> User answered: "${truncateHeadTail(a, 240)}"`;
    return { line: `- ${entry}`, userAnswer: entry };
  }

  if (name === "request_plan_approval" && out) {
    const status =
      typeof out.status === "string" ? out.status : String(out.approved);
    const feedback = typeof out.feedback === "string" ? out.feedback : "";
    const entry = feedback
      ? `Plan approval (${status}): User feedback: "${truncateHeadTail(feedback, 240)}"`
      : `Plan approval: ${status}`;
    return { line: `- ${entry}`, userAnswer: entry };
  }

  if (isWorkbenchToolName(name) && out) {
    const wbDetails: string[] = [];
    const loaded = workbenchLoadedNames(out.loaded);
    const disposed = stringList(out.disposed);
    const active = stringList(out.activeTools);
    if (loaded.length > 0) wbDetails.push(`loaded=[${loaded.join(", ")}]`);
    if (disposed.length > 0) {
      wbDetails.push(`disposed=[${disposed.join(", ")}]`);
    }
    if (wbDetails.length === 0 && active.length > 0) {
      wbDetails.push(`active=[${active.join(", ")}]`);
    }
    return {
      line:
        wbDetails.length > 0
          ? `- tool(${name}): ${wbDetails.join(", ")}`
          : `- tool(${name}): ok`,
    };
  }

  const details: string[] = [];
  if (out) {
    if (typeof out.path === "string") details.push(`path=${out.path}`);
    if (typeof out.directory === "string") details.push(`dir=${out.directory}`);
    if (typeof out.count === "number") details.push(`count=${out.count}`);
    if (typeof out.model === "string") details.push(`model=${out.model}`);
    if (Array.isArray(out.files)) {
      details.push(
        `files=[${filePathsOf(out.files, 4).map(String).join(", ")}]`,
      );
    }
    if (
      typeof out.completedTasks === "number" &&
      typeof out.totalTasks === "number"
    ) {
      details.push(`tasks=${out.completedTasks}/${out.totalTasks}`);
    }
    if (typeof out.exitCode === "number") {
      details.push(`exitCode=${out.exitCode}`);
    }
  }

  return {
    line:
      details.length > 0
        ? `- tool(${name}): ok (${details.join(", ")})`
        : `- tool(${name}): ok`,
  };
}

function rememberedStrings(
  summary: AgentMessage | undefined,
  key: string,
): string[] {
  const value = summary?.metadata?.[key];
  return Array.isArray(value)
    ? value
        .filter((d): d is string => typeof d === "string")
        .slice(-MAX_REMEMBERED_USER_ITEMS)
    : [];
}

/**
 * Folds `dropped` messages (plus any earlier summary) into one summary message
 * that always keeps the original request, user follow-ups, and user decisions.
 */
export function buildSummaryMessage(
  dropped: AgentMessage[],
  existingSummary: AgentMessage | undefined,
  maxChars: number,
): AgentMessage {
  const originalGoal =
    (typeof existingSummary?.metadata?.originalUserGoal === "string"
      ? existingSummary.metadata.originalUserGoal
      : undefined) ??
    dropped.find((m) => m.role === "user" && !isSummaryMessage(m))?.content;

  const userDirectives = rememberedStrings(existingSummary, "userDirectives");
  const userAnswers = rememberedStrings(existingSummary, "userAnswers");
  const normGoal = originalGoal ? oneLine(originalGoal) : undefined;
  const detailLines: string[] = [];

  for (const msg of dropped) {
    if (isSummaryMessage(msg)) continue;

    if (msg.role === "tool") {
      const { line, userAnswer } = summarizeDroppedToolMessage(msg);
      if (userAnswer && !userAnswers.includes(userAnswer)) {
        userAnswers.push(userAnswer);
      } else if (line) {
        detailLines.push(line);
      }
      continue;
    }

    const text = oneLine(msg.content);
    if (msg.role === "user") {
      if (!text || text === normGoal || isBareContinuationPrompt(text)) {
        continue;
      }
      const clipped = truncateHeadTail(text, 300);
      if (!userDirectives.includes(clipped)) userDirectives.push(clipped);
      continue;
    }

    if (text) {
      detailLines.push(`- assistant: ${truncateHeadTail(text, 200)}`);
    } else if (msg.toolCalls?.length) {
      const names = msg.toolCalls.map((c) => c.name).join(", ");
      detailLines.push(`- assistant called: ${names}`);
    }
  }

  const lines: string[] = [SUMMARY_HEADER];
  if (normGoal) {
    lines.push(`Original request: ${truncateHeadTail(normGoal, 400)}`);
  }
  for (const directive of userDirectives.slice(-MAX_RENDERED_USER_ITEMS)) {
    lines.push(`User follow-up/edit request: ${directive}`);
  }
  for (const ans of userAnswers.slice(-MAX_RENDERED_USER_ITEMS)) {
    lines.push(`User decision: ${ans}`);
  }

  if (existingSummary) {
    const priorBody = existingSummary.content
      .replace(SUMMARY_HEADER, "")
      .replace(/^Original request:.*$/gm, "")
      .replace(/^User follow-up\/edit request:.*$/gm, "")
      .replace(/^User decision:.*$/gm, "")
      .trim();
    if (priorBody) {
      lines.push(
        truncateHeadTail(priorBody, Math.max(160, Math.floor(maxChars * 0.35))),
      );
    }
  }

  lines.push(...detailLines);

  return {
    id: existingSummary?.id ?? newMessageId("msg_cmp"),
    role: "user",
    content: truncateHeadTail(lines.join("\n"), maxChars),
    createdAt: existingSummary?.createdAt ?? Date.now(),
    metadata: {
      compactedSummary: true,
      ...(originalGoal ? { originalUserGoal: originalGoal } : {}),
      ...(userDirectives.length > 0
        ? { userDirectives: userDirectives.slice(-MAX_REMEMBERED_USER_ITEMS) }
        : {}),
      ...(userAnswers.length > 0
        ? { userAnswers: userAnswers.slice(-MAX_REMEMBERED_USER_ITEMS) }
        : {}),
    },
  };
}
