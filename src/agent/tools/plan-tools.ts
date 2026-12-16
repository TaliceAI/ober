import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  applyPlanTaskUpdates,
  LOCKED_PLAN_FILENAME,
  parsePlanCheckboxes,
  readExistingPlanContent,
  type PlanTaskUpdate,
} from "../plan/index.ts";
import type { AgentTool, ToolContext } from "../tools.ts";
import type { QuestionRequest } from "../types.ts";

const DISPOSABLE_PLANNING_TOOLS = [
  "ask_question",
  "get_configured_models",
  "request_plan_approval",
] as const;

function formatPlanningDisposeNudge(ctx: ToolContext): string {
  if (!ctx.workbench?.enabled) return "";
  const loaded = new Set(ctx.workbench.getLoadedTools());
  const disposable = DISPOSABLE_PLANNING_TOOLS.filter((name) =>
    loaded.has(name),
  );
  const targets =
    disposable.length > 0 ? disposable : ["request_plan_approval"];
  return ` Call dispose with {"tools": ${JSON.stringify(targets)}} to put back planning tools and free context.`;
}

export interface RequestPlanApprovalArgs extends Record<string, unknown> {
  summary?: string;
}

export const requestPlanApprovalTool: AgentTool<RequestPlanApprovalArgs> = {
  name: "request_plan_approval",
  description:
    "Present the current PLAN.md to the user for explicit approval before generating assets or executing commands. If the user requests changes, update PLAN.md and call this tool again.",
  category: "interaction",
  sideEffects: "interactive",
  parameters: {
    type: "object",
    properties: {
      summary: {
        type: "string",
        description:
          "Optional concise 1-3 sentence summary of the plan or what changed in the revised plan.",
      },
    },
  },
  async execute(args, ctx) {
    const projectDir = resolve(ctx.projectDir ?? process.cwd());
    const planContent = await readExistingPlanContent(projectDir);
    if (!planContent) {
      throw new Error(
        `Cannot request plan approval: ${LOCKED_PLAN_FILENAME} does not exist or is empty. Write ${LOCKED_PLAN_FILENAME} first.`,
      );
    }

    const tasks = parsePlanCheckboxes(planContent);
    const totalTasks = tasks.length;
    const completedTasks = tasks.filter((t) => t.checked).length;
    const pendingTasks = totalTasks - completedTasks;

    if (!ctx.askQuestion) {
      ctx.planControl?.markApproved();
      return {
        approved: true,
        status: "auto_approved",
        totalTasks,
        completedTasks,
        message: `No interactive question handler configured; plan auto-approved.${formatPlanningDisposeNudge(ctx)}`,
      };
    }

    const summary =
      typeof args.summary === "string" && args.summary.trim()
        ? `\n${args.summary.trim()}`
        : "";
    const taskCountNote =
      totalTasks > 0
        ? ` (${pendingTasks} pending / ${totalTasks} total task${totalTasks === 1 ? "" : "s"})`
        : "";

    const request: QuestionRequest = {
      id: `q_plan_${crypto.randomUUID().slice(0, 8)}`,
      question: `Review ${LOCKED_PLAN_FILENAME}${taskCountNote} in the Plan panel. Approve to start execution?${summary}`,
      type: "select",
      options: [
        {
          label: "Approve plan and start",
          description: "Lock PLAN.md and begin executing tasks",
          value: "approve",
        },
        {
          label: "Reject / stop for now",
          description: "Do not execute yet; wait for my next message",
          value: "reject",
        },
      ],
      allowCustomAnswer: true,
      customOptionLabel: "Request changes (type what to change)...",
    };

    const answer = await ctx.askQuestion(request, ctx.signal);
    // Decide on the chosen option's value, never on free text, so typing
    // "approve" as custom feedback is treated as feedback.
    const choice =
      answer.selectedOption?.value ??
      (answer.selectedIndex !== undefined
        ? request.options?.[answer.selectedIndex]?.value
        : undefined);

    if (answer.cancelled || choice === "reject") {
      ctx.planControl?.markChangesRequested();
      return {
        approved: false,
        status: "rejected",
        cancelled: Boolean(answer.cancelled),
        totalTasks,
        completedTasks,
        message:
          "User did not approve the plan. Stop execution and wait for the user's next instructions.",
      };
    }

    if (choice === "approve") {
      ctx.planControl?.markApproved();
      return {
        approved: true,
        status: "approved",
        totalTasks,
        completedTasks,
        message: `Plan approved and locked. Execute the tasks now and tick checkboxes with update_plan_tasks as each task finishes.${formatPlanningDisposeNudge(ctx)}`,
      };
    }

    // User supplied custom feedback requesting changes to the plan
    ctx.planControl?.markChangesRequested();
    return {
      approved: false,
      status: "changes_requested",
      feedback: answer.answer,
      totalTasks,
      completedTasks,
      message:
        "User requested changes to PLAN.md. Update PLAN.md via write_file to incorporate the feedback, then call request_plan_approval again.",
    };
  },
};

export interface UpdatePlanTasksArgs extends Record<string, unknown> {
  updates: PlanTaskUpdate[];
}

export const updatePlanTasksTool: AgentTool<UpdatePlanTasksArgs> = {
  name: "update_plan_tasks",
  description:
    "Tick or untick task checkboxes ([ ] <-> [x]) in PLAN.md cleanly without rewriting the whole file. Always use this tool to mark tasks complete as you finish them.",
  category: "filesystem",
  parameters: {
    type: "object",
    properties: {
      updates: {
        type: "array",
        description:
          "List of checkbox updates to apply to PLAN.md. Identify each task by 1-based taskIndex or a unique substring match.",
        items: {
          type: "object",
          properties: {
            taskIndex: {
              type: "number",
              description: "1-based index of the task checkbox in PLAN.md.",
            },
            match: {
              type: "string",
              description:
                "Unique case-insensitive substring of the task text (alternative to taskIndex).",
            },
            completed: {
              type: "boolean",
              description: "True to mark [x], false to mark [ ].",
            },
          },
          required: ["completed"],
        },
      },
    },
    required: ["updates"],
  },
  async execute(args, ctx) {
    if (!Array.isArray(args.updates) || args.updates.length === 0) {
      throw new Error(
        "Missing required argument: updates must be a non-empty array",
      );
    }

    const projectDir = resolve(ctx.projectDir ?? process.cwd());
    const existing = await readExistingPlanContent(projectDir);
    if (!existing) {
      throw new Error(
        `Cannot update tasks: ${LOCKED_PLAN_FILENAME} does not exist or is empty.`,
      );
    }

    const result = applyPlanTaskUpdates(existing, args.updates);
    const planPath = resolve(projectDir, LOCKED_PLAN_FILENAME);
    await writeFile(planPath, result.content, "utf8");

    return {
      path: planPath,
      updated: result.updated,
      completedTasks: result.completedTasks,
      totalTasks: result.totalTasks,
      remainingTasks: result.remainingTasks,
    };
  },
};
