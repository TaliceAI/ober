# Postmortem: Excessive Step Explosion, Repeated Plan Rewrites, and Unaware Media Model Routing

- **Date:** 2026-12-13
- **Area:** Agent Tools (`get_configured_models`, `generate_media`), System Prompt (`DEFAULT_SYSTEM_PROMPT`), Plan Guardrail (`plan-guard`), Agent Loop (`AgentLoop`)
- **Affected Session:** `workspaces/cats-gen/ses_bd59d5c3.log`

## Summary

During a request to create a 10-second Instagram video about 5 lesser-known cat facts using a remote LLM (`vercel:deepseek/deepseek-v4.1-flash-1017-ultrafast`), the session spiraled into **278 LLM requests across 5 user turns** (`continue` had to be entered 4 times), consuming **2,845,957 input tokens** and **201,051 output tokens**, executing **370 `run_command` calls**, **63 `read_file` calls**, and overwriting `PLAN.md` **18 times** without cleanly finishing the task.

Although the user had already configured generative media models (`google/gemini-nano-banana-3` for image generation and `heygen/heygen-video-1` for video generation) and Vercel AI Gateway credentials in `~/.talice/config.json` and `~/.talice/auth.json`, the harness exposed neither a tool to inspect configured models nor a tool to invoke generative media models. As a result, the model concluded no generative models were available and attempted to hand-roll an entire asset scraping, Pillow rasterization, and pure-Python audio synthesis pipeline while repeatedly rewriting its plan and re-reading files.

## Evidence

From `workspaces/cats-gen/ses_bd59d5c3.log`:

|   Turn    | User Prompt                                                     |   Steps | `inputTokens` | `outputTokens` | `run_command` | `read_file` | `PLAN.md` Writes | Outcome                                                                          |
| :-------: | :-------------------------------------------------------------- | ------: | ------------: | -------------: | ------------: | ----------: | ---------------: | :------------------------------------------------------------------------------- |
|     1     | `create a 10s video for instagram about 5 less known cat facts` |      64 |       432,764 |         57,042 |            78 |           7 |                9 | Blocked: `Reached max steps per turn (64)`                                       |
|     2     | `continue`                                                      |      22 |       189,968 |         22,737 |            26 |           6 |                2 | Stopped mid-way after discovering prior downloaded photos                        |
|     3     | `continue`                                                      |      64 |       708,026 |         74,801 |            86 |          12 |                7 | Blocked: `Reached max steps per turn (64)`                                       |
|     4     | `continue`                                                      |      64 |       840,108 |         15,517 |           100 |           9 |                0 | Blocked: `Reached max steps per turn (64)` (64-step file re-read loop, 0 writes) |
|     5     | `continue`                                                      |      64 |       675,091 |         30,954 |            80 |          29 |                0 | Blocked: `Reached max steps per turn (64)`                                       |
| **Total** | **5 turns**                                                     | **278** | **2,845,957** |    **201,051** |       **370** |      **63** |           **18** | Incomplete at TUI exit                                                           |

Key log observations:

- Line 1 (`session:start`): only 7 tools were registered (`list_files`, `read_file`, `write_file`, `run_command`, `probe_media`, `ffmpeg_render`, `ask_question`).
- Step 5 (`question:ask`): the agent told the user _"No image/video-gen model is wired into this workspace, so I'll build this as a punchy kinetic-typography motion-graphics Reel..."_ despite `google/gemini-nano-banana-3` and `heygen/heygen-video-1` being configured in `~/.talice/config.json`.
- Across Turn 1–3, `PLAN.md` was overwritten 18 times as the model pivoted between procedural graphics, Wikimedia Commons photos, Openverse photos, and back to kinetic typography; prose explanations occupied lines 1–21 above the checklist.
- In Turn 4, `AgentMemory` had accumulated 200 consecutive assistant messages without retained tool outcomes, causing the model to ping-pong between re-reading slices of `render.py` and `PLAN.md` for all 64 steps (`"Ground truth is firm..."`) with zero `write_file` calls.

## Root Causes

1. **Missing media generation & model discovery tools**:
   - `ModelSelectionService` and `ConfigStore` persisted `mediaModels` and Vercel AI Gateway credentials, but `AgentLoop` never exposed them to the model or implemented gateway media endpoints (`/v4/ai/image-model`, `/v1/chat/completions` multimodal image output, `/v4/ai/video-model/start` + `/status`, `/v4/ai/speech-model`, `/v4/ai/transcription-model`).
2. **Under-specified system prompt & missing methodology selection**:
   - `DEFAULT_SYSTEM_PROMPT` did not instruct the agent to inspect configured models first, ask the user which production methodology they prefer (generative video, generative static images + FFmpeg, programmatic FFmpeg, or hybrid), keep the checklist at the top of `PLAN.md`, or avoid redundant exploration/re-reads.
3. **Unrestricted `PLAN.md` mutation**:
   - Neither the prompt nor `AgentLoop` prevented the agent from rewriting `PLAN.md` mid-execution, allowing constant scope/strategy churn across 18 rewrites.

## Fixes Implemented

1. **Vercel AI Gateway Media Client (`src/models/vercel-media.ts`, `src/models/selection-service.ts`)**:
   - Implemented real Vercel AI Gateway media calls supporting:
     - Multimodal language-image models (e.g., `google/gemini-nano-banana-3`, `google/gemini-2.5-flash-image`) via `/v1/chat/completions` with `modalities: ["text", "image"]`.
     - Dedicated image models (e.g., `bfl/flux-*`, `openai/gpt-image-*`) via `/v4/ai/image-model`.
     - Asynchronous video models (e.g., `heygen/heygen-video-1`, `bytedance/seedance-*`) via `/v4/ai/video-model/start` (with `idempotency-key`) and `/v4/ai/video-model/status` polling plus signed URL download.
     - Speech synthesis (`/v4/ai/speech-model`) and transcription (`/v4/ai/transcription-model`).
   - Added live `getConfiguredModelsSnapshot()` and `getMediaRuntimeAccess()` on `ModelSelectionService`.
2. **New Agent Tools (`src/agent/tools/get-configured-models.ts`, `src/agent/tools/generate-media.ts`)**:
   - Added `get_configured_models` so the agent can inspect configured harness LLM, gateway readiness, and configured media models (without exposing API keys).
   - Added `generate_media` (confined strictly to `projectDir` and user-configured models) and wired live `mediaRuntime` into `AgentLoop` and `startTui`, including a compact dynamic configured-models summary in `AgentLoop.composeSystemPrompt()`.
3. **Enhanced System Prompt & Enforced `PLAN.md` Lock (`src/agent/prompts/index.ts`, `src/agent/guardrails/plan-guard.ts`, `src/agent/loop.ts`, `src/agent/tools/write-file.ts`)**:
   - Updated `DEFAULT_SYSTEM_PROMPT` to require inspecting configured models first, asking the user's preferred production methodology via `ask_question`, placing the checklist at the top of `PLAN.md` with additional details underneath, and keeping steps lean.
   - Added `plan-immutability` guardrail (`validatePlanCheckboxOnlyUpdate` / `assertPlanWriteAllowed`) blocking any modification to an existing `PLAN.md` other than toggling task checkboxes (`[ ]` <-> `[x]`).
4. **Sidebar Upgrade (`src/tui/project-files-panel.ts`, `src/tui/plan-panel.ts`, `src/tui/app.ts`)**:
   - Moved `PlanPanel` to the top of the sidebar at `70%` height so the top-aligned task checklist stays prominently visible, and replaced the mock Session History box with a live, dynamically updating `ProjectFilesPanel`.

## Key Learnings

- **Expose configured capabilities explicitly**: A remote model cannot use media models it doesn't know exist; both dynamic prompt visibility and a dedicated inspection tool (`get_configured_models`) eliminate blind tool-probing and incorrect fallback pipelines.
- **Lock plans programmatically, not just by prompt**: Enforcing checkbox-only updates on `PLAN.md` in a guardrail prevents strategy thrashing and keeps execution deterministic once the user chooses a methodology.
- **Distinguish multimodal vs. dedicated media model endpoints on Vercel AI Gateway**: Models like `google/gemini-nano-banana-3` are `type: "language"` models with `modalities.output: ["text", "image"]` (requiring `/v1/chat/completions`), whereas dedicated image/video/speech models use `/v4/ai/{image,video,speech,transcription}-model`.
