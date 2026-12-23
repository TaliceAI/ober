import { relative, resolve } from "node:path";
import { isWorkbenchToolName, type ToolSideEffects } from "../tools.ts";
import type { AgentMessage, ToolCall } from "../types.ts";
import { parseJsonObject } from "../util.ts";

export type Tag =
  | "user"
  | "assistant"
  /** Carries an answer or approval from the user. */
  | "decision"
  | "plan"
  | "asset"
  /** State from the harness; a newer reminder replaces it. */
  | "reminder"
  | "error"
  /** Workbench bookkeeping, already reflected in the system prompt. */
  | "noise"
  /** Every tool call in the entry was read-only. */
  | "read"
  /** Harness notes to the agent. */
  | "note"
  | `tool:${string}`
  | `path:${string}`;

/** An empty query matches everything. */
export interface TagQuery {
  all?: Tag[];
  any?: Tag[];
  none?: Tag[];
}

const DECISION_TOOLS = new Set(["ask_question", "request_plan_approval"]);
const PLAN_TOOLS = new Set(["request_plan_approval", "update_plan_tasks"]);
const MEDIA_FILE_RE =
  /\.(mp4|mov|webm|mkv|gif|png|jpe?g|webp|svg|mp3|wav|m4a|aac|flac|ogg)$/i;

/** Entries that are never omitted or replaced by a summary. */
export function isPinned(tags: ReadonlySet<Tag>): boolean {
  return tags.has("user") || tags.has("decision") || tags.has("note");
}

export function isDecisionTool(name: string | undefined): boolean {
  return name !== undefined && DECISION_TOOLS.has(name);
}

export function matchesTags(
  tags: ReadonlySet<Tag>,
  { all, any, none }: TagQuery,
): boolean {
  return (
    (all ?? []).every((tag) => tags.has(tag)) &&
    (!any || any.some((tag) => tags.has(tag))) &&
    !(none ?? []).some((tag) => tags.has(tag))
  );
}

/** Tags that follow from the messages alone. */
export function tagMessages(messages: readonly AgentMessage[]): Set<Tag> {
  const tags = new Set<Tag>();
  const first = messages[0];
  if (first?.metadata?.note === true) return tags.add("note");
  if (first?.role === "user") tags.add("user");
  if (first?.role === "assistant") tags.add("assistant");

  const calls = first?.toolCalls ?? [];
  for (const { name } of calls) {
    tags.add(`tool:${name}`);
    if (isDecisionTool(name)) tags.add("decision");
    if (PLAN_TOOLS.has(name)) tags.add("plan");
  }
  if (calls.length > 0 && calls.every((c) => isWorkbenchToolName(c.name))) {
    tags.add("noise");
  }
  if (
    messages.some(
      (m) => m.role === "tool" && parseJsonObject(m.content)?.ok === false,
    )
  ) {
    tags.add("error");
  }
  return tags;
}

/** Tags that need tool metadata: what was only read, and which paths changed. */
export function tagToolCalls(
  calls: ToolCall[],
  options: {
    projectDir: string;
    sideEffectsOf: (name: string) => ToolSideEffects;
  },
): Set<Tag> {
  const tags = new Set<Tag>();
  if (calls.every((c) => options.sideEffectsOf(c.name) === "none")) {
    tags.add("read");
  }
  for (const call of calls) {
    for (const key of ["path", "outputPath", "output"]) {
      const value = call.args?.[key];
      if (typeof value !== "string" || !value) continue;
      const path =
        relative(options.projectDir, resolve(options.projectDir, value)) || ".";
      tags.add(`path:${path}`);
      if (path === "PLAN.md") tags.add("plan");
      if (
        MEDIA_FILE_RE.test(path) &&
        options.sideEffectsOf(call.name) === "mutating"
      ) {
        tags.add("asset");
      }
    }
  }
  return tags;
}
