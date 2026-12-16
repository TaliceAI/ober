/** Small shared helpers for the agent runtime. */

export function newMessageId(prefix = "msg"): string {
  return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
}

/** Deterministic JSON serialization (sorted object keys) for call signatures. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

export function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Not JSON
  }
  return null;
}

export function isEnoent(err: unknown): boolean {
  return (
    Boolean(err) &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const BARE_CONTINUATION_RE =
  /^(?:(?:please|ok|okay|yes|yep|yeah)\s+)?(?:continue|resume|go\s+on|keep\s+going|proceed|carry\s+on|go\s+ahead|finish(?:\s+it)?|next)[.!?]*$/i;

/** True for prompts like "continue" / "ok go on" that carry no new instructions. */
export function isBareContinuationPrompt(prompt: string): boolean {
  return BARE_CONTINUATION_RE.test(prompt.trim());
}
