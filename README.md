# Talice OBER

AI harness for **Talice AI** built for media generation.

## Project status

We are in active development, there's no current compiled binary yet nor install script. Pre-alpha version, use at your own risk.

## Project Goals

Talice OBER is a batteries-included media generation harness designed to autonomously produce videos end to end by orchestrating:

- **Multiple Rendering Techniques**: Combining programmatic compositing, motion graphics, and generative video pipelines into cohesive outputs.
- **Multi-Modal AI Models**: Integrating AI models across **video**, **text** (scripting, storyboarding, prompting), and **audio** (voiceover, music, sound effects).
- **Autonomous Workflows**: Providing a CLI-first harness that handles asset generation, synchronization, rendering, and assembly with minimal manual intervention.

## Getting Started

Install dependencies:

```bash
bun install
```

Run the project:

```bash
bun dev
```

### Sessions

OBER saves each session in `.ober/sessions/` inside the project folder, including full command output. Git ignores the folder.

```bash
bun dev --resume              # continue the latest session
bun dev --resume ses_1a2b3c4d # continue a specific session
```

In the prompt, `/compact` summarizes the session to free up context, `/compact run_command` shortens matching steps, and `/rewind` returns to an earlier message.

## Tech Stack

- Runtime: [Bun](https://bun.sh)
- Language: TypeScript
