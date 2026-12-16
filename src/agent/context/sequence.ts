import type { AgentMessage } from "../types.ts";

function hasToolCalls(msg: AgentMessage | undefined): boolean {
  return msg?.role === "assistant" && Boolean(msg.toolCalls?.length);
}

function stripToolCalls(msg: AgentMessage): AgentMessage {
  const { toolCalls: _dropped, ...rest } = msg;
  return rest;
}

/**
 * Partitions messages into atomic groups so an `assistant` message with
 * `toolCalls` is never split from its corresponding `tool` result messages.
 */
export function groupMessagesAtomic(
  messages: AgentMessage[],
): AgentMessage[][] {
  const groups: AgentMessage[][] = [];

  for (const msg of messages) {
    const prev = groups[groups.length - 1];
    // Tool results join the preceding tool-call group (defensively, any stray
    // tool message following one is attached too).
    if (msg.role === "tool" && prev && hasToolCalls(prev[0])) {
      prev.push(msg);
    } else {
      groups.push([msg]);
    }
  }

  return groups;
}

/**
 * Ensures OpenAI/Vercel/Ollama API validity: no orphaned `tool` messages and no
 * `assistant(toolCalls)` without matching `tool` responses.
 */
export function sanitizeMessageSequence(
  messages: AgentMessage[],
): AgentMessage[] {
  const result: AgentMessage[] = [];
  let i = 0;

  while (i < messages.length) {
    const msg = messages[i]!;

    if (msg.role === "tool") {
      // Orphaned tool message without a preceding assistant(toolCalls).
      i += 1;
      continue;
    }

    if (!hasToolCalls(msg)) {
      result.push(msg);
      i += 1;
      continue;
    }

    const followingTools: AgentMessage[] = [];
    let j = i + 1;
    while (j < messages.length && messages[j]!.role === "tool") {
      followingTools.push(messages[j]!);
      j += 1;
    }
    i = j;

    const callIds = new Set(msg.toolCalls!.map((c) => c.id));
    const matchedTools = followingTools.filter(
      (t) => !t.toolCallId || callIds.has(t.toolCallId),
    );
    const matchedIds = new Set(
      matchedTools.map((t) => t.toolCallId).filter(Boolean),
    );
    const validCalls =
      matchedTools.length === 0
        ? []
        : msg.toolCalls!.filter(
            (c) => matchedIds.size === 0 || matchedIds.has(c.id),
          );

    if (validCalls.length > 0) {
      result.push({ ...msg, toolCalls: validCalls }, ...matchedTools);
    } else if (msg.content.trim()) {
      result.push(stripToolCalls(msg));
    }
  }

  return result;
}
