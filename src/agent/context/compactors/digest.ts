import { isWorkbenchToolName } from "../../tools.ts";
import type { AgentMessage, ToolCall } from "../../types.ts";
import { parseJsonObject, safeJsonStringify } from "../../util.ts";
import type { LedgerEntry } from "../ledger.ts";
import { truncateHeadTail } from "../truncate.ts";
import {
  filePathsOf,
  oneLine,
  stringList,
  workbenchLoadedNames,
} from "./trim.ts";

export const DIGEST_HEADER = "[Compacted conversation history]";

/** The argument that best identifies a call, such as its command or path. */
function describeCall(call: ToolCall | undefined): string {
  const args = call?.args ?? {};
  const value =
    args.command ??
    args.path ??
    args.outputPath ??
    args.output ??
    Object.values(args).find((arg) => typeof arg === "string");
  return typeof value === "string" && value
    ? ` ${truncateHeadTail(oneLine(value), 100)}`
    : "";
}

function digestToolResult(msg: AgentMessage, call?: ToolCall): string {
  const parsed = parseJsonObject(msg.content);
  const name =
    msg.toolName ?? (typeof parsed?.name === "string" ? parsed.name : "tool");
  if (!parsed) {
    return `- tool(${name}): ${truncateHeadTail(oneLine(msg.content), 160)}`;
  }

  if (parsed.ok === false) {
    const err =
      typeof parsed.error === "string"
        ? parsed.error
        : safeJsonStringify(parsed.error ?? "failed");
    return `- tool(${name}${describeCall(call)}): error — ${truncateHeadTail(oneLine(err), 180)}`;
  }

  const out =
    parsed.output && typeof parsed.output === "object"
      ? (parsed.output as Record<string, unknown>)
      : undefined;

  // User decisions are quoted in full.
  if (name === "ask_question" && out) {
    const answer = out.cancelled
      ? "(cancelled)"
      : `User answered: "${String(out.answer ?? "")}"`;
    return `- Q: "${String(out.question ?? "")}" -> ${answer}`;
  }
  if (name === "request_plan_approval" && out) {
    const status = String(out.status ?? out.approved);
    return out.feedback
      ? `- Plan approval (${status}): User feedback: "${String(out.feedback)}"`
      : `- Plan approval: ${status}`;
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
    return `- tool(${name}): ${wbDetails.join(", ") || "ok"}`;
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

  const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
  return `- tool(${name}${describeCall(call)}): ok${suffix}`;
}

/**
 * Level 2: one line per tool call and a short excerpt of assistant text. User
 * messages and decisions are quoted in full.
 */
export function digestEntry(entry: LedgerEntry): string[] {
  const calls = entry.messages[0]?.toolCalls ?? [];
  return entry.messages.flatMap((msg) => {
    if (msg.role === "tool") {
      const call = calls.find((c) => c.id === msg.toolCallId);
      return [digestToolResult(msg, call)];
    }
    if (entry.tags.has("note")) return [msg.content];
    if (msg.role === "user") return [`User: ${msg.content}`];
    const text = oneLine(msg.content);
    return text ? [`- assistant: ${truncateHeadTail(text, 200)}`] : [];
  });
}
