import { resolve } from "node:path";
import {
  Level,
  SessionContext,
  type ContextMemento,
  type ContextPolicy,
  type RequestShape,
  type Tag,
} from "./context/index.ts";
import { Guardrails } from "./guardrails/index.ts";
import { LlmDebugLogger } from "./llm-debug-logger.ts";
import { SessionLogger } from "./logger.ts";
import {
  DEFAULT_MAX_EMPTY_RESPONSE_RETRIES,
  ModelInvoker,
} from "./loop/model-invoker.ts";
import {
  createPlanWriteInspector,
  registerProjectRules,
} from "./loop/project-rules.ts";
import { ToolExecutor } from "./loop/tool-executor.ts";
import {
  formatPlanProgress,
  PlanWorkflowController,
  readExistingPlanContent,
} from "./plan/index.ts";
import { DEFAULT_SYSTEM_PROMPT, WORKBENCH_PROMPT } from "./prompts/index.ts";
import {
  ToolRegistry,
  type AgentTool,
  type MediaRuntimeAccess,
  type PluginRuntimeAccess,
} from "./tools.ts";
import type {
  AgentEvent,
  AskQuestionHandler,
  ModelProvider,
  ModelResponse,
  PlanApprovalStatus,
} from "./types.ts";
import { ToolWorkbench, type ToolWorkbenchOptions } from "./workbench.ts";

export type AgentEventListener = (event: AgentEvent) => void;

export const DEFAULT_MAX_COMPACTION_RETRIES = 2;

const PLAN_STATUS_NOTES: Record<PlanApprovalStatus, string> = {
  approved:
    "PLAN.md is approved and locked (execute tasks and tick checkboxes via update_plan_tasks).",
  pending_approval:
    "PLAN.md is drafted/updated and awaiting user approval — call request_plan_approval before generating assets or running commands.",
  revision_pending:
    "User sent a new prompt while PLAN.md exists — if edits/new work were requested, update PLAN.md first, then call request_plan_approval before executing.",
  none: "No PLAN.md exists yet — draft PLAN.md and call request_plan_approval before generating assets.",
};

export interface AgentLoopConfig {
  /** Single source of truth for model inference and context/output limits. */
  provider: ModelProvider;
  projectDir?: string;
  systemPrompt?: string;
  tools?: ToolRegistry;
  session?: SessionContext;
  guardrails?: Guardrails;
  logger?: SessionLogger | false;
  /**
   * Dedicated debug logger that records ONLY LLM calls with full context and
   * user prompt to `ses_[hash].llm-debug.jsonl`. Enabled by default whenever
   * `logger` is not `false`.
   */
  llmDebugLogger?: LlmDebugLogger | boolean;
  logDir?: string;
  askQuestion?: AskQuestionHandler;
  mediaRuntime?: MediaRuntimeAccess;
  pluginRuntime?: PluginRuntimeAccess;
  /** Overrides the tool result size derived from the context window. */
  maxToolResultChars?: number;
  contextPolicy?: ContextPolicy;
  /**
   * Enforce explicit user approval of PLAN.md before generating/rendering assets.
   * Defaults to true whenever an interactive `askQuestion` handler is configured.
   */
  requirePlanApproval?: boolean;
  /**
   * Maximum retries when a provider returns an empty `stop` response with no
   * text or tool calls (e.g. after silently dropping an undeclared or malformed
   * tool call). Defaults to 2.
   */
  maxEmptyResponseRetries?: number;
  /**
   * On-demand workbench tool loading configuration. Enabled by default so only
   * `search` is sent initially; tools (and `dispose`) are loaded/unloaded on
   * demand. Pass `false` to send all tool schemas eagerly. When omitted, local
   * models get all schemas too, because a changed tool list makes them read the
   * whole prompt again.
   */
  workbench?: boolean | ToolWorkbenchOptions;
}

export interface CompactResult {
  beforeTokens: number;
  afterTokens: number;
}

export interface RunTurnResult {
  ok: boolean;
  finalText: string;
  steps: number;
  blockedReason?: string;
}

export class AgentLoop {
  readonly projectDir: string;
  readonly tools: ToolRegistry;
  readonly workbench: ToolWorkbench;
  readonly session: SessionContext;
  readonly guardrails: Guardrails;
  readonly logger?: SessionLogger;
  readonly llmDebugLogger?: LlmDebugLogger;

  private _provider: ModelProvider;
  private readonly configuredRequirePlanApproval?: boolean;
  private readonly customSystemPrompt?: string;
  private readonly listeners = new Set<AgentEventListener>();
  private readonly planWorkflow: PlanWorkflowController;
  private readonly modelInvoker: ModelInvoker;
  private readonly toolExecutor: ToolExecutor;
  private askQuestionHandler?: AskQuestionHandler;
  private mediaRuntime?: MediaRuntimeAccess;
  private pluginRuntime?: PluginRuntimeAccess;
  private unsubscribePlugins?: () => void;
  private turnCount = 0;
  private spentUsd = 0;

  constructor(config: AgentLoopConfig) {
    this._provider = config.provider;
    this.projectDir = resolve(config.projectDir ?? process.cwd());
    this.customSystemPrompt = config.systemPrompt;
    this.tools = config.tools ?? new ToolRegistry();
    this.session =
      config.session ??
      new SessionContext({
        policy: config.contextPolicy,
        maxToolResultChars: config.maxToolResultChars,
      });
    this.guardrails = config.guardrails ?? new Guardrails();
    this.askQuestionHandler = config.askQuestion;
    this.mediaRuntime = config.mediaRuntime;
    this.configuredRequirePlanApproval = config.requirePlanApproval;

    // Provider is the single source of truth for contextWindow & maxOutputTokens
    this.session.setLimits(this._provider);
    const budget = this.session.getBudget();

    this.logger =
      config.logger === false
        ? undefined
        : (config.logger ??
          new SessionLogger({
            sessionId: this.session.sessionId,
            projectDir: this.projectDir,
            logDir: config.logDir,
          }));

    this.llmDebugLogger =
      config.llmDebugLogger === false
        ? undefined
        : config.llmDebugLogger instanceof LlmDebugLogger
          ? config.llmDebugLogger
          : config.llmDebugLogger === true || config.logger !== false
            ? new LlmDebugLogger({
                sessionId: this.session.sessionId,
                projectDir: this.projectDir,
                logDir: config.logDir,
              })
            : undefined;

    this.planWorkflow = new PlanWorkflowController({
      requireApproval: () =>
        this.configuredRequirePlanApproval ?? Boolean(this.askQuestionHandler),
      onChange: (status) => {
        this.logger?.debug("plan:state", { status });
        this.emit({ type: "plan:state", status });
      },
    });

    const inspectPlanWrite = createPlanWriteInspector(this.projectDir);
    registerProjectRules(this.guardrails, {
      projectDir: this.projectDir,
      tools: this.tools,
      planWorkflow: this.planWorkflow,
      inspectPlanWrite,
    });

    const emit = (event: AgentEvent) => this.emit(event);
    // Sync initial plugin tools before creating the workbench so initialTools can include plugin tools.
    config.pluginRuntime?.syncToolRegistry(this.tools);
    this.workbench = new ToolWorkbench({
      registry: this.tools,
      options: config.workbench,
      sendAllTools: () =>
        config.workbench === undefined && this._provider.local === true,
      isToolAllowed: (name) => this.guardrails.isToolAllowed(name),
      getEnabledPlugins: () => this.pluginRuntime?.getEnabledPlugins() ?? [],
      onChange: (change) => {
        this.logger?.debug("workbench:changed", { ...change });
        this.emit({ type: "workbench:changed", ...change });
      },
    });
    this.modelInvoker = new ModelInvoker({
      provider: () => this._provider,
      session: this.session,
      logger: this.logger,
      llmDebugLogger: this.llmDebugLogger,
      emit,
      onSummaryCost: (usd) => {
        this.spentUsd += usd;
      },
      maxCompactionRetries: Math.max(
        0,
        config.contextPolicy?.maxCompactionRetries ??
          DEFAULT_MAX_COMPACTION_RETRIES,
      ),
      maxEmptyResponseRetries: Math.max(
        0,
        config.maxEmptyResponseRetries ?? DEFAULT_MAX_EMPTY_RESPONSE_RETRIES,
      ),
    });
    this.toolExecutor = new ToolExecutor({
      projectDir: this.projectDir,
      sessionId: this.session.sessionId,
      tools: this.tools,
      workbench: this.workbench,
      guardrails: this.guardrails,
      session: this.session,
      planWorkflow: this.planWorkflow,
      inspectPlanWrite,
      logger: this.logger,
      emit,
      askQuestion: (step) => this.createToolAskQuestionHandler(step),
      mediaRuntime: () => this.mediaRuntime,
      pluginRuntime: () => this.pluginRuntime,
    });

    if (config.pluginRuntime) {
      this.setPluginRuntime(config.pluginRuntime);
    }

    const catalog = this.workbench.getCatalog();
    this.logger?.info("session:start", {
      sessionId: this.session.sessionId,
      projectDir: this.projectDir,
      provider: this._provider.name,
      contextWindow: budget.contextWindow,
      maxInputTokens: budget.maxInputTokens,
      workbenchEnabled: this.workbench.enabled,
      loadedTools: this.workbench.getLoadedTools(),
      coreTools: catalog.core,
      pluginTools: catalog.allPluginTools,
      tools: this.tools.list().map((tool) => tool.name),
      plugins: this.pluginRuntime
        ?.getEnabledPlugins()
        .map((plugin) => plugin.id),
    });
  }

  get provider(): ModelProvider {
    return this._provider;
  }

  get planStatus(): PlanApprovalStatus {
    return this.planWorkflow.status;
  }

  /** Looks up any executable tool, including built-in search/dispose tools. */
  getTool(name: string): AgentTool | undefined {
    return this.workbench.getMetaTool(name) ?? this.tools.get(name);
  }

  setProvider(provider: ModelProvider): void {
    const previousName = this._provider.name;
    this._provider = provider;
    this.session.setLimits(provider);
    const budget = this.session.getBudget();
    this.logger?.info("model:changed", {
      previousProvider: previousName,
      provider: provider.name,
      contextWindow: budget.contextWindow,
      maxInputTokens: budget.maxInputTokens,
    });
  }

  /** Emits the current context size, for when no request has reported it yet. */
  async reportContextUsage(): Promise<void> {
    const tokens = this.session.estimateTokens(await this.requestShape());
    const { contextWindow } = this.session.getBudget();
    this.emit({ type: "context:usage", tokens, contextWindow });
  }

  onEvent(listener: AgentEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close(reason?: string): void {
    this.unsubscribePlugins?.();
    this.unsubscribePlugins = undefined;
    this.llmDebugLogger?.close();
    this.logger?.close(reason);
  }

  setAskQuestionHandler(handler?: AskQuestionHandler): void {
    this.askQuestionHandler = handler;
  }

  setMediaRuntime(runtime?: MediaRuntimeAccess): void {
    this.mediaRuntime = runtime;
  }

  setPluginRuntime(runtime?: PluginRuntimeAccess): void {
    this.unsubscribePlugins?.();
    this.unsubscribePlugins = undefined;
    this.pluginRuntime = runtime;
    if (!runtime) return;

    runtime.syncToolRegistry(this.tools);
    this.workbench.pruneUnavailable();
    this.unsubscribePlugins = runtime.onChange?.(() => {
      runtime.syncToolRegistry(this.tools);
      this.workbench.pruneUnavailable();
      this.logger?.info("plugins:changed", {
        plugins: runtime.getEnabledPlugins().map((plugin) => ({
          id: plugin.id,
          tools: plugin.tools.map((tool) => tool.name),
        })),
        tools: this.tools.list().map((tool) => tool.name),
        loadedTools: this.workbench.getLoadedTools(),
      });
    });
  }

  async runTurn(
    userPrompt: string,
    options?: { signal?: AbortSignal },
  ): Promise<RunTurnResult> {
    this.logger?.debug("user:prompt", { prompt: userPrompt });

    const inputBlocked = await this.checkInputGuardrail(userPrompt);
    if (inputBlocked) return inputBlocked;

    this.planWorkflow.syncForTurnStart({
      userPrompt,
      planExistsOnDisk: Boolean(await readExistingPlanContent(this.projectDir)),
    });

    this.session.releasePressure();
    this.session.save("turn");
    const userMessage = this.session.addMessage("user", userPrompt);
    this.emit({ type: "message", message: userMessage });
    if (this.workbench.resetOnTurn) {
      this.workbench.clear();
    }
    this.toolExecutor.startTurn();
    this.turnCount += 1;
    const currentTurn = this.turnCount;

    const maxSteps = this.guardrails.maxStepsPerTurn;
    let finalText = "";

    for (let step = 1; step <= maxSteps; step += 1) {
      this.emit({ type: "turn:start", step });

      try {
        await this.remindOfPlan();
        const response = await this.modelInvoker.invoke({
          turn: currentTurn,
          step,
          userPrompt,
          ...(await this.requestShape()),
          signal: options?.signal,
          buildEmptyResponseHint: (emptyResponse) =>
            this.workbench.buildEmptyResponseRecoveryHint(
              emptyResponse.thinking,
            ),
        });

        const budgetBlocked = this.checkCostBudget(step, response, finalText);
        if (budgetBlocked) return budgetBlocked;

        if (response.text) {
          const outputBlocked = await this.checkOutputGuardrail(
            step,
            response.text,
          );
          if (outputBlocked) return outputBlocked;
          finalText = response.text;
        }

        const toolCalls = response.toolCalls ?? [];
        if (toolCalls.length === 0) {
          this.assertValidCompletion(step, response);
          const assistantMessage = this.session.addMessage(
            "assistant",
            response.text ?? "",
          );
          this.emit({ type: "message", message: assistantMessage });
          this.logger?.info("turn:complete", { step, finalText });
          this.emit({ type: "turn:complete", step, finalText });
          return { ok: true, finalText, steps: step };
        }

        await this.toolExecutor.executeAll(
          step,
          response.text ?? "",
          toolCalls,
          options?.signal,
        );
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        this.logger?.error("turn:error", {
          step,
          message: error.message,
          stack: error.stack,
        });
        this.emit({ type: "error", error });
        throw error;
      }
    }

    const limitReason = `Reached max steps per turn (${maxSteps})`;
    return this.block({
      step: maxSteps,
      stage: "output",
      rule: "max-steps-per-turn",
      reason: limitReason,
      finalText,
    });
  }

  /**
   * Compacts the session on request, between turns. With `tags`, matching
   * entries are reduced to one line each. Otherwise the model summarizes
   * everything except the latest exchange.
   */
  async compact(
    options: { tags?: Tag[]; signal?: AbortSignal } = {},
  ): Promise<CompactResult> {
    this.session.releasePressure();
    const shape = await this.requestShape();
    const before = this.session.prepare(shape);

    if (options.tags?.length) {
      if (this.session.query({ any: options.tags }).length === 0) {
        throw new Error(`Nothing is tagged ${options.tags.join(" or ")}.`);
      }
      this.session.compact({ any: options.tags }, Level.Digest);
    } else {
      const request = this.session.manualSummary(shape);
      if (!request) throw new Error("There is nothing to compact yet.");
      const text = await this.modelInvoker.summarize(
        request,
        0,
        options.signal,
      );
      if (!this.session.addSummary(request, text, { apply: true })) {
        throw new Error(
          "The model did not return a shorter summary. The session was not changed.",
        );
      }
    }

    const after = this.session.prepare(shape);
    const result = {
      beforeTokens: before.afterTokens,
      afterTokens: after.afterTokens,
    };
    const event = {
      step: 0,
      reason: "manual" as const,
      ...result,
      contextWindow: after.budget.contextWindow,
      maxInputTokens: after.budget.maxInputTokens,
      messagesBefore: before.messagesAfter,
      messagesAfter: after.messagesAfter,
    };
    this.logger?.info("context:compacted", event);
    await this.reportContextUsage();
    this.emit({ type: "context:compacted", ...event });
    return result;
  }

  /**
   * Returns the conversation to a saved point, between turns. Files are not
   * reverted, so an existing PLAN.md needs approval again.
   */
  async rewind(memento: ContextMemento): Promise<void> {
    this.session.restore(memento, "rewind");
    this.workbench.clear();
    this.planWorkflow.resetAfterRewind(
      Boolean(await readExistingPlanContent(this.projectDir)),
    );
    this.logger?.info("session:rewound", { mementoId: memento.id });
    await this.reportContextUsage();
  }

  private async requestShape(): Promise<RequestShape> {
    return {
      systemPrompt: await this.composeSystemPrompt(),
      tools: this.workbench.toModelDescriptors(),
    };
  }

  /**
   * Tells the model when the plan status changes, and keeps the task list in
   * view while an approved plan is carried out.
   */
  private async remindOfPlan(): Promise<void> {
    const { status, requiresApproval } = this.planWorkflow;
    const parts: string[] = [];
    // The system prompt already covers starting without a plan.
    if (
      requiresApproval &&
      (status !== "none" || this.session.latestReminder() !== undefined)
    ) {
      parts.push(
        `[Plan status, added automatically] ${PLAN_STATUS_NOTES[status]}`,
      );
    }
    if (status === "approved") {
      const plan = await readExistingPlanContent(this.projectDir);
      const progress = plan ? formatPlanProgress(plan) : undefined;
      if (progress) parts.push(progress);
    }
    if (parts.length > 0) this.session.remind(parts.join("\n"));
  }

  private emit(event: AgentEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  /**
   * Must stay the same between steps: local model servers read the whole prompt
   * again after a change. Report changing state through `remindOfPlan`.
   */
  private async composeSystemPrompt(): Promise<string> {
    const sections = [
      this.customSystemPrompt ?? DEFAULT_SYSTEM_PROMPT,
      ...(this.customSystemPrompt === undefined && this.workbench.enabled
        ? [WORKBENCH_PROMPT]
        : []),
      `Project directory: ${this.projectDir}\nAll file writes and rm deletions must stay inside this project directory; writing or running rm outside it is forbidden.`,
    ];

    const modelsSection = await this.describeConfiguredModels();
    if (modelsSection) sections.push(modelsSection);

    if (this.workbench.enabled) {
      const workbenchSection = this.workbench.formatSystemPromptSection();
      if (workbenchSection) sections.push(workbenchSection);
    } else {
      const pluginsSection = this.describeEnabledPlugins();
      if (pluginsSection) sections.push(pluginsSection);
    }

    return sections.join("\n\n");
  }

  private describeEnabledPlugins(): string | undefined {
    if (!this.pluginRuntime) return undefined;
    const enabled = this.pluginRuntime.getEnabledPlugins();
    if (enabled.length === 0) return undefined;

    const lines = enabled.map((plugin) => {
      const toolNames =
        plugin.tools.length > 0
          ? plugin.tools.map((tool) => tool.name).join(", ")
          : "none selected";
      const guidance = plugin.instructions
        ? `\n  Guidance: ${plugin.instructions}`
        : "";
      const skill = plugin.skill ? `\n\n${plugin.skill}` : "";
      return `- ${plugin.name} (id: ${plugin.id}, v${plugin.version}): ${plugin.description}\n  Tools: ${toolNames}${guidance}${skill}`;
    });

    return `Enabled plugins:\n${lines.join("\n")}`;
  }

  private async describeConfiguredModels(): Promise<string | undefined> {
    if (!this.mediaRuntime) return undefined;
    try {
      const snapshot = await this.mediaRuntime.getConfiguredModels();
      const mediaLines =
        snapshot.mediaModels.length > 0
          ? snapshot.mediaModels
              .map(
                (model) =>
                  `${model.category}: ${model.id} (${model.provider}${model.name ? `, ${model.name}` : ""})`,
              )
              .join("; ")
          : "none configured";
      const gatewayStatus = snapshot.providers.vercel.configured
        ? "configured"
        : "not configured (API key missing)";
      return `Configured models:\n- Harness LLM: ${snapshot.harnessModel.provider}:${snapshot.harnessModel.model}\n- Vercel AI Gateway: ${gatewayStatus}\n- Generative media models: ${mediaLines}\nUse \`get_configured_models\` for full readiness details and \`generate_media\` to invoke configured media models.`;
    } catch {
      // The agent can still call get_configured_models.
      return undefined;
    }
  }

  /** Logs, emits, and builds the result for a guardrail block. */
  private block(params: {
    step?: number;
    stage: "input" | "tool" | "output";
    rule?: string;
    reason: string;
    finalText?: string;
    details?: Record<string, unknown>;
  }): RunTurnResult {
    const { step, stage, rule, reason } = params;
    this.logger?.warn("guardrail:triggered", {
      ...(step !== undefined ? { step } : {}),
      stage,
      rule,
      reason,
      ...params.details,
    });
    this.emit({ type: "guardrail:blocked", stage, reason });
    return {
      ok: false,
      finalText: params.finalText ?? "",
      steps: step ?? 0,
      blockedReason: reason,
    };
  }

  private async checkInputGuardrail(
    userPrompt: string,
  ): Promise<RunTurnResult | undefined> {
    const check = await this.guardrails.checkInput(userPrompt);
    if (check.allowed) return undefined;
    return this.block({
      stage: "input",
      rule: check.rule,
      reason: check.reason ?? "Blocked by input guardrail",
      details: { promptLength: userPrompt.length },
    });
  }

  private checkCostBudget(
    step: number,
    response: ModelResponse,
    finalText: string,
  ): RunTurnResult | undefined {
    if (!response.usage?.estimatedCostUsd) return undefined;
    this.spentUsd += response.usage.estimatedCostUsd;
    const check = this.guardrails.checkBudget(this.spentUsd);
    if (check.allowed) return undefined;
    return this.block({
      step,
      stage: "output",
      rule: check.rule,
      reason: check.reason ?? "Budget exceeded",
      finalText,
      details: { spentUsd: this.spentUsd },
    });
  }

  private async checkOutputGuardrail(
    step: number,
    text: string,
  ): Promise<RunTurnResult | undefined> {
    const check = await this.guardrails.checkOutput(text);
    if (check.allowed) return undefined;
    return this.block({
      step,
      stage: "output",
      rule: check.rule,
      reason: check.reason ?? "Blocked by output guardrail",
      details: { outputPreview: text.slice(0, 500) },
    });
  }

  private assertValidCompletion(step: number, response: ModelResponse): void {
    const isTruncated = response.doneReason === "length";
    const isIncomplete = response.done === false;
    const isEmpty = !response.text?.trim();
    if (!isTruncated && !isIncomplete && !isEmpty) return;

    const details: string[] = [];
    if (response.doneReason) details.push(`doneReason=${response.doneReason}`);
    if (response.usage?.inputTokens !== undefined) {
      details.push(`inputTokens=${response.usage.inputTokens}`);
    }
    if (response.usage?.outputTokens !== undefined) {
      details.push(`outputTokens=${response.usage.outputTokens}`);
    }
    if (response.thinking?.length) {
      details.push(`thinkingChars=${response.thinking.length}`);
    }
    const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";

    if (isTruncated) {
      throw new Error(
        `Model response truncated at step ${step} due to context or output token limit${suffix}. Increase the model context window (e.g. OLLAMA_NUM_CTX) or reduce context size.`,
      );
    }
    if (isIncomplete) {
      throw new Error(
        `Model stream ended prematurely at step ${step} without completing${suffix}.`,
      );
    }
    throw new Error(
      `Model returned an empty response with no tool calls at step ${step}${suffix}.`,
    );
  }

  private createToolAskQuestionHandler(
    step: number,
  ): AskQuestionHandler | undefined {
    const handler = this.askQuestionHandler;
    if (!handler) return undefined;

    return async (request, signal) => {
      this.logger?.debug("question:ask", { step, request });
      this.emit({ type: "question:ask", request });
      const answer = await handler(request, signal);
      this.logger?.debug("question:answered", {
        step,
        requestId: request.id,
        answer,
      });
      this.emit({ type: "question:answered", request, answer });
      return answer;
    };
  }
}
