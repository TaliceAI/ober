import { resolve } from "node:path";
import {
  assertPathWithinProject,
  assertSafeCommandExecution,
  Guardrails,
} from "./guardrails/index.ts";
import { SessionLogger } from "./logger.ts";
import { AgentMemory } from "./memory.ts";
import { SkillManager } from "./skills.ts";
import { ToolRegistry } from "./tools.ts";
import type { AgentEvent, AskQuestionHandler, ModelProvider } from "./types.ts";
import { DEFAULT_SYSTEM_PROMPT } from "./prompts/index.ts";

export type AgentEventListener = (event: AgentEvent) => void;

export interface AgentLoopConfig {
  provider: ModelProvider;
  projectDir?: string;
  systemPrompt?: string;
  tools?: ToolRegistry;
  skills?: SkillManager;
  memory?: AgentMemory;
  guardrails?: Guardrails;
  logger?: SessionLogger | false;
  logDir?: string;
  askQuestion?: AskQuestionHandler;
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
  readonly skills: SkillManager;
  readonly memory: AgentMemory;
  readonly guardrails: Guardrails;
  readonly logger?: SessionLogger;

  private readonly provider: ModelProvider;
  private readonly baseSystemPrompt: string;
  private readonly listeners = new Set<AgentEventListener>();
  private askQuestionHandler?: AskQuestionHandler;
  private spentUsd = 0;

  constructor(config: AgentLoopConfig) {
    this.provider = config.provider;
    this.projectDir = resolve(config.projectDir ?? process.cwd());
    this.baseSystemPrompt = config.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    this.tools = config.tools ?? new ToolRegistry();
    this.skills = config.skills ?? new SkillManager();
    this.memory = config.memory ?? new AgentMemory();
    this.guardrails = config.guardrails ?? new Guardrails();
    this.askQuestionHandler = config.askQuestion;
    this.logger =
      config.logger === false
        ? undefined
        : (config.logger ??
          new SessionLogger({
            sessionId: this.memory.sessionId,
            projectDir: this.projectDir,
            logDir: config.logDir,
          }));

    this.logger?.info("session:start", {
      sessionId: this.memory.sessionId,
      projectDir: this.projectDir,
      provider: this.provider.name,
      tools: this.tools.list().map((tool) => tool.name),
    });

    this.guardrails.addToolRule({
      name: "project-write-boundary",
      check: async (call) => {
        if (call.name !== "write_file") return { allowed: true };
        const targetPath = call.args.path;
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

  private emit(event: AgentEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private composeSystemPrompt(): string {
    const projectContext = `Project directory: ${this.projectDir}\nAll file writes and rm deletions must stay inside this project directory; writing or running rm outside it is forbidden.`;
    const skillContext = this.skills.buildPromptContext();
    return skillContext
      ? `${this.baseSystemPrompt}\n\n${projectContext}\n\n${skillContext}`
      : `${this.baseSystemPrompt}\n\n${projectContext}`;
  }

  async runTurn(
    userPrompt: string,
    options?: { signal?: AbortSignal },
  ): Promise<RunTurnResult> {
    this.logger?.debug("user:prompt", { prompt: userPrompt });

    const inputCheck = await this.guardrails.checkInput(userPrompt);
    if (!inputCheck.allowed) {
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

    const userMessage = this.memory.addMessage("user", userPrompt);
    this.emit({ type: "message", message: userMessage });

    const maxSteps = this.guardrails.maxStepsPerTurn;
    let finalText = "";

    for (let step = 1; step <= maxSteps; step += 1) {
      this.emit({ type: "turn:start", step });

      try {
        let streamedText = "";
        const messages = this.memory.getMessages();
        const toolDescriptors = this.tools.toModelDescriptors();
        const llmStart = performance.now();

        this.logger?.debug("llm:request", {
          step,
          provider: this.provider.name,
          messageCount: messages.length,
          tools: toolDescriptors.map((tool) => tool.name),
        });

        const response = await this.provider.generate({
          messages,
          systemPrompt: this.composeSystemPrompt(),
          tools: toolDescriptors,
          signal: options?.signal,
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

        this.logger?.debug("llm:response", {
          step,
          provider: this.provider.name,
          durationMs: Math.round(performance.now() - llmStart),
          done: response.done,
          text: response.text ?? "",
          toolCalls: response.toolCalls ?? [],
          usage: response.usage,
        });

        if (response.usage?.estimatedCostUsd) {
          this.spentUsd += response.usage.estimatedCostUsd;
          const budgetCheck = this.guardrails.checkBudget(this.spentUsd);
          if (!budgetCheck.allowed) {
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
        }

        const toolCalls = response.toolCalls ?? [];

        if (response.text) {
          const outputCheck = await this.guardrails.checkOutput(response.text);
          if (!outputCheck.allowed) {
            const reason = outputCheck.reason ?? "Blocked by output guardrail";
            this.logger?.warn("guardrail:triggered", {
              step,
              stage: "output",
              rule: outputCheck.rule,
              reason,
              outputPreview: response.text.slice(0, 500),
            });
            this.emit({ type: "guardrail:blocked", stage: "output", reason });
            return {
              ok: false,
              finalText: "",
              steps: step,
              blockedReason: reason,
            };
          }

          finalText = response.text;
        }

        if (response.text || toolCalls.length > 0) {
          const assistantMessage = this.memory.addMessage(
            "assistant",
            response.text ?? "",
            toolCalls.length > 0 ? { toolCalls } : undefined,
          );
          this.emit({ type: "message", message: assistantMessage });
        }

        if (toolCalls.length === 0 || response.done) {
          this.logger?.info("turn:complete", { step, finalText });
          this.emit({ type: "turn:complete", step, finalText });
          return { ok: true, finalText, steps: step };
        }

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
            const blockedMsg = this.memory.addMessage(
              "tool",
              JSON.stringify({ ok: false, error: reason }),
              { toolCallId: call.id, toolName: call.name },
            );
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
            signal: options?.signal,
            askQuestion: this.createToolAskQuestionHandler(step),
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

          const toolMessage = this.memory.addMessage(
            "tool",
            JSON.stringify(result),
            {
              toolCallId: call.id,
              toolName: call.name,
            },
          );
          this.emit({ type: "message", message: toolMessage });
        }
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
}
