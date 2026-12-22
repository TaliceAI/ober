import { isWorkbenchToolName } from "../../tools.ts";
import type { AgentMessage, ToolCall } from "../../types.ts";
import { parseJsonObject, safeJsonStringify } from "../../util.ts";
import { isDecisionTool } from "../tags.ts";
import { truncateHeadTail } from "../truncate.ts";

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

export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function filePathsOf(files: unknown[], limit: number): unknown[] {
  return files
    .slice(0, limit)
    .map((item) =>
      item && typeof item === "object" && "path" in item
        ? (item as { path: unknown }).path
        : item,
    );
}

export function workbenchLoadedNames(loaded: unknown): string[] {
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

export function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

/** Shrinks a bulky old tool result to its key facts (path, status, counts...). */
function trimToolMessage(msg: AgentMessage, maxChars: number): AgentMessage {
  // User decisions are never compacted.
  if (isDecisionTool(msg.toolName)) {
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
    const value = parsed[key];
    if (value === undefined) continue;
    compact[key] =
      typeof value === "string" ? truncateHeadTail(value, maxChars) : value;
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

/** Truncates long string arguments (e.g. write_file content) in tool calls. */
export function truncateToolCallArgs(
  calls: ToolCall[],
  maxChars: number,
): ToolCall[] {
  return calls.map((call) => ({
    ...call,
    args: Object.fromEntries(
      Object.entries(call.args ?? {}).map(([key, value]) => [
        key,
        typeof value === "string" ? truncateHeadTail(value, maxChars) : value,
      ]),
    ),
  }));
}

/**
 * Level 1: shortens long tool-call arguments and reduces tool results to their
 * key fields. Call ids and user decisions are kept intact.
 */
export function trimMessages(
  messages: readonly AgentMessage[],
  maxChars: number,
): AgentMessage[] {
  return messages.map((msg) => {
    if (msg.role === "tool") return trimToolMessage(msg, maxChars);
    return msg.toolCalls?.length
      ? { ...msg, toolCalls: truncateToolCallArgs(msg.toolCalls, maxChars) }
      : msg;
  });
}
