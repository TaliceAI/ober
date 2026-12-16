import type { AgentMessage } from "../types.ts";
import { safeJsonStringify } from "../util.ts";

export interface ToolDescriptorLike {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
}

const PER_MESSAGE_OVERHEAD_TOKENS = 8;
const BASE_REQUEST_OVERHEAD_TOKENS = 32;

/**
 * Messages are treated as immutable (compaction always creates copies), so a
 * per-object cache is safe and avoids re-stringifying tool calls repeatedly.
 */
const messageTokenCache = new WeakMap<AgentMessage, number>();

/** Simple, conservative token estimator for mixed prose and structured text. */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3);
}

export function estimateMessageTokens(message: AgentMessage): number {
  const cached = messageTokenCache.get(message);
  if (cached !== undefined) return cached;

  let tokens =
    PER_MESSAGE_OVERHEAD_TOKENS +
    estimateTextTokens(message.role) +
    estimateTextTokens(message.content);
  if (message.toolName) {
    tokens += estimateTextTokens(message.toolName) + 4;
  }
  if (message.toolCalls?.length) {
    tokens += estimateTextTokens(safeJsonStringify(message.toolCalls));
  }

  messageTokenCache.set(message, tokens);
  return tokens;
}

export function estimateMessagesTokens(messages: AgentMessage[]): number {
  let total = 0;
  for (const message of messages) total += estimateMessageTokens(message);
  return total;
}

export function estimateToolsTokens(tools: ToolDescriptorLike[]): number {
  if (tools.length === 0) return 0;
  return estimateTextTokens(safeJsonStringify(tools)) + tools.length * 12;
}

/** Fixed per-request cost: base overhead + system prompt + tool schemas. */
export function estimateOverheadTokensRaw(
  systemPrompt: string,
  tools: ToolDescriptorLike[],
): number {
  return (
    BASE_REQUEST_OVERHEAD_TOKENS +
    estimateTextTokens(systemPrompt) +
    estimateToolsTokens(tools)
  );
}

export function estimateRequestTokensRaw(input: {
  systemPrompt: string;
  tools: ToolDescriptorLike[];
  messages: AgentMessage[];
}): number {
  return (
    estimateOverheadTokensRaw(input.systemPrompt, input.tools) +
    estimateMessagesTokens(input.messages)
  );
}
