import type { ToolResult } from "../types.ts";
import { errorMessage, safeJsonStringify } from "../util.ts";

/** Keeps the head and tail of `text`, joined by a marker, within `maxChars`. */
export function truncateHeadTail(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= 40) return text.slice(0, maxChars);

  const marker = " ...[compacted]... ";
  const available = Math.max(16, maxChars - marker.length);
  const head = Math.floor(available * 0.65);
  const tail = available - head;
  return `${text.slice(0, head)}${marker}${text.slice(-tail)}`;
}

/** Generic size-bounded JSON serialization for passing a tool result to the model. */
export function serializeToolResult(
  result: ToolResult,
  maxChars: number,
): string {
  const serialized = safeJsonStringify(result);
  if (serialized.length <= maxChars) {
    return serialized;
  }

  const previewBudget = Math.max(256, maxChars - 256);
  const headChars = Math.floor(previewBudget * 0.7);
  const tailChars = previewBudget - headChars;
  const omittedChars = serialized.length - headChars - tailChars;

  return safeJsonStringify({
    toolCallId: result.toolCallId,
    name: result.name,
    ok: result.ok,
    durationMs: result.durationMs,
    error: result.error,
    truncated: true,
    originalChars: serialized.length,
    outputPreview: `${serialized.slice(0, headChars)}\n... [truncated ${omittedChars} chars] ...\n${serialized.slice(-tailChars)}`,
  });
}

/**
 * The server ran out of RAM for this prompt (e.g. oMLX's memory guard). The
 * context window itself was not exceeded, though the message may mention it.
 */
export function isMemoryPressureError(err: unknown): boolean {
  return /memory\s*guard|prefill_memory_exceeded|memory\s*limit\s*exceeded|out\s*of\s*memory|insufficient\s*memory|requires\s*more\s*(system\s*)?memory/i.test(
    errorMessage(err),
  );
}

export function isContextOverflowError(err: unknown): boolean {
  if (isMemoryPressureError(err)) return false;
  return /context\s*(window|length|size|limit)|maximum\s*context|too\s*many\s*tokens|prompt\s*(is\s*)?too\s*long|exceeds?\s+.*(context|token)|num_ctx|n_ctx/i.test(
    errorMessage(err),
  );
}
