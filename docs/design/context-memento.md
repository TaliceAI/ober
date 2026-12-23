# Design: Memento-based context and memory

- **Status:** Implemented (all four phases)
- **Date:** 2026-12-22
- **Replaces:** `AgentMemory` (`src/agent/memory.ts`) and `ContextManager` (`src/agent/context/manager.ts`, `summary.ts`)

## Summary

The session becomes an append-only **ledger** of tagged entries that is never compacted. What the model sees is a **view** over that ledger, and each view is saved as an immutable **memento**. Compressing means creating a new memento that shows some entries at a lower level of detail. The originals stay in the ledger, so any compression can be undone.

The context window comes from the loaded model. There is no default value anywhere.

## Why change

Findings from the current code and 43 session logs in `workspaces/`:

1. **Compaction destroys history.** `ModelInvoker.commitCompaction` calls `memory.replaceMessages()`, so the originals are gone. Moving to a model with a larger window cannot bring them back.
2. **A memory shortage wiped a session.** In `workspaces/ff5/ses_1e17e8de.log` (2026-12-16 19:04:37), oMLX rejected a 13,026-token prompt because the machine was low on RAM. `isContextOverflowError` read that as a context overflow. Two retries permanently reduced 73 messages to 1, with a window that was not full.
3. **The window is wrong at startup.** Discovery only runs when the Model modal opens, so a launch uses the hardcoded default. The logs show the same model with two windows:

   | Model                                   | At default | As reported |
   | --------------------------------------- | ---------: | ----------: |
   | `omlx:Qwen3.5-9B-MLX-4bit`              |     32,768 |     262,144 |
   | `omlx:gemma-4-e2b-it-4bit`              |     32,768 |     131,072 |
   | `vercel:deepseek/deepseek-v4.1-flash-*` |    128,000 |   1,048,576 |

   Ollama has no window discovery at all and always uses 32,768 unless `OLLAMA_NUM_CTX` is set.

4. **Tool results are most of the content.** They are about 84% of logged characters: `run_command` 42%, `read_file` 24%, `probe_media` 11%. User prompts are under 0.3%. (Measured on logged payloads capped at 8,000 characters each, before compaction or resending.)

Finding 4 shapes the compression order: trimming tool results without an LLM recovers most of the space, and keeping every user message verbatim costs almost nothing.

## Pattern

Memento covers saving and restoring state. It does not say how to compress, so it is paired with Strategy:

| Role           | Class            | Responsibility                                                       |
| -------------- | ---------------- | -------------------------------------------------------------------- |
| **Originator** | `SessionContext` | Owns the ledger and current view; creates and restores mementos      |
| **Memento**    | `ContextMemento` | Immutable view: which entries are shown, and at which level          |
| **Caretaker**  | `MementoStore`   | Keeps mementos and their lineage; never reads their contents         |
| **Strategy**   | `Compactor`      | One per compression level; turns entries into a smaller form         |
| **Planner**    | `ContextPlanner` | Chooses levels to fit the budget; pure function, no I/O or LLM calls |

A memento holds entry ids and levels, not message copies. This follows the "snapshot bloat" rule in the architecture notes and keeps each memento small.

This is the Memento half of the Blackboard + Memento architecture. A blackboard can later be added next to the ledger without changing it.

## Data model

### Ledger entries

An entry is one **atomic exchange**: a user message, an assistant message, or an assistant message with all its tool results. Tool calls can never be separated from their results, so most of `sanitizeMessageSequence` becomes unnecessary.

```ts
interface LedgerEntry {
  readonly id: string;
  readonly seq: number; // position in the ledger
  readonly messages: readonly AgentMessage[]; // full, never edited
  readonly tags: ReadonlySet<Tag>;
}
```

### Tags

```ts
type Tag =
  | "user"
  | "assistant"
  | "decision" // ask_question answers, plan approval results
  | "plan" // reads and writes of PLAN.md
  | "asset" // produced or changed a media file
  | "reminder" // state from the harness, replaced by a newer one
  | "error" // a tool call failed
  | "noise" // workbench search/dispose
  | "read" // every tool call was read-only
  | "note" // harness notes to the agent
  | `tool:${string}`
  | `path:${string}`;

interface TagQuery {
  all?: Tag[];
  any?: Tag[];
  none?: Tag[];
}
```

Tags are assigned once, on append, from the message role, tool names, arguments, results, and each tool's declared side effects. Letting tools add their own tags can come later.

Two properties are computed at planning time, because they change as the session grows:

- **Pinned:** `user` and `decision` content is never dropped or paraphrased. In an exchange with several tool calls, only the decision result is pinned.
- **Superseded:** a read made stale by a later write to the same path, or repeated by a later identical call.

### Compression levels

| Level | Name    | Content                                                    | LLM | Applies to |
| ----- | ------- | ---------------------------------------------------------- | --- | ---------- |
| 0     | Full    | Original messages                                          | No  | One entry  |
| 1     | Trimmed | Long arguments and results shortened to key fields         | No  | One entry  |
| 2     | Digest  | One line per call: tool, status, path                      | No  | One entry  |
| 3     | Summary | Prose summary of a span: goals, findings, failures, assets | Yes | Many       |
| 4     | Omitted | Not sent; still in the ledger                              | No  | One entry  |

Levels 1 and 2 are always built from the original entries, so repeated passes do not degrade them. Level 3 is a running summary: each new one is made from the previous summary and the original entries that aged since. Re-reading the whole session for every summary would be slow on local models. The cost is that details can fade from the summary over many passes; the ledger still has them.

### Memento

```ts
interface ContextMemento {
  readonly id: string;
  readonly parentId?: string;
  readonly createdAt: number;
  readonly reason:
    | "start"
    | "turn"
    | "budget"
    | "overflow"
    | "model-change"
    | "manual"
    | "restore";
}

// Private to SessionContext, linked to the memento through a WeakMap
interface View {
  throughSeq: number; // newer entries are shown at level 0
  segments: Array<{ seq: number; level: Level; maxChars?: number }>;
  summaryId?: string; // summary shown for segments at level 3
}
```

Runs of digested entries are joined into one message, with the user messages between them quoted in full.

A **reminder**, such as the plan status and the task list in `PLAN.md`, is an entry that is added only when its text changes. Compaction always keeps the latest and leaves out older ones first. Placing it at the end of every request instead was tried: some local models can only continue from the exact end of an earlier request, so each step lost the whole prompt cache.

Between compactions, new entries are appended to the current view. A `turn` memento marks each user message for rewinding, but does not change the view. The prompt prefix therefore stays identical, which preserves the KV cache on local servers. The system prompt and the tool list come before all messages, so they must not change between steps either: changing state goes into a reminder, and local models get all tools from the start.

## Operations

```ts
class SessionContext {
  append(messages: AgentMessage[], tags?: Iterable<Tag>): LedgerEntry[];
  prepare(input: PrepareInput): PreparedRequest;
  query(filter: TagQuery): LedgerEntry[];
  compact(filter: TagQuery, level: Level): ContextMemento;
  pendingSummary(shape: RequestShape): SummaryRequest | undefined;
  addSummary(request: SummaryRequest, text?: string): boolean;
  setLimits(limits: ModelLimits): void;
  save(reason?: MementoReason): ContextMemento;
  restore(memento: ContextMemento, mode: "expand" | "rewind"): ContextMemento;
}
```

`compact({ any: ["tool:run_command"] }, Level.Digest)` is the on-demand tag filter: it reduces every old command result to one line.

### Fitting the budget

`prepare()` sends the current view if it is under the trigger. Otherwise the planner applies these steps, oldest entries first, and stops once the view reaches the target:

1. Omit `noise` and superseded entries.
2. Trim older entries (level 1).
3. Digest older entries (level 2).
4. Replace the entries covered by the LLM summary (level 3).
5. If there is no summary or the view is still too large, omit the oldest unpinned entries.
6. Only if the request is above the hard limit, shrink recent work step by step.

The recent tail is protected, measured as a share of the target size instead of a fixed four groups. If pinned content alone exceeds the context window, the turn fails with a clear error. The system prompt is no longer silently truncated.

### LLM summaries

`prepare()` stays synchronous. Before each request, `ModelInvoker` asks `pendingSummary()` whether one is needed, calls the model, and stores the result with `addSummary()`.

- They run only when steps 1–3 are not enough and enough new work has aged, or on `/compact`. Retries after an overflow or memory error never wait for one.
- They use the active harness model, with no tools. The input is split if it exceeds that model's window.
- User messages and decisions are placed next to the summary verbatim, so the LLM cannot lose them.
- A summary is rejected if it is empty, truncated, or larger than what it replaces. The planner then moves to step 5.
- With an unknown window, only `/compact` creates summaries.
- Cost counts toward the session budget, and the user's abort signal applies.

### Restoring

Both modes create a new memento with a `parentId`; history is never rewritten.

- **Expand** keeps the whole timeline and shows it in more detail. The same happens automatically when the model changes to a larger window. The KV cache is lost on a model change anyway, so it adds no cache cost.
- **Rewind** returns to an earlier point and hides later entries. It does not undo files, spending or remote jobs, so it adds a note telling the agent to check the project folder. If `PLAN.md` exists, it needs approval again. `/rewind` lists the user messages that can be returned to.

### Persistence

`SessionStore` writes one append-only JSONL file per session, `.ober/sessions/<session id>.jsonl`, with four record types: `session` (format version), `entry`, `summary` and `memento`. Mementos store ranges of entries, so they stay small.

- The file is created with the first message. Every change is written immediately, so a crash loses at most the last line; a partial last line is removed on resume.
- `.ober/.gitignore` keeps the folder out of git. File tools cannot write to it, but `run_command` is not restricted.
- Files contain full tool output, so they can hold anything a command printed.
- If a write fails, the user is told once and the session continues unsaved.
- Do not open the same session in two OBER windows; there is no locking.
- `--resume` rebuilds the ledger, summaries, mementos and current view. Spending and plan approval start fresh.

## Model limits

_Implemented in phase 1._ `ModelProvider.contextWindow` is the value reported for the loaded model, or undefined when unknown. `ModelSelectionService.resolveContextWindow()` looks it up in the background at startup, on model selection, and before a turn if it is still unknown.

| Provider | Source                                                                              |
| -------- | ----------------------------------------------------------------------------------- |
| Vercel   | `context_window` and `max_tokens` from `/models`                                    |
| oMLX     | Context fields from `/models`                                                       |
| Ping     | Context fields from `/models`                                                       |
| Ollama   | `/api/show`: the Modelfile's `num_ctx` if set, otherwise the model's context length |

**Unknown window.** The header shows `!CTX` next to the model name. Turns still run, but OBER compacts only when the provider reports an overflow or a truncated response. A setting to enter the window by hand comes later.

**Ollama memory.** OBER requests the reported window through `num_ctx`. That is the model's maximum, which may need more memory than the machine has. `OLLAMA_NUM_CTX` or a `num_ctx` in the Modelfile lowers it.

### Budgets

All limits are shares of the resolved window (`budget.ts`):

| Limit                   | Size                                                                  |
| ----------------------- | --------------------------------------------------------------------- |
| Compaction trigger      | 75% of the message budget                                             |
| Compaction target       | 30% of the message budget                                             |
| Recent work kept intact | 30% of the target                                                     |
| One tool result         | 12% of the input budget (8,000 characters when the window is unknown) |

The target is a trade-off between detail and local KV cache reuse. Replaying 43 session logs at a 32K window, a 45% target compacted 230 times and 30% compacted 164 times, with little gain below that.

One absolute limit stays: a cap on generated tokens. It bounds how long a local model can loop, as in the 30-minute incident, and is unrelated to context size. It stays a provider setting (`maxOutputTokens`).

### Memory pressure is not overflow

Provider errors are split into two types:

- **`context_overflow`:** the window was exceeded. Compact and retry.
- **`memory_pressure`:** the server ran out of RAM, for example oMLX's `prefill_memory_exceeded`. Retry with a smaller temporary view, tell the user, and keep that view until the turn ends. Going back earlier would repeat the error on every step. The view is not saved as a memento.

## Code layout

```text
src/agent/context/
  session-context.ts          Originator
  ledger.ts                   Append-only entries and tag queries
  tags.ts                     Tag types and assignment
  memento.ts                  ContextMemento and MementoStore
  view.ts                     Levels, and rendering a view into messages
  planner.ts                  Chooses levels to fit the budget
  budget.ts                   Limits to token budgets
  estimate.ts, sequence.ts, truncate.ts
  records.ts                  Storage format of entries, summaries and mementos
  compactors/                 trim.ts, digest.ts, summarize.ts
src/agent/session-store.ts    Reads and writes `.ober/sessions/`
```

`ModelInvoker` calls `prepare()` and `ToolExecutor` calls `append()`. Neither changes stored history.

## Delivery

Each phase can be merged on its own:

1. **Model limits (done).** Windows resolved at startup, defaults removed, memory errors separated from overflow. Fixes finding 3, and finding 2 for memory errors.
2. **Ledger, tags and mementos (done).** Levels 0, 1, 2 and 4, plus automatic expansion on model change. `AgentMemory` and `ContextManager` are removed. Fixes findings 1 and 2.
3. **LLM summaries (done).** Level 3 and `/compact` in the TUI.
4. **Persistence (done).** The ledger and mementos are saved to disk, with `--resume` and `/rewind`.

The incident in finding 2 is covered in `docs/postmortems/2026-12-22-memory-pressure-erased-history.md`.

### Key tests

- The ledger is identical before and after any number of compactions.
- Compact on a small window, switch to a large one: the full history returns.
- The oMLX memory error leaves the saved view unchanged on the next turn.
- User messages and decisions appear verbatim at every level.
- Below the trigger, each request starts with the exact messages of the previous one.
- An unknown window never falls back to a number.
- A failed or oversized LLM summary still produces a request that fits.

## Decisions

1. **Ollama sizing:** use the context size Ollama reports for the model.
2. **Unknown window:** show `!CTX` next to the model name; add a setting later.
3. **Summary model:** the active harness model.
4. **Storage:** `.ober/sessions/` in the project folder, ignored by git.
