import { resolve } from "node:path"
import { Guardrails } from "./guardrails.ts"
import { AgentMemory } from "./memory.ts"
import { assertPathWithinProject } from "./path-guard.ts"
import { SkillManager } from "./skills.ts"
import { ToolRegistry } from "./tools.ts"
import type { AgentEvent, ModelProvider } from "./types.ts"

export type AgentEventListener = (event: AgentEvent) => void

export interface AgentLoopConfig {
  provider: ModelProvider
  projectDir?: string
  systemPrompt?: string
  tools?: ToolRegistry
  skills?: SkillManager
  memory?: AgentMemory
  guardrails?: Guardrails
}

export interface RunTurnResult {
  ok: boolean
  finalText: string
  steps: number
  blockedReason?: string
}

const DEFAULT_SYSTEM_PROMPT =
  "You are Talice Gaffer, an autonomous media generation agent. Plan and orchestrate video, text, audio, and rendering tools to produce high-quality videos."

export class AgentLoop {
  readonly projectDir: string
  readonly tools: ToolRegistry
  readonly skills: SkillManager
  readonly memory: AgentMemory
  readonly guardrails: Guardrails

  private readonly provider: ModelProvider
  private readonly baseSystemPrompt: string
  private readonly listeners = new Set<AgentEventListener>()
  private spentUsd = 0

  constructor(config: AgentLoopConfig) {
    this.provider = config.provider
    this.projectDir = resolve(config.projectDir ?? process.cwd())
    this.baseSystemPrompt = config.systemPrompt ?? DEFAULT_SYSTEM_PROMPT
    this.tools = config.tools ?? new ToolRegistry()
    this.skills = config.skills ?? new SkillManager()
    this.memory = config.memory ?? new AgentMemory()
    this.guardrails = config.guardrails ?? new Guardrails()

    this.guardrails.addToolRule({
      name: "project-write-boundary",
      check: async (call) => {
        if (call.name !== "write_file") return { allowed: true }
        const targetPath = call.args.path
        if (typeof targetPath !== "string" || !targetPath) {
          return { allowed: true }
        }
        try {
          await assertPathWithinProject(this.projectDir, targetPath, {
            allowRoot: false,
            action: "Write",
          })
          return { allowed: true }
        } catch (err) {
          return {
            allowed: false,
            reason: err instanceof Error ? err.message : String(err),
          }
        }
      },
    })
  }

  onEvent(listener: AgentEventListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(event: AgentEvent): void {
    for (const listener of this.listeners) {
      listener(event)
    }
  }

  private composeSystemPrompt(): string {
    const projectContext = `Project directory: ${this.projectDir}\nAll file writes must stay inside this project directory; writing outside it is forbidden.`
    const skillContext = this.skills.buildPromptContext()
    return skillContext
      ? `${this.baseSystemPrompt}\n\n${projectContext}\n\n${skillContext}`
      : `${this.baseSystemPrompt}\n\n${projectContext}`
  }

  async runTurn(userPrompt: string, options?: { signal?: AbortSignal }): Promise<RunTurnResult> {
    const inputCheck = await this.guardrails.checkInput(userPrompt)
    if (!inputCheck.allowed) {
      const reason = inputCheck.reason ?? "Blocked by input guardrail"
      this.emit({ type: "guardrail:blocked", stage: "input", reason })
      return { ok: false, finalText: "", steps: 0, blockedReason: reason }
    }

    const userMessage = this.memory.addMessage("user", userPrompt)
    this.emit({ type: "message", message: userMessage })

    const maxSteps = this.guardrails.maxStepsPerTurn
    let finalText = ""

    for (let step = 1; step <= maxSteps; step += 1) {
      this.emit({ type: "turn:start", step })

      try {
        let streamedText = ""
        const response = await this.provider.generate({
          messages: this.memory.getMessages(),
          systemPrompt: this.composeSystemPrompt(),
          tools: this.tools.toModelDescriptors(),
          signal: options?.signal,
          onToken: (delta) => {
            if (!delta) return
            streamedText += delta
            this.emit({ type: "message:delta", delta, accumulated: streamedText })
          },
        })

        if (response.usage?.estimatedCostUsd) {
          this.spentUsd += response.usage.estimatedCostUsd
          const budgetCheck = this.guardrails.checkBudget(this.spentUsd)
          if (!budgetCheck.allowed) {
            const reason = budgetCheck.reason ?? "Budget exceeded"
            this.emit({ type: "guardrail:blocked", stage: "output", reason })
            return { ok: false, finalText, steps: step, blockedReason: reason }
          }
        }

        const toolCalls = response.toolCalls ?? []

        if (response.text) {
          const outputCheck = await this.guardrails.checkOutput(response.text)
          if (!outputCheck.allowed) {
            const reason = outputCheck.reason ?? "Blocked by output guardrail"
            this.emit({ type: "guardrail:blocked", stage: "output", reason })
            return { ok: false, finalText: "", steps: step, blockedReason: reason }
          }

          finalText = response.text
        }

        if (response.text || toolCalls.length > 0) {
          const assistantMessage = this.memory.addMessage(
            "assistant",
            response.text ?? "",
            toolCalls.length > 0 ? { toolCalls } : undefined,
          )
          this.emit({ type: "message", message: assistantMessage })
        }

        if (toolCalls.length === 0 || response.done) {
          this.emit({ type: "turn:complete", step, finalText })
          return { ok: true, finalText, steps: step }
        }

        for (const call of toolCalls) {
          const toolCheck = await this.guardrails.checkToolCall(call)
          if (!toolCheck.allowed) {
            const reason = toolCheck.reason ?? `Tool "${call.name}" blocked`
            this.emit({ type: "guardrail:blocked", stage: "tool", reason })
            const blockedMsg = this.memory.addMessage(
              "tool",
              JSON.stringify({ ok: false, error: reason }),
              { toolCallId: call.id, toolName: call.name },
            )
            this.emit({ type: "message", message: blockedMsg })
            continue
          }

          this.emit({ type: "tool:start", call })
          const result = await this.tools.execute(call, {
            sessionId: this.memory.sessionId,
            projectDir: this.projectDir,
            signal: options?.signal,
          })
          this.emit({ type: "tool:end", result })

          const toolMessage = this.memory.addMessage("tool", JSON.stringify(result), {
            toolCallId: call.id,
            toolName: call.name,
          })
          this.emit({ type: "message", message: toolMessage })
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err))
        this.emit({ type: "error", error })
        throw error
      }
    }

    const limitReason = `Reached max steps per turn (${maxSteps})`
    this.emit({ type: "guardrail:blocked", stage: "output", reason: limitReason })
    return { ok: false, finalText, steps: maxSteps, blockedReason: limitReason }
  }
}
