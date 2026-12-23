import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { assertPathWithinProject } from "../guardrails/path-guard.ts";
import {
  assertPlanWriteAllowed,
  dropNewTicks,
  inspectPlanWrite,
} from "../plan/index.ts";
import type { AgentTool } from "../tools.ts";

export interface WriteFileArgs extends Record<string, unknown> {
  path: string;
  content: string;
  append?: boolean;
}

export const writeFileTool: AgentTool<WriteFileArgs> = {
  name: "write_file",
  description:
    "Create, overwrite, or append UTF-8 text to a file inside the project directory (useful for scripts, storyboards, subtitles, or shot lists). Writing outside the project directory is forbidden.",
  category: "filesystem",
  writePathArgs: ["path"],
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Destination file path within the project directory.",
      },
      content: {
        type: "string",
        description: "Text content to write to the file.",
      },
      append: {
        type: "boolean",
        description:
          "If true, append to the end of the file instead of overwriting. Defaults to false.",
      },
    },
    required: ["path", "content"],
  },
  async execute(args, ctx) {
    if (!args.path || typeof args.path !== "string") {
      throw new Error("Missing required argument: path");
    }
    if (typeof args.content !== "string") {
      throw new Error("Missing required argument: content");
    }

    const projectDir = resolve(ctx.projectDir ?? process.cwd());
    const filePath = await assertPathWithinProject(projectDir, args.path, {
      allowRoot: false,
      action: "Write",
    });
    const canModifyPlan = ctx.planControl?.canModifyPlanText() ?? false;
    await assertPlanWriteAllowed(projectDir, args.path, args.content, {
      append: Boolean(args.append),
      allowPlanMutation: canModifyPlan,
    });

    let { content } = args;
    let dropped = 0;
    if (canModifyPlan) {
      const plan = await inspectPlanWrite(projectDir, args.path);
      if (plan.isPlan) {
        ({ content, dropped } = dropNewTicks(plan.existing, content));
      }
    }
    await mkdir(dirname(filePath), { recursive: true });

    if (args.append) {
      await appendFile(filePath, content, "utf8");
    } else {
      await writeFile(filePath, content, "utf8");
    }

    return {
      path: filePath,
      bytesWritten: Buffer.byteLength(content, "utf8"),
      mode: args.append ? "append" : "write",
      ...(dropped > 0
        ? {
            note: `${dropped} task(s) were unticked, because writing the plan does not complete them. After approval, tick each task with update_plan_tasks once its work is done.`,
          }
        : {}),
    };
  },
};
