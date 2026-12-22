import {
  BoxRenderable,
  ScrollBoxRenderable,
  TextRenderable,
  bold,
  dim,
  fg,
  t,
  type KeyEvent,
  type RenderContext,
} from "@opentui/core";
import type { ModelSelectionState } from "../../models/selection-service.ts";
import type { PluginState } from "../../plugins/types.ts";
import { ModalDialog } from "./modal.ts";
import { enableAreaSelection } from "../utils/selection-clipboard.ts";
import { theme } from "../theme.ts";

export interface ActiveModalController {
  readonly element: BoxRenderable;
  handleKey(key: KeyEvent): boolean;
  focus(): void;
  destroy(): void;
}

export interface AboutModalOptions {
  version?: string;
  projectDir: string;
  modelState: ModelSelectionState;
  plugins?: readonly PluginState[];
  onClose: () => void;
}

export class AboutModal implements ActiveModalController {
  readonly element: BoxRenderable;
  private readonly modal: ModalDialog;
  private readonly scrollBox: ScrollBoxRenderable;
  private readonly onClose: () => void;

  constructor(ctx: RenderContext, options: AboutModalOptions) {
    this.onClose = options.onClose;
    const version = options.version ?? "v0.1";
    const { modelState } = options;

    this.modal = new ModalDialog(ctx, {
      id: "about-modal",
      title: "About Talice OBER",
      subtitle: version,
      width: "66%",
      height: "74%",
      minWidth: 56,
      minHeight: 18,
      bottomHint: "↑/↓: scroll · Esc / q: close",
      onClose: options.onClose,
    });
    this.element = this.modal.backdrop;

    this.scrollBox = new ScrollBoxRenderable(ctx, {
      id: "about-modal-scroll",
      width: "100%",
      flexGrow: 1,
      minHeight: 0,
      flexDirection: "column",
      paddingLeft: 1,
      paddingRight: 1,
      paddingTop: 0,
      paddingBottom: 1,
      gap: 1,
      border: false,
      backgroundColor: theme.surfaceElevated,
    });
    enableAreaSelection(ctx, this.scrollBox);

    const addSection = (heading: string, lines: string[]) => {
      const section = new BoxRenderable(ctx, {
        width: "100%",
        flexDirection: "column",
        marginBottom: 1,
      });
      section.add(
        new TextRenderable(ctx, {
          content: t`${bold(fg(theme.accentSecondary)(heading))}`,
          wrapMode: "word",
        }),
      );
      for (const line of lines) {
        section.add(
          new TextRenderable(ctx, {
            content: line,
            fg: theme.text,
            wrapMode: "word",
          }),
        );
      }
      this.scrollBox.add(section);
    };

    this.scrollBox.add(
      new TextRenderable(ctx, {
        content: t`${bold(fg(theme.accent)("◆ TALICE OBER"))} ${dim(version)} — ${fg(theme.text)("Autonomous Media Generation Harness")}`,
        wrapMode: "word",
      }),
    );

    addSection("Overview", [
      "Talice OBER is a CLI-first AI agent harness built for Talice AI to autonomously plan, produce, and assemble media projects end to end.",
      "Its primary focus is video production, combining local execution plugins and programmatic scripting with local and cloud generative AI models across video, image, audio, and text.",
    ]);

    const mediaSummary =
      modelState.groupedMediaModels.length > 0
        ? modelState.groupedMediaModels
            .map((group) => `${group.label}: ${group.models.length}`)
            .join(" · ")
        : "None configured yet (open Model (m) to add)";

    const enabledPlugins = (options.plugins ?? []).filter((p) => p.enabled);
    const pluginsSummary =
      enabledPlugins.length > 0
        ? enabledPlugins
            .map((p) => {
              const activeTools = p.tools.filter((t) => t.enabled).length;
              return `${p.plugin.name} (${activeTools} tool${activeTools === 1 ? "" : "s"})`;
            })
            .join(" · ")
        : "None enabled (open Plugins (p) to enable)";

    const vercelStatus = modelState.vercelConfigured
      ? `Configured (${modelState.vercelKeyMasked}${modelState.vercelKeySource === "env" ? " via env" : " in auth.json"})`
      : "Not configured";

    addSection("Current Environment", [
      `• Harness LLM:     ${modelState.config.harnessModel.provider} · ${modelState.config.harnessModel.model}`,
      `• Vercel Gateway:  ${vercelStatus}`,
      `• Media Models:    ${mediaSummary}`,
      `• Local Plugins:   ${pluginsSummary}`,
      `• Config File:     ${modelState.configPath}`,
      `• Auth File:       ${modelState.authPath}`,
      `• Project Folder:  ${options.projectDir}`,
    ]);

    addSection("Architecture & Guardrails", [
      "• Project Sandbox: File writes and destructive rm commands are strictly confined inside the active project directory.",
      "• Tool Workbench: Only `search` is loaded by default; the model searches/loads core and plugin tools on demand and uses `dispose` to put them back to keep context small.",
      "• Multi-Step Agent Loop: Supports tool calling, live PLAN.md progress tracking, interactive user questions, and automatic context compaction.",
      "• Hybrid Inference: Run locally via Ollama, Ping, or oMLX, or route across frontier cloud models via Vercel AI Gateway.",
      "• Stack: Bun · TypeScript · OpenTUI",
    ]);

    this.modal.body.add(this.scrollBox);
  }

  focus(): void {
    if (!this.scrollBox.isDestroyed) {
      this.scrollBox.focus();
    }
  }

  handleKey(key: KeyEvent): boolean {
    if (key.name === "escape" || (key.name === "q" && !key.ctrl && !key.meta)) {
      key.preventDefault();
      this.onClose();
      return true;
    }
    if (key.name === "up") {
      this.scrollBox.scrollBy(-1);
      key.preventDefault();
      return true;
    }
    if (key.name === "down") {
      this.scrollBox.scrollBy(1);
      key.preventDefault();
      return true;
    }
    if (key.name === "pageup") {
      this.scrollBox.scrollBy(-8);
      key.preventDefault();
      return true;
    }
    if (key.name === "pagedown") {
      this.scrollBox.scrollBy(8);
      key.preventDefault();
      return true;
    }
    return false;
  }

  destroy(): void {
    this.modal.destroy();
  }
}

export interface HelpModalOptions {
  plugins?: readonly PluginState[];
  onClose: () => void;
}

export class HelpModal implements ActiveModalController {
  readonly element: BoxRenderable;
  private readonly modal: ModalDialog;
  private readonly scrollBox: ScrollBoxRenderable;
  private readonly onClose: () => void;

  constructor(ctx: RenderContext, options: HelpModalOptions) {
    this.onClose = options.onClose;

    this.modal = new ModalDialog(ctx, {
      id: "help-modal",
      title: "Help & Shortcuts",
      subtitle: "Workflow, Controls & Tools",
      width: "70%",
      height: "78%",
      minWidth: 60,
      minHeight: 18,
      bottomHint: "↑/↓: scroll · Esc / q: close",
      onClose: options.onClose,
    });
    this.element = this.modal.backdrop;

    this.scrollBox = new ScrollBoxRenderable(ctx, {
      id: "help-modal-scroll",
      width: "100%",
      flexGrow: 1,
      minHeight: 0,
      flexDirection: "column",
      paddingLeft: 1,
      paddingRight: 1,
      paddingTop: 0,
      paddingBottom: 1,
      gap: 1,
      border: false,
      backgroundColor: theme.surfaceElevated,
    });
    enableAreaSelection(ctx, this.scrollBox);

    const addSection = (heading: string, rows: Array<[string, string]>) => {
      const section = new BoxRenderable(ctx, {
        width: "100%",
        flexDirection: "column",
        marginBottom: 1,
      });
      section.add(
        new TextRenderable(ctx, {
          content: t`${bold(fg(theme.accentSecondary)(heading))}`,
          wrapMode: "word",
        }),
      );
      for (const [label, desc] of rows) {
        section.add(
          new TextRenderable(ctx, {
            content: t`  ${bold(fg(theme.accent)(label.padEnd(20)))} ${fg(theme.text)(desc)}`,
            wrapMode: "word",
          }),
        );
      }
      this.scrollBox.add(section);
    };

    addSection("Header & Global Shortcuts", [
      [
        "Click header menu",
        "Open Model (m), Plugins (p), About (a), or Help (h) anytime",
      ],
      [
        "Alt+m/p/a/h",
        "Open Model, Plugins, About, or Help directly while typing",
      ],
      [
        "Esc (in prompt)",
        "Leave prompt focus so single keys m / p / a / h work",
      ],
      ["i / Enter (blurred)", "Return focus to the Prompt Input box"],
      ["Enter, Ctrl+S", "Submit your prompt to Talice OBER"],
      ["Shift+Enter, Alt+Enter, Ctrl+J", "Insert a line break in the prompt"],
      [
        "Drag / double-click",
        "Select text anywhere to copy it to the clipboard automatically",
      ],
      ["Ctrl+C twice", "Quit OBER and flush the session log (Esc cancels)"],
    ]);

    addSection("Session Commands", [
      ["/compact", "Summarize the session so far to free up context"],
      [
        "/compact <tag>",
        "Shorten matching steps to one line, e.g. /compact run_command",
      ],
      ["/rewind", "Return to an earlier message (files are not reverted)"],
      ["--resume [id]", "Start OBER with this flag to continue a session"],
    ]);

    addSection("Plugins Modal", [
      ["Tab", "Switch between Plugins list (left) and Tool Selection (right)"],
      ["↑ / ↓", "Navigate plugins or individual tools inside a plugin"],
      [
        "Space / Enter / Click",
        "Enable or disable a plugin or toggle an individual plugin tool",
      ],
      ["r", "Re-check local plugin backend availability"],
      ["Esc / q", "Close the Plugins modal dialog"],
    ]);

    addSection("Model Configuration Modal", [
      [
        "Tab / Shift+Tab",
        "Switch between Harness Model (left) and Media Models (right)",
      ],
      ["↑ / ↓", "Navigate tree items, live search results, or selected models"],
      [
        "← / → / Enter",
        "Expand/collapse tree groups or activate a harness model",
      ],
      [
        "Click / Double-click",
        "Select a harness model / select it and close the dialog",
      ],
      ["k (left panel)", "Open or edit the Vercel AI Gateway API key input"],
      [
        "r (left panel)",
        "Refresh local Ollama/Ping/oMLX detection and Vercel model catalog",
      ],
      [
        "Type in Search",
        "Live-filter media generation model IDs on the right panel",
      ],
      ["Enter / Click", "Add a media generation model to the grouped list"],
      [
        "Del / Backspace / [×]",
        "Remove a model from your selected media models list",
      ],
      ["Esc", "Cancel active key edit or close the modal dialog"],
    ]);

    addSection("Working With OBER", [
      [
        "1. Configure Models",
        "Pick your main LLM (Local Ollama, Local Ping, Local oMLX, or Vercel AI Gateway) and add media models for video, image, or audio.",
      ],
      [
        "2. Describe Project",
        "Enter your video idea in Prompt Input; OBER creates PLAN.md and tracks tasks live in the Plan sidebar.",
      ],
      [
        "3. Answer Prompts",
        "When requirements are ambiguous, OBER uses ask_question to clarify choices before rendering.",
      ],
      [
        "4. Project Isolation",
        "All generated assets, scripts, and renders stay strictly inside the active project directory.",
      ],
    ]);

    addSection("Built-in Agent Tools", [
      [
        "search / dispose",
        "Load core or plugin tools on demand (`search`) and put unneeded tools back (`dispose`) to keep context small",
      ],
      [
        "list_files / read_file",
        "Inspect files and folders inside the project workspace",
      ],
      ["write_file", "Create or update scripts, storyboards, and PLAN.md"],
      [
        "run_command",
        "Run project commands safely within workspace guardrails",
      ],
      [
        "get_configured_models",
        "Inspect configured LLM, gateways, media models, and enabled plugins",
      ],
      [
        "generate_media",
        "Generate images, videos, speech audio, or transcriptions via gateway",
      ],
      [
        "ask_question",
        "Prompt you for structured choices or open text answers",
      ],
      [
        "request_plan_approval",
        "Ask for approval on PLAN.md before executing mutating work",
      ],
      [
        "update_plan_tasks",
        "Tick or untick PLAN.md checklist items as tasks complete",
      ],
    ]);

    const enabledPluginTools: Array<[string, string]> = [];
    for (const state of options.plugins ?? []) {
      if (!state.enabled) continue;
      for (const tool of state.tools) {
        if (!tool.enabled) continue;
        enabledPluginTools.push([
          tool.definition.name,
          `[${state.plugin.name}] ${tool.definition.description}`,
        ]);
      }
    }

    addSection(
      "Enabled Plugin Tools",
      enabledPluginTools.length > 0
        ? enabledPluginTools
        : [
            [
              "Plugins (p)",
              "Enable local execution plugins in the Plugins modal to expose their tools to the LLM",
            ],
          ],
    );

    this.modal.body.add(this.scrollBox);
  }

  focus(): void {
    if (!this.scrollBox.isDestroyed) {
      this.scrollBox.focus();
    }
  }

  handleKey(key: KeyEvent): boolean {
    if (key.name === "escape" || (key.name === "q" && !key.ctrl && !key.meta)) {
      key.preventDefault();
      this.onClose();
      return true;
    }
    if (key.name === "up") {
      this.scrollBox.scrollBy(-1);
      key.preventDefault();
      return true;
    }
    if (key.name === "down") {
      this.scrollBox.scrollBy(1);
      key.preventDefault();
      return true;
    }
    if (key.name === "pageup") {
      this.scrollBox.scrollBy(-8);
      key.preventDefault();
      return true;
    }
    if (key.name === "pagedown") {
      this.scrollBox.scrollBy(8);
      key.preventDefault();
      return true;
    }
    return false;
  }

  destroy(): void {
    this.modal.destroy();
  }
}
