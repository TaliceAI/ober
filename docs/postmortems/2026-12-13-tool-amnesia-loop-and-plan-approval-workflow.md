# Postmortem: 1-Step Tool Amnesia Loop, Missing Plan Approval Gate, and Unupdatable Plan on User Edits

- **Date:** 2026-12-13
- **Area:** Agent Loop (`AgentLoop`), Memory (`AgentMemory`), Context Compaction (`ContextManager`), Plan Guardrail & Tools (`plan-guard`, `request_plan_approval`, `update_plan_tasks`), Media Generation (`generate_media`, `vercel-media`)
- **Affected Session:** `workspaces/lobster/ses_58b88eb7.log`

## Summary

During a 4-shot dad-joke video session in `workspaces/lobster` using `vercel:deepseek/deepseek-v4.1-flash-1017` with `google/gemini-nano-banana-3` and `heygen/heygen-video-1`, the session ran for **36 minutes across 8 user turns and 512 LLM steps**, hitting the `max-steps-per-turn (64)` guardrail on **every single turn**, consuming **7,240,952 input tokens** and **209,209 output tokens**, and executing **1,022 tool calls** (`447 read_file`, `283 run_command`, `133 probe_media`, `117 list_files`, `22 generate_media`) before the user had to abort it.

Three compounding architectural failures caused the session to stall and leave the user's edits unfinished:

1. **1-step ephemeral tool memory caused severe agent amnesia**: `AgentLoop` discarded every `assistant(toolCalls)` + `tool` exchange after a single step and saved only `response.text || response.thinking` as plain `assistant` messages. As a result, the model asked the same methodology question **4 times** (forgetting the user's prior answers), entered an infinite two-step ping-pong loop (`read_file(PLAN.md, build.sh, rms.py)` → forget them while running `list_files`/`ls` → re-read the files because prior narration lacked tool backing), and accumulated 190+ consecutive unbacked `assistant` messages.
2. **Silent eviction of user edit instructions**: `AgentMemory.maxMessages = 200` spliced messages from the front without preserving user prompts. Because total tokens (~22K) stayed below the 128K context window, `ContextManager` compaction never ran (`compacted: false` for all 512 steps). By Turn 4 the original prompt was evicted, and by Turn 7 the user's Turn 3 edit instructions were evicted completely — leaving the model confused why reverse-angle clips existed on disk contradicting the locked `PLAN.md`.
3. **Rigid `PLAN.md` immutability with no approval gate, no revision path on user edits, and no checkmark helper**: `PLAN.md` locked immediately on creation without user approval, blocked updating `PLAN.md` when the user requested edits in Turn 3, and forced full-file byte-identical `write_file` rewrites just to tick checkboxes — leaving `PLAN.md` frozen at `0/7` tasks with the outdated Shot 2 spec for the entire session.

Additionally, `generate_media` failed 4× with HTTP 413 (>300KB inline base64 limit on `/v4/ai/video-model/start`) and 3× on HeyGen frame-size/resolution mapping (`resolution: "1080p"` / `"768p"` instead of `providerOptions.heygen.resolution`), wasting 13 early steps.

## Evidence

From `workspaces/lobster/ses_58b88eb7.log`:

|   Turn    | User Prompt (abbreviated)                                                                |   Steps | `inputTokens` | `outputTokens` | `read_file` | `run_command` | `list_files` | `probe_media` | `generate_media` | `write_file` | Outcome                                    |
| :-------: | :--------------------------------------------------------------------------------------- | ------: | ------------: | -------------: | ----------: | ------------: | -----------: | ------------: | ---------------: | -----------: | :----------------------------------------- |
|     1     | `create a short video about a dad joke...`                                               |      64 |       401,295 |         16,372 |          21 |            11 |           19 |            18 |               13 |            1 | Blocked: `Reached max steps per turn (64)` |
|     2     | `continue`                                                                               |      64 |       621,026 |         33,713 |          28 |            49 |           11 |            20 |                4 |            1 | Blocked: `Reached max steps per turn (64)` |
|     3     | `continue, I've seen the clips and the shot with the woman is bad, she shouldn't say...` |      64 |       850,685 |         28,766 |          55 |            39 |           14 |            19 |                1 |            0 | Blocked: `Reached max steps per turn (64)` |
|     4     | `continue`                                                                               |      64 |     1,009,998 |         25,553 |          60 |            40 |           12 |            22 |                3 |            0 | Blocked: `Reached max steps per turn (64)` |
|     5     | `continue`                                                                               |      64 |     1,063,735 |         30,759 |          64 |            40 |           16 |            30 |                0 |            0 | Blocked: `Reached max steps per turn (64)` |
|     6     | `continue`                                                                               |      64 |     1,094,763 |         22,384 |          61 |            43 |           10 |             7 |                1 |            0 | Blocked: `Reached max steps per turn (64)` |
|     7     | `continue`                                                                               |      64 |     1,072,915 |         29,510 |          66 |            37 |           13 |             9 |                0 |            1 | Blocked: `Reached max steps per turn (64)` |
|     8     | `continue`                                                                               |      64 |     1,126,535 |         22,152 |          92 |            24 |           22 |             8 |                0 |            0 | Blocked: `Reached max steps per turn (64)` |
| **Total** | **8 turns (20:31:58Z → 21:07:47Z)**                                                      | **512** | **7,240,952** |    **209,209** |     **447** |       **283** |      **117** |       **133** |           **22** |        **3** | Aborted by user; `PLAN.md` stuck at `0/7`  |

Key log lines:

- **Repeated methodology questions (Turn 1 Steps 2, 4, 9, 11)**: Lines 12–61 show `ask_question` invoked 4 times with nearly identical prompts because `pendingToolExchange` discarded each answer on the next step (`messageCount` reset from `4 → 4` at Step 3 and `6 → 6` at Step 5).
- **413 & HeyGen resolution failures (Turn 1 Steps 18, 25–27, 29)**: Lines 96–102 failed with `413: Async video job request is too large to persist (over 300KB)`; Lines 138–146 failed with `Unsupported HeyGen frame size. Use a documented frame size or providerOptions.heygen.resolution to select 480p, 768p, 1080p, or 2k.`
- **Locked `PLAN.md` blocking user edits (Turn 3+)**: Line 696 (`"Plan is locked (I can only tick boxes — I'll record the revisions here instead)"`), Line 788, Line 800, Line 958, Line 1576 — the agent never updated `PLAN.md` with Turn 3's edits and never ticked a single checkbox (`PLAN.md` had only 1 write at Turn 1 Step 10).
- **Turn 3 edit prompt eviction (Turn 7–8)**: At Turn 4 Step 3, `messageCount` hit the `AgentMemory.maxMessages = 200` cap (`compacted: false`), evicting Turn 1 and later Turn 3's edit request. By Line 2602 & Line 2870, the model forgot the user had requested edits (`"The plan has Shot 2 as a spoken 'Huh?' — but there are reverse-angle artifacts on disk"`).
- **Alternating read/list amnesia loop (Turn 8 Steps 41–64)**: Lines 2932–3088 show exact 2-step oscillation (`read_file(PLAN.md, build.sh, rms.py)` → `"Now the real inventory. My prior narration claimed files that I must verify actually exist."` → `list_files` + `ls` → `"Real inventory confirmed. Now the three text files — reading them for actual content."`).

## Root Causes

1. **1-step ephemeral tool discarding (`src/agent/loop.ts`)**:
   - Introduced as a blunt mitigation for Ollama 32K context bloat, discarding `assistant(toolCalls)` and `tool` messages after one step stripped the model of all working memory across steps and dumped raw `thinking` text into consecutive `assistant` messages.
2. **Blind front-splicing in `AgentMemory` (`src/agent/memory.ts`)**:
   - Capping `maxMessages = 200` with `splice(0, ...)` silently deleted the original user goal and later user edit instructions whenever `ContextManager` didn't trigger token compaction.
3. **Missing plan approval gate, edit-turn unlock, and checkbox tool (`src/agent/guardrails/plan-guard.ts`, `src/agent/loop.ts`, `src/agent/tools/write-file.ts`)**:
   - `PLAN.md` locked immediately upon first creation with no user approval step, stayed permanently locked even when the user asked for edits in a follow-up turn, and required fragile full-file byte-identical `write_file` rewrites to tick a checkbox.
4. **Uncompressed video input images & HeyGen resolution mismatch (`src/agent/tools/generate-media.ts`, `src/models/vercel-media.ts`)**:
   - `generate_media` sent multi-megabyte base64 PNGs to `/v4/ai/video-model/start` (exceeding Vercel AI Gateway's 300KB limit) and placed shorthand tiers (`"1080p"`, `"768p"`) in top-level `resolution` instead of `providerOptions.heygen.resolution`.

## Fixes Implemented

1. **Persistent Grounded Tool History & Group-Safe Compaction (`src/agent/loop.ts`, `src/agent/memory.ts`, `src/agent/context.ts`)**:
   - Persisted complete atomic `assistant(toolCalls)` + `tool` exchanges in `AgentMemory` (never saving raw `thinking` as assistant turns), ensuring `ask_question` answers, file reads, inventories, and probe specs remain grounded across steps.
   - Upgraded `ContextManager` with atomic group compaction (`groupMessagesAtomic`, `sanitizeMessageSequence`), progressive compaction of bulky old tool outputs (while preserving `ask_question` and `request_plan_approval` answers verbatim), and summary preservation of **all** substantive user prompts and edit directives.
   - Raised `AgentMemory.maxMessages` to `1000` and made trimming preserve the initial user prompt without ever leaving orphaned leading `tool` messages.
   - Added a lightweight duplicate read-only call coaching `_note` in `AgentLoop` when an identical read-only call repeats with no intervening mutation.
2. **Enforced Plan Approval Workflow, Edit-Turn Plan Updates & `update_plan_tasks` (`src/agent/guardrails/plan-guard.ts`, `src/agent/tools/plan-tools.ts`, `src/agent/tools/write-file.ts`, `src/agent/loop.ts`, `src/agent/prompts/index.ts`)**:
   - Implemented `PlanWorkflowController` (`none` → `pending_approval` → `approved` ↔ `revision_pending`) enforced programmatically in `AgentLoop`:
     - Interactive sessions block asset generation/rendering (`generate_media`, `ffmpeg_render`, non-plan `write_file`) until `PLAN.md` is drafted and approved via `request_plan_approval` (and block `run_command` while awaiting approval).
     - During `pending_approval` (including when the user requests changes in `request_plan_approval`), `PLAN.md` remains editable; once approved, `PLAN.md` locks to checkbox-only updates.
     - Bare continuations (`"continue"`, `"resume"`) stay `approved` with no re-approval prompt. Substantive user prompts requesting edits unlock `PLAN.md` (`revision_pending`) and require updating `PLAN.md` + re-approving via `request_plan_approval` before executing edits.
   - Added `update_plan_tasks` tool to surgically toggle `[ ]` ↔ `[x]` by 1-based `taskIndex` or substring `match` without rewriting `PLAN.md`, and made `validatePlanCheckboxOnlyUpdate` tolerate numbered checklists (`1. [ ]`) and blank-line differences.
3. **Auto-Compression for Video `inputImage` & HeyGen `providerOptions` (`src/agent/tools/generate-media.ts`, `src/models/vercel-media.ts`)**:
   - Automatically downscales/JPEG-compresses local video `inputImage` files in memory via `ffmpeg` to `<= 180KB` raw bytes so inline base64 requests stay under Vercel AI Gateway's 300KB `/video-model/start` cap.
   - Routes HeyGen shorthand resolution tiers (`480p`, `720p`→`768p`, `768p`, `1080p`, `2k`) into `providerOptions.heygen.resolution` and clarified duration/resolution guidance in the `generate_media` schema.
4. **TUI Plan Approval UX (`src/tui/plan-panel.ts`, `src/tui/question-widget.ts`, `src/tui/app.ts`)**:
   - Added live `Awaiting Approval` / `Revision` status indicator in `PlanPanel`, immediate `PlanPanel` refresh before showing approval prompts, and custom option label `"Request changes (type what to change)..."` in `SelectQuestionWidget`.

## Key Learnings

- **Never discard tool calls/results after 1 step**: Tool-grounded working memory is essential for multi-step agents; manage context growth with progressive old-tool compaction and atomic-group summarization rather than 1-step amnesia.
- **Guard user requirements against both eviction and compaction**: Original goals, follow-up edit requests, and `ask_question` user answers must be preserved explicitly across long sessions.
- **Pair immutability guardrails with a proper lifecycle and surgical progress tool**: Locking `PLAN.md` prevents unilateral agent drift, but users must approve plans before execution, follow-up edit turns must unlock and re-approve `PLAN.md`, and ticking checkmarks should use a dedicated surgical tool (`update_plan_tasks`) rather than brittle full-file rewrites.
