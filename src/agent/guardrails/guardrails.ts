import { isWorkbenchToolName } from "../tools.ts";
import type { ToolCall } from "../types.ts";

export interface GuardrailDecision {
  allowed: boolean;
  reason?: string;
  rule?: string;
}

export interface GuardrailRule<TPayload = unknown> {
  name: string;
  check: (payload: TPayload) => GuardrailDecision | Promise<GuardrailDecision>;
}

export interface GuardrailLimits {
  maxStepsPerTurn?: number;
  maxPromptLength?: number;
  maxCostUsd?: number;
  allowedTools?: string[];
  blockedTools?: string[];
}

export class Guardrails {
  private readonly limits: Required<
    Pick<GuardrailLimits, "maxStepsPerTurn" | "maxPromptLength">
  > &
    Omit<GuardrailLimits, "maxStepsPerTurn" | "maxPromptLength">;
  private readonly inputRules: GuardrailRule<string>[] = [];
  private readonly toolRules: GuardrailRule<ToolCall>[] = [];
  private readonly outputRules: GuardrailRule<string>[] = [];

  constructor(limits?: GuardrailLimits) {
    this.limits = {
      maxStepsPerTurn: limits?.maxStepsPerTurn ?? 64,
      maxPromptLength: limits?.maxPromptLength ?? 32_000,
      maxCostUsd: limits?.maxCostUsd,
      allowedTools: limits?.allowedTools,
      blockedTools: limits?.blockedTools,
    };
  }

  get maxStepsPerTurn(): number {
    return this.limits.maxStepsPerTurn;
  }

  /** Returns whether a tool name is permitted by static blocked/allowed lists. */
  isToolAllowed(toolName: string): boolean {
    if (this.limits.blockedTools?.includes(toolName)) {
      return false;
    }
    if (
      this.limits.allowedTools &&
      !isWorkbenchToolName(toolName) &&
      !this.limits.allowedTools.includes(toolName)
    ) {
      return false;
    }
    return true;
  }

  addInputRule(rule: GuardrailRule<string>): this {
    this.inputRules.push(rule);
    return this;
  }

  addToolRule(rule: GuardrailRule<ToolCall>): this {
    this.toolRules.push(rule);
    return this;
  }

  addOutputRule(rule: GuardrailRule<string>): this {
    this.outputRules.push(rule);
    return this;
  }

  async checkInput(prompt: string): Promise<GuardrailDecision> {
    if (!prompt.trim()) {
      return {
        allowed: false,
        rule: "non-empty-prompt",
        reason: "Prompt cannot be empty",
      };
    }
    if (prompt.length > this.limits.maxPromptLength) {
      return {
        allowed: false,
        rule: "max-prompt-length",
        reason: `Prompt exceeds max length of ${this.limits.maxPromptLength} characters`,
      };
    }
    for (const rule of this.inputRules) {
      const result = await rule.check(prompt);
      if (!result.allowed) return { ...result, rule: result.rule ?? rule.name };
    }
    return { allowed: true };
  }

  async checkToolCall(call: ToolCall): Promise<GuardrailDecision> {
    if (this.limits.blockedTools?.includes(call.name)) {
      return {
        allowed: false,
        rule: "blocked-tools",
        reason: `Tool "${call.name}" is blocked by guardrails`,
      };
    }
    if (
      this.limits.allowedTools &&
      !isWorkbenchToolName(call.name) &&
      !this.limits.allowedTools.includes(call.name)
    ) {
      return {
        allowed: false,
        rule: "allowed-tools",
        reason: `Tool "${call.name}" is not in the allowed list`,
      };
    }
    for (const rule of this.toolRules) {
      const result = await rule.check(call);
      if (!result.allowed) return { ...result, rule: result.rule ?? rule.name };
    }
    return { allowed: true };
  }

  async checkOutput(output: string): Promise<GuardrailDecision> {
    for (const rule of this.outputRules) {
      const result = await rule.check(output);
      if (!result.allowed) return { ...result, rule: result.rule ?? rule.name };
    }
    return { allowed: true };
  }

  checkBudget(spentUsd: number): GuardrailDecision {
    if (
      this.limits.maxCostUsd !== undefined &&
      spentUsd > this.limits.maxCostUsd
    ) {
      return {
        allowed: false,
        rule: "max-cost-usd",
        reason: `Estimated cost ($${spentUsd.toFixed(4)}) exceeded budget ($${this.limits.maxCostUsd.toFixed(
          4,
        )})`,
      };
    }
    return { allowed: true };
  }
}
