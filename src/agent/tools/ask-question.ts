import type { AgentTool } from "../tools.ts";
import type {
  QuestionOption,
  QuestionRequest,
  QuestionType,
} from "../types.ts";

export type RawQuestionOption =
  | string
  | {
      label: string;
      description?: string;
      value?: string;
    };

export interface AskQuestionArgs extends Record<string, unknown> {
  question: string;
  type?: QuestionType;
  options?: RawQuestionOption[];
  placeholder?: string;
  defaultValue?: string;
  allowCustomAnswer?: boolean;
}

function normalizeOptions(rawOptions?: RawQuestionOption[]): QuestionOption[] {
  if (!Array.isArray(rawOptions)) return [];
  const normalized: QuestionOption[] = [];

  for (const item of rawOptions) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed) {
        normalized.push({ label: trimmed, value: trimmed });
      }
      continue;
    }

    if (item && typeof item === "object" && typeof item.label === "string") {
      const label = item.label.trim();
      if (!label) continue;
      const description =
        typeof item.description === "string" && item.description.trim()
          ? item.description.trim()
          : undefined;
      const value =
        typeof item.value === "string" && item.value.trim()
          ? item.value.trim()
          : label;
      normalized.push({ label, description, value });
    }
  }

  return normalized;
}

export const askQuestionTool: AgentTool<AskQuestionArgs> = {
  name: "ask_question",
  description:
    "Ask the user for clarification, direction, or a decision when requirements are ambiguous. Supports choosing an answer from a list ('select') or entering free-form text ('text').",
  category: "interaction",
  sideEffects: "interactive",
  parameters: {
    type: "object",
    properties: {
      question: {
        type: "string",
        description: "Clear, concise question to present to the user.",
      },
      type: {
        type: "string",
        enum: ["select", "text"],
        description:
          "Question input type: 'select' to pick from a list of options, or 'text' for open-ended text input. Defaults to 'select' if options are provided, otherwise 'text'.",
      },
      options: {
        type: "array",
        description:
          "Selectable choices when type is 'select'. Each item can be a string or an object with label, optional description, and optional value.",
        items: {
          oneOf: [
            { type: "string" },
            {
              type: "object",
              properties: {
                label: {
                  type: "string",
                  description: "Display label for the option.",
                },
                description: {
                  type: "string",
                  description: "Optional short explanation.",
                },
                value: {
                  type: "string",
                  description: "Optional return value (defaults to label).",
                },
              },
              required: ["label"],
            },
          ],
        },
      },
      placeholder: {
        type: "string",
        description: "Optional placeholder hint for open text input.",
      },
      defaultValue: {
        type: "string",
        description: "Optional pre-filled text value for open text input.",
      },
      allowCustomAnswer: {
        type: "boolean",
        description:
          "For 'select' questions, whether to include a custom text option alongside the list. Defaults to true.",
      },
    },
    required: ["question"],
  },
  async execute(args, ctx) {
    if (
      !args.question ||
      typeof args.question !== "string" ||
      !args.question.trim()
    ) {
      throw new Error("Missing required argument: question");
    }

    if (!ctx.askQuestion) {
      throw new Error(
        "ask_question is unavailable: no interactive question handler is configured in this environment",
      );
    }

    const normalizedOptions = normalizeOptions(args.options);
    const resolvedType: QuestionType =
      args.type === "select" || args.type === "text"
        ? args.type
        : normalizedOptions.length > 0
          ? "select"
          : "text";

    if (resolvedType === "select" && normalizedOptions.length === 0) {
      throw new Error(
        "Question type 'select' requires a non-empty options array",
      );
    }

    const request: QuestionRequest = {
      id: `q_${crypto.randomUUID().slice(0, 8)}`,
      question: args.question.trim(),
      type: resolvedType,
      ...(resolvedType === "select"
        ? {
            options: normalizedOptions,
            allowCustomAnswer: args.allowCustomAnswer ?? true,
          }
        : {}),
      ...(typeof args.placeholder === "string"
        ? { placeholder: args.placeholder }
        : {}),
      ...(typeof args.defaultValue === "string"
        ? { defaultValue: args.defaultValue }
        : {}),
    };

    const answer = await ctx.askQuestion(request, ctx.signal);
    return {
      questionId: answer.questionId,
      question: request.question,
      type: answer.type,
      answer: answer.answer,
      cancelled: Boolean(answer.cancelled),
      ...(answer.selectedIndex !== undefined
        ? { selectedIndex: answer.selectedIndex }
        : {}),
      ...(answer.selectedOption
        ? { selectedOption: answer.selectedOption }
        : {}),
      ...(!answer.cancelled && ctx.workbench?.enabled
        ? {
            note: 'User answered. If you have no further clarifying questions, call dispose with {"tools": ["ask_question"]} to free context.',
          }
        : {}),
    };
  },
};
