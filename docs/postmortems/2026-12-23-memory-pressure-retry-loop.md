# Postmortem: Memory Pressure Retries Repeated on Every Step

- **Date:** 2026-12-23 (incident 2026-12-22 21:16 to 2026-12-23 00:58, local time)
- **Area:** `SessionContext`, `ModelInvoker`, ffmpeg plugin, compactors
- **Affected Session:** `temp/ses_dc955de5.log` (`ollama:mimo-v2.6:9b`, 16 GB Mac)
- **Status:** Main causes fixed, further fixes proposed

## Summary

A request for a 5-second test pattern with a tone ran for 3 h 42 min and was then closed by the user. No video with both 5 seconds of picture and sound was produced.

Ollama ran out of GPU memory once the prompt passed roughly 16,000 tokens. OBER shortened the request and continued, but went back to the full history on the next step. Every later step therefore began with a request that was bound to crash. Meanwhile the model kept repeating one ffmpeg mistake.

## Evidence

From `~/.ollama/logs/server.log` and the session logs:

- 35 requests failed with `[METAL] Command buffer execution failed: Insufficient Memory`. They took about 89 minutes.
- The first crash was at step 25. From then on, the first request of all 25 steps crashed.
- The largest prompt processed from scratch was 15,986 tokens. Every prompt from 16,677 tokens up crashed, usually after 14,336 processed tokens. With a warm cache, 17,204 tokens still worked.
- Full requests grew from 20,202 to 44,463 tokens while they kept failing.
- Before the first crash, steps reused the prompt cache and mostly took 9 to 60 seconds. Each crash unloaded the model, so every later request started without a cache and successful ones took 1.5 to 4.7 minutes.
- From step 39, the first retry crashed too. OBER estimated 15,338 tokens where Ollama counted 18,708. Only the second retry fit, with 7 to 18 messages left.
- 16 of 27 ffmpeg runs (23 through `ffmpeg_render`, 4 through a script) failed because output options such as `-c:v libx264` came before `-i test_tone.wav`.
- The Mac also went to sleep for part of the run, which adds to the total time but not to the failures.
- ffmpeg results are 55% of the stored session text. The version banner alone is 24%.

## Root Causes

1. **The shortened view is dropped after one request.** `SessionContext.prepare()` does not install a view made for `pressure`. This came with the fix for the [previous incident](2026-12-22-memory-pressure-erased-history.md). The design says to return to the full view on the next _turn_, but the code does so on the next _step_.
2. **Token estimates are too low for command output.** The full requests were underestimated by 25–30% late in the run. Estimates are only calibrated from successful requests, so crashes teach nothing.
3. **ffmpeg errors hide their cause.** The banner is kept and the useful line is cut. The model saw `ffmpeg version 9.1 Copyright ... Decoder not found`, without `Unknown decoder 'libx264'`. That message is itself misleading: the real problem is option order.
4. **Failed commands look successful.** `run_command` returns `ok: true` with exit code 234, so its digest line reads `ok (exitCode=234)` and it is not tagged `error`.
5. **Nothing stops a repeated failure.** The same error came back for hours without OBER stopping or asking the user.

6. **The model lost sight of the plan.** Six shortened requests between steps 39 and 48 were checked, and none contained the task list. The prompt only said that the plan was approved.

The model also made mistakes of its own. It ticked "Verify output file" although it had noticed that the video had a single frame, and it ticked the frame task before rendering anything.

## Fixes

1. The shorter view stays in use until the turn ends. The stored history and the requested context window are unchanged. The next turn starts with the full history again, so a long session can still hit one or two memory errors per turn.
2. While an approved plan is carried out, the model gets the current `PLAN.md` tasks and details whenever they change, and compaction keeps the latest list. `write_file` can no longer mark tasks as done.
3. `ffmpeg_render` takes inputs, filter, output options and output as separate fields, so options cannot end up in front of the wrong file. Raw `args` still work, and order errors include a hint.
4. The ffmpeg version banner is no longer part of results and errors.

A test runs 25 steps against a model that rejects long prompts and checks that only a few requests fail.

## Proposed Next

1. Treat a non-zero exit code of `run_command` as a failure in tags and digests.
2. Ask the user how to continue after several identical failures.
3. Accept a tick only after a successful tool call.
4. Tell the model which ffmpeg filters are missing. The installed build has no `drawtext`, `subtitles` or `ass`.
5. Keep the guidance of loaded tools in the prompt instead of the history, where it is removed first.

## Key Learnings

- A retry that works must influence the next request, or the same failure is paid for on every step.
- Separating stored history from the model's view was right. The mistake was how long the shorter view lasted.
- Repeated errors need a limit, especially with slow local models.
