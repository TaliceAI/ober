import type { Tag } from "../../agent/context/index.ts";

export type ChatCommand = { type: "compact"; tags: Tag[] } | { type: "rewind" };

const PLAIN_TAGS = new Set(["assistant", "asset", "error", "plan", "read"]);

/**
 * Parses `/compact [tag...]` and `/rewind`. Anything else, including a prompt
 * that starts with a path, returns undefined and goes to the agent.
 */
export function parseChatCommand(input: string): ChatCommand | undefined {
  const [name, ...args] = input.trim().split(/\s+/);
  if (name === "/rewind" && args.length === 0) return { type: "rewind" };
  if (name !== "/compact") return undefined;
  return {
    type: "compact",
    // A bare word is a tool name: `/compact run_command`.
    tags: args.map((arg) =>
      PLAIN_TAGS.has(arg) || arg.includes(":")
        ? (arg as Tag)
        : (`tool:${arg}` as const),
    ),
  };
}
