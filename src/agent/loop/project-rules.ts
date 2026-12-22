import { sep } from "node:path";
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
import { OBER_DATA_DIR } from "../session-store.ts";
import { isWorkbenchToolName, type ToolRegistry } from "../tools.ts";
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

/** Registers the project-scoped tool rules enforced by every AgentLoop. */
export function registerProjectRules(
  guardrails: Guardrails,
  deps: {
    projectDir: string;
    tools: ToolRegistry;
    planWorkflow: PlanWorkflowController;
    inspectPlanWrite: PlanWriteInspector;
  },
): void {
  const { projectDir, tools, planWorkflow } = deps;

  guardrails.addToolRule({
    name: "project-write-boundary",
    check: async (call) => {
      const writePathArgs = tools.get(call.name)?.writePathArgs;
      if (!writePathArgs || writePathArgs.length === 0) return ALLOWED;
      for (const pathArg of writePathArgs) {
        const targetPath = call.args[pathArg];
        if (typeof targetPath !== "string" || !targetPath) continue;
        const decision = await asDecision(() =>
          assertPathWithinProject(projectDir, targetPath, {
            allowRoot: false,
            action: "Write",
          }),
        );
        if (!decision.allowed) return decision;
      }
      return ALLOWED;
    },
  });

  guardrails.addToolRule({
    name: "session-data-boundary",
    check: async (call) => {
      for (const pathArg of tools.get(call.name)?.writePathArgs ?? []) {
        const targetPath = call.args[pathArg];
        if (typeof targetPath !== "string" || !targetPath) continue;
        const [dataDir, resolvedTarget] = await Promise.all([
          assertPathWithinProject(projectDir, OBER_DATA_DIR),
          assertPathWithinProject(projectDir, targetPath, { allowRoot: true }),
        ]);
        // File systems can ignore case, so `.OBER` may be the same folder.
        const root = dataDir.toLowerCase();
        const target = resolvedTarget.toLowerCase();
        if (target === root || target.startsWith(`${root}${sep}`)) {
          return {
            allowed: false,
            reason: `"${OBER_DATA_DIR}" holds OBER's session data and cannot be written by tools.`,
          };
        }
      }
      return ALLOWED;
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
      if (!planWorkflow.requiresApproval || isWorkbenchToolName(call.name)) {
        return ALLOWED;
      }
      const plan = await deps.inspectPlanWrite(call);
      return planWorkflow.checkToolExecution({
        toolName: call.name,
        isPlanTarget: plan.isPlan,
        sideEffects: tools.sideEffectsOf(call.name),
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
