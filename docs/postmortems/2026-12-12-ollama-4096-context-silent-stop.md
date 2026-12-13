# Postmortem: Silent Early Agent Stops Caused by Default 4096 Ollama Context Window

- **Date:** 2026-12-12
- **Area:** Model Provider (`OllamaProvider`), Agent Loop (`AgentLoop`), Memory / Tool Result Sizing
- **Affected Sessions:** `workspaces/primes/ses_88c7fc99.log`, `ses_29cf7d3b.log`, `ses_12d4408a.log`, `ses_5be4e64c.log`

## Summary

Multiple end-to-end runs in `workspaces/primes` stopped prematurely after 5–9 steps with the TUI returning cleanly to `READY` and displaying the previous step's intermediate text—even after adding `PLAN.md` task tracking to the system prompt. No error was logged or surfaced to the user.

Forensic analysis of the session logs alongside `~/.ollama/logs/server.log` showed that **every single run hit Ollama's default 4,096-token context ceiling** (`n_tokens = 4095, truncated = 1`) while `ornith-1.5:9b` was still generating thinking tokens or partial tool calls. Because `OllamaProvider` ignored truncation/stream errors and `AgentLoop` treated any response without tool calls as `turn:complete`, the failure was completely silent.

## Evidence

Although `ollama show ornith-1.5:9b` reports a native context length of `262144` tokens, `ollama ps` and `~/.ollama/logs/server.log` confirmed Ollama launched `llama-server` with `-c 4096`.

| Session        | Final Step | Prompt Tokens | Generated Tokens |    Total | Ollama Runner State              | Harness Log                                             |
| :------------- | :--------: | ------------: | ---------------: | -------: | :------------------------------- | :------------------------------------------------------ |
| `ses_88c7fc99` |     6      |          4082 |               14 | **4096** | `n_tokens = 4095, truncated = 1` | `done: true`, `text: ""`, `toolCalls: []`               |
| `ses_29cf7d3b` |     7      |          4047 |               49 | **4096** | `n_tokens = 4095, truncated = 1` | `done: false`, `text: ""`, `toolCalls: []`, empty usage |
| `ses_12d4408a` |     5      |          3416 |              680 | **4096** | `n_tokens = 4095, truncated = 1` | `done: true`, `text: ""`, `toolCalls: []`               |
| `ses_5be4e64c` |     9      |          3865 |              231 | **4096** | `n_tokens = 4095, truncated = 1` | `done: false`, `text: ""`, `toolCalls: []`, empty usage |

## Root Causes

1. **Missing `options.num_ctx` in `OllamaProvider` (`src/models/ollama.ts`)**
   - `/api/chat` requests omitted `options.num_ctx`, causing Ollama to default to `4096`.
   - On step 1 alone, the system prompt plus 7 tool schemas consumed ~1,550–1,605 tokens, leaving ~2,500 tokens for the entire multi-step history, tool outputs, and reasoning.
   - With `think: "low"` enabled on `ornith-1.5:9b` (`qwen35`), reasoning tokens in `message.thinking` consumed the remaining budget and hit `4096` before emitting visible `content` or valid `tool_calls`.

2. **Swallowed Stream Errors and Missing Metadata in `OllamaProvider.consumeStream()`**
   - `OllamaChatResponse` and `consumeStream()` ignored `done_reason`, `error`, and `message.thinking`.
   - `done` was initialized to `true` and never verified to have received a terminal `done: true` chunk, masking mid-stream aborts and truncations.

3. **Silent Success on Empty/Truncated Responses in `AgentLoop` (`src/agent/loop.ts`)**
   - `if (toolCalls.length === 0 || response.done)` exited as `ok: true` (`turn:complete`) even when `response.done === false`, `response.doneReason === "length"`, or `response.text` was empty.
   - Because `finalText` was only updated when `response.text` was non-empty, `turn:complete` reused the _previous_ step's intermediate text, hiding the failure in both the TUI and logs.

4. **Unbounded Tool Outputs in `AgentMemory`**
   - Full `JSON.stringify(result)` payloads (with `run_command` allowing up to 32k chars per stream and `read_file` up to 64KB) were appended directly into conversation history, accelerating context exhaustion.

## Fixes Implemented

1. **Explicit `num_ctx` in `OllamaProvider` (`src/models/ollama.ts`)**:
   - Added `DEFAULT_OLLAMA_NUM_CTX = 32_768`, configurable via `OllamaProviderConfig.numCtx` or `OLLAMA_NUM_CTX`, and passed `options.num_ctx` on every `/api/chat` request.
2. **Stream & Truncation Observability (`src/models/ollama.ts`, `src/agent/types.ts`)**:
   - Extended `ModelResponse` with optional `thinking` and `doneReason`.
   - Updated `OllamaProvider` to throw on `error` payloads, accumulate `message.thinking`, record `done_reason`, and mark streams ending without `done: true` as `done: false` with `doneReason: "incomplete"`.
   - Added `doneReason` and `thinkingChars` to `llm:response` session logs.
3. **Fail Loudly on Truncated / Incomplete / Empty No-Tool Responses (`src/agent/loop.ts`)**:
   - When `toolCalls.length === 0`, `AgentLoop` now throws a descriptive error (emitting `turn:error` / `error` instead of `turn:complete` with stale `finalText`) if `doneReason === "length"`, `done === false`, or `text` is empty.
4. **Context Hygiene (`src/agent/loop.ts`)**:
   - Added `maxToolResultChars` (default `12_000`) to cap oversized serialized tool results stored in `AgentMemory` while preserving both the head and tail preview.
5. **Regression Tests**:
   - Added unit tests in `src/models/ollama.test.ts` and `src/agent/loop.test.ts`.

## Key Learnings

- **Never rely on local runner defaults for context size**: Ollama's default `num_ctx=4096` is far too small for multi-step tool-calling agents—especially with reasoning/thinking models—and silently truncates prompts/generations unless explicitly configured.
- **Empty `content` + empty `tool_calls` is never a valid completion**: In an autonomous agent loop, a step that produces neither visible output nor tool calls—or ends with `done_reason: "length"` or `done: false`—must always fail loudly or trigger recovery rather than emitting `turn:complete`.
- **Log invisible token sinks**: Always log `doneReason` and `thinkingChars` alongside `inputTokens`/`outputTokens` so reasoning-budget exhaustion is immediately visible in session logs.
- **Prompting cannot fix harness/runtime limits**: Adding planning instructions (`PLAN.md`) helps task coherence, but will not prevent stops caused by context truncation—in fact it slightly increases initial prompt token overhead.
