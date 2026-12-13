# Postmortem: Context Window Exhaustion and 30-Minute Thinking Spiral Without Compaction

- **Date:** 2026-12-13
- **Area:** Context Management (`ContextManager`), Agent Loop (`AgentLoop`), Memory (`AgentMemory`), Model Provider (`OllamaProvider`)
- **Affected Session:** `workspaces/hoover/ses_37fecc17.log`

## Summary

During a multi-step slideshow render in `workspaces/hoover` using `ollama:ornith-1.5:9b` (`num_ctx = 32768`), prompt context grew unchecked across 9 steps to `15,379` input tokens. On step 9, the model entered a 30.7-minute reasoning loop (`thinkingChars = 53,979`, `outputTokens = 17,389`) that consumed every remaining token in the 32,768-token window (`15,379 + 17,389 = 32,768`), terminating with `doneReason = "length"`, empty `text`, and empty `toolCalls`. Because the harness had no proactive context budget enforcement, no compaction mechanism, no `num_predict` cap, and no compaction-and-retry recovery, the turn stalled for half an hour and failed outright.

## Evidence

From `workspaces/hoover/ses_37fecc17.log`:

| Step | Messages | `inputTokens` | `outputTokens` | `thinkingChars` |     Duration | Main Context Growth Driver                                                                                                        |
| :--: | :------: | ------------: | -------------: | --------------: | -----------: | :-------------------------------------------------------------------------------------------------------------------------------- |
|  1   |    1     |         1,591 |             99 |             134 |        33.0s | System prompt + 7 tool schemas + user prompt                                                                                      |
|  2   |    3     |         1,890 |            310 |              77 |        21.0s | `list_files` output                                                                                                               |
|  3   |    8     |         4,500 |            899 |           1,275 |        74.3s | 4 full `probe_media` JSON dumps (+2,610 tokens)                                                                                   |
|  4   |    10    |         5,019 |            728 |             844 |        50.3s | `write_file` (`PLAN.md`)                                                                                                          |
|  5   |    12    |         6,085 |          2,241 |           5,459 |       171.5s | Failed `ffmpeg_render` #1 + full build banner                                                                                     |
|  6   |    14    |         7,659 |            685 |             225 |        70.9s | Failed `ffmpeg_render` #2 + full build banner                                                                                     |
|  7   |    16    |         8,956 |            623 |             139 |        63.5s | Failed `ffmpeg_render` #3 + full build banner                                                                                     |
|  8   |    18    |        10,224 |            800 |             887 |        79.5s | Failed `ffmpeg_render` #4 + full build banner                                                                                     |
|  9   |    20    |    **15,379** |     **17,389** |      **53,979** | **1,844.7s** | Successful `ffmpeg_render` stderr + duplicated `args` (+5,155 tokens), hitting `15,379 + 17,389 = 32,768` (`doneReason="length"`) |

Empirical token density in the log also showed that JSON, file paths, hex addresses, and FFmpeg logs tokenize at **~2.0–2.7 chars/token** (much denser than the typical ~4 chars/token heuristic for English prose).

## Root Causes

1. **No context window awareness or proactive compaction in `AgentLoop`**:
   - `ModelProvider` did not expose `contextWindow` or `maxOutputTokens` to `AgentLoop`.
   - `AgentLoop` sent the entire raw `AgentMemory` history on every step with no pre-request token budgeting or compaction.
2. **No reactive recovery on `doneReason === "length"` or context-overflow errors**:
   - When a model hit the context/token ceiling, `AgentLoop` immediately threw an error instead of compacting history and retrying.
3. **Verbose, repetitive FFmpeg and media tool payloads in memory**:
   - Every `ffmpeg_render` call stored the 14-line FFmpeg build configuration banner, repetitive `swscaler` warnings, and the entire duplicated `args` array (already present in the preceding assistant `toolCalls` message).
   - Four `probe_media` results kept full `ffprobe` metadata (including empty `disposition` maps) forever in active history.
4. **No `num_predict` cap on `OllamaProvider`**:
   - Without `options.num_predict`, a local reasoning model stuck in a thinking spiral ran for 30+ minutes until exhausting `num_ctx - prompt_eval_count`.

## Fixes Implemented

1. **Do Not Persist Tool Results in Conversation Context (`src/agent/loop.ts`, `src/agent/memory.ts`)**:
   - `AgentMemory` now stores **only** `user` inputs and `assistant` responses/thoughts—never `tool` results or stale `toolCalls`.
   - Tool results are passed ephemerally to the immediately following step so the model can act on them, then discarded once consumed; complete raw tool results remain recorded in `SessionLogger` for recovery if needed.
2. **Simple, General Context Manager (`src/agent/context.ts`)**:
   - Implemented a tool-agnostic, KISS `ContextManager` with explicit `contextWindow`, `reserveOutputTokens`, `safetyMarginTokens`, `maxInputTokens`, `compactionTriggerTokens`, and `compactionTargetTokens`.
   - Added a simple conservative token estimator (`estimateTextTokens`) dynamically calibrated against provider-reported `usage.inputTokens`.
   - Keeps messages untouched below the trigger threshold (preserving Ollama/llama.cpp KV-cache prefix reuse) and, when approaching or exceeding the budget, folds older user/assistant history into a single non-nesting summary and trims oversized message payloads so requests never exceed `maxInputTokens`.
3. **Provider Context Metadata & Output Cap (`src/agent/types.ts`, `src/models/ollama.ts`)**:
   - Added optional `contextWindow` and `maxOutputTokens` fields to `ModelProvider`.
   - Exposed `contextWindow` (`= numCtx`) and `maxOutputTokens` (`DEFAULT_OLLAMA_MAX_OUTPUT_TOKENS = 8192`, capped at `50%` of `numCtx`, configurable via `maxOutputTokens` or `OLLAMA_NUM_PREDICT`) on `OllamaProvider`, passing `options.num_predict` to `/api/chat`.
4. **Proactive + Reactive Compaction Integration (`src/agent/loop.ts`, `src/tui/app.ts`)**:
   - Integrated proactive pre-request compaction and reactive retry compaction (on `doneReason === "length"` or provider context-overflow errors) into `AgentLoop`.
   - Added `context:compacted` event, `SessionLogger` context metrics (`estimatedInputTokens`, `maxInputTokens`, `contextWindow`), and TUI feed notifications.
5. **Tests (`src/agent/context.test.ts`, `src/agent/loop.test.ts`, `src/models/ollama.test.ts`)**:
   - Added unit and integration tests covering budget enforcement, non-persistence of tool results in memory, multi-pass compaction, token calibration, proactive compaction, and reactive overflow/truncation retries.

## Key Learnings

- **Reserve explicit output headroom and enforce an input ceiling**: Total context is `inputTokens + outputTokens`; letting prompts grow unchecked degrades small local models long before hitting 100% of `num_ctx` and leaves no room for reasoning/tool calls.
- **Calibrate token estimates against real usage**: Log/JSON-heavy tool results tokenize near ~2 chars/token rather than ~4 chars/token; calibrating against `usage.inputTokens` adapts automatically to any local or cloud tokenizer.
- **Keep compaction sticky to preserve KV cache**: Only compact when crossing a threshold (or recovering from overflow) and commit the compacted prefix to memory rather than mutating messages on every step.
- **Always bound local generation length (`num_predict`)**: Local reasoning models can enter multi-minute thinking spirals; capping `num_predict` bounds worst-case latency and lets the harness recover via compaction.
