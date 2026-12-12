export type MessageRole = "system" | "user" | "assistant" | "tool"

export interface AgentMessage {
  id: string
  role: MessageRole
  content: string
  createdAt: number
  toolCallId?: string
  toolName?: string
  toolCalls?: ToolCall[]
  metadata?: Record<string, unknown>
}

export interface ToolCall {
  id: string
  name: string
  args: Record<string, unknown>
}

export interface ToolResult {
  toolCallId: string
  name: string
  ok: boolean
  output: unknown
  error?: string
  durationMs: number
}

export interface ModelResponse {
  text?: string
  toolCalls?: ToolCall[]
  done?: boolean
  usage?: {
    inputTokens?: number
    outputTokens?: number
    estimatedCostUsd?: number
  }
}

export interface ModelProvider {
  name: string
  generate(input: {
    messages: AgentMessage[]
    systemPrompt: string
    tools: Array<{
      name: string
      description: string
      parameters?: Record<string, unknown>
    }>
    signal?: AbortSignal
    onToken?: (token: string) => void
  }): Promise<ModelResponse>
}

export type AgentEvent =
  | { type: "turn:start"; step: number }
  | { type: "message"; message: AgentMessage }
  | { type: "message:delta"; delta: string; accumulated: string }
  | { type: "tool:start"; call: ToolCall }
  | { type: "tool:end"; result: ToolResult }
  | { type: "guardrail:blocked"; reason: string; stage: "input" | "tool" | "output" }
  | { type: "turn:complete"; step: number; finalText: string }
  | { type: "error"; error: Error }
