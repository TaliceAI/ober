import {
  BoxRenderable,
  InputRenderable,
  InputRenderableEvents,
  SelectRenderable,
  SelectRenderableEvents,
  TextRenderable,
  bold,
  fg,
  t,
  type KeyEvent,
  type RenderContext,
  type SelectOption,
} from "@opentui/core";
import type {
  QuestionAnswer,
  QuestionOption,
  QuestionRequest,
} from "../../agent/types.ts";
import { theme } from "../theme.ts";

const CUSTOM_OPTION_SENTINEL = "__ober_custom_answer__";

export interface QuestionWidget {
  readonly element: BoxRenderable;
  readonly promise: Promise<QuestionAnswer>;
  focus(): void;
  destroy(): void;
}

export class TextQuestionWidget implements QuestionWidget {
  readonly element: BoxRenderable;
  readonly promise: Promise<QuestionAnswer>;

  private readonly input: InputRenderable;
  private readonly hintText: TextRenderable;
  private readonly request: QuestionRequest;
  private readonly signal?: AbortSignal;
  private settled = false;
  private resolveAnswer!: (answer: QuestionAnswer) => void;
  private readonly onAbort: () => void;

  constructor(
    ctx: RenderContext,
    request: QuestionRequest,
    signal?: AbortSignal,
  ) {
    this.request = request;
    this.signal = signal;

    this.promise = new Promise<QuestionAnswer>((resolve) => {
      this.resolveAnswer = resolve;
    });

    this.element = new BoxRenderable(ctx, {
      id: `question-text-${request.id}`,
      width: "100%",
      flexShrink: 0,
      flexDirection: "column",
      paddingLeft: 1,
      paddingRight: 1,
      paddingTop: 1,
      paddingBottom: 1,
      gap: 1,
      border: true,
      borderStyle: "rounded",
      borderColor: theme.accentSecondary,
      backgroundColor: theme.surfaceElevated,
      title: ` ${request.title ?? "Agent Question · Open Text"} `,
      titleColor: theme.accentSecondary,
      bottomTitle: " Enter: submit · Esc: cancel ",
      bottomTitleAlignment: "right",
    });

    this.element.add(
      new TextRenderable(ctx, {
        content: t`${bold(fg(theme.accentSecondary)("?"))} ${bold(fg(theme.text)(request.question))}`,
        wrapMode: "word",
      }),
    );

    const inputContainer = new BoxRenderable(ctx, {
      width: "100%",
      height: 3,
      paddingLeft: 1,
      paddingRight: 1,
      border: true,
      borderStyle: "rounded",
      borderColor: theme.borderFocused,
      backgroundColor: theme.surface,
    });

    this.input = new InputRenderable(ctx, {
      id: `question-text-input-${request.id}`,
      width: "100%",
      value: request.defaultValue ?? "",
      placeholder: request.placeholder ?? "Type your answer and press Enter...",
      placeholderColor: theme.textDim,
      textColor: theme.text,
      focusedTextColor: theme.text,
      backgroundColor: theme.surface,
      focusedBackgroundColor: theme.surface,
      cursorColor: theme.accent,
      selectionBg: theme.selectionBg,
      selectionFg: theme.text,
      onKeyDown: (key: KeyEvent) => {
        if (key.name === "escape") {
          this.settle({
            questionId: this.request.id,
            type: "text",
            answer: "",
            cancelled: true,
          });
        }
      },
    });

    this.hintText = new TextRenderable(ctx, {
      content: "",
      fg: theme.warning,
    });

    this.input.on(InputRenderableEvents.ENTER, (rawValue: string) => {
      const answer = rawValue.trim();
      if (!answer) {
        this.hintText.content =
          "Please enter a response, or press Esc to cancel.";
        return;
      }
      this.settle({
        questionId: this.request.id,
        type: "text",
        answer,
      });
    });

    inputContainer.add(this.input);
    this.element.add(inputContainer);
    this.element.add(this.hintText);

    this.onAbort = () => {
      this.settle({
        questionId: this.request.id,
        type: "text",
        answer: "",
        cancelled: true,
      });
    };

    if (this.signal?.aborted) {
      this.onAbort();
    } else {
      this.signal?.addEventListener("abort", this.onAbort, { once: true });
    }
  }

  private settle(answer: QuestionAnswer): void {
    if (this.settled) return;
    this.settled = true;
    this.signal?.removeEventListener("abort", this.onAbort);
    this.resolveAnswer(answer);
  }

  focus(): void {
    if (!this.settled && !this.input.isDestroyed) {
      this.input.focus();
    }
  }

  destroy(): void {
    this.signal?.removeEventListener("abort", this.onAbort);
    if (!this.settled) {
      this.settle({
        questionId: this.request.id,
        type: "text",
        answer: "",
        cancelled: true,
      });
    }
    if (!this.element.isDestroyed) {
      this.element.destroyRecursively();
    }
  }
}

export class SelectQuestionWidget implements QuestionWidget {
  readonly element: BoxRenderable;
  readonly promise: Promise<QuestionAnswer>;

  private readonly ctx: RenderContext;
  private readonly request: QuestionRequest;
  private readonly options: QuestionOption[];
  private readonly select: SelectRenderable;
  private readonly signal?: AbortSignal;
  private customContainer: BoxRenderable | null = null;
  private customInput: InputRenderable | null = null;
  private settled = false;
  private resolveAnswer!: (answer: QuestionAnswer) => void;
  private readonly onAbort: () => void;

  constructor(
    ctx: RenderContext,
    request: QuestionRequest,
    signal?: AbortSignal,
  ) {
    this.ctx = ctx;
    this.request = request;
    this.options = request.options ?? [];
    this.signal = signal;

    this.promise = new Promise<QuestionAnswer>((resolve) => {
      this.resolveAnswer = resolve;
    });

    const allowCustom = request.allowCustomAnswer !== false;
    const hasDescriptions = this.options.some((opt) =>
      Boolean(opt.description),
    );

    const selectOptions: SelectOption[] = this.options.map((opt) => ({
      name: opt.label,
      description: opt.description ?? "",
      value: opt.value ?? opt.label,
    }));

    if (allowCustom) {
      selectOptions.push({
        name: request.customOptionLabel ?? "Other (type custom answer)...",
        description: hasDescriptions
          ? request.customOptionLabel
            ? "Type your feedback or custom response"
            : "Enter a custom response"
          : "",
        value: CUSTOM_OPTION_SENTINEL,
      });
    }

    const linesPerItem = hasDescriptions ? 2 : 1;
    const selectHeight = Math.max(
      1,
      Math.min(selectOptions.length * linesPerItem, 10),
    );

    this.element = new BoxRenderable(ctx, {
      id: `question-select-${request.id}`,
      width: "100%",
      flexShrink: 0,
      flexDirection: "column",
      paddingLeft: 1,
      paddingRight: 1,
      paddingTop: 1,
      paddingBottom: 1,
      gap: 1,
      border: true,
      borderStyle: "rounded",
      borderColor: theme.accentSecondary,
      backgroundColor: theme.surfaceElevated,
      title: ` ${request.title ?? "Agent Question · Select"} `,
      titleColor: theme.accentSecondary,
      bottomTitle: " ↑/↓: navigate · Enter: select · Esc: cancel ",
      bottomTitleAlignment: "right",
    });

    this.element.add(
      new TextRenderable(ctx, {
        content: t`${bold(fg(theme.accentSecondary)("?"))} ${bold(fg(theme.text)(request.question))}`,
        wrapMode: "word",
      }),
    );

    this.select = new SelectRenderable(ctx, {
      id: `question-select-list-${request.id}`,
      width: "100%",
      height: selectHeight,
      options: selectOptions,
      showDescription: hasDescriptions,
      showSelectionIndicator: true,
      showScrollIndicator: true,
      wrapSelection: true,
      backgroundColor: theme.surface,
      focusedBackgroundColor: theme.surface,
      textColor: theme.text,
      focusedTextColor: theme.text,
      selectedBackgroundColor: theme.selectionBg,
      selectedTextColor: theme.accent,
      descriptionColor: theme.textMuted,
      selectedDescriptionColor: theme.text,
      onKeyDown: (key: KeyEvent) => {
        if (key.name === "escape") {
          this.settle({
            questionId: this.request.id,
            type: "select",
            answer: "",
            cancelled: true,
          });
        }
      },
    });

    this.select.on(
      SelectRenderableEvents.ITEM_SELECTED,
      (index: number, option: SelectOption) => {
        if (option.value === CUSTOM_OPTION_SENTINEL) {
          this.openCustomInput();
          return;
        }

        const chosen = this.options[index];
        this.settle({
          questionId: this.request.id,
          type: "select",
          answer:
            chosen?.value ??
            chosen?.label ??
            String(option.value ?? option.name),
          selectedIndex: index,
          selectedOption: chosen,
        });
      },
    );

    this.element.add(this.select);

    this.onAbort = () => {
      this.settle({
        questionId: this.request.id,
        type: "select",
        answer: "",
        cancelled: true,
      });
    };

    if (this.signal?.aborted) {
      this.onAbort();
    } else {
      this.signal?.addEventListener("abort", this.onAbort, { once: true });
    }
  }

  private openCustomInput(): void {
    if (this.customContainer || this.settled) return;

    this.element.remove(this.select);

    const container = new BoxRenderable(this.ctx, {
      width: "100%",
      height: 3,
      paddingLeft: 1,
      paddingRight: 1,
      border: true,
      borderStyle: "rounded",
      borderColor: theme.borderFocused,
      backgroundColor: theme.surface,
    });

    const input = new InputRenderable(this.ctx, {
      id: `question-select-custom-${this.request.id}`,
      width: "100%",
      placeholder:
        this.request.placeholder ??
        "Type your custom answer and press Enter (Esc to go back)...",
      placeholderColor: theme.textDim,
      textColor: theme.text,
      focusedTextColor: theme.text,
      backgroundColor: theme.surface,
      focusedBackgroundColor: theme.surface,
      cursorColor: theme.accent,
      selectionBg: theme.selectionBg,
      selectionFg: theme.text,
      onKeyDown: (key: KeyEvent) => {
        if (key.name === "escape") {
          this.closeCustomInput();
        }
      },
    });

    input.on(InputRenderableEvents.ENTER, (rawValue: string) => {
      const answer = rawValue.trim();
      if (!answer) return;
      this.settle({
        questionId: this.request.id,
        type: "select",
        answer,
      });
    });

    container.add(input);
    this.customContainer = container;
    this.customInput = input;
    this.element.add(container);
    input.focus();
  }

  private closeCustomInput(): void {
    if (!this.customContainer || this.settled) return;
    this.element.remove(this.customContainer);
    this.customContainer.destroyRecursively();
    this.customContainer = null;
    this.customInput = null;
    this.element.add(this.select);
    this.select.focus();
  }

  private settle(answer: QuestionAnswer): void {
    if (this.settled) return;
    this.settled = true;
    this.signal?.removeEventListener("abort", this.onAbort);
    this.resolveAnswer(answer);
  }

  focus(): void {
    if (this.settled) return;
    if (this.customInput && !this.customInput.isDestroyed) {
      this.customInput.focus();
    } else if (!this.select.isDestroyed) {
      this.select.focus();
    }
  }

  destroy(): void {
    this.signal?.removeEventListener("abort", this.onAbort);
    if (!this.settled) {
      this.settle({
        questionId: this.request.id,
        type: "select",
        answer: "",
        cancelled: true,
      });
    }
    if (!this.element.isDestroyed) {
      this.element.destroyRecursively();
    }
  }
}

export function createQuestionWidget(
  ctx: RenderContext,
  request: QuestionRequest,
  signal?: AbortSignal,
): QuestionWidget {
  return request.type === "select"
    ? new SelectQuestionWidget(ctx, request, signal)
    : new TextQuestionWidget(ctx, request, signal);
}
