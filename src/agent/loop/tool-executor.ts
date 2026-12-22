import {
  createMessage,
  tagToolCalls,
  type SessionContext,
} from "../context/index.ts";
import type { Guardrails } from "../guardrails/guardrails.ts";
import type { SessionLogger } from "../logger.ts";
import {
  validatePlanCheckboxOnlyUpdate,
  type PlanWorkflowController,
  type PlanWriteInspection,
} from "../plan/index.ts";
import type {
  MediaRuntimeAccess,
  PluginRuntimeAccess,
  ToolContext,
  ToolRegistry,
} from "../tools.ts";
import type {
  AgentEvent,
  AgentMessage,
  AskQuestionHandler,
  ToolCall,
  ToolResult,
} from "../types.ts";
import { safeJsonStringify, stableStringify } from "../util.ts";
import type { ToolWorkbench } from "../workbench.ts";
import type { PlanWriteInspector } from "./project-rules.ts";

export interface ToolExecutorDeps {
  projectDir: string;
  sessionId: string;
  tools: ToolRegistry;
  workbench: ToolWorkbench;
  guardrails: Guardrails;
  session: SessionContext;
  planWorkflow: PlanWorkflowController;
  inspectPlanWrite: PlanWriteInspector;
  logger?: SessionLogger;
  emit: (event: AgentEvent) => void;
  askQuestion: (step: number) => AskQuestionHandler | undefined;
  mediaRuntime: () => MediaRuntimeAccess | undefined;
  pluginRuntime: () => PluginRuntimeAccess | undefined;
}

const DUPLICATE_READ_NOTE =
  "Duplicate read-only call: you already fetched this exact result earlier in this turn with no file modifications since. Use the existing data in history and move on to the next step.";

const INTERRUPTED_ERROR = "Tool execution was interrupted before completing.";

function toolMessage(call: ToolCall, content: string): AgentMessage {
  return createMessage("tool", content, {
    toolCallId: call.id,
    toolName: call.name,
  });
}

function withNote(output: unknown, note: string): unknown {
  return output && typeof output === "object" && !Array.isArray(output)
    ? { ...(output as Record<string, unknown>), _note: note }
    : { value: output, _note: note };
}

/**
 * Executes one model step's tool calls: guardrail checks, execution, plan
 * workflow sync, duplicate read detection, and committing the complete
 * assistant(toolCalls) + tool results exchange to the session atomically.
 */
export class ToolExecutor {
  /** Read-only call signatures seen since the last mutation in this turn. */
  private readonly seenReadOnlyCalls = new Map<string, number>();

  constructor(private readonly deps: ToolExecutorDeps) {}

  startTurn(): void {
    this.seenReadOnlyCalls.clear();
  }

  async executeAll(
    step: number,
    assistantText: string,
    toolCalls: ToolCall[],
    signal?: AbortSignal,
  ): Promise<void> {
    const assistantMessage = createMessage("assistant", assistantText, {
      toolCalls,
    });
    this.deps.emit({ type: "message", message: assistantMessage });

    const results: AgentMessage[] = [];
    try {
      for (const call of toolCalls) {
        const message = await this.executeOne(step, call, signal);
        results.push(message);
        this.deps.emit({ type: "message", message });
      }
    } finally {
      // Always commit a structurally valid exchange: every tool call on the
      // assistant message gets a matching tool response.
      const completed = new Set(results.map((m) => m.toolCallId));
      for (const call of toolCalls) {
        if (!completed.has(call.id)) {
          results.push(
            toolMessage(
              call,
              JSON.stringify({ ok: false, error: INTERRUPTED_ERROR }),
            ),
          );
        }
      }
      this.deps.session.append(
        [assistantMessage, ...results],
        tagToolCalls(toolCalls, {
          projectDir: this.deps.projectDir,
          sideEffectsOf: (name) => this.deps.tools.sideEffectsOf(name),
        }),
      );
    }
  }

  private async executeOne(
    step: number,
    call: ToolCall,
    signal?: AbortSignal,
  ): Promise<AgentMessage> {
    const { logger, emit, workbench } = this.deps;

    if (workbench.shouldBlockUnloaded(call.name)) {
      const error = workbench.unloadedToolError(call.name);
      logger?.warn("workbench:unloaded_call", {
        step,
        toolCallId: call.id,
        toolName: call.name,
      });
      emit({
        type: "activity",
        step,
        kind: "loading_tool",
        label: `Loading tool ${call.name}`,
        detail: "Requesting schema via search",
      });
      return toolMessage(call, JSON.stringify({ ok: false, error }));
    }

    const blockedReason = await this.checkGuardrails(step, call);
    if (blockedReason !== undefined) {
      return toolMessage(
        call,
        JSON.stringify({ ok: false, error: blockedReason }),
      );
    }

    const isWorkbenchCall = workbench.isWorkbenchTool(call.name);
    // Inspect before executing: plan status depends on the pre-write content.
    const planWrite = isWorkbenchCall
      ? { isPlan: false, existing: null }
      : await this.deps.inspectPlanWrite(call);

    logger?.debug("tool:call", {
      step,
      toolCallId: call.id,
      name: call.name,
      args: call.args,
    });
    emit({ type: "tool:start", call });

    const ctx = this.createToolContext(step, call, signal);
    const result = isWorkbenchCall
      ? await workbench.execute(call, ctx)
      : await this.deps.tools.execute(call, ctx);

    logger?.debug("tool:result", {
      step,
      toolCallId: result.toolCallId,
      name: result.name,
      ok: result.ok,
      durationMs: result.durationMs,
      output: result.output,
      error: result.error,
    });
    emit({ type: "tool:end", result });

    if (!isWorkbenchCall && result.ok) {
      this.afterSuccess(call, planWrite);
    }

    const finalResult = isWorkbenchCall
      ? result
      : this.annotateDuplicateRead(call, result);

    // Stored in full; the session context limits what the model sees.
    return toolMessage(call, safeJsonStringify(finalResult));
  }

  /** Returns the block reason, or undefined when the call is allowed. */
  private async checkGuardrails(
    step: number,
    call: ToolCall,
  ): Promise<string | undefined> {
    const decision = await this.deps.guardrails.checkToolCall(call);
    if (decision.allowed) return undefined;

    const reason = decision.reason ?? `Tool "${call.name}" blocked`;
    this.deps.logger?.warn("guardrail:triggered", {
      step,
      stage: "tool",
      rule: decision.rule,
      reason,
      toolCallId: call.id,
      toolName: call.name,
      args: call.args,
    });
    this.deps.emit({ type: "guardrail:blocked", stage: "tool", reason });
    return reason;
  }

  private createToolContext(
    step: number,
    call: ToolCall,
    signal?: AbortSignal,
  ): ToolContext {
    return {
      sessionId: this.deps.sessionId,
      projectDir: this.deps.projectDir,
      signal,
      askQuestion: this.deps.askQuestion(step),
      mediaRuntime: this.deps.mediaRuntime(),
      pluginRuntime: this.deps.pluginRuntime(),
      planControl: this.deps.planWorkflow,
      workbench: this.deps.workbench,
      onOutput: ({ stream, chunk }) => {
        if (!chunk) return;
        this.deps.emit({
          type: "tool:output",
          toolCallId: call.id,
          name: call.name,
          stream,
          chunk,
        });
      },
    };
  }

  private afterSuccess(call: ToolCall, planWrite: PlanWriteInspection): void {
    if (planWrite.isPlan) {
      const isCheckboxOnly =
        planWrite.existing !== null &&
        validatePlanCheckboxOnlyUpdate(
          planWrite.existing,
          String(call.args.content ?? ""),
          { append: Boolean(call.args.append) },
        ).allowed;
      this.deps.planWorkflow.onPlanWritten({ isCheckboxOnly });
    }

    if (this.deps.tools.sideEffectsOf(call.name) === "mutating") {
      this.seenReadOnlyCalls.clear();
    }
  }

  private annotateDuplicateRead(
    call: ToolCall,
    result: ToolResult,
  ): ToolResult {
    if (!result.ok || this.deps.tools.sideEffectsOf(call.name) !== "none") {
      return result;
    }
    const signature = `${call.name}:${stableStringify(call.args ?? {})}`;
    const count = (this.seenReadOnlyCalls.get(signature) ?? 0) + 1;
    this.seenReadOnlyCalls.set(signature, count);
    return count >= 2
      ? { ...result, output: withNote(result.output, DUPLICATE_READ_NOTE) }
      : result;
  }
}
