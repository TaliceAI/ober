import {
  BoxRenderable,
  ScrollBoxRenderable,
  TextRenderable,
  bold,
  fg,
  t,
  type RenderContext,
} from "@opentui/core";
import type { AgentTool } from "../../agent/tools.ts";
import type { AgentEvent, PlanApprovalStatus } from "../../agent/types.ts";
import { LoadingMessage } from "./loading.ts";
import { theme } from "../theme.ts";
import { ToolExecutionWidget } from "./tool-output.ts";

export type FeedMessageRole =
  "system" | "user" | "assistant" | "tool" | "error";

export interface ShowLoadingOptions {
  detail?: string;
  /** Omit the `OBER (...)` header row (e.g. when already below streamed prose). */
  compact?: boolean;
  /** Preserve this loading indicator across the very next `turn:start` event. */
  sticky?: boolean;
}

export interface WorkspaceFeedControllerOptions {
  renderer: RenderContext;
  feedBox: ScrollBoxRenderable;
  getAssistantLabel: () => string;
  getTool: (
    name: string,
  ) => Pick<AgentTool, "formatSummary" | "pluginId"> | undefined;
  setStatus: (label: string, color: string) => void;
  onPlanState?: (status: PlanApprovalStatus) => void;
  onRefreshPanels?: () => void;
  /** Animation interval for ephemeral loading widgets; pass 0 in deterministic tests. */
  loadingIntervalMs?: number;
}

interface ActiveStreamMessage {
  box: BoxRenderable;
  bodyText: TextRenderable;
}

/**
 * Owns permanent messages, tool execution widgets, and ephemeral activity
 * indicators inside the Workspace `ScrollBoxRenderable`.
 *
 * Guarantees that whitespace-only streaming chunks never leave empty assistant
 * headers in the transcript, while keeping live ephemeral activity visible
 * during thinking, tool-argument streaming, unloaded-tool loading, and retries.
 */
export class WorkspaceFeedController {
  private readonly renderer: RenderContext;
  private readonly feedBox: ScrollBoxRenderable;
  private readonly getAssistantLabel: () => string;
  private readonly getTool: WorkspaceFeedControllerOptions["getTool"];
  private readonly setStatus: WorkspaceFeedControllerOptions["setStatus"];
  private readonly onPlanState?: WorkspaceFeedControllerOptions["onPlanState"];
  private readonly onRefreshPanels?: WorkspaceFeedControllerOptions["onRefreshPanels"];
  private readonly loadingIntervalMs?: number;

  private activeLoading: LoadingMessage | null = null;
  private activeStream: ActiveStreamMessage | null = null;
  private carryOverLoading = false;
  private readonly activeToolWidgets = new Map<string, ToolExecutionWidget>();
  private isDestroyed = false;

  constructor(options: WorkspaceFeedControllerOptions) {
    this.renderer = options.renderer;
    this.feedBox = options.feedBox;
    this.getAssistantLabel = options.getAssistantLabel;
    this.getTool = options.getTool;
    this.setStatus = options.setStatus;
    this.onPlanState = options.onPlanState;
    this.onRefreshPanels = options.onRefreshPanels;
    this.loadingIntervalMs = options.loadingIntervalMs;
  }

  get hasActiveLoading(): boolean {
    return this.activeLoading !== null;
  }

  get currentLoadingMessage(): string | null {
    return this.activeLoading?.currentMessage ?? null;
  }

  get currentLoadingDetail(): string | null {
    return this.activeLoading ? this.activeLoading.currentDetail : null;
  }

  appendMessage(
    role: FeedMessageRole,
    text: string,
    labelOverride?: string,
  ): void {
    if (this.isDestroyed || this.feedBox.isDestroyed) return;

    const msgBox = new BoxRenderable(this.renderer, {
      width: "100%",
      flexDirection: "column",
      paddingLeft: 1,
      paddingRight: 1,
      marginBottom: 1,
    });

    const label =
      role === "user"
        ? t`${bold(fg(theme.accentSecondary)(labelOverride ?? "You"))}`
        : role === "assistant"
          ? t`${bold(fg(theme.accent)(labelOverride ?? this.getAssistantLabel()))}`
          : role === "tool"
            ? t`${bold(fg(theme.warning)(labelOverride ?? "Tool"))}`
            : role === "error"
              ? t`${bold(fg(theme.error)(labelOverride ?? "Error"))}`
              : t`${bold(fg(theme.textMuted)(labelOverride ?? "System"))}`;

    msgBox.add(new TextRenderable(this.renderer, { content: label }));
    msgBox.add(
      new TextRenderable(this.renderer, {
        content: text,
        fg:
          role === "user" || role === "assistant"
            ? theme.text
            : theme.textMuted,
        wrapMode: "word",
      }),
    );
    this.feedBox.add(msgBox);
  }

  showLoading(message = "Thinking", options?: ShowLoadingOptions): void {
    if (this.isDestroyed || this.feedBox.isDestroyed) return;

    const showHeader = !(options?.compact ?? false);
    this.carryOverLoading = Boolean(options?.sticky);

    if (this.activeLoading && this.activeLoading.hasHeader === showHeader) {
      this.activeLoading.update({
        message,
        detail: options?.detail ?? null,
      });
      return;
    }

    this.clearLoading();
    this.carryOverLoading = Boolean(options?.sticky);
    this.activeLoading = new LoadingMessage(this.renderer, {
      label: this.getAssistantLabel(),
      message,
      detail: options?.detail,
      showHeader,
      intervalMs: this.loadingIntervalMs,
    });
    this.feedBox.add(this.activeLoading.element);
  }

  clearLoading(): void {
    this.carryOverLoading = false;
    if (!this.activeLoading) return;
    const widget = this.activeLoading;
    this.activeLoading = null;
    widget.stop();
    if (!this.isDestroyed && !this.feedBox.isDestroyed) {
      this.feedBox.remove(widget.element);
      widget.destroy();
    }
  }

  resetStream(): void {
    this.discardStreamIfEmpty();
    this.activeStream = null;
  }

  stopActiveToolWidgets(): void {
    for (const widget of this.activeToolWidgets.values()) {
      widget.stop();
    }
    this.activeToolWidgets.clear();
  }

  destroy(): void {
    this.isDestroyed = true;
    this.stopActiveToolWidgets();
    this.clearLoading();
    this.activeStream = null;
  }

  handleAgentEvent(event: AgentEvent): void {
    if (this.isDestroyed) return;

    switch (event.type) {
      case "turn:start":
        this.resetStream();
        this.setStatus(`THINKING (step ${event.step})`, theme.warning);
        if (this.carryOverLoading && this.activeLoading) {
          this.carryOverLoading = false;
        } else if (this.activeLoading && this.activeLoading.hasHeader) {
          this.activeLoading.update({
            message: "Thinking",
            detail: null,
            resetTimer: true,
          });
        } else {
          this.showLoading("Thinking");
        }
        break;

      case "activity": {
        this.carryOverLoading = false;
        const statusColor =
          event.kind === "preparing_tool"
            ? theme.accentSecondary
            : theme.warning;
        const statusPrefix =
          event.kind === "preparing_tool"
            ? "PREPARING"
            : event.kind === "loading_tool"
              ? "LOADING TOOL"
              : event.kind === "retrying"
                ? "RETRYING"
                : event.kind === "reading_context"
                  ? "READING CONTEXT"
                  : event.kind === "writing"
                    ? "WRITING"
                    : "THINKING";
        this.setStatus(`${statusPrefix} (step ${event.step})`, statusColor);
        this.showLoading(event.label, {
          detail: event.detail,
          compact: Boolean(this.activeStream),
          sticky: event.kind === "loading_tool",
        });
        break;
      }

      case "message:delta": {
        if (!this.activeStream) {
          const trimmedStart = event.accumulated.trimStart();
          if (!trimmedStart) {
            break;
          }
          this.clearLoading();
          this.setStatus("STREAMING", theme.accent);
          this.activeStream = this.startStreamingMessage(trimmedStart);
        } else {
          // Text continues after a pause that showed an activity.
          if (this.activeLoading) {
            this.clearLoading();
            this.setStatus("STREAMING", theme.accent);
          }
          this.activeStream.bodyText.content = event.accumulated.trimStart();
        }
        break;
      }

      case "message": {
        if (event.message.role === "user") {
          this.appendMessage("user", event.message.content);
        } else if (event.message.role === "assistant") {
          const normalized = event.message.content.trim();
          const hasToolCalls = Boolean(event.message.toolCalls?.length);
          if (this.activeStream) {
            if (normalized) {
              this.activeStream.bodyText.content = normalized;
              this.activeStream = null;
              if (!hasToolCalls) {
                this.clearLoading();
              }
            } else {
              this.removeActiveStream();
              if (!hasToolCalls) {
                this.clearLoading();
              }
            }
          } else if (normalized) {
            this.clearLoading();
            this.appendMessage("assistant", normalized);
          } else if (!hasToolCalls) {
            this.clearLoading();
          }
        }
        break;
      }

      case "tool:start": {
        this.clearLoading();
        this.resetStream();
        if (event.call.name === "ask_question") {
          this.setStatus("WAITING FOR INPUT", theme.accentSecondary);
          break;
        }
        if (event.call.name === "request_plan_approval") {
          this.setStatus("WAITING FOR PLAN APPROVAL", theme.warning);
          break;
        }
        this.setStatus(`TOOL: ${event.call.name}`, theme.accentSecondary);
        const existing = this.activeToolWidgets.get(event.call.id);
        existing?.stop();
        const toolWidget = new ToolExecutionWidget(
          this.renderer,
          event.call,
          this.getTool(event.call.name),
        );
        this.activeToolWidgets.set(event.call.id, toolWidget);
        this.feedBox.add(toolWidget.element);
        break;
      }

      case "tool:output": {
        const toolWidget = this.activeToolWidgets.get(event.toolCallId);
        toolWidget?.appendOutput(event.chunk);
        break;
      }

      case "tool:end": {
        this.onRefreshPanels?.();
        if (
          (event.result.name === "ask_question" ||
            event.result.name === "request_plan_approval") &&
          event.result.ok
        ) {
          break;
        }
        const toolWidget = this.activeToolWidgets.get(event.result.toolCallId);
        if (toolWidget) {
          toolWidget.finish(event.result);
          this.activeToolWidgets.delete(event.result.toolCallId);
        } else {
          this.appendMessage(
            event.result.ok ? "tool" : "error",
            event.result.ok
              ? `${event.result.name} completed in ${event.result.durationMs}ms`
              : `${event.result.name} failed: ${event.result.error}`,
          );
        }
        break;
      }

      case "plan:state":
        this.onPlanState?.(event.status);
        break;

      case "guardrail:blocked":
        this.clearLoading();
        this.stopActiveToolWidgets();
        this.resetStream();
        this.appendMessage(
          "error",
          `[${event.stage}] ${event.reason}`,
          "Guardrail",
        );
        this.setStatus("BLOCKED", theme.error);
        break;

      case "context:compacted":
        this.clearLoading();
        this.resetStream();
        if (event.reason === "memory_pressure") {
          this.appendMessage(
            "system",
            "The model server is low on memory. OBER uses a shorter context for the rest of this turn; the session history is kept.",
            "Context",
          );
          this.showLoading("Retrying with a shorter context");
          break;
        }
        this.appendMessage(
          "system",
          `${event.reason === "model_change" && event.afterTokens > event.beforeTokens ? "Restored earlier context" : "Compacted context"} (~${event.beforeTokens} -> ~${event.afterTokens} tokens / ${event.contextWindow ?? "unknown"} window, ${event.messagesBefore} -> ${event.messagesAfter} msgs).`,
          "Context",
        );
        if (event.reason === "manual") break;
        this.showLoading(
          event.reason === "overflow_retry"
            ? "Retrying with compacted context"
            : "Thinking",
        );
        break;

      case "turn:complete":
        this.clearLoading();
        this.stopActiveToolWidgets();
        this.resetStream();
        this.onRefreshPanels?.();
        this.setStatus("READY", theme.success);
        break;

      case "error":
        this.clearLoading();
        this.stopActiveToolWidgets();
        this.resetStream();
        this.appendMessage("error", event.error.message);
        this.setStatus("ERROR", theme.error);
        break;
    }
  }

  private startStreamingMessage(initialText: string): ActiveStreamMessage {
    const box = new BoxRenderable(this.renderer, {
      width: "100%",
      flexDirection: "column",
      paddingLeft: 1,
      paddingRight: 1,
      marginBottom: 1,
    });
    box.add(
      new TextRenderable(this.renderer, {
        content: t`${bold(fg(theme.accent)(this.getAssistantLabel()))}`,
      }),
    );
    const bodyText = new TextRenderable(this.renderer, {
      content: initialText,
      fg: theme.text,
      wrapMode: "word",
    });
    box.add(bodyText);
    this.feedBox.add(box);
    return { box, bodyText };
  }

  private discardStreamIfEmpty(): void {
    if (!this.activeStream) return;
    const raw =
      typeof this.activeStream.bodyText.content === "string"
        ? this.activeStream.bodyText.content
        : "";
    if (!raw.trim()) {
      this.removeActiveStream();
    }
  }

  private removeActiveStream(): void {
    if (!this.activeStream) return;
    const { box } = this.activeStream;
    this.activeStream = null;
    if (!this.isDestroyed && !this.feedBox.isDestroyed) {
      this.feedBox.remove(box);
      box.destroyRecursively();
    }
  }
}
