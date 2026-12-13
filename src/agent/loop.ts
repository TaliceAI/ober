import { resolve } from "node:path";
import {
  ContextManager,
  isContextOverflowError,
  serializeToolResult,
  type ContextPolicy,
} from "./context.ts";
import {
  assertPathWithinProject,
  assertPlanWriteAllowed,
  assertSafeCommandExecution,
  Guardrails,
} from "./guardrails/index.ts";
import { SessionLogger } from "./logger.ts";
import { AgentMemory } from "./memory.ts";
import { DEFAULT_SYSTEM_PROMPT } from "./prompts/index.ts";
import { ToolRegistry, type MediaRuntimeAccess } from "./tools.ts";
import type {
  AgentEvent,
  AgentMessage,
  AskQuestionHandler,
  ModelProvider,
  ModelResponse,
  ToolCall,
} from "./types.ts";

export type AgentEventListener = (event: AgentEvent) => void;

export const DEFAULT_MAX_TOOL_RESULT_CHARS = 8_000;
export const DEFAULT_MAX_COMPACTION_RETRIES = 2;

export interface AgentLoopConfig {
  /** Single source of truth for model inference and context/output limits. */
  provider: ModelProvider;
  projectDir?: string;
  systemPrompt?: string;
  tools?: ToolRegistry;
  memory?: AgentMemory;
  guardrails?: Guardrails;
  logger?: SessionLogger | false;
  logDir?: string;
  askQuestion?: AskQuestionHandler;
  mediaRuntime?: MediaRuntimeAccess;
  maxToolResultChars?: number;
  contextPolicy?: ContextPolicy;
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
  readonly memory: AgentMemory;
  readonly guardrails: Guardrails;
  readonly logger?: SessionLogger;

  private _provider: ModelProvider;
  private _context: ContextManager;
  private readonly contextPolicy?: ContextPolicy;
  private readonly configuredMaxToolResultChars?: number;
  private readonly baseSystemPrompt: string;
  private maxToolResultChars: number;
  private readonly maxCompactionRetries: number;
  private readonly listeners = new Set<AgentEventListener>();
  private askQuestionHandler?: AskQuestionHandler;
  private mediaRuntime?: MediaRuntimeAccess;
  private spentUsd = 0;

  constructor(config: AgentLoopConfig) {
    this._provider = config.provider;
    this.projectDir = resolve(config.projectDir ?? process.cwd());
    this.baseSystemPrompt = config.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    this.tools = config.tools ?? new ToolRegistry();
    this.memory = config.memory ?? new AgentMemory();
    this.guardrails = config.guardrails ?? new Guardrails();
    this.askQuestionHandler = config.askQuestion;
    this.mediaRuntime = config.mediaRuntime;
    this.contextPolicy = config.contextPolicy;
    this.configuredMaxToolResultChars = config.maxToolResultChars;

    // Provider is the single source of truth for contextWindow & maxOutputTokens
    this._context = ContextManager.forProvider(
      this._provider,
      this.contextPolicy,
    );
    const budget = this._context.getBudget();
    this.maxToolResultChars = this.computeMaxToolResultChars(
      budget.maxInputTokens,
    );
    this.maxCompactionRetries = Math.max(
      0,
      config.contextPolicy?.maxCompactionRetries ??
        DEFAULT_MAX_COMPACTION_RETRIES,
    );

    this.logger =
      config.logger === false
        ? undefined
        : (config.logger ??
          new SessionLogger({
            sessionId: this.memory.sessionId,
            projectDir: this.projectDir,
            logDir: config.logDir,
          }));

    this.registerProjectGuardrails();

    this.logger?.info("session:start", {
      sessionId: this.memory.sessionId,
      projectDir: this.projectDir,
      provider: this._provider.name,
      contextWindow: budget.contextWindow,
      maxInputTokens: budget.maxInputTokens,
      tools: this.tools.list().map((tool) => tool.name),
    });
  }

  get provider(): ModelProvider {
    return this._provider;
  }

  get context(): ContextManager {
    return this._context;
  }

  setProvider(provider: ModelProvider): void {
    const previousName = this._provider.name;
    this._provider = provider;
    this._context = ContextManager.forProvider(provider, this.contextPolicy);
    const budget = this._context.getBudget();
    this.maxToolResultChars = this.computeMaxToolResultChars(
      budget.maxInputTokens,
    );
    this.logger?.info("model:changed", {
      previousProvider: previousName,
      provider: provider.name,
      contextWindow: budget.contextWindow,
      maxInputTokens: budget.maxInputTokens,
    });
  }

  private computeMaxToolResultChars(maxInputTokens: number): number {
    const defaultToolChars = Math.max(
      1_024,
      Math.min(DEFAULT_MAX_TOOL_RESULT_CHARS, Math.floor(maxInputTokens * 0.4)),
    );
    return Math.max(512, this.configuredMaxToolResultChars ?? defaultToolChars);
  }

  onEvent(listener: AgentEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close(reason?: string): void {
    this.logger?.close(reason);
  }

  setAskQuestionHandler(handler?: AskQuestionHandler): void {
    this.askQuestionHandler = handler;
  }

  setMediaRuntime(runtime?: MediaRuntimeAccess): void {
    this.mediaRuntime = runtime;
  }

  async runTurn(
    userPrompt: string,
    options?: { signal?: AbortSignal },
  ): Promise<RunTurnResult> {
    this.logger?.debug("user:prompt", { prompt: userPrompt });

    const inputBlocked = await this.checkInputGuardrail(userPrompt);
    if (inputBlocked) return inputBlocked;

    const userMessage = this.memory.addMessage("user", userPrompt);
    this.emit({ type: "message", message: userMessage });

    const maxSteps = this.guardrails.maxStepsPerTurn;
    let finalText = "";
    // Ephemeral tool call + tool results for the immediately following step only;
    // never persisted into AgentMemory (full tool results live in session logs).
    let pendingToolExchange: AgentMessage[] = [];
    let pendingAssistantContent: string | undefined;

    const commitPendingAssistant = () => {
      if (pendingAssistantContent) {
        this.memory.addMessage("assistant", pendingAssistantContent);
        pendingAssistantContent = undefined;
      }
      pendingToolExchange = [];
    };

    for (let step = 1; step <= maxSteps; step += 1) {
      this.emit({ type: "turn:start", step });

      try {
        const response = await this.invokeModel(
          step,
          pendingToolExchange,
          options?.signal,
        );

        // Previous step's tool results have now been consumed by the model;
        // persist only the assistant's response/thought and discard tool results.
        commitPendingAssistant();

        const budgetBlocked = this.checkCostBudget(step, response, finalText);
        if (budgetBlocked) return budgetBlocked;

        const toolCalls = response.toolCalls ?? [];

        if (response.text) {
          const outputBlocked = await this.checkOutputGuardrail(
            step,
            response.text,
          );
          if (outputBlocked) return outputBlocked;
          finalText = response.text;
        }

        const assistantMemoryContent =
          response.text?.trim() || response.thinking?.trim() || undefined;

        if (toolCalls.length === 0) {
          this.assertValidCompletion(step, response);
          const assistantMessage = this.memory.addMessage(
            "assistant",
            response.text ?? "",
          );
          this.emit({ type: "message", message: assistantMessage });
          this.logger?.info("turn:complete", { step, finalText });
          this.emit({ type: "turn:complete", step, finalText });
          return { ok: true, finalText, steps: step };
        }

        if (response.done) {
          if (assistantMemoryContent) {
            const assistantMessage = this.memory.addMessage(
              "assistant",
              assistantMemoryContent,
            );
            this.emit({ type: "message", message: assistantMessage });
          }
          this.logger?.info("turn:complete", { step, finalText });
          this.emit({ type: "turn:complete", step, finalText });
          return { ok: true, finalText, steps: step };
        }

        pendingToolExchange = await this.executeToolCalls(
          step,
          response.text ?? "",
          toolCalls,
          options?.signal,
        );
        pendingAssistantContent = assistantMemoryContent;
      } catch (err) {
        commitPendingAssistant();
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

    commitPendingAssistant();

    const limitReason = `Reached max steps per turn (${maxSteps})`;
    this.logger?.warn("guardrail:triggered", {
      step: maxSteps,
      stage: "output",
      rule: "max-steps-per-turn",
      reason: limitReason,
    });
    this.emit({
      type: "guardrail:blocked",
      stage: "output",
      reason: limitReason,
    });
    return {
      ok: false,
      finalText,
      steps: maxSteps,
      blockedReason: limitReason,
    };
  }

  private emit(event: AgentEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private async composeSystemPrompt(): Promise<string> {
    const sections = [
      this.baseSystemPrompt,
      `Project directory: ${this.projectDir}\nAll file writes and rm deletions must stay inside this project directory; writing or running rm outside it is forbidden.`,
    ];

    if (this.mediaRuntime) {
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
        sections.push(
          `Configured models:\n- Harness LLM: ${snapshot.harnessModel.provider}:${snapshot.harnessModel.model}\n- Vercel AI Gateway: ${gatewayStatus}\n- Generative media models: ${mediaLines}\nUse \`get_configured_models\` for full readiness details and \`generate_media\` to invoke configured media models.`,
        );
      } catch {
        // Ignore dynamic summary errors; agent can still call get_configured_models.
      }
    }

    return sections.join("\n\n");
  }

  private async invokeModel(
    step: number,
    ephemeral: AgentMessage[],
    signal?: AbortSignal,
  ): Promise<ModelResponse> {
    const tools = this.tools.toModelDescriptors();
    const systemPrompt = await this.composeSystemPrompt();
    let retries = 0;
    let retryTargetTokens: number | undefined;

    while (true) {
      const isRetry = retries > 0;
      const prepared = this.context.prepareRequest({
        systemPrompt,
        tools,
        history: this.memory.getMessages(),
        ephemeral,
        forceCompact: isRetry,
        targetTokensOverride: retryTargetTokens,
      });

      if (prepared.compacted) {
        if (prepared.historyCompacted) {
          this.memory.replaceMessages(prepared.history);
        }
        const reason = isRetry ? "overflow_retry" : "threshold";
        this.logger?.info("context:compacted", {
          step,
          reason,
          beforeTokens: prepared.beforeTokens,
          afterTokens: prepared.afterTokens,
          contextWindow: prepared.budget.contextWindow,
          maxInputTokens: prepared.budget.maxInputTokens,
          messagesBefore: prepared.messagesBefore,
          messagesAfter: prepared.messagesAfter,
        });
        this.emit({
          type: "context:compacted",
          step,
          reason,
          beforeTokens: prepared.beforeTokens,
          afterTokens: prepared.afterTokens,
          contextWindow: prepared.budget.contextWindow,
          maxInputTokens: prepared.budget.maxInputTokens,
          messagesBefore: prepared.messagesBefore,
          messagesAfter: prepared.messagesAfter,
        });
      }

      let streamedText = "";
      const llmStart = performance.now();

      this.logger?.debug("llm:request", {
        step,
        provider: this.provider.name,
        messageCount: prepared.messages.length,
        estimatedInputTokens: prepared.afterTokens,
        maxInputTokens: prepared.budget.maxInputTokens,
        contextWindow: prepared.budget.contextWindow,
        compacted: prepared.compacted,
        ...(isRetry ? { compactionRetry: retries } : {}),
        tools: tools.map((tool) => tool.name),
      });

      let response: ModelResponse;
      try {
        response = await this.provider.generate({
          messages: prepared.messages,
          systemPrompt: prepared.systemPrompt,
          tools,
          signal,
          onToken: (delta) => {
            if (!delta) return;
            streamedText += delta;
            this.emit({
              type: "message:delta",
              delta,
              accumulated: streamedText,
            });
          },
        });
      } catch (err) {
        const nextTarget = this.planCompactionRetry({
          retries,
          currentTokens: prepared.afterTokens,
          shrinkRatio: 0.5,
          systemPrompt,
          tools,
          ephemeral,
        });
        if (isContextOverflowError(err) && nextTarget !== undefined) {
          retries += 1;
          retryTargetTokens = nextTarget;
          this.logger?.warn("context:overflow_retry", {
            step,
            retry: retries,
            estimatedInputTokens: prepared.afterTokens,
            nextTargetTokens: nextTarget,
            error: err instanceof Error ? err.message : String(err),
          });
          continue;
        }
        throw err;
      }

      this.context.recordActualInputTokens(
        prepared.rawEstimatedAfterTokens,
        response.usage?.inputTokens,
      );

      this.logger?.debug("llm:response", {
        step,
        provider: this.provider.name,
        durationMs: Math.round(performance.now() - llmStart),
        done: response.done,
        doneReason: response.doneReason,
        thinkingChars: response.thinking?.length ?? 0,
        text: response.text ?? "",
        toolCalls: response.toolCalls ?? [],
        usage: response.usage,
      });

      const noToolCalls = (response.toolCalls ?? []).length === 0;
      if (noToolCalls && response.doneReason === "length") {
        const nextTarget = this.planCompactionRetry({
          retries,
          currentTokens: response.usage?.inputTokens ?? prepared.afterTokens,
          shrinkRatio: 0.55,
          systemPrompt,
          tools,
          ephemeral,
        });
        if (nextTarget !== undefined) {
          retries += 1;
          retryTargetTokens = nextTarget;
          this.logger?.warn("context:truncated_retry", {
            step,
            retry: retries,
            inputTokens: response.usage?.inputTokens,
            outputTokens: response.usage?.outputTokens,
            thinkingChars: response.thinking?.length ?? 0,
            nextTargetTokens: nextTarget,
          });
          continue;
        }
      }

      return response;
    }
  }

  private planCompactionRetry(params: {
    retries: number;
    currentTokens: number;
    shrinkRatio: number;
    systemPrompt: string;
    tools: ReturnType<ToolRegistry["toModelDescriptors"]>;
    ephemeral: AgentMessage[];
  }): number | undefined {
    if (params.retries >= this.maxCompactionRetries) return undefined;
    const nextTarget = Math.max(
      128,
      Math.floor(params.currentTokens * params.shrinkRatio),
    );
    const probe = this.context.prepareRequest({
      systemPrompt: params.systemPrompt,
      tools: params.tools,
      history: this.memory.getMessages(),
      ephemeral: params.ephemeral,
      forceCompact: true,
      targetTokensOverride: nextTarget,
    });
    return probe.compacted && probe.afterTokens < probe.beforeTokens
      ? nextTarget
      : undefined;
  }

  private async executeToolCalls(
    step: number,
    assistantText: string,
    toolCalls: ToolCall[],
    signal?: AbortSignal,
  ): Promise<AgentMessage[]> {
    const ephemeralAssistantMsg: AgentMessage = {
      id: `msg_${crypto.randomUUID().slice(0, 8)}`,
      role: "assistant",
      content: assistantText,
      createdAt: Date.now(),
      toolCalls,
    };
    this.emit({ type: "message", message: ephemeralAssistantMsg });

    const exchange: AgentMessage[] = [ephemeralAssistantMsg];

    for (const call of toolCalls) {
      const toolCheck = await this.guardrails.checkToolCall(call);
      if (!toolCheck.allowed) {
        const reason = toolCheck.reason ?? `Tool "${call.name}" blocked`;
        this.logger?.warn("guardrail:triggered", {
          step,
          stage: "tool",
          rule: toolCheck.rule,
          reason,
          toolCallId: call.id,
          toolName: call.name,
          args: call.args,
        });
        this.emit({ type: "guardrail:blocked", stage: "tool", reason });
        const blockedMsg: AgentMessage = {
          id: `msg_${crypto.randomUUID().slice(0, 8)}`,
          role: "tool",
          content: JSON.stringify({ ok: false, error: reason }),
          createdAt: Date.now(),
          toolCallId: call.id,
          toolName: call.name,
        };
        exchange.push(blockedMsg);
        this.emit({ type: "message", message: blockedMsg });
        continue;
      }

      this.logger?.debug("tool:call", {
        step,
        toolCallId: call.id,
        name: call.name,
        args: call.args,
      });
      this.emit({ type: "tool:start", call });

      const result = await this.tools.execute(call, {
        sessionId: this.memory.sessionId,
        projectDir: this.projectDir,
        signal,
        askQuestion: this.createToolAskQuestionHandler(step),
        mediaRuntime: this.mediaRuntime,
        onOutput: ({ stream, chunk }) => {
          if (!chunk) return;
          this.emit({
            type: "tool:output",
            toolCallId: call.id,
            name: call.name,
            stream,
            chunk,
          });
        },
      });

      this.logger?.debug("tool:result", {
        step,
        toolCallId: result.toolCallId,
        name: result.name,
        ok: result.ok,
        durationMs: result.durationMs,
        output: result.output,
        error: result.error,
      });
      this.emit({ type: "tool:end", result });

      const toolMessage: AgentMessage = {
        id: `msg_${crypto.randomUUID().slice(0, 8)}`,
        role: "tool",
        content: serializeToolResult(result, this.maxToolResultChars),
        createdAt: Date.now(),
        toolCallId: call.id,
        toolName: call.name,
      };
      exchange.push(toolMessage);
      this.emit({ type: "message", message: toolMessage });
    }

    return exchange;
  }

  private async checkInputGuardrail(
    userPrompt: string,
  ): Promise<RunTurnResult | undefined> {
    const inputCheck = await this.guardrails.checkInput(userPrompt);
    if (inputCheck.allowed) return undefined;

    const reason = inputCheck.reason ?? "Blocked by input guardrail";
    this.logger?.warn("guardrail:triggered", {
      stage: "input",
      rule: inputCheck.rule,
      reason,
      promptLength: userPrompt.length,
    });
    this.emit({ type: "guardrail:blocked", stage: "input", reason });
    return { ok: false, finalText: "", steps: 0, blockedReason: reason };
  }

  private checkCostBudget(
    step: number,
    response: ModelResponse,
    finalText: string,
  ): RunTurnResult | undefined {
    if (!response.usage?.estimatedCostUsd) return undefined;
    this.spentUsd += response.usage.estimatedCostUsd;
    const budgetCheck = this.guardrails.checkBudget(this.spentUsd);
    if (budgetCheck.allowed) return undefined;

    const reason = budgetCheck.reason ?? "Budget exceeded";
    this.logger?.warn("guardrail:triggered", {
      step,
      stage: "output",
      rule: budgetCheck.rule,
      reason,
      spentUsd: this.spentUsd,
    });
    this.emit({ type: "guardrail:blocked", stage: "output", reason });
    return { ok: false, finalText, steps: step, blockedReason: reason };
  }

  private async checkOutputGuardrail(
    step: number,
    text: string,
  ): Promise<RunTurnResult | undefined> {
    const outputCheck = await this.guardrails.checkOutput(text);
    if (outputCheck.allowed) return undefined;

    const reason = outputCheck.reason ?? "Blocked by output guardrail";
    this.logger?.warn("guardrail:triggered", {
      step,
      stage: "output",
      rule: outputCheck.rule,
      reason,
      outputPreview: text.slice(0, 500),
    });
    this.emit({ type: "guardrail:blocked", stage: "output", reason });
    return { ok: false, finalText: "", steps: step, blockedReason: reason };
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
        `Model response truncated at step ${step} due to context or output token limit${suffix}. Increase OLLAMA_NUM_CTX or reduce context size.`,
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

  private registerProjectGuardrails(): void {
    this.guardrails.addToolRule({
      name: "project-write-boundary",
      check: async (call) => {
        if (call.name !== "write_file" && call.name !== "generate_media") {
          return { allowed: true };
        }
        const targetPath =
          call.name === "write_file" ? call.args.path : call.args.outputPath;
        if (typeof targetPath !== "string" || !targetPath) {
          return { allowed: true };
        }
        try {
          await assertPathWithinProject(this.projectDir, targetPath, {
            allowRoot: false,
            action: "Write",
          });
          return { allowed: true };
        } catch (err) {
          return {
            allowed: false,
            reason: err instanceof Error ? err.message : String(err),
          };
        }
      },
    });

    this.guardrails.addToolRule({
      name: "plan-immutability",
      check: async (call) => {
        if (call.name !== "write_file") return { allowed: true };
        const targetPath = call.args.path;
        const content = call.args.content;
        if (
          typeof targetPath !== "string" ||
          !targetPath ||
          typeof content !== "string"
        ) {
          return { allowed: true };
        }
        try {
          await assertPlanWriteAllowed(this.projectDir, targetPath, content, {
            append: Boolean(call.args.append),
          });
          return { allowed: true };
        } catch (err) {
          return {
            allowed: false,
            reason: err instanceof Error ? err.message : String(err),
          };
        }
      },
    });

    this.guardrails.addToolRule({
      name: "project-rm-boundary",
      check: async (call) => {
        if (call.name !== "run_command") return { allowed: true };
        const command = call.args.command;
        if (typeof command !== "string" || !command) {
          return { allowed: true };
        }
        const cwd =
          typeof call.args.cwd === "string" ? call.args.cwd : undefined;
        try {
          await assertSafeCommandExecution(this.projectDir, command, cwd);
          return { allowed: true };
        } catch (err) {
          return {
            allowed: false,
            reason: err instanceof Error ? err.message : String(err),
          };
        }
      },
    });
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
