import {
  DISPOSE_TOOL_NAME,
  SEARCH_TOOL_NAME,
  type ToolSideEffects,
} from "../tools.ts";
import type { PlanApprovalStatus } from "../types.ts";
import { isBareContinuationPrompt } from "../util.ts";
import type { PlanLockValidationResult } from "./checklist.ts";

export interface PlanWorkflowOptions {
  /** Whether explicit user approval is required (evaluated lazily). Default: true. */
  requireApproval?: () => boolean;
  /** Called whenever the status actually changes. */
  onChange?: (status: PlanApprovalStatus) => void;
}

/** Built-in non-mutating tools used as fallback when sideEffects is omitted. */
const CORE_NON_MUTATING_TOOLS = new Set([
  SEARCH_TOOL_NAME,
  DISPOSE_TOOL_NAME,
  "read_file",
  "list_files",
  "get_configured_models",
  "ask_question",
  "request_plan_approval",
]);

const BLOCKED_EXECUTION_REASONS: Record<
  Exclude<PlanApprovalStatus, "approved">,
  string
> = {
  none: "No approved PLAN.md exists yet. First write PLAN.md with the task checklist, then call request_plan_approval so the user can approve it before generating assets, writing files, or running commands. Use read-only inspection tools (such as list_files, read_file, and get_configured_models) to inspect the project meanwhile.",
  pending_approval:
    "PLAN.md is awaiting user approval. Call request_plan_approval to let the user approve (or revise) PLAN.md before generating assets, writing files, or running commands.",
  revision_pending:
    "The user requested edits or new work in this turn. First update PLAN.md via write_file to reflect the requested changes (keep valid completed [x] tasks checked and add/uncheck [ ] tasks for the edits), then call request_plan_approval before generating assets, writing files, or running commands.",
};

/**
 * Tracks the lifecycle of PLAN.md across turns:
 * - `none`: no PLAN.md exists yet.
 * - `pending_approval`: PLAN.md was drafted or revised and awaits user approval.
 * - `revision_pending`: user sent a substantive edit/new-work prompt while a
 *   PLAN.md already existed; PLAN.md is unlocked for updates and must be
 *   approved before executing new asset changes.
 * - `approved`: PLAN.md has been approved by the user; text is locked to
 *   checkbox-only updates and execution tools are unlocked.
 *
 * Satisfies `PlanToolAccess`, so it can be handed to tools directly.
 */
export class PlanWorkflowController {
  private _status: PlanApprovalStatus = "none";
  private hadApprovedPlan = false;

  constructor(private readonly options: PlanWorkflowOptions = {}) {}

  get status(): PlanApprovalStatus {
    return this._status;
  }

  get requiresApproval(): boolean {
    return this.options.requireApproval?.() ?? true;
  }

  private setStatus(next: PlanApprovalStatus): PlanApprovalStatus {
    if (next === "approved") this.hadApprovedPlan = true;
    if (next !== this._status) {
      this._status = next;
      this.options.onChange?.(next);
    }
    return next;
  }

  syncForTurnStart(options: {
    userPrompt: string;
    planExistsOnDisk: boolean;
  }): PlanApprovalStatus {
    if (!options.planExistsOnDisk) {
      this.hadApprovedPlan = false;
      return this.setStatus("none");
    }

    const isContinuation = isBareContinuationPrompt(options.userPrompt);

    if (!this.requiresApproval) {
      return this.setStatus(isContinuation ? "approved" : "revision_pending");
    }

    if (isContinuation) {
      // Bare "continue" resumes an already-approved plan (or a pre-existing
      // workspace plan), but never bypasses an unapproved draft.
      const canResume =
        this._status === "approved" ||
        this._status === "none" ||
        (this._status === "revision_pending" && this.hadApprovedPlan);
      return canResume ? this.setStatus("approved") : this._status;
    }

    // Substantive prompt while PLAN.md exists: keep drafting state if not yet
    // approved, otherwise unlock PLAN.md for the user-requested edits.
    return this._status === "pending_approval"
      ? this._status
      : this.setStatus("revision_pending");
  }

  /** An approval given on an abandoned timeline does not carry over. */
  resetAfterRewind(planExistsOnDisk: boolean): PlanApprovalStatus {
    this.hadApprovedPlan = false;
    return this.setStatus(planExistsOnDisk ? "pending_approval" : "none");
  }

  canModifyPlanText(): boolean {
    return this._status !== "approved";
  }

  onPlanWritten(options: { isCheckboxOnly: boolean }): PlanApprovalStatus {
    if (!this.requiresApproval) {
      return this.setStatus("approved");
    }
    // Creating a new plan or changing plan text requires (re-)approval.
    if (!options.isCheckboxOnly || this._status === "none") {
      return this.setStatus("pending_approval");
    }
    return this._status;
  }

  markApproved(): PlanApprovalStatus {
    return this.setStatus("approved");
  }

  markChangesRequested(): PlanApprovalStatus {
    return this.setStatus("pending_approval");
  }

  checkToolExecution(options: {
    toolName: string;
    isPlanTarget?: boolean;
    sideEffects?: ToolSideEffects;
  }): PlanLockValidationResult {
    if (!this.requiresApproval || this._status === "approved") {
      return { allowed: true };
    }
    const status = this._status;

    if (options.toolName === "update_plan_tasks") {
      if (status === "revision_pending") return { allowed: true };
      return {
        allowed: false,
        reason:
          status === "none"
            ? "No PLAN.md exists yet. Write PLAN.md and get user approval via request_plan_approval first."
            : "PLAN.md has not been approved by the user yet. Call request_plan_approval before executing or checking off tasks.",
      };
    }

    if (options.toolName === "write_file" && options.isPlanTarget) {
      return { allowed: true };
    }

    const isExecution =
      options.sideEffects !== undefined
        ? options.sideEffects === "mutating"
        : !CORE_NON_MUTATING_TOOLS.has(options.toolName);
    if (!isExecution) {
      return { allowed: true };
    }

    return { allowed: false, reason: BLOCKED_EXECUTION_REASONS[status] };
  }
}
