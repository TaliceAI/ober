export type MessageRole = "system" | "user" | "assistant" | "tool";

export interface AgentMessage {
  id: string;
  role: MessageRole;
  content: string;
  createdAt: number;
  toolCallId?: string;
  toolName?: string;
  toolCalls?: ToolCall[];
  metadata?: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  toolCallId: string;
  name: string;
  ok: boolean;
  output: unknown;
  error?: string;
  durationMs: number;
}

export interface ModelResponse {
  text?: string;
  thinking?: string;
  toolCalls?: ToolCall[];
  done?: boolean;
  doneReason?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    estimatedCostUsd?: number;
  };
}

export interface ModelProvider {
  name: string;
  /** Total context window (input + output tokens) reported for the loaded model; undefined if unknown. */
  contextWindow?: number;
  /** Maximum output tokens allowed per generation step. */
  maxOutputTokens?: number;
  /**
   * Runs on the user's own hardware, where reading a prompt again takes minutes.
   * The start of the prompt, including the tool list, is then kept unchanged.
   */
  local?: boolean;
  generate(input: {
    messages: AgentMessage[];
    systemPrompt: string;
    tools: Array<{
      name: string;
      description: string;
      parameters?: Record<string, unknown>;
    }>;
    signal?: AbortSignal;
    onToken?: (token: string) => void;
    onThinking?: (delta: string) => void;
    onToolCallDelta?: (delta: { index: number; name?: string }) => void;
  }): Promise<ModelResponse>;
}

export type QuestionType = "select" | "text";

export interface QuestionOption {
  label: string;
  description?: string;
  value?: string;
}

export interface QuestionRequest {
  id: string;
  /** Heading of the dialog. Defaults to a question from the agent. */
  title?: string;
  question: string;
  type: QuestionType;
  options?: QuestionOption[];
  placeholder?: string;
  defaultValue?: string;
  allowCustomAnswer?: boolean;
  customOptionLabel?: string;
}

export type PlanApprovalStatus =
  "none" | "pending_approval" | "revision_pending" | "approved";

export interface QuestionAnswer {
  questionId: string;
  type: QuestionType;
  answer: string;
  selectedIndex?: number;
  selectedOption?: QuestionOption;
  cancelled?: boolean;
}

export type AskQuestionHandler = (
  request: QuestionRequest,
  signal?: AbortSignal,
) => Promise<QuestionAnswer>;

export type ToolOutputStream = "stdout" | "stderr";

export type AgentActivityKind =
  | "reading_context"
  | "thinking"
  | "writing"
  | "preparing_tool"
  | "loading_tool"
  | "retrying"
  | "compacting";

export type AgentEvent =
  | { type: "turn:start"; step: number }
  | {
      type: "activity";
      step: number;
      kind: AgentActivityKind;
      label: string;
      detail?: string;
    }
  | { type: "message"; message: AgentMessage }
  | { type: "message:delta"; delta: string; accumulated: string }
  | { type: "tool:start"; call: ToolCall }
  | {
      type: "tool:output";
      toolCallId: string;
      name: string;
      stream: ToolOutputStream;
      chunk: string;
    }
  | { type: "tool:end"; result: ToolResult }
  | { type: "question:ask"; request: QuestionRequest }
  | {
      type: "question:answered";
      request: QuestionRequest;
      answer: QuestionAnswer;
    }
  | {
      type: "guardrail:blocked";
      reason: string;
      stage: "input" | "tool" | "output";
    }
  | {
      type: "context:compacted";
      step: number;
      reason:
        | "threshold"
        | "overflow_retry"
        | "memory_pressure"
        | "model_change"
        | "manual";
      beforeTokens: number;
      afterTokens: number;
      /** Null when the provider does not report one. */
      contextWindow: number | null;
      maxInputTokens: number;
      messagesBefore: number;
      messagesAfter: number;
    }
  | {
      type: "context:usage";
      /** Input size of the latest request, estimated until the provider reports it. */
      tokens: number;
      /** Null when the provider does not report one. */
      contextWindow: number | null;
    }
  | { type: "plan:state"; status: PlanApprovalStatus }
  | {
      type: "workbench:changed";
      loadedTools: string[];
      added: string[];
      removed: string[];
    }
  | { type: "turn:complete"; step: number; finalText: string }
  | { type: "error"; error: Error };
