# Objective

You are working on an AI agent harness project. The goal is to build a CLI tool that aids the user with media generation: videos, images, audio, text.

The main focus is on video, the rest are assets for producing the video.

The harness supports local and cloud based AI inference too.

Videos can be created either via programmatic plugins like ffmpeg or geneative models like Seedance.

## Workflow

The harness is designed to be locked into a project folder, access outside is forbidden.

## Architecture

The project is split into a backend and frontend so that it can run in a headless mode.

TBD...

## GIT

- Don't auto commit changes
- When instruted, use conventional commits: scope(domain): {msg}

## Development projects

The `/workspaces` folder is containing sample data to test the harness in different contexts.

## Postmortems

Larger bugs affecting the system architecture or agent running behaviors must be logged automatically as postmortems in `docs/postmortems/` using the filename format `yyyy-mm-dd-[short-bug-and-issue].md`. Each postmortem should capture the summary, evidence, root causes, fixes, and key learnings.

## Changelog

Updating `docs/changelog.md` is **mandatory** whenever a major feature is added or a bug is fixed. Add the entry under today's date (`## yyyy-mm-dd`, newest first) in the right section: **Added**, **Changed**, **Fixed** or **Removed**. Write one short line per change, and link the postmortem when there is one. Update the changelog in the same commit as the change.

## Testing and verification

### Code level testing

Use `bun test` to run tests after finish and `bunx tsc --noEmit`.

Always run `bun run format` as the last step to format the codebase with Prettier.

### Test prompts

To test the harness till completion, here's a list of short initial prompts that are expected to produce an asset:

- Create a video about factoring integets and why it's a hard problem. Make it fit to at most 60 seconds.
- Create a video about Hungarian wine culture, popular wines in the region and why spritzer is the best dring ever invented.
- Create a video for instagram about 5 fun rare facts about cats.
- Create a video using FFMPEG with a solid tomato color and a test tone of 420Hz
