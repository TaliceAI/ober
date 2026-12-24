# Changelog

All notable changes to Talice OBER are recorded here, newest first. Add an entry for every major feature and every bug fix (see `AGENTS.md`).

Entries are grouped by date under **Added**, **Changed**, **Fixed** and **Removed**. Link a postmortem when there is one.

## 2026-12-23

### Added

- **Strudel plugin (opt-in, installable)**: procedural music generation (`.strudel` → `.wav`) adapted from the Strudel prototype, disabled by default until installed into `~/.talice/ober/plugins/strudel`. Checks for Node.js before installing, includes a built-in skill guide for smaller models, and supports installing directly from the Plugins modal (`i`).
- **Installable plugin lifecycle**: plugins can now declare `installable`, `checkInstalled`, `install`, and an optional `skill` guide; `PluginManager` resolves `~/.talice/ober/plugins/<plugin-name>` and blocks enabling uninstalled plugins.
- **Context indicator**: the header shows the context window size and how full it is under the model name, in yellow from 75% and red from 90%.
- **Reading and writing indicators**: after 3 seconds of silence, the feed shows "Reading context" with the prompt size, or "Writing" once the model has started to answer.
- **Task list stays in view**: while an approved plan is carried out, the model gets the current `PLAN.md` tasks and details with the next open task marked, whenever the list changes. Compaction always keeps the latest list ([postmortem](postmortems/2026-12-23-memory-pressure-retry-loop.md)).

### Changed

- **Local models get all tools from the start** instead of loading them with `search`, because a changed tool list makes them read the whole prompt again ([postmortem](postmortems/2026-12-23-prompt-cache-misses.md)).
- **`ffmpeg_render` takes `inputs`, `filter`, `map`, `outputOptions` and `output`**: OBER puts them in the right order. Raw `args` still work, and errors caused by their order now include a hint ([postmortem](postmortems/2026-12-23-memory-pressure-retry-loop.md)).
- **ffmpeg results no longer include the version banner**, which took up about a quarter of a long session.

### Fixed

- **Waits of 1 to 2 minutes after plan approval**: the plan status is now a message at the end instead of a changing line in the system prompt, so local servers can reuse their prompt cache ([postmortem](postmortems/2026-12-23-prompt-cache-misses.md)).
- **Project Files highlight**: a clicked item no longer stays highlighted after it is opened.
- **Wrapped plan items**: long tasks and bullets in the Plan panel now wrap under the start of their label instead of under the checkbox.
- **Plans written with finished tasks**: `write_file` can no longer add ticks to `PLAN.md`; only `update_plan_tasks` can, after approval.
- **Memory errors repeated on every step**: after a memory error, the shorter context stays in use until the turn ends instead of for one request ([postmortem](postmortems/2026-12-23-memory-pressure-retry-loop.md)).

## 2026-12-22

### Added

- **LLM summaries**: when shortening older steps is not enough, the active model summarizes them. User messages and decisions stay word for word, and a failed or oversized summary is discarded.
- **`/compact` and `/rewind`**: summarize the session or shorten steps by tag (`/compact run_command`), and return to an earlier message. Rewinding does not revert files.
- **Saved sessions**: each session is stored in `.ober/sessions/` in the project folder (git-ignored). `--resume [id]` continues the latest or a given session. `.ober` is hidden from file lists, and file tools cannot write to it.
- **`!CTX` label**: shown next to the model name when the provider does not report a context window.
- **Context and memory design (`docs/design/context-memento.md`)**: design of the Memento-based session ledger, its tags and compression levels, and the remaining phases.

### Changed

- **Session context rewritten with the Memento pattern (`src/agent/context/`)**: `SessionContext` replaces `AgentMemory` and `ContextManager`. History is an append-only ledger of tagged entries; compaction only changes which level of detail the model sees and is recorded as a restorable memento. Switching to a model with a larger window brings the full history back.
- **Sizes scale with the model's window**: tool result limits, trimming and recent-work protection are now shares of the context window. `ContextPolicy` drops `keepRecentMessages` and `maxSummaryChars`, and adds `recentRatio`.
- **User input is never shortened**: if it cannot fit the context window, the turn stops with a clear error instead of silently cutting text or the system prompt.
- **Context windows are never hardcoded**: removed the default windows of all providers and of `ContextManager`. Ollama's window now comes from `/api/show` (`OLLAMA_NUM_CTX` still overrides it). With an unknown window, OBER compacts only after the provider reports an overflow.
- **Renamed Gaffer to OBER**: product name, TUI header/labels, system prompt, package name (`talice-ober`) and `Gaffer*` types (`OberConfig`, `OberAuth`, `OberPlugin`, `OberHeader`).
- **Quit confirmation (`src/tui/modal/quit-modal.ts`)**: Ctrl+C now opens a dialog instead of quitting immediately; pressing Ctrl+C again quits and Esc cancels.
- **Reorganized `src/tui/`**: files are grouped into `modal/`, `components/`, `layouts/` and `utils/`; the main/sidebar split moved from `app.ts` to `layouts/app-layout.ts`. No behavior change.

### Fixed

- **Logs of a resumed session**: session and LLM debug logs are appended to instead of overwritten.
- **Compaction no longer deletes history**: context overflows and budget compaction leave the stored session intact ([postmortem](postmortems/2026-12-22-memory-pressure-erased-history.md)).
- **Wrong context window after launch**: the real window is now resolved at startup instead of only after opening the Model modal ([postmortem](postmortems/2026-12-22-memory-pressure-erased-history.md)).
- **History lost when the model server runs low on memory**: such errors are no longer treated as context overflow, and the stored history stays intact ([postmortem](postmortems/2026-12-22-memory-pressure-erased-history.md)).

## 2026-12-17

### Added

- **Ephemeral live activity feed (`src/agent/types.ts`, `src/tui/loading.ts`, `src/tui/workspace-feed.ts`)**: streamed model `thinking` previews, tool-call preparation (`Preparing <tool>`), unloaded workbench tool loading (`Loading tool <name>`), transient retries, and live elapsed time in an ephemeral Workspace indicator that disappears cleanly once tool output or real text appears.

### Fixed

- **Empty `OBER (...)` blocks on whitespace-only streaming responses**: suppressed leading/whitespace-only streaming tokens (such as `\n\n` emitted after `</think>` by thinking models like `Qwen3.5-9B-MLX-4bit` on oMLX), trimmed stored assistant text in `ModelInvoker`, and extracted `WorkspaceFeedController` so tool-call and unloaded-tool steps no longer leave blank assistant headers in the TUI.

## 2026-12-16

### Added

- **oMLX provider (`src/models/omlx.ts`)**: added support for the local oMLX Apple Silicon inference server on the shared OpenAI-compatible client, with automatic `/v1` URL normalization (`providers.omlx.baseUrl`, `OMLX_BASE_URL`), non-chat model filtering, server-reported context windows, optional Bearer API key auth (`OMLX_API_KEY` or `~/.talice/auth.json`), and Model modal discovery/selection.
- **Tool Workbench architecture (`src/agent/workbench.ts`)**: replaced eager tool-schema injection with an on-demand workbench providing two tools — `search` (always available, the sole tool provided by default) and `dispose` (provided once tools are loaded) — with available core and plugin tool names listed as separated comma-separated strings at the end of the system prompt. Searched tools (plus plugin guidance) load dynamically for the next request, and `dispose` unloads tools when finished.
- **LLM context debug logger (`LlmDebugLogger`)**: dedicated JSONL debug logger (`ses_[hash].llm-debug.jsonl`) that records only LLM calls alongside the active user prompt, full `systemPrompt`, full `tools` schemas, full `messages` array, `ContextManager` budget/compaction stats, and provider responses/errors for inspecting context management behavior.
- **Local plugin system (`src/plugins/`)**: introduced an MCP-inspired local plugin protocol (agent-discoverable description and instructions, tool schema catalog, local execution backend without REST/networking, real-time `AsyncIterable` streaming, health checks, and `onEnable`/`onDisable` lifecycle hooks) with tool selection colocated in `src/plugins/tool-selection.ts` and persisted enable/disable/per-tool config in `~/.talice/config.json`.
- **FFmpeg plugin (`src/plugins/ffmpeg/`)**: extracted `ffmpeg_render`, `ffmpeg_compress_image`, and `probe_media` into the first built-in OBER plugin, enabled by default.
- **Plugins modal (`Plugins (p)`)**: added a split-panel Plugins modal in the header menu to inspect plugin descriptions/health, enable or disable plugins, and toggle individual plugin tools live in the agent context.
- **Ping provider**: a local LLM server with an OpenAI-compatible API, usable as the harness model. It has model discovery, a health check and a real context window from the server. You can configure it in `~/.talice` (`providers.ping.baseUrl`, `PING_BASE_URL`) and in the Model modal.
- **Plan approval workflow**: `PLAN.md` moves through `none → pending_approval → approved ↔ revision_pending`. Asset generation and rendering stay blocked until the user approves the plan through the new `request_plan_approval` tool. When the user asks for edits, the plan unlocks so the agent can revise it and ask for approval again.
- **`update_plan_tasks` tool**: ticks or unticks a single `PLAN.md` checkbox by index or by matching text, so the agent no longer rewrites the whole file.
- **`ffmpeg_compress_image` tool**: shrinks images so they fit the inline image limit for video models.
- **Project Files panel**: clicking an entry opens it with the OS default app, or shows it in the file explorer if there is no default app.
- **Plan panel**: shows `Awaiting Approval` and `Revision` in its title, and reads numbered checklists (`1. [ ]`).
- **Project Files panel**: an `[open]` link after the header opens the project folder in the file explorer.

### Changed

- `AgentLoop`, `ToolExecutor`, `Guardrails`, `PlanWorkflowController`, `ContextManager` compaction (`summary.ts`), and the TUI now run on the on-demand `ToolWorkbench` (`search` / `dispose`) by default, rejecting unloaded tool calls with coaching guidance, pruning disabled plugin tools live, and compacting old `search` schema responses down to tool names.
- `get_configured_models`, `ask_question`, and approved `request_plan_approval` now include workbench-aware `dispose` nudges (tailored to currently loaded planning tools) so small local models put back planning tools before execution.
- `ffmpeg_render` and FFmpeg plugin instructions now include a concise `lavfi` synthetic color + sine-tone example so small local models do not hallucinate invalid audio/video flags.
- Removed hardcoded FFmpeg/ffprobe references from `AgentLoop`, `project-rules.ts`, `PlanWorkflowController`, `get_configured_models`, `generate_media`, `DEFAULT_SYSTEM_PROMPT`, `ToolExecutionWidget`, and info modals; tools now declare `writePathArgs`, `sideEffects`, and `formatSummary` generically, and `AgentLoop` injects enabled plugin descriptions and tools dynamically.
- Prompt input: Enter now submits and Shift+Enter inserts a line break (Alt+Enter and Ctrl+J also insert one for terminals that don't report Shift). Ctrl+Enter and Ctrl+S still submit.
- Split the agent runtime into modules: `agent/context/` (estimate, sequence, summary, truncate, manager), `agent/loop/` (model invoker, tool executor, project rules) and `agent/plan/`.
- Moved the shared ffmpeg process handling into `ffmpeg-runner.ts`.
- The Vercel and Ping providers now share one `OpenAiCompatibleProvider` client.
- Tools now declare `sideEffects` (`none`, `interactive` or `mutating`), and the loop flags repeated read-only calls when nothing has changed in between.
- `generate_media` now refuses video input images over 180 KB and tells the agent to call `ffmpeg_compress_image`. It no longer transcodes them silently.

### Fixed

- **TUI text selection & automatic clipboard copy (`src/tui/selection-clipboard.ts`)**: selected text across the Workspace feed, Plan panel, header info, modals, and inputs now automatically copies to the clipboard via OpenTUI's native host clipboard with OSC 52 fallback (showing brief copy confirmation in the Workspace border), allows drag-selection to start from container padding/gaps/empty areas without stealing Prompt Input focus or breaking scrollbars, applies consistent theme selection colors, and clears active selection on `Esc`.
- **Empty `stop` crashes from dropped tool calls & `search` schema duplication**: `ModelInvoker` now retries empty `stop` responses transiently (default 2 retries) with a recovery hint listing currently callable tools and any unloaded tools mentioned in `thinking` (without polluting `AgentMemory`), and `search` now returns compact parameter summaries (`requiredParams`/`optionalParams`) instead of duplicating full JSON schemas already sent in `tools[]`. See [postmortem](postmortems/2026-12-16-empty-stop-dropped-tool-calls-and-schema-duplication.md).
- **Tool amnesia loop**: tool calls and their results are now kept in memory instead of being dropped after one step. Compaction keeps tool call/result groups together and preserves user prompts and `ask_question` answers. See [postmortem](postmortems/2026-12-13-tool-amnesia-loop-and-plan-approval-workflow.md).
- **User prompts evicted from memory**: `AgentMemory` now holds up to 1000 messages, always keeps the first user prompt, and never leaves a `tool` message without its call.
- **HeyGen video resolution**: resolution tiers (`480p`, `720p`→`768p`, `1080p`, `2k`) are now sent in `providerOptions.heygen.resolution`.
- **Vercel video request size**: oversized inline images no longer cause HTTP 413 errors from `/video-model/start`.

### Removed

- Hardcoded FFmpeg tools (`src/agent/tools/ffmpeg-runner.ts`, `ffmpeg-render.ts`, `ffmpeg-compress-image.ts`, `probe-media.ts`), replaced by the FFmpeg plugin in `src/plugins/ffmpeg/`.
- `guardrails/plan-guard.ts`, replaced by `agent/plan/`.

## 2026-12-13

### Added

- Persistent `~/.talice` config and auth store.
- Vercel AI Gateway provider, Ollama discovery and a Vercel media client.
- `get_configured_models` and `generate_media` agent tools.
- Interactive header menu with Model, About and Help modals.
- Plan panel placed in the top 70% of the screen, with a dynamic Project Files sidebar.
- `PlanPanel` for viewing `PLAN.md` progress.

### Changed

- Reworked the agent loop, memory management and context compaction.
- Only checkboxes can change in `PLAN.md` after it is created, and the system prompt is more detailed.

### Fixed

- The agent no longer stops silently at Ollama's 4096-token context limit ([postmortem](postmortems/2026-12-12-ollama-4096-context-silent-stop.md)).
- The context window no longer fills up without being compacted ([postmortem](postmortems/2026-12-13-context-overflow-without-compaction.md)).
- Fewer wasted agent steps, and the agent now knows which media models are configured ([postmortem](postmortems/2026-12-13-excessive-steps-and-unaware-media-models.md)).

## 2026-12-12

### Added

- `run_command` output now streams into the agent loop. `ToolExecutionWidget` and `CommandOutputBuffer` show live tool output in the TUI.

### Changed

- ffmpeg, probe and run-command tools decode stdout and stderr with `StringDecoder`.
