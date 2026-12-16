import type {
  GuardrailDecision,
  Guardrails,
} from "../guardrails/guardrails.ts";
import { assertSafeCommandExecution } from "../guardrails/command-guard.ts";
import { assertPathWithinProject } from "../guardrails/path-guard.ts";
import {
  inspectPlanWrite,
  validatePlanCheckboxOnlyUpdate,
  type PlanWorkflowController,
  type PlanWriteInspection,
} from "../plan/index.ts";
import type { ToolCall } from "../types.ts";
import { errorMessage } from "../util.ts";

export type PlanWriteInspector = (
  call: ToolCall,
) => Promise<PlanWriteInspection>;

const NOT_A_PLAN_WRITE: PlanWriteInspection = { isPlan: false, existing: null };

/**
 * Memoizes PLAN.md inspection per tool call object, so guard rules and the
 * tool executor share one path resolution + read, taken *before* the write.
 */
export function createPlanWriteInspector(
  projectDir: string,
): PlanWriteInspector {
  const cache = new WeakMap<ToolCall, Promise<PlanWriteInspection>>();
  return (call) => {
    if (call.name !== "write_file") return Promise.resolve(NOT_A_PLAN_WRITE);
    let pending = cache.get(call);
    if (!pending) {
      pending = inspectPlanWrite(projectDir, call.args.path);
      cache.set(call, pending);
    }
    return pending;
  };
}

async function asDecision(
  check: () => Promise<unknown>,
): Promise<GuardrailDecision> {
  try {
    await check();
    return { allowed: true };
  } catch (err) {
    return { allowed: false, reason: errorMessage(err) };
  }
}

const ALLOWED: GuardrailDecision = { allowed: true };

/** Tools that write files, and the argument holding the destination path. */
const WRITE_PATH_ARGS: Record<string, string> = {
  write_file: "path",
  generate_media: "outputPath",
  ffmpeg_compress_image: "outputPath",
};

/** Registers the project-scoped tool rules enforced by every AgentLoop. */
export function registerProjectRules(
  guardrails: Guardrails,
  deps: {
    projectDir: string;
    planWorkflow: PlanWorkflowController;
    inspectPlanWrite: PlanWriteInspector;
  },
): void {
  const { projectDir, planWorkflow } = deps;

  guardrails.addToolRule({
    name: "project-write-boundary",
    check: (call) => {
      const pathArg = WRITE_PATH_ARGS[call.name];
      const targetPath = pathArg ? call.args[pathArg] : undefined;
      if (typeof targetPath !== "string" || !targetPath) return ALLOWED;
      return asDecision(() =>
        assertPathWithinProject(projectDir, targetPath, {
          allowRoot: false,
          action: "Write",
        }),
      );
    },
  });

  guardrails.addToolRule({
    name: "plan-immutability",
    check: async (call) => {
      if (call.name !== "write_file" || planWorkflow.canModifyPlanText()) {
        return ALLOWED;
      }
      if (typeof call.args.content !== "string") return ALLOWED;
      const plan = await deps.inspectPlanWrite(call);
      if (!plan.isPlan || !plan.existing) return ALLOWED;
      return validatePlanCheckboxOnlyUpdate(plan.existing, call.args.content, {
        append: Boolean(call.args.append),
      });
    },
  });

  guardrails.addToolRule({
    name: "plan-approval-gate",
    check: async (call) => {
      if (!planWorkflow.requiresApproval) return ALLOWED;
      const plan = await deps.inspectPlanWrite(call);
      return planWorkflow.checkToolExecution({
        toolName: call.name,
        isPlanTarget: plan.isPlan,
      });
    },
  });

  guardrails.addToolRule({
    name: "project-rm-boundary",
    check: (call) => {
      if (call.name !== "run_command") return ALLOWED;
      const command = call.args.command;
      if (typeof command !== "string" || !command) return ALLOWED;
      const cwd = typeof call.args.cwd === "string" ? call.args.cwd : undefined;
      return asDecision(() =>
        assertSafeCommandExecution(projectDir, command, cwd),
      );
    },
  });
}
