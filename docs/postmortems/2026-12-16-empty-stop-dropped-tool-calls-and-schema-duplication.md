# Postmortem: Empty Stop Responses from Dropped Tool Calls and Search Schema Duplication

- **Date:** 2026-12-16
- **Area:** Model Invocation (`ModelInvoker`), Agent Loop (`AgentLoop`), Tool Workbench (`ToolWorkbench`), FFmpeg Plugin (`src/plugins/ffmpeg/`)
- **Affected Sessions:** `workspaces/ff1/ses_06afe625.log` (`ses_06afe625.llm-debug.jsonl`), `workspaces/ff2/ses_f9fa7087.log` (`ses_f9fa7087.llm-debug.jsonl`)

## Summary

Two local test runs using `ping:inkling-2-mini` on the FFmpeg solid-tomato + sine-tone prompt halted unexpectedly:

1. In `workspaces/ff1` (eager 12-tool mode), Turn 1 Step 3 crashed with `Model returned an empty response with no tool calls at step 3 (doneReason=stop, inputTokens=5115, outputTokens=537, thinkingChars=71)` despite `outputTokens=537`. After the user typed `retry`, Turn 2 hit `Reached max steps per turn (64)` because `ffmpeg_render` failed once on hallucinated flags (`-f wave -wavetype sine`) and the model spent 59 `run_command` steps trying broken workarounds.
2. In `workspaces/ff2` (workbench mode), Step 1 dropped input tokens by 72% (`1,169` vs `4,179`), but Step 2 jumped to `3,081` input tokens because searched tool schemas were duplicated in both the tool result message (`3,052` chars) and `tools[]`. Then Step 3 crashed with the exact same empty-stop error (`doneReason=stop, inputTokens=3605, outputTokens=312, thinkingChars=1002`) when the model attempted to call unloaded `ask_question` and Ping silently dropped the undeclared tool call.

## Evidence

| Session                           | Turn / Step | `tools[]` Sent                      |  `thinkingChars` | `outputTokens` | `text` / `toolCalls`                  | Outcome                                                                                                |
| :-------------------------------- | :---------: | :---------------------------------- | ---------------: | -------------: | :------------------------------------ | :----------------------------------------------------------------------------------------------------- |
| `workspaces/ff1` (`ses_06afe625`) |    T1 S3    | All 12 tools (incl. `write_file`)   |     71 (~18 tok) |            537 | `""` / `[]`                           | ~519 output tokens dropped by Ping; fatal crash                                                        |
| `workspaces/ff1` (`ses_06afe625`) |  T2 S5–S64  | All 12 tools                        |                — |              — | `ffmpeg_render` ×1, `run_command` ×59 | Hallucinated `-f wave -wavetype sine`; hit 64-step limit                                               |
| `workspaces/ff2` (`ses_f9fa7087`) |    T1 S2    | 5 tools (`workbench` + 4 loaded)    |              405 |            143 | `get_configured_models`               | `inputTokens` jumped `1,169 → 3,081` (+1,912 tok) due to 3,052-char duplicated schemas in tool message |
| `workspaces/ff2` (`ses_f9fa7087`) |    T1 S3    | 5 tools (`ask_question` not loaded) | 1,002 (~240 tok) |            312 | `""` / `[]`                           | ~70 output tokens dropped by Ping while attempting `ask_question`; fatal crash                         |

## Root Causes

1. **Fatal crash on empty `stop` responses after server-side tool-call drops**:
   - Local OpenAI-compatible servers like Ping parse model tool-call markup server-side. When a small model emits either malformed tool-call JSON (`ff1` T1 S3) or a call to a tool not declared in `tools[]` (`ff2` T1 S3), Ping strips the call from `delta.content`, emits zero `tool_calls`, and finishes with `finish_reason: "stop"`.
   - `ToolExecutor.shouldBlockUnloaded()` never received the undeclared call, and `AgentLoop.assertValidCompletion()` immediately threw an unrecoverable error instead of retrying with corrective guidance.
2. **2× tool schema duplication in `search` responses**:
   - `ToolWorkbench` returned the full raw JSON `parameters` schema inside the `tool` message while the very next LLM request ALSO passed the same complete JSON schemas in `provider.generate({ tools })`, nearly doubling token growth per loaded tool.
3. **Missing synthetic `lavfi` example in `ffmpeg_render`**:
   - `ffmpeg_render` only demonstrated file transcoding (`-i input.mp4`), causing small local models to hallucinate nonexistent FFmpeg flags (`-f wave -wavetype sine`) for synthetic color/tone tasks and spiral into `run_command` workarounds.

## Fixes Implemented

1. **Transient empty-response retry recovery (`src/agent/loop/model-invoker.ts`, `src/agent/loop.ts`, `src/agent/workbench.ts`)**:
   - Added `maxEmptyResponseRetries` (default `2`) to `ModelInvoker`: when a provider returns `done !== false`, `doneReason !== "length"`, empty `text`, and zero `toolCalls`, `ModelInvoker` retries with a transient recovery `user` message (never persisted to `AgentMemory`).
   - Added `ToolWorkbench.findMentionedUnloadedTools()` and `buildEmptyResponseRecoveryHint()` so the retry prompt lists currently callable tools and, if `response.thinking` references an unloaded tool (such as `ask_question`), explicitly tells the model to call `search` with `{"tools": ["ask_question"]}` first.
   - Still throws `Model returned an empty response with no tool calls` if all retries fail, and preserves immediate failure on `done: false` premature stream cutoffs.
2. **Eliminated schema duplication in `search` results (`src/agent/workbench.ts`)**:
   - Changed `search` to return compact tool cards (`name`, `source`, `description`, `requiredParams`, `optionalParams`) plus deduplicated plugin `instructions`, relying on the next step's native `tools[]` parameter for full JSON Schema definitions.
3. **Added `lavfi` synthesis example to FFmpeg plugin (`src/plugins/ffmpeg/tools.ts`, `src/plugins/ffmpeg/index.ts`)**:
   - Added a concise `lavfi` color + sine-tone CLI example to `ffmpeg_render` and FFmpeg plugin instructions (loaded on demand only when FFmpeg tools are searched).

## Key Learnings

- **Local inference servers drop undeclared or malformed tool calls silently**: Never assume an unloaded tool call will reach `ToolExecutor` — empty `stop` responses with `outputTokens > 0` or `thinkingChars > 0` are a reliable signal of a dropped tool call and should trigger a transient recovery retry before failing the turn.
- **Avoid echoing JSON schemas in both `tool` messages and `tools[]`**: With dynamic native tool loading, `search` should return lightweight metadata and plugin instructions while letting the provider's `tools[]` payload carry the full parameter schema once.
- **On-demand plugin tools can carry sharper examples at zero idle cost**: Including targeted syntax examples (like FFmpeg `lavfi` filters) inside plugin tool descriptions costs zero baseline tokens under the workbench model while preventing multi-step hallucinations on small local models.
