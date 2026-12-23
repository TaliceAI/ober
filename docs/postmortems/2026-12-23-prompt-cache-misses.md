# Postmortem: Prompt cache lost on plan approval and tool loading

- **Date:** 2026-12-23
- **Component:** `AgentLoop`, `ToolWorkbench`, `ModelInvoker`
- **Affected Session:** `ses_de335309` (`ollama:mimo-v2.6:9b`)
- **Status:** Fixed

## Summary

With a local model, OBER regularly showed nothing for 1 to 2 minutes. Most of that time the model server was reading the whole prompt again, because OBER had changed text near its start.

## Evidence

From `~/.ollama/logs/server.log`:

- After the plan was approved at 03:11:47, Ollama logged `cache miss total=11937 matched=1690 cached=0`. Reading the prompt took 1 min 52 s of a 2 min 8 s request.
- There were four such misses between 03:02 and 03:12, for prompts of 7,775 to 11,937 tokens. None of the matching tokens were reused.
- Requests with a cache hit read 70 to 2,417 new tokens instead.
- Another step took 4 minutes with only 3 seconds of reading. The model was generating, and its `write_file` call contained all 8 prompts. The feed showed nothing new during that time.

## Root Causes

1. **The plan status was part of the system prompt**, so drafting and approving a plan changed the prompt near its start.
2. **`search` and `dispose` change the tool list**, which also comes before the messages.
3. **The feed could not tell reading, thinking and writing apart.** Ollama appears to send a tool call only once it is complete.

## Fixes

1. The plan status is sent as a reminder at the end of the history, only when it changes.
2. Local providers (`ModelProvider.local`) get all tool schemas from the start, about 2,600 tokens in total. `search` and `dispose` are only used with cloud models or when configured.
3. After 3 seconds of silence the feed shows "Reading context" with the prompt size, or "Writing" once there was output.

A test runs a plan from draft to finished task and checks that every request starts with the previous one.

## Remaining Limits

Compaction, enabling or disabling a plugin, and changing media models still change earlier parts of the prompt, so the next request is read in full.

## Key Learnings

- For local models, a stable prompt start matters more than a short prompt.
- State that changes during a turn belongs at the end of the history.
