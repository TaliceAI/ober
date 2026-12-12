import { resolve } from "node:path";
import {
  BoxRenderable,
  ScrollBoxRenderable,
  TextRenderable,
  TextareaRenderable,
  bold,
  createCliRenderer,
  defaultTextareaKeyBindings,
  dim,
  fg,
  t,
  type CliRenderer,
} from "@opentui/core";
import { AgentLoop, createDefaultToolRegistry } from "../agent/index.ts";
import { createDefaultModelManager } from "../models/index.ts";
import { LoadingMessage } from "./loading.ts";
import {
  createQuestionWidget,
  type QuestionWidget,
} from "./question-widget.ts";
import { theme } from "./theme.ts";
import { ToolExecutionWidget } from "./tool-output.ts";

interface SessionItem {
  id: string;
  title: string;
  updatedAt: string;
  active?: boolean;
}

interface PlanStep {
  label: string;
  stage: "pending" | "ready" | "draft";
}

const INITIAL_DRAFTS: string[] = [
  "30s teaser with kinetic typography + ambient score",
  "Voiceover pass: warm documentary narrator (en-US)",
];

const INITIAL_PLAN: PlanStep[] = [
  { label: "1. Generate script & shot list (Text)", stage: "ready" },
  { label: "2. Synthesize narration & SFX (Audio)", stage: "pending" },
  { label: "3. Render scenes & motion graphics (Video)", stage: "pending" },
  { label: "4. Composite timeline & export MP4", stage: "pending" },
];

export interface StartTuiOptions {
  projectDir?: string;
}

export async function startTui(options?: StartTuiOptions): Promise<void> {
  const projectDir = resolve(
    options?.projectDir ??
      process.env.INIT_CWD ??
      process.env.npm_config_local_prefix ??
      process.cwd(),
  );
  const modelManager = createDefaultModelManager();
  const defaultService = modelManager.getDefault();
  if (!defaultService) {
    throw new Error("No default model service configured");
  }

  const agent = new AgentLoop({
    provider: defaultService.provider,
    projectDir,
    tools: createDefaultToolRegistry(),
  });

  const sessionId = agent.memory.sessionId;
  const modelLabel = `${defaultService.locality}:${defaultService.model}`;

  const sessions: SessionItem[] = [
    {
      id: sessionId,
      title: "Active video generation session",
      updatedAt: "now",
      active: true,
    },
    {
      id: "ses_013",
      title: "Vertical reel: AI workflow demo",
      updatedAt: "2h ago",
    },
    {
      id: "ses_012",
      title: "Logo sting + synth audio bed",
      updatedAt: "yesterday",
    },
    { id: "ses_011", title: "Explainer intro storyboard", updatedAt: "3d ago" },
  ];

  let activeLoading: LoadingMessage | null = null;
  let activeStreamText: TextRenderable | null = null;
  let activeQuestion: QuestionWidget | null = null;
  const activeToolWidgets = new Map<string, ToolExecutionWidget>();
  let isDestroyed = false;
  let activeTurnController: AbortController | null = null;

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
      chatInput.focus();
    }
  };

  const renderer: CliRenderer = await createCliRenderer({
    exitOnCtrlC: true,
    targetFps: 60,
    backgroundColor: theme.bg,
    useMouse: true,
    onDestroy: () => {
      isDestroyed = true;
      activeTurnController?.abort();
      stopActiveToolWidgets();
      clearActiveQuestion();
      clearLoading();
      agent.close("tui-exit");
    },
  });

  process.once("exit", () => {
    agent.close("process-exit");
    if (agent.logger) {
      process.stdout.write(`Session log saved: ${agent.logger.filePath}\n`);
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

  // Top Header: Logo + Session Info + Project Directory
  const header = new BoxRenderable(renderer, {
    id: "header",
    width: "100%",
    height: 6,
    flexDirection: "column",
    justifyContent: "space-between",
    paddingLeft: 2,
    paddingRight: 2,
    border: true,
    borderStyle: "rounded",
    borderColor: theme.border,
    backgroundColor: theme.surface,
  });

  const headerTopRow = new BoxRenderable(renderer, {
    id: "header-top-row",
    width: "100%",
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  });

  const logoBlock = new BoxRenderable(renderer, {
    id: "logo-block",
    flexDirection: "column",
  });
  logoBlock.add(
    new TextRenderable(renderer, {
      id: "logo-title",
      content: t`${bold(fg(theme.accent)("◆ TALICE GAFFER"))} ${dim("v0.1")}`,
    }),
  );
  logoBlock.add(
    new TextRenderable(renderer, {
      id: "logo-subtitle",
      content: t`${fg(theme.textMuted)("Autonomous Media Generation Harness")}`,
    }),
  );

  const sessionInfoText = new TextRenderable(renderer, {
    id: "session-info",
    textAlign: "right",
    content: t`${fg(theme.warning)("● CONNECTING")}  ${bold(fg(theme.text)(sessionId))}\n${fg(theme.textMuted)(modelLabel)}`,
  });

  const setStatus = (label: string, color: string, subtitle = modelLabel) => {
    sessionInfoText.content = t`${fg(color)(`● ${label}`)}  ${bold(fg(theme.text)(sessionId))}\n${fg(theme.textMuted)(subtitle)}`;
  };

  const projectDirText = new TextRenderable(renderer, {
    id: "project-dir",
    content: t`${bold(fg(theme.accentSecondary)("Project:"))} ${fg(theme.textMuted)(projectDir)}`,
    wrapMode: "char",
  });

  headerTopRow.add(logoBlock);
  headerTopRow.add(sessionInfoText);
  header.add(headerTopRow);
  header.add(projectDirText);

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
    stickyScroll: true,
    stickyStart: "bottom",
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
          ? t`${bold(fg(theme.accent)(labelOverride ?? `Gaffer (${defaultService.model})`))}`
          : role === "tool"
            ? t`${bold(fg(theme.warning)(labelOverride ?? "Tool"))}`
            : role === "error"
              ? t`${bold(fg("#f7768e")(labelOverride ?? "Error"))}`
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
      label: `Gaffer (${defaultService.model})`,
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
        content: t`${bold(fg(theme.accent)(`Gaffer (${defaultService.model})`))}`,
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
        setStatus(`TOOL: ${event.call.name}`, theme.accentSecondary);
        const existing = activeToolWidgets.get(event.call.id);
        existing?.stop();
        const toolWidget = new ToolExecutionWidget(renderer, event.call);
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
        if (event.result.name === "ask_question" && event.result.ok) {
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
      case "guardrail:blocked":
        clearLoading();
        stopActiveToolWidgets();
        activeStreamText = null;
        appendMessage("error", `[${event.stage}] ${event.reason}`, "Guardrail");
        setStatus("BLOCKED", "#f7768e");
        break;
      case "turn:complete":
        clearLoading();
        stopActiveToolWidgets();
        activeStreamText = null;
        setStatus("READY", theme.success);
        break;
      case "error":
        clearLoading();
        stopActiveToolWidgets();
        activeStreamText = null;
        appendMessage("error", event.error.message);
        setStatus("ERROR", "#f7768e");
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
    bottomTitle: " Alt/Ctrl+Enter: send · Ctrl+C: quit ",
    bottomTitleAlignment: "right",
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
    setStatus("WAITING FOR INPUT", theme.accentSecondary);

    const widget = createQuestionWidget(renderer, request, signal);
    activeQuestion = widget;
    mainArea.remove(inputWrapper);
    mainArea.add(widget.element);
    widget.focus();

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

  mainArea.add(header);
  mainArea.add(feedBox);
  mainArea.add(inputWrapper);

  // =========================================================================
  // SIDEBAR (40% width)
  // =========================================================================
  const sidebar = new BoxRenderable(renderer, {
    id: "sidebar",
    width: "40%",
    height: "100%",
    flexDirection: "column",
    gap: 1,
  });

  // Sidebar Top: Session History
  const historyBox = new ScrollBoxRenderable(renderer, {
    id: "session-history",
    width: "100%",
    flexGrow: 1,
    flexDirection: "column",
    padding: 1,
    gap: 1,
    border: true,
    borderStyle: "rounded",
    borderColor: theme.border,
    backgroundColor: theme.surface,
    title: " Session History ",
    titleColor: theme.accent,
  });

  for (const session of sessions) {
    const marker = session.active
      ? fg(theme.success)("▸")
      : fg(theme.textDim)("•");
    const titleStyled = session.active
      ? bold(fg(theme.text)(session.title))
      : fg(theme.textMuted)(session.title);

    historyBox.add(
      new TextRenderable(renderer, {
        content: t`${marker} ${titleStyled}\n  ${dim(fg(theme.textDim)(`${session.id} · ${session.updatedAt}`))}`,
        wrapMode: "word",
      }),
    );
  }

  // Sidebar Bottom: Drafts & Plan to Execute
  const planBox = new ScrollBoxRenderable(renderer, {
    id: "drafts-and-plan",
    width: "100%",
    flexGrow: 1,
    flexDirection: "column",
    padding: 1,
    gap: 1,
    border: true,
    borderStyle: "rounded",
    borderColor: theme.border,
    backgroundColor: theme.surface,
    title: " Drafts & Plan to Execute ",
    titleColor: theme.accentSecondary,
  });

  planBox.add(
    new TextRenderable(renderer, {
      content: t`${bold(fg(theme.warning)("DRAFTS"))}`,
    }),
  );

  for (const draft of INITIAL_DRAFTS) {
    planBox.add(
      new TextRenderable(renderer, {
        content: t`${fg(theme.textDim)("◦")} ${fg(theme.textMuted)(draft)}`,
        wrapMode: "word",
      }),
    );
  }

  planBox.add(
    new TextRenderable(renderer, {
      marginTop: 1,
      content: t`${bold(fg(theme.accent)("PLAN TO EXECUTE"))}`,
    }),
  );

  for (const step of INITIAL_PLAN) {
    const badge =
      step.stage === "ready"
        ? fg(theme.success)("[ready]")
        : fg(theme.textDim)(`[${step.stage}]`);

    planBox.add(
      new TextRenderable(renderer, {
        content: t`${badge} ${fg(theme.text)(step.label)}`,
        wrapMode: "word",
      }),
    );
  }

  sidebar.add(historyBox);
  sidebar.add(planBox);

  // Mount layout and focus multi-line chat input
  root.add(mainArea);
  root.add(sidebar);
  renderer.root.add(root);

  chatInput.focus();
  renderer.start();

  // Run non-blocking health check on the default Ollama provider
  modelManager
    .checkHealth(defaultService.id)
    .then((health) => {
      if (isDestroyed) return;
      if (health.ok) {
        setStatus("READY", theme.success);
        const logHint = agent.logger
          ? `\nSession log (written on exit): ${agent.logger.filePath}`
          : "";
        appendMessage(
          "system",
          `Connected to ${defaultService.provider.name} (${health.latencyMs}ms). Describe a video to start.${logHint}`,
        );
      } else {
        setStatus("OFFLINE", "#f7768e");
        appendMessage(
          "error",
          health.detail ?? `Unable to reach ${defaultService.provider.name}`,
          "Model Service",
        );
      }
    })
    .catch((err) => {
      if (isDestroyed) return;
      setStatus("OFFLINE", "#f7768e");
      appendMessage(
        "error",
        err instanceof Error ? err.message : String(err),
        "Model Service",
      );
    });
}
