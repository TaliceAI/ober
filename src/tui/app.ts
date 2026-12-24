import { resolve } from "node:path";
import {
  BoxRenderable,
  type CliRenderer,
  createCliRenderer,
  defaultTextareaKeyBindings,
  type KeyEvent,
  ScrollBoxRenderable,
  TextareaRenderable,
} from "@opentui/core";
import {
  AgentLoop,
  type QuestionAnswer,
  type QuestionRequest,
  SessionStore,
} from "../agent/index.ts";
import type { SessionContext } from "../agent/context/index.ts";
import {
  type ManagedModelService,
  ModelSelectionService,
} from "../models/index.ts";
import {
  createDefaultPluginManager,
  createSelectedToolRegistry,
  type PluginManager,
} from "../plugins/index.ts";
import {
  formatModelLabel,
  type HeaderMenuAction,
  OberHeader,
} from "./components/header.ts";
import {
  AboutModal,
  type ActiveModalController,
  HelpModal,
} from "./modal/info-modals.ts";
import { ModelConfigModal } from "./modal/model-modal.ts";
import { PlanPanel } from "./components/plan-panel.ts";
import { PluginsModal } from "./modal/plugins-modal.ts";
import { ProjectFilesPanel } from "./components/project-files-panel.ts";
import { isQuitKey, QuitModal } from "./modal/quit-modal.ts";
import {
  createQuestionWidget,
  type QuestionWidget,
} from "./components/question-widget.ts";
import {
  attachSelectionClipboard,
  enableAreaSelection,
  formatCopiedFeedback,
  type SelectionClipboardController,
} from "./utils/selection-clipboard.ts";
import { createAppLayout } from "./layouts/app-layout.ts";
import { theme } from "./theme.ts";
import { type ChatCommand, parseChatCommand } from "./utils/commands.ts";
import { WorkspaceFeedController } from "./components/workspace-feed.ts";

export interface StartTuiOptions {
  projectDir?: string;
  configDir?: string;
  modelSelectionService?: ModelSelectionService;
  pluginManager?: PluginManager;
  /** `true` resumes the latest session, a string the session with that id. */
  resume?: string | true;
}

const FOCUSED_INPUT_HINT =
  " Enter: send · Shift+Enter: newline · Esc: menu keys · Ctrl+C: quit ";
const BLURRED_INPUT_HINT =
  " Menu mode: m=Model · p=Plugins · a=About · h=Help · i/Enter: type ";
const COPY_FEEDBACK_CLEAR_MS = 2_500;

const MAX_RESTORED_MESSAGES = 40;

function openSession(
  store: SessionStore,
  resume: string | true | undefined,
): SessionContext {
  if (!resume) return store.create();
  const sessions = store.list();
  const id = resume === true ? sessions[0]?.id : resume;
  if (id && sessions.some((session) => session.id === id)) {
    return store.load(id);
  }
  const available = sessions
    .slice(0, 10)
    .map(
      ({ id, updatedAt, title }) =>
        `  ${id}  ${new Date(updatedAt).toLocaleString()}  ${title.slice(
          0,
          60,
        )}`,
    );
  throw new Error(
    [
      id ? `Session "${id}" was not found.` : "There is no session to resume.",
      ...(available.length > 0 ? ["Available sessions:", ...available] : []),
    ].join("\n"),
  );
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

  let reportStorageError: (error: Error) => void = () => {};
  const sessionStore = new SessionStore(projectDir, {
    onError: (error) => reportStorageError(error),
  });
  const session = openSession(sessionStore, options?.resume);

  const agent = new AgentLoop({
    provider: activeService.provider,
    projectDir,
    session,
    tools: createSelectedToolRegistry({ pluginManager }),
    mediaRuntime: modelSelectionService.getMediaRuntimeAccess(),
    pluginRuntime: pluginManager.getPluginRuntimeAccess(),
  });

  const sessionId = agent.session.sessionId;

  let contextLookup: Promise<void> | null = null;

  /** Hides the !CTX marker while the context window is still being looked up. */
  const modelLabelOf = (service: ManagedModelService) =>
    contextLookup ? service.provider.name : formatModelLabel(service.provider);

  /** Looks up an unknown context window; concurrent callers share one lookup. */
  const ensureContextWindow = (): Promise<void> => {
    if (activeService.provider.contextWindow !== undefined) {
      return Promise.resolve();
    }
    contextLookup ??= modelSelectionService
      .resolveContextWindow()
      .then((service) => {
        if (isDestroyed || service.provider.contextWindow === undefined) return;
        activeService = service;
        agent.setProvider(service.provider);
        void agent.reportContextUsage();
      })
      .finally(() => {
        contextLookup = null;
        if (!isDestroyed) header.setModelLabel(modelLabelOf(activeService));
      });
    return contextLookup;
  };

  let activeQuestion: QuestionWidget | null = null;
  let activeModal: ActiveModalController | null = null;
  let activeModalKind: HeaderMenuAction | null = null;
  let quitModal: QuitModal | null = null;
  let restoreFocusAfterQuitModal: (() => void) | null = null;
  let planPanel: PlanPanel | null = null;
  let projectFilesPanel: ProjectFilesPanel | null = null;
  let feedController: WorkspaceFeedController | null = null;
  let isDestroyed = false;
  let activeTurnController: AbortController | null = null;
  let healthCheckSeq = 0;
  let selectionClipboard: SelectionClipboardController | null = null;
  let copyFeedbackTimer: ReturnType<typeof setTimeout> | null = null;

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
      if (!activeModal && !quitModal) {
        focusChatInput();
      }
    }
  };

  const renderer: CliRenderer = await createCliRenderer({
    // Ctrl+C asks for confirmation first; see handleGlobalKeypress.
    exitOnCtrlC: false,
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
      closeQuitModal(false);
      closeModal(false);
      clearActiveQuestion();
      feedController?.destroy();
      feedController = null;
      planPanel?.destroy();
      planPanel = null;
      projectFilesPanel?.destroy();
      projectFilesPanel = null;
      agent.close("tui-exit");
    },
  });

  process.once("exit", () => {
    agent.close("process-exit");
    if (session.getMessages().length > 0) {
      process.stdout.write(
        `Continue this session with: --resume ${sessionId}\n`,
      );
    }
    if (agent.logger) {
      process.stdout.write(`Session log saved: ${agent.logger.filePath}\n`);
    }
    if (agent.llmDebugLogger?.hasWritten) {
      process.stdout.write(
        `LLM debug log saved: ${agent.llmDebugLogger.filePath}\n`,
      );
    }
  });

  const { root, mainArea, sidebar } = createAppLayout(renderer);

  // Top Header: Logo + Tagline + Clickable Menu Hint + Session Info + Project Dir
  const header = new OberHeader(renderer, {
    sessionId,
    modelLabel: modelLabelOf(activeService),
    projectDir,
    onMenuSelect: (action) => {
      openModal(action);
    },
  });

  const setStatus = (
    label: string,
    color: string,
    subtitle = modelLabelOf(activeService),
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

  feedController = new WorkspaceFeedController({
    renderer,
    feedBox,
    getAssistantLabel: () => `OBER (${activeService.model})`,
    getTool: (name) => agent.getTool(name),
    setStatus: (label, color) => setStatus(label, color),
    onPlanState: (status) => {
      planPanel?.setApprovalStatus(status);
      void planPanel?.refresh();
    },
    onRefreshPanels: () => {
      void planPanel?.refresh();
      void projectFilesPanel?.refresh();
    },
  });

  const appendMessage = (
    role: "system" | "user" | "assistant" | "tool" | "error",
    text: string,
    labelOverride?: string,
  ) => {
    feedController?.appendMessage(role, text, labelOverride);
  };

  reportStorageError = (error) => {
    if (!isDestroyed) appendMessage("error", error.message, "Session");
  };

  /** Shows the end of a resumed conversation. */
  const showRestoredMessages = () => {
    const messages = session
      .getVisibleMessages()
      .filter(
        ({ role, content, metadata }) =>
          (role === "user" || role === "assistant") &&
          content.trim() &&
          !metadata?.note,
      );
    if (messages.length === 0) return;
    const shown = messages.slice(-MAX_RESTORED_MESSAGES);
    const hidden = messages.length - shown.length;
    if (hidden > 0) {
      appendMessage("system", `${hidden} earlier messages are not shown.`);
    }
    for (const { role, content } of shown) {
      appendMessage(role as "user" | "assistant", content);
    }
    appendMessage("system", `Resumed session ${sessionId}.`);
  };

  // Subscribe TUI workspace & header to AgentLoop events
  agent.onEvent((event) => {
    if (isDestroyed) return;
    if (event.type === "context:usage") header.setContextUsage(event);
    feedController?.handleAgentEvent(event);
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
    title: "What should we create?",
    titleColor: theme.accent,
    bottomTitle: FOCUSED_INPUT_HINT,
    bottomTitleAlignment: "right",
    onMouseDown: () => {
      if (!activeModal) {
        focusChatInput();
      }
    },
  });

  const runCommand = async (command: ChatCommand, signal: AbortSignal) => {
    if (command.type === "compact") {
      setStatus("COMPACTING", theme.accent);
      await agent.compact({ tags: command.tags, signal });
      setStatus("READY", theme.success);
      return;
    }

    const checkpoints = session.turnCheckpoints().reverse();
    if (checkpoints.length === 0) {
      throw new Error("There is no earlier message to return to.");
    }
    const answer = await askUser(
      {
        id: "rewind",
        title: "Rewind session",
        question:
          "Return to the point before which message? Files are not reverted.",
        type: "select",
        allowCustomAnswer: false,
        options: checkpoints.map(({ prompt }, index) => ({
          label: `${checkpoints.length - index}. ${prompt
            .replace(/\s+/g, " ")
            .slice(0, 100)}`,
        })),
      },
      signal,
    );
    const selected = checkpoints[answer.selectedIndex ?? -1];
    setStatus("READY", theme.success);
    if (answer.cancelled || !selected || isDestroyed) return;

    await agent.rewind(selected.memento);
    appendMessage(
      "system",
      "Returned to the point before that message. Files in the project were not changed. Your message is back in the prompt so you can edit it.",
      "Session",
    );
    chatInput.setText(selected.prompt);
  };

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
      // Enter submits; Shift+Enter inserts a line break. Shift+Enter needs a
      // terminal that reports modifiers (Kitty keyboard protocol), so Alt+Enter
      // and Ctrl+J (linefeed) also insert a line break as fallbacks.
      { name: "return", action: "submit" },
      { name: "kpenter", action: "submit" },
      { name: "return", shift: true, action: "newline" },
      { name: "kpenter", shift: true, action: "newline" },
      { name: "return", meta: true, action: "newline" },
      { name: "kpenter", meta: true, action: "newline" },
      { name: "linefeed", action: "newline" },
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

      const command = parseChatCommand(value);
      ensureContextWindow()
        .then(async () => {
          if (command) await runCommand(command, turnController.signal);
          else await agent.runTurn(value, { signal: turnController.signal });
        })
        .catch((err) => {
          // Turn errors are already emitted via agent.onEvent("error").
          if (!command || isDestroyed) return;
          feedController?.clearLoading();
          appendMessage(
            "error",
            err instanceof Error ? err.message : String(err),
            "Session",
          );
          setStatus("READY", theme.success);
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
    setStatus("CONNECTING", theme.warning, modelLabelOf(service));

    modelSelectionService.manager
      .checkHealth(service.id)
      .then((health) => {
        if (isDestroyed || seq !== healthCheckSeq) return;
        if (health.ok) {
          setStatus("READY", theme.success, modelLabelOf(activeService));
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
          setStatus("OFFLINE", theme.error, modelLabelOf(activeService));
          appendMessage(
            "error",
            health.detail ?? `Unable to reach ${service.provider.name}`,
            "Model Service",
          );
        }
      })
      .catch((err) => {
        if (isDestroyed || seq !== healthCheckSeq) return;
        setStatus("OFFLINE", theme.error, modelLabelOf(activeService));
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
          void agent.reportContextUsage();
          header.setModelLabel(modelLabelOf(service));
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

  function closeQuitModal(restoreFocus = true): void {
    if (!quitModal) return;
    const modal = quitModal;
    const restore = restoreFocusAfterQuitModal;
    quitModal = null;
    restoreFocusAfterQuitModal = null;
    if (!isDestroyed && !renderer.root.isDestroyed) {
      renderer.root.remove(modal.element);
    }
    modal.destroy();
    if (restoreFocus && !isDestroyed) {
      restore?.();
    }
  }

  /** Opens above any active modal or question, which stay in place. */
  function openQuitModal(): void {
    if (isDestroyed || quitModal) return;
    const focused = renderer.currentFocusedRenderable;
    const question = activeQuestion;
    restoreFocusAfterQuitModal = () => {
      if (question === activeQuestion) {
        if (focused && !focused.isDestroyed) focused.focus();
      } else if (activeModal) {
        activeModal.focus();
      } else if (activeQuestion) {
        // The agent asked a question while the dialog was open.
        activeQuestion.focus();
      } else {
        focusChatInput();
      }
    };
    focused?.blur();
    quitModal = new QuitModal(renderer, {
      onQuit: () => renderer.destroy(),
      onClose: () => closeQuitModal(),
    });
    renderer.root.add(quitModal.element);
  }

  function handleGlobalKeypress(key: KeyEvent): void {
    if (isDestroyed) return;

    if (quitModal) {
      quitModal.handleKey(key);
      return;
    }

    if (isQuitKey(key)) {
      key.preventDefault();
      key.stopPropagation();
      openQuitModal();
      return;
    }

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

  /** Replaces the prompt input with a question until it is answered. */
  async function askUser(
    request: QuestionRequest,
    signal?: AbortSignal,
  ): Promise<QuestionAnswer> {
    if (isDestroyed) {
      return {
        questionId: request.id,
        type: request.type,
        answer: "",
        cancelled: true,
      };
    }
    setStatus("WAITING FOR INPUT", theme.accentSecondary);
    const widget = createQuestionWidget(renderer, request, signal);
    activeQuestion = widget;
    mainArea.remove(inputWrapper);
    mainArea.add(widget.element);
    if (!activeModal && !quitModal) {
      widget.focus();
    }
    try {
      return await widget.promise;
    } finally {
      clearActiveQuestion();
    }
  }

  agent.setAskQuestionHandler(async (request, signal) => {
    if (!isDestroyed) {
      feedController?.clearLoading();
      feedController?.resetStream();
      await planPanel?.refresh();
    }
    const answer = await askUser(request, signal);
    if (!isDestroyed) {
      appendMessage("assistant", request.question, "OBER · Question");
      appendMessage(
        "user",
        answer.cancelled ? "(Cancelled)" : answer.answer,
        "You · Answer",
      );
      feedController?.showLoading("Continuing", { sticky: true });
    }
    return answer;
  });

  mainArea.add(header.element);
  mainArea.add(feedBox);
  mainArea.add(inputWrapper);

  // Sidebar Top (70%): Live PLAN.md viewer
  planPanel = new PlanPanel(renderer, { projectDir, height: "70%" });

  // Sidebar Bottom (~30%): Live Project Files list
  projectFilesPanel = new ProjectFilesPanel(renderer, { projectDir });

  sidebar.add(planPanel.element);
  sidebar.add(projectFilesPanel.element);

  // Mount layout and focus multi-line chat input
  renderer.root.add(root);

  showRestoredMessages();
  focusChatInput();
  renderer.start();

  // Run non-blocking health check on the configured harness model provider
  void agent.reportContextUsage();
  void ensureContextWindow();
  runModelHealthCheck(activeService, { isStartup: true });
}
