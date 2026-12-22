# Postmortem: Server Memory Pressure Erased Session History, and Startup Used the Wrong Context Window

- **Date:** 2026-12-22 (incident on 2026-12-16)
- **Area:** `ModelInvoker`, context error detection, `ModelSelectionService`, model providers
- **Affected Session:** `workspaces/ff5/ses_1e17e8de.log`

## Summary

oMLX rejected a prompt because the machine was short on RAM. OBER treated the error as a context overflow and permanently compacted the session from 73 messages to 1, although the context window was not full. While investigating, we also found that OBER used a hardcoded context window after every launch.

## Evidence

| Time (UTC)   | Event                                                | Messages |
| ------------ | ---------------------------------------------------- | -------: |
| 19:04:37.261 | Request: 13,026 estimated tokens, limit 22,938       |       73 |
| 19:04:37.468 | `prefill_memory_exceeded`; compacted and saved       |   73 → 7 |
| 19:04:37.533 | `prefill_memory_exceeded` again; compacted and saved |    7 → 1 |

Across the session logs, the same model appears with two windows: `omlx:Qwen3.5-9B-MLX-4bit` at 32,768 and 262,144, and `vercel:deepseek/deepseek-v4.1-flash` at 128,000 and 1,048,576.

## Root Causes

1. **One pattern for two problems.** The oMLX message suggests to "reduce context length", which matched `isContextOverflowError`.
2. **Compaction overwrites history.** Every retry saved its compacted result with `memory.replaceMessages()`.
3. **Discovery ran only in the Model modal.** At launch the provider was created before any model list was loaded, so it used its default window. Ollama never looked the window up.

## Fixes

1. `isMemoryPressureError` separates RAM errors from overflow. The retry sends a shorter request, but the stored history is not changed.
2. `ModelSelectionService.resolveContextWindow()` asks the provider at startup, on model selection, and before a turn if the window is still unknown. Ollama is queried through `/api/show`.
3. All default context windows are removed. An unknown window shows `!CTX` next to the model name, and OBER then compacts only when the provider reports an overflow.

## Key Learnings

- A temporary server condition must never cause a permanent change to session history.
- A silent default hides missing data. Show that a value is unknown instead of guessing it.
- Stored history and what the model sees must be separate. `SessionContext` (`docs/design/context-memento.md`) now keeps the full history for every kind of compaction.
