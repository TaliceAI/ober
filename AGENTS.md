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
- When instruted, use conventional commits

## Development projects

The `/workspaces` folder is containing sample data to test the harness in different contexts.

## Testing and verification

Use `bun test` to run tests after finish and `bunx tsc --noEmit`
