import { resolve } from "node:path";
import {
  BoxRenderable,
  ScrollBoxRenderable,
  TextRenderable,
  TextareaRenderable,
  bold,
  createCliRenderer,
  defaultTextareaKeyBindings,
  fg,
  t,
  type CliRenderer,
  type KeyEvent,
} from "@opentui/core";
import { AgentLoop } from "../agent/index.ts";
import {
  ModelSelectionService,
  type ManagedModelService,
} from "../models/index.ts";
import {
  createDefaultPluginManager,
  createSelectedToolRegistry,
  type PluginManager,
} from "../plugins/index.ts";
import { GafferHeader, type HeaderMenuAction } from "./header.ts";
import {
  AboutModal,
  HelpModal,
  type ActiveModalController,
} from "./info-modals.ts";
import { LoadingMessage } from "./loading.ts";
import { ModelConfigModal } from "./model-modal.ts";
import { PlanPanel } from "./plan-panel.ts";
import { PluginsModal } from "./plugins-modal.ts";
import { ProjectFilesPanel } from "./project-files-panel.ts";
import {
  createQuestionWidget,
  type QuestionWidget,
} from "./question-widget.ts";
import {
  attachSelectionClipboard,
  enableAreaSelection,
  formatCopiedFeedback,
  type SelectionClipboardController,
} from "./selection-clipboard.ts";
import { theme } from "./theme.ts";
import { ToolExecutionWidget } from "./tool-output.ts";

export interface StartTuiOptions {
  projectDir?: string;
  configDir?: string;
  modelSelectionService?: ModelSelectionService;
  pluginManager?: PluginManager;
}

const FOCUSED_INPUT_HINT =
  " Esc: menu keys (m/p/a/h) · Alt/Ctrl+Enter: send · Ctrl+C: quit ";
const BLURRED_INPUT_HINT =
  " Menu mode: m=Model · p=Plugins · a=About · h=Help · i/Enter: type ";
const COPY_FEEDBACK_CLEAR_MS = 2_500;

function formatModelLabel(service: ManagedModelService): string {
  return service.provider.name;
}

export async function startTui(options?: StartTuiOptions): Promise<void> {
  const projectDir = resolve(
    options?.projectDir ??
      process.env.INIT_CWD ??
      process.env.npm_config_local_prefix ??
      process.cwd(),
  );

  const modelSelectionService =
    options?.modelSelectionService ??
    new ModelSelectionService({
      configDir: options?.configDir,
    });
  const { init: configInit, state: initialModelState } =
    await modelSelectionService.initialize();

  const pluginManager =
    options?.pluginManager ??
    createDefaultPluginManager({
      store: modelSelectionService.store,
    });
  await pluginManager.initialize();

  let activeService: ManagedModelService = initialModelState.activeService;

  const agent = new AgentLoop({
    provider: activeService.provider,
    projectDir,
    tools: createSelectedToolRegistry({ pluginManager }),
    mediaRuntime: modelSelectionService.getMediaRuntimeAccess(),
    pluginRuntime: pluginManager.getPluginRuntimeAccess(),
  });

  const sessionId = agent.memory.sessionId;

  let activeLoading: LoadingMessage | null = null;
  let activeStreamText: TextRenderable | null = null;
  let activeQuestion: QuestionWidget | null = null;
  let activeModal: ActiveModalController | null = null;
  let activeModalKind: HeaderMenuAction | null = null;
  let planPanel: PlanPanel | null = null;
  let projectFilesPanel: ProjectFilesPanel | null = null;
  const activeToolWidgets = new Map<string, ToolExecutionWidget>();
  let isDestroyed = false;
  let activeTurnController: AbortController | null = null;
  let healthCheckSeq = 0;
  let selectionClipboard: SelectionClipboardController | null = null;
  let copyFeedbackTimer: ReturnType<typeof setTimeout> | null = null;

  const stopActiveToolWidgets = () => {
    for (const widget of activeToolWidgets.values()) {
      widget.stop();
    }
    activeToolWidgets.clear();
  };

  const clearLoading = () => {
    if (!activeLoading) return;
    activeLoading.stop();
    if (!isDestroyed) {
      feedBox.remove(activeLoading.element);
      activeLoading.destroy();
    }
    activeLoading = null;
  };

  const clearActiveQuestion = () => {
    if (!activeQuestion) return;
    const widget = activeQuestion;
    activeQuestion = null;
    if (!isDestroyed) {
      mainArea.remove(widget.element);
    }
    widget.destroy();
    if (!isDestroyed) {
      mainArea.add(inputWrapper);
      if (!activeModal) {
        focusChatInput();
      }
    }
  };

  const renderer: CliRenderer = await createCliRenderer({
    exitOnCtrlC: true,
    targetFps: 60,
    backgroundColor: theme.bg,
    selectionBg: theme.selectionBg,
    selectionFg: theme.text,
    useMouse: true,
    onDestroy: () => {
      isDestroyed = true;
      activeTurnController?.abort();
      if (copyFeedbackTimer) {
        clearTimeout(copyFeedbackTimer);
        copyFeedbackTimer = null;
      }
      selectionClipboard?.dispose();
      selectionClipboard = null;
      renderer.keyInput.off("keypress", handleGlobalKeypress);
      closeModal(false);
      stopActiveToolWidgets();
      clearActiveQuestion();
      clearLoading();
      planPanel?.destroy();
      planPanel = null;
      projectFilesPanel?.destroy();
      projectFilesPanel = null;
      agent.close("tui-exit");
    },
  });

  process.once("exit", () => {
    agent.close("process-exit");
    if (agent.logger) {
      process.stdout.write(`Session log saved: ${agent.logger.filePath}\n`);
    }
    if (agent.llmDebugLogger?.hasWritten) {
      process.stdout.write(
        `LLM debug log saved: ${agent.llmDebugLogger.filePath}\n`,
      );
    }
  });

  // Root horizontal split: Main Area (60%) | Sidebar (40%)
  const root = new BoxRenderable(renderer, {
    id: "root",
    width: "100%",
    height: "100%",
    flexDirection: "row",
    padding: 1,
    gap: 1,
    backgroundColor: theme.bg,
  });

  // =========================================================================
  // MAIN AREA (60% width)
  // =========================================================================
  const mainArea = new BoxRenderable(renderer, {
    id: "main-area",
    width: "60%",
    height: "100%",
    flexDirection: "column",
    gap: 1,
  });

  // Top Header: Logo + Tagline + Clickable Menu Hint + Session Info + Project Dir
  const header = new GafferHeader(renderer, {
    sessionId,
    modelLabel: formatModelLabel(activeService),
    projectDir,
    onMenuSelect: (action) => {
      openModal(action);
    },
  });

  const setStatus = (
    label: string,
    color: string,
    subtitle = formatModelLabel(activeService),
  ) => {
    header.setStatus(label, color, subtitle);
  };

  // Middle Workspace: Chat / Generation Feed
  const feedBox = new ScrollBoxRenderable(renderer, {
    id: "chat-feed",
    width: "100%",
    flexGrow: 1,
    flexDirection: "column",
    padding: 1,
    gap: 1,
    border: true,
    borderStyle: "rounded",
    borderColor: theme.border,
    backgroundColor: theme.surface,
    title: " Workspace ",
    titleColor: theme.textMuted,
    bottomTitleAlignment: "right",
    stickyScroll: true,
    stickyStart: "bottom",
  });
  // ScrollBoxRenderable defaults to focusable=true and ignores options.focusable=false;
  // setting the property keeps chatInput focused when selecting text in the feed.
  feedBox.focusable = false;
  enableAreaSelection(renderer, feedBox);

  const showCopyFeedback = (message: string) => {
    if (isDestroyed || feedBox.isDestroyed) return;
    if (copyFeedbackTimer) {
      clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = null;
    }
    const maxLen = Math.max(8, feedBox.width - 6);
    const trimmed =
      message.length > maxLen ? `${message.slice(0, maxLen - 1)}…` : message;
    feedBox.bottomTitle = ` ${trimmed} `;
    copyFeedbackTimer = setTimeout(() => {
      copyFeedbackTimer = null;
      if (!isDestroyed && !feedBox.isDestroyed) {
        feedBox.bottomTitle = undefined;
      }
    }, COPY_FEEDBACK_CLEAR_MS);
  };

  selectionClipboard = attachSelectionClipboard(renderer, {
    onCopied: ({ charCount, lineCount, outcome }) => {
      if (outcome.ok) {
        showCopyFeedback(formatCopiedFeedback(charCount, lineCount));
      } else {
        showCopyFeedback("✗ Clipboard copy failed");
      }
    },
  });

  const appendMessage = (
    role: "system" | "user" | "assistant" | "tool" | "error",
    text: string,
    labelOverride?: string,
  ) => {
    const msgBox = new BoxRenderable(renderer, {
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
          ? t`${bold(fg(theme.accent)(labelOverride ?? `Gaffer (${activeService.model})`))}`
          : role === "tool"
            ? t`${bold(fg(theme.warning)(labelOverride ?? "Tool"))}`
            : role === "error"
              ? t`${bold(fg(theme.error)(labelOverride ?? "Error"))}`
              : t`${bold(fg(theme.textMuted)(labelOverride ?? "System"))}`;

    msgBox.add(new TextRenderable(renderer, { content: label }));
    msgBox.add(
      new TextRenderable(renderer, {
        content: text,
        fg:
          role === "user" || role === "assistant"
            ? theme.text
            : theme.textMuted,
        wrapMode: "word",
      }),
    );
    feedBox.add(msgBox);
  };

  const showLoading = (message = "Thinking") => {
    clearLoading();
    activeLoading = new LoadingMessage(renderer, {
      label: `Gaffer (${activeService.model})`,
      message,
    });
    feedBox.add(activeLoading.element);
  };

  const startStreamingMessage = (initialText: string): TextRenderable => {
    const msgBox = new BoxRenderable(renderer, {
      width: "100%",
      flexDirection: "column",
      paddingLeft: 1,
      paddingRight: 1,
      marginBottom: 1,
    });
    msgBox.add(
      new TextRenderable(renderer, {
        content: t`${bold(fg(theme.accent)(`Gaffer (${activeService.model})`))}`,
      }),
    );
    const bodyText = new TextRenderable(renderer, {
      content: initialText,
      fg: theme.text,
      wrapMode: "word",
    });
    msgBox.add(bodyText);
    feedBox.add(msgBox);
    return bodyText;
  };

  // Subscribe TUI workspace & header to AgentLoop events
  agent.onEvent((event) => {
    if (isDestroyed) return;
    switch (event.type) {
      case "turn:start":
        activeStreamText = null;
        setStatus(`THINKING (step ${event.step})`, theme.warning);
        showLoading("Thinking");
        break;
      case "message:delta":
        clearLoading();
        setStatus("STREAMING", theme.accent);
        if (!activeStreamText) {
          activeStreamText = startStreamingMessage(event.accumulated);
        } else {
          activeStreamText.content = event.accumulated;
        }
        break;
      case "message":
        if (event.message.role === "user") {
          appendMessage("user", event.message.content);
        } else if (event.message.role === "assistant") {
          clearLoading();
          if (activeStreamText) {
            activeStreamText.content = event.message.content;
            activeStreamText = null;
          } else if (event.message.content.trim()) {
            appendMessage("assistant", event.message.content);
          }
        }
        break;
      case "tool:start": {
        clearLoading();
        activeStreamText = null;
        if (event.call.name === "ask_question") {
          setStatus("WAITING FOR INPUT", theme.accentSecondary);
          break;
        }
        if (event.call.name === "request_plan_approval") {
          setStatus("WAITING FOR PLAN APPROVAL", theme.warning);
          break;
        }
        setStatus(`TOOL: ${event.call.name}`, theme.accentSecondary);
        const existing = activeToolWidgets.get(event.call.id);
        existing?.stop();
        const toolWidget = new ToolExecutionWidget(
          renderer,
          event.call,
          agent.getTool(event.call.name),
        );
        activeToolWidgets.set(event.call.id, toolWidget);
        feedBox.add(toolWidget.element);
        break;
      }
      case "tool:output": {
        const toolWidget = activeToolWidgets.get(event.toolCallId);
        toolWidget?.appendOutput(event.chunk);
        break;
      }
      case "tool:end": {
        void planPanel?.refresh();
        void projectFilesPanel?.refresh();
        if (
          (event.result.name === "ask_question" ||
            event.result.name === "request_plan_approval") &&
          event.result.ok
        ) {
          break;
        }
        const toolWidget = activeToolWidgets.get(event.result.toolCallId);
        if (toolWidget) {
          toolWidget.finish(event.result);
          activeToolWidgets.delete(event.result.toolCallId);
        } else {
          appendMessage(
            event.result.ok ? "tool" : "error",
            event.result.ok
              ? `${event.result.name} completed in ${event.result.durationMs}ms`
              : `${event.result.name} failed: ${event.result.error}`,
          );
        }
        break;
      }
      case "plan:state":
        planPanel?.setApprovalStatus(event.status);
        void planPanel?.refresh();
        break;
      case "guardrail:blocked":
        clearLoading();
        stopActiveToolWidgets();
        activeStreamText = null;
        appendMessage("error", `[${event.stage}] ${event.reason}`, "Guardrail");
        setStatus("BLOCKED", theme.error);
        break;
      case "context:compacted":
        clearLoading();
        activeStreamText = null;
        appendMessage(
          "system",
          `Compacted context (~${event.beforeTokens} -> ~${event.afterTokens} tokens / ${event.contextWindow} window, ${event.messagesBefore} -> ${event.messagesAfter} msgs).`,
          "Context",
        );
        showLoading(
          event.reason === "overflow_retry"
            ? "Retrying with compacted context"
            : "Thinking",
        );
        break;
      case "turn:complete":
        clearLoading();
        stopActiveToolWidgets();
        activeStreamText = null;
        void planPanel?.refresh();
        void projectFilesPanel?.refresh();
        setStatus("READY", theme.success);
        break;
      case "error":
        clearLoading();
        stopActiveToolWidgets();
        activeStreamText = null;
        appendMessage("error", event.error.message);
        setStatus("ERROR", theme.error);
        break;
    }
  });

  // Bottom: Multi-line Chat Input
  const inputWrapper = new BoxRenderable(renderer, {
    id: "chat-input-wrapper",
    width: "100%",
    height: 7,
    flexDirection: "column",
    paddingLeft: 1,
    paddingRight: 1,
    border: true,
    borderStyle: "rounded",
    borderColor: theme.borderFocused,
    backgroundColor: theme.surfaceElevated,
    title: " Prompt Input ",
    titleColor: theme.accent,
    bottomTitle: FOCUSED_INPUT_HINT,
    bottomTitleAlignment: "right",
    onMouseDown: () => {
      if (!activeModal) {
        focusChatInput();
      }
    },
  });

  let isRunning = false;

  const chatInput = new TextareaRenderable(renderer, {
    id: "chat-input",
    width: "100%",
    flexGrow: 1,
    placeholder:
      "Describe your video concept, scenes, narration, or render settings...",
    placeholderColor: theme.textDim,
    textColor: theme.text,
    focusedTextColor: theme.text,
    backgroundColor: theme.surfaceElevated,
    focusedBackgroundColor: theme.surfaceElevated,
    cursorColor: theme.accent,
    selectionBg: theme.selectionBg,
    selectionFg: theme.text,
    wrapMode: "word",
    keyBindings: [
      ...defaultTextareaKeyBindings,
      { name: "return", ctrl: true, action: "submit" },
      { name: "s", ctrl: true, action: "submit" },
    ],
    onSubmit: () => {
      if (isRunning) {
        appendMessage(
          "system",
          "Agent is still processing the current turn...",
        );
        return;
      }

      const value = chatInput.plainText.trim();
      if (!value) return;

      chatInput.clear();
      isRunning = true;
      const turnController = new AbortController();
      activeTurnController = turnController;

      agent
        .runTurn(value, { signal: turnController.signal })
        .catch(() => {
          // Error already emitted via agent.onEvent("error")
        })
        .finally(() => {
          if (activeTurnController === turnController) {
            activeTurnController = null;
          }
          isRunning = false;
        });
    },
  });

  inputWrapper.add(chatInput);

  const focusChatInput = () => {
    if (isDestroyed || chatInput.isDestroyed) return;
    chatInput.focus();
    inputWrapper.borderColor = theme.borderFocused;
    inputWrapper.bottomTitle = FOCUSED_INPUT_HINT;
  };

  const blurChatInput = () => {
    if (isDestroyed || chatInput.isDestroyed) return;
    chatInput.blur();
    inputWrapper.borderColor = theme.border;
    inputWrapper.bottomTitle = BLURRED_INPUT_HINT;
  };

  const runModelHealthCheck = (
    service: ManagedModelService,
    options?: { isStartup?: boolean },
  ) => {
    const seq = ++healthCheckSeq;
    setStatus("CONNECTING", theme.warning, formatModelLabel(service));

    modelSelectionService.manager
      .checkHealth(service.id)
      .then((health) => {
        if (isDestroyed || seq !== healthCheckSeq) return;
        if (health.ok) {
          setStatus("READY", theme.success, formatModelLabel(service));
          const configHint =
            options?.isStartup &&
            (configInit.createdDir || configInit.createdConfig)
              ? `\nInitialized default config: ${configInit.configPath}`
              : "";
          const logHint =
            options?.isStartup && agent.logger
              ? `\nSession log (written on exit): ${agent.logger.filePath}`
              : "";
          const llmDebugHint =
            options?.isStartup && agent.llmDebugLogger
              ? `\nLLM context debug log (written on exit): ${agent.llmDebugLogger.filePath}`
              : "";
          appendMessage(
            "system",
            options?.isStartup
              ? `Connected to ${service.provider.name} (${health.latencyMs}ms). Describe a video to start.${configHint}${logHint}${llmDebugHint}`
              : `Switched harness model to ${service.provider.name} (${health.latencyMs}ms).`,
          );
        } else {
          setStatus("OFFLINE", theme.error, formatModelLabel(service));
          appendMessage(
            "error",
            health.detail ?? `Unable to reach ${service.provider.name}`,
            "Model Service",
          );
        }
      })
      .catch((err) => {
        if (isDestroyed || seq !== healthCheckSeq) return;
        setStatus("OFFLINE", theme.error, formatModelLabel(service));
        appendMessage(
          "error",
          err instanceof Error ? err.message : String(err),
          "Model Service",
        );
      });
  };

  function closeModal(restoreFocus = true): void {
    if (!activeModal) return;
    const modal = activeModal;
    activeModal = null;
    activeModalKind = null;
    header.setActiveMenu(null);
    if (!isDestroyed) {
      renderer.clearSelection();
    }
    if (!isDestroyed && !renderer.root.isDestroyed) {
      renderer.root.remove(modal.element);
    }
    modal.destroy();
    if (restoreFocus && !isDestroyed) {
      if (activeQuestion) {
        activeQuestion.focus();
      } else {
        focusChatInput();
      }
    }
  }

  function openModal(kind: HeaderMenuAction): void {
    if (isDestroyed) return;
    if (activeModalKind === kind) {
      return;
    }
    closeModal(false);
    renderer.clearSelection();
    blurChatInput();

    let modal: ActiveModalController;
    if (kind === "model") {
      modal = new ModelConfigModal(renderer, {
        service: modelSelectionService,
        onClose: () => closeModal(true),
        onHarnessModelChanged: (service) => {
          activeService = service;
          agent.setProvider(service.provider);
          header.setModelLabel(formatModelLabel(service));
          runModelHealthCheck(service, { isStartup: false });
        },
      });
    } else if (kind === "plugins") {
      modal = new PluginsModal(renderer, {
        manager: pluginManager,
        onClose: () => closeModal(true),
      });
    } else if (kind === "about") {
      modal = new AboutModal(renderer, {
        projectDir,
        modelState: modelSelectionService.getState(),
        plugins: pluginManager.getStates(),
        onClose: () => closeModal(true),
      });
    } else {
      modal = new HelpModal(renderer, {
        plugins: pluginManager.getStates(),
        onClose: () => closeModal(true),
      });
    }

    activeModal = modal;
    activeModalKind = kind;
    header.setActiveMenu(kind);
    renderer.root.add(modal.element);
    modal.focus();
  }

  function handleGlobalKeypress(key: KeyEvent): void {
    if (isDestroyed) return;

    if (activeModal) {
      activeModal.handleKey(key);
      return;
    }

    if (activeQuestion) {
      return;
    }

    // Alt/Option + m / p / a / h opens modals even while typing in Prompt Input
    if ((key.meta || key.option) && !key.ctrl) {
      const lower = key.name.toLowerCase();
      if (lower === "m") {
        key.preventDefault();
        openModal("model");
        return;
      }
      if (lower === "p") {
        key.preventDefault();
        openModal("plugins");
        return;
      }
      if (lower === "a") {
        key.preventDefault();
        openModal("about");
        return;
      }
      if (lower === "h") {
        key.preventDefault();
        openModal("help");
        return;
      }
    }

    if (key.name === "escape") {
      const selectedText = renderer.getSelection()?.getSelectedText() ?? "";
      if (selectedText.length > 0) {
        key.preventDefault();
        renderer.clearSelection();
        return;
      }
    }

    if (chatInput.focused) {
      if (key.name === "escape") {
        key.preventDefault();
        blurChatInput();
      }
      return;
    }

    // Menu / navigation mode (prompt input is blurred)
    if (!key.ctrl && !key.meta) {
      const lower = key.name.toLowerCase();
      if (lower === "m") {
        key.preventDefault();
        openModal("model");
        return;
      }
      if (lower === "p") {
        key.preventDefault();
        openModal("plugins");
        return;
      }
      if (lower === "a") {
        key.preventDefault();
        openModal("about");
        return;
      }
      if (lower === "h") {
        key.preventDefault();
        openModal("help");
        return;
      }
      if (lower === "i" || key.name === "return" || key.name === "kpenter") {
        key.preventDefault();
        focusChatInput();
        return;
      }
    }
  }

  renderer.keyInput.on("keypress", handleGlobalKeypress);

  agent.setAskQuestionHandler(async (request, signal) => {
    if (isDestroyed) {
      return {
        questionId: request.id,
        type: request.type,
        answer: "",
        cancelled: true,
      };
    }

    clearLoading();
    activeStreamText = null;
    await planPanel?.refresh();
    setStatus("WAITING FOR INPUT", theme.accentSecondary);

    const widget = createQuestionWidget(renderer, request, signal);
    activeQuestion = widget;
    mainArea.remove(inputWrapper);
    mainArea.add(widget.element);
    if (!activeModal) {
      widget.focus();
    }

    let resolvedAnswer: Awaited<typeof widget.promise> | null = null;
    try {
      resolvedAnswer = await widget.promise;
      return resolvedAnswer;
    } finally {
      clearActiveQuestion();
      if (!isDestroyed && resolvedAnswer) {
        appendMessage("assistant", request.question, "Gaffer · Question");
        appendMessage(
          "user",
          resolvedAnswer.cancelled ? "(Cancelled)" : resolvedAnswer.answer,
          "You · Answer",
        );
        showLoading("Continuing");
      }
    }
  });

  mainArea.add(header.element);
  mainArea.add(feedBox);
  mainArea.add(inputWrapper);

  // =========================================================================
  // SIDEBAR (40% width): Plan (70% top) + Project Files (30% bottom)
  // =========================================================================
  const sidebar = new BoxRenderable(renderer, {
    id: "sidebar",
    width: "40%",
    height: "100%",
    flexDirection: "column",
    gap: 1,
  });

  // Sidebar Top (70%): Live PLAN.md viewer
  planPanel = new PlanPanel(renderer, { projectDir, height: "70%" });

  // Sidebar Bottom (~30%): Live Project Files list
  projectFilesPanel = new ProjectFilesPanel(renderer, { projectDir });

  sidebar.add(planPanel.element);
  sidebar.add(projectFilesPanel.element);

  // Mount layout and focus multi-line chat input
  root.add(mainArea);
  root.add(sidebar);
  renderer.root.add(root);

  focusChatInput();
  renderer.start();

  // Run non-blocking health check on the configured harness model provider
  runModelHealthCheck(activeService, { isStartup: true });
}
