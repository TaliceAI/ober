import {
  BoxRenderable,
  InputRenderable,
  InputRenderableEvents,
  ScrollBoxRenderable,
  TextRenderable,
  bold,
  dim,
  fg,
  t,
  type KeyEvent,
  type RenderContext,
} from "@opentui/core";
import type {
  ConfiguredMediaModel,
  MediaModelCategory,
} from "../../config/types.ts";
import type { OllamaDiscoveryResult } from "../../models/ollama.ts";
import type { OmlxDiscoveryResult } from "../../models/omlx.ts";
import type { PingDiscoveryResult } from "../../models/ping.ts";
import type {
  ModelSelectionService,
  ModelSelectionState,
  VercelCatalogSnapshot,
} from "../../models/selection-service.ts";
import type { ManagedModelService } from "../../models/types.ts";
import {
  FALLBACK_VERCEL_MODELS,
  MEDIA_CATEGORY_LABELS,
  buildMediaGenerationCatalog,
  buildVercelHarnessGroups,
  inferMediaCategoryFromId,
  searchMediaCatalog,
  type MediaCatalogItem,
  type VercelHarnessGroupId,
} from "../../models/vercel.ts";
import type { ActiveModalController } from "./info-modals.ts";
import { ModalDialog } from "./modal.ts";
import { theme } from "../theme.ts";

const DOUBLE_CLICK_MS = 400;

type FocusZone = "left-tree" | "vercel-key" | "right-search" | "right-added";

type LeftTreeNode =
  | {
      key: string;
      kind: "section";
      id: "local" | "gateways";
      label: string;
      depth: 0;
      expanded: boolean;
    }
  | {
      key: string;
      kind: "ollama-branch";
      depth: 1;
      expanded: boolean;
      statusText: string;
      statusColor: string;
    }
  | {
      key: string;
      kind: "ollama-model";
      depth: 2;
      model: string;
      meta?: string;
      active: boolean;
    }
  | {
      key: string;
      kind: "ping-branch";
      depth: 1;
      expanded: boolean;
      statusText: string;
      statusColor: string;
    }
  | {
      key: string;
      kind: "ping-model";
      depth: 2;
      model: string;
      meta?: string;
      active: boolean;
    }
  | {
      key: string;
      kind: "omlx-branch";
      depth: 1;
      expanded: boolean;
      statusText: string;
      statusColor: string;
    }
  | {
      key: string;
      kind: "omlx-model";
      depth: 2;
      model: string;
      meta?: string;
      active: boolean;
    }
  | {
      key: string;
      kind: "vercel-branch";
      depth: 1;
      expanded: boolean;
      configured: boolean;
    }
  | {
      key: string;
      kind: "vercel-group";
      groupId: VercelHarnessGroupId;
      label: string;
      count: number;
      depth: 2;
      expanded: boolean;
    }
  | {
      key: string;
      kind: "vercel-model";
      depth: 3;
      modelId: string;
      meta?: string;
      active: boolean;
      locked: boolean;
    }
  | {
      key: string;
      kind: "info";
      depth: number;
      text: string;
      color?: string;
      action?:
        "retry-ollama" | "retry-ping" | "retry-omlx" | "focus-vercel-key";
    };

type SearchRowItem =
  | {
      kind: "catalog";
      item: MediaCatalogItem;
      added: boolean;
    }
  | {
      kind: "custom";
      id: string;
      category: MediaModelCategory;
    };

type AddedRowItem =
  | {
      kind: "group";
      category: MediaModelCategory;
      label: string;
      count: number;
      expanded: boolean;
    }
  | {
      kind: "model";
      model: ConfiguredMediaModel;
    };

export interface ModelConfigModalOptions {
  service: ModelSelectionService;
  onClose: () => void;
  onHarnessModelChanged?: (
    service: ManagedModelService,
    state: ModelSelectionState,
  ) => void;
  onMediaModelsChanged?: (state: ModelSelectionState) => void;
  onVercelAuthChanged?: (state: ModelSelectionState) => void;
}

function formatContextTokens(tokens?: number): string | undefined {
  if (!tokens || tokens <= 0) return undefined;
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  }
  return `${Math.round(tokens / 1_000)}k`;
}

function shortCategoryBadge(category: MediaModelCategory): string {
  switch (category) {
    case "video":
      return "video";
    case "image":
      return "image";
    case "audio":
      return "audio";
    case "transcription":
      return "stt";
    default:
      return "other";
  }
}

function categoryColor(category: MediaModelCategory): string {
  switch (category) {
    case "video":
      return theme.accent;
    case "image":
      return theme.accentSecondary;
    case "audio":
      return theme.success;
    case "transcription":
      return theme.warning;
    default:
      return theme.textMuted;
  }
}

export class ModelConfigModal implements ActiveModalController {
  readonly element: BoxRenderable;

  private readonly ctx: RenderContext;
  private readonly service: ModelSelectionService;
  private readonly options: ModelConfigModalOptions;
  private readonly modal: ModalDialog;

  // Left panel
  private readonly leftPanel: BoxRenderable;
  private readonly activeHarnessText: TextRenderable;
  private readonly treeScroll: ScrollBoxRenderable;
  private readonly vercelKeySection: BoxRenderable;
  private readonly leftFeedbackText: TextRenderable;
  private vercelKeyBox: BoxRenderable | null = null;
  private vercelKeyInput: InputRenderable | null = null;

  // Right panel
  private readonly rightPanel: BoxRenderable;
  private readonly searchInputBox: BoxRenderable;
  private readonly mediaSearchInput: InputRenderable;
  private readonly searchResultsScroll: ScrollBoxRenderable;
  private readonly addedModelsScroll: ScrollBoxRenderable;
  private readonly rightFeedbackText: TextRenderable;

  // State
  private state: ModelSelectionState;
  private ollamaLoading = true;
  private ollamaDiscovery: OllamaDiscoveryResult | null = null;
  private pingLoading = true;
  private pingDiscovery: PingDiscoveryResult | null = null;
  private omlxLoading = true;
  private omlxDiscovery: OmlxDiscoveryResult | null = null;
  private catalogLoading = true;
  private catalog: VercelCatalogSnapshot;

  private expandedLeft = new Set<string>([
    "section:local",
    "branch:ollama",
    "branch:ping",
    "branch:omlx",
    "section:gateways",
    "branch:vercel",
  ]);
  private collapsedAddedGroups = new Set<MediaModelCategory>();

  private leftNodes: LeftTreeNode[] = [];
  private leftCursor = 0;

  private searchQuery = "";
  private searchRows: SearchRowItem[] = [];
  private searchCursor = 0;

  private addedRows: AddedRowItem[] = [];
  private addedCursor = 0;

  private focusZone: FocusZone = "left-tree";
  private editingVercelKey = false;
  private savingVercelKey = false;
  private lastTreeClick: {
    key: string;
    at: number;
    activation: Promise<boolean>;
  } | null = null;
  private abortController = new AbortController();
  private destroyed = false;

  constructor(ctx: RenderContext, options: ModelConfigModalOptions) {
    this.ctx = ctx;
    this.service = options.service;
    this.options = options;
    this.state = this.service.getState();

    // Auto-expand the matching Vercel group if currently using a Vercel model
    if (this.state.config.harnessModel.provider === "vercel") {
      const activeId = this.state.config.harnessModel.model.toLowerCase();
      if (activeId.startsWith("deepseek/")) {
        this.expandedLeft.add("vercel-group:deepseek");
      } else if (activeId.startsWith("openai/gpt-5")) {
        this.expandedLeft.add("vercel-group:gpt-5");
      } else if (activeId.startsWith("google/gemini")) {
        this.expandedLeft.add("vercel-group:gemini");
      }
    }

    // Seed with fallback catalog immediately so UI is usable before network resolves
    this.catalog = {
      models: FALLBACK_VERCEL_MODELS,
      harnessGroups: buildVercelHarnessGroups(FALLBACK_VERCEL_MODELS),
      mediaCatalog: buildMediaGenerationCatalog(FALLBACK_VERCEL_MODELS),
      source: "fallback",
    };

    this.modal = new ModalDialog(ctx, {
      id: "model-config-modal",
      title: "Model Configuration",
      subtitle: "Harness LLM & Media Generation",
      width: "92%",
      height: "86%",
      minWidth: 74,
      minHeight: 22,
      bottomHint:
        "Tab: switch panel · ↑/↓: navigate · Enter: select · Esc: close",
      onClose: options.onClose,
    });
    this.element = this.modal.backdrop;

    const splitRow = new BoxRenderable(ctx, {
      id: "model-modal-split",
      width: "100%",
      flexGrow: 1,
      minHeight: 0,
      flexDirection: "row",
      gap: 1,
    });

    // =========================================================================
    // LEFT PANEL: HARNESS MODEL SELECTOR (50%)
    // =========================================================================
    this.leftPanel = new BoxRenderable(ctx, {
      id: "model-left-panel",
      flexGrow: 1,
      flexBasis: 0,
      minWidth: 0,
      height: "100%",
      flexDirection: "column",
      border: true,
      borderStyle: "rounded",
      borderColor: theme.borderFocused,
      backgroundColor: theme.surface,
      title: " Harness Model (Main LLM) ",
      titleColor: theme.accent,
      paddingLeft: 1,
      paddingRight: 1,
      paddingTop: 0,
      paddingBottom: 0,
      gap: 0,
      onMouseDown: () => {
        if (this.focusZone !== "vercel-key") {
          this.setFocusZone("left-tree");
        }
      },
    });

    this.activeHarnessText = new TextRenderable(ctx, {
      id: "model-active-harness",
      width: "100%",
      height: 1,
      marginBottom: 1,
      flexShrink: 0,
      selectable: false,
      wrapMode: "none",
      truncate: true,
      content: "Active:",
    });

    this.treeScroll = new ScrollBoxRenderable(ctx, {
      id: "model-harness-tree",
      width: "100%",
      flexGrow: 1,
      minHeight: 0,
      flexDirection: "column",
      border: false,
      backgroundColor: theme.surface,
    });

    this.vercelKeySection = new BoxRenderable(ctx, {
      id: "model-vercel-key-section",
      width: "100%",
      flexShrink: 0,
      flexDirection: "column",
    });

    this.leftFeedbackText = new TextRenderable(ctx, {
      id: "model-left-feedback",
      width: "100%",
      height: 1,
      flexShrink: 0,
      selectable: false,
      wrapMode: "none",
      truncate: true,
      content: " ",
    });

    this.leftPanel.add(this.activeHarnessText);
    this.leftPanel.add(this.treeScroll);
    this.leftPanel.add(this.vercelKeySection);
    this.leftPanel.add(this.leftFeedbackText);

    // =========================================================================
    // RIGHT PANEL: GENERATIVE / MEDIA MODEL SELECTOR (50%)
    // =========================================================================
    this.rightPanel = new BoxRenderable(ctx, {
      id: "model-right-panel",
      flexGrow: 1,
      flexBasis: 0,
      minWidth: 0,
      height: "100%",
      flexDirection: "column",
      border: true,
      borderStyle: "rounded",
      borderColor: theme.border,
      backgroundColor: theme.surface,
      title: " Media Generation Models ",
      titleColor: theme.accentSecondary,
      paddingLeft: 1,
      paddingRight: 1,
      paddingTop: 0,
      paddingBottom: 0,
      gap: 0,
      onMouseDown: () => {
        if (
          this.focusZone !== "right-search" &&
          this.focusZone !== "right-added"
        ) {
          this.setFocusZone("right-search");
        }
      },
    });

    this.rightPanel.add(
      new TextRenderable(ctx, {
        width: "100%",
        height: 1,
        marginBottom: 1,
        flexShrink: 0,
        selectable: false,
        wrapMode: "none",
        truncate: true,
        content: t`${fg(theme.textMuted)("Search & add models for video, image & audio")}`,
      }),
    );

    this.searchInputBox = new BoxRenderable(ctx, {
      id: "media-search-box",
      width: "100%",
      height: 3,
      flexShrink: 0,
      paddingLeft: 1,
      paddingRight: 1,
      border: true,
      borderStyle: "rounded",
      borderColor: theme.border,
      backgroundColor: theme.surfaceElevated,
      onMouseDown: (event) => {
        event.stopPropagation();
        this.setFocusZone("right-search");
      },
    });

    this.mediaSearchInput = new InputRenderable(ctx, {
      id: "media-search-input",
      width: "100%",
      value: "",
      placeholder: "Search model IDs (e.g. seedance, flux, veo, eleven)...",
      placeholderColor: theme.textDim,
      textColor: theme.text,
      focusedTextColor: theme.text,
      backgroundColor: theme.surfaceElevated,
      focusedBackgroundColor: theme.surfaceElevated,
      cursorColor: theme.accentSecondary,
      selectionBg: theme.selectionBg,
      selectionFg: theme.text,
    });

    this.mediaSearchInput.on(InputRenderableEvents.INPUT, (value: string) => {
      this.searchQuery = value;
      this.searchCursor = 0;
      this.renderSearchResults();
    });

    this.mediaSearchInput.on(InputRenderableEvents.ENTER, () => {
      void this.addHighlightedSearchRow();
    });

    this.searchInputBox.add(this.mediaSearchInput);

    this.searchResultsScroll = new ScrollBoxRenderable(ctx, {
      id: "media-search-results",
      width: "100%",
      flexGrow: 4,
      flexBasis: 0,
      minHeight: 4,
      flexDirection: "column",
      border: true,
      borderStyle: "rounded",
      borderColor: theme.border,
      backgroundColor: theme.surface,
      title: " Live Model Search ",
      titleColor: theme.textMuted,
      paddingLeft: 1,
      paddingRight: 1,
      onMouseDown: (event) => {
        event.stopPropagation();
        this.setFocusZone("right-search");
      },
    });

    this.addedModelsScroll = new ScrollBoxRenderable(ctx, {
      id: "media-added-list",
      width: "100%",
      flexGrow: 5,
      flexBasis: 0,
      minHeight: 4,
      flexDirection: "column",
      border: true,
      borderStyle: "rounded",
      borderColor: theme.border,
      backgroundColor: theme.surface,
      title: " Selected Media Models (0) ",
      titleColor: theme.accentSecondary,
      paddingLeft: 1,
      paddingRight: 1,
      onMouseDown: (event) => {
        event.stopPropagation();
        this.setFocusZone("right-added");
      },
    });

    this.rightFeedbackText = new TextRenderable(ctx, {
      id: "model-right-feedback",
      width: "100%",
      height: 1,
      flexShrink: 0,
      selectable: false,
      wrapMode: "none",
      truncate: true,
      content: " ",
    });

    this.rightPanel.add(this.searchInputBox);
    this.rightPanel.add(this.searchResultsScroll);
    this.rightPanel.add(this.addedModelsScroll);
    this.rightPanel.add(this.rightFeedbackText);

    splitRow.add(this.leftPanel);
    splitRow.add(this.rightPanel);
    this.modal.body.add(splitRow);

    this.renderAll();
    void this.loadAsyncData();
  }

  private async loadAsyncData(forceRefresh = false): Promise<void> {
    this.ollamaLoading = true;
    this.pingLoading = true;
    this.omlxLoading = true;
    this.catalogLoading = true;
    this.renderLeftTree();

    const signal = this.abortController.signal;

    const ollamaPromise = this.service
      .discoverLocalOllama(signal)
      .then((result) => {
        if (this.destroyed) return;
        this.ollamaDiscovery = result;
        this.ollamaLoading = false;
        this.renderLeftTree();
      })
      .catch(() => {
        if (this.destroyed) return;
        this.ollamaLoading = false;
        this.renderLeftTree();
      });

    const pingPromise = this.service
      .discoverLocalPing(signal)
      .then((result) => {
        if (this.destroyed) return;
        this.pingDiscovery = result;
        this.pingLoading = false;
        this.renderLeftTree();
      })
      .catch(() => {
        if (this.destroyed) return;
        this.pingLoading = false;
        this.renderLeftTree();
      });

    const omlxPromise = this.service
      .discoverLocalOmlx(signal)
      .then((result) => {
        if (this.destroyed) return;
        this.omlxDiscovery = result;
        this.omlxLoading = false;
        this.renderLeftTree();
      })
      .catch(() => {
        if (this.destroyed) return;
        this.omlxLoading = false;
        this.renderLeftTree();
      });

    const catalogPromise = this.service
      .loadVercelCatalog({ signal, forceRefresh })
      .then((snapshot) => {
        if (this.destroyed) return;
        this.catalog = snapshot;
        this.catalogLoading = false;
        this.renderLeftTree();
        this.renderSearchResults();
      })
      .catch(() => {
        if (this.destroyed) return;
        this.catalogLoading = false;
        this.renderLeftTree();
      });

    await Promise.all([
      ollamaPromise,
      pingPromise,
      omlxPromise,
      catalogPromise,
    ]);
  }

  private renderAll(): void {
    this.renderActiveHarnessBanner();
    this.renderLeftTree();
    this.renderVercelKeySection();
    this.renderSearchResults();
    this.renderAddedModels();
    this.updatePanelBorders();
  }

  private setLeftFeedback(
    message: string,
    color: string = theme.textMuted,
  ): void {
    if (this.destroyed || this.leftFeedbackText.isDestroyed) return;
    this.leftFeedbackText.content = message ? t`${fg(color)(message)}` : "";
  }

  private setRightFeedback(
    message: string,
    color: string = theme.textMuted,
  ): void {
    if (this.destroyed || this.rightFeedbackText.isDestroyed) return;
    this.rightFeedbackText.content = message ? t`${fg(color)(message)}` : "";
  }

  private renderActiveHarnessBanner(): void {
    if (this.destroyed || this.activeHarnessText.isDestroyed) return;
    const { provider, model } = this.state.config.harnessModel;
    const providerBadge =
      provider === "ollama"
        ? fg(theme.success)("Local Ollama")
        : provider === "ping"
          ? fg(theme.success)("Local Ping")
          : provider === "omlx"
            ? fg(theme.success)("Local oMLX")
            : fg(theme.accent)("Vercel Gateway");
    this.activeHarnessText.content = t`${fg(theme.textMuted)("Active:")} ${bold(providerBadge)} ${fg(theme.textDim)("·")} ${bold(fg(theme.text)(model))}`;
  }

  private buildPingNodes(active: {
    provider: string;
    model: string;
  }): LeftTreeNode[] {
    const nodes: LeftTreeNode[] = [];
    const expanded = this.expandedLeft.has("branch:ping");
    const discovery = this.pingDiscovery;
    let statusText = "checking...";
    let statusColor: string = theme.warning;
    if (!this.pingLoading && discovery) {
      if (discovery.running) {
        const count = discovery.models.length;
        statusText = `${count} model${count === 1 ? "" : "s"}`;
        statusColor = count > 0 ? theme.success : theme.warning;
      } else {
        statusText = "offline";
        statusColor = theme.warning;
      }
    }

    nodes.push({
      key: "branch:ping",
      kind: "ping-branch",
      depth: 1,
      expanded,
      statusText,
      statusColor,
    });
    if (!expanded) return nodes;

    if (this.pingLoading) {
      nodes.push({
        key: "info:ping-loading",
        kind: "info",
        depth: 2,
        text: "Checking local Ping server...",
        color: theme.textMuted,
      });
    } else if (!discovery || !discovery.running) {
      nodes.push({
        key: "info:ping-offline",
        kind: "info",
        depth: 2,
        text: `Ping server offline (${discovery?.baseUrl ?? "?"}) · Enter/click to retry`,
        color: theme.warning,
        action: "retry-ping",
      });
    } else if (discovery.models.length === 0) {
      nodes.push({
        key: "info:ping-empty",
        kind: "info",
        depth: 2,
        text: "Ping is running but lists no models",
        color: theme.textMuted,
        action: "retry-ping",
      });
    } else {
      for (const model of discovery.models) {
        const meta = [
          model.contextWindow
            ? `${Math.round(model.contextWindow / 1024)}K ctx`
            : undefined,
          model.state,
        ]
          .filter(Boolean)
          .join(" · ");
        nodes.push({
          key: `ping:${model.id}`,
          kind: "ping-model",
          depth: 2,
          model: model.id,
          ...(meta ? { meta } : {}),
          active: active.provider === "ping" && active.model === model.id,
        });
      }
    }
    return nodes;
  }

  private buildOmlxNodes(active: {
    provider: string;
    model: string;
  }): LeftTreeNode[] {
    const nodes: LeftTreeNode[] = [];
    const expanded = this.expandedLeft.has("branch:omlx");
    const discovery = this.omlxDiscovery;
    let statusText = "checking...";
    let statusColor: string = theme.warning;
    if (!this.omlxLoading && discovery) {
      if (discovery.authRequired) {
        statusText = "auth required";
        statusColor = theme.warning;
      } else if (discovery.running) {
        const count = discovery.textModels.length;
        statusText = `${count} text model${count === 1 ? "" : "s"}`;
        statusColor = count > 0 ? theme.success : theme.warning;
      } else {
        statusText = "offline";
        statusColor = theme.warning;
      }
    }

    nodes.push({
      key: "branch:omlx",
      kind: "omlx-branch",
      depth: 1,
      expanded,
      statusText,
      statusColor,
    });
    if (!expanded) return nodes;

    if (this.omlxLoading) {
      nodes.push({
        key: "info:omlx-loading",
        kind: "info",
        depth: 2,
        text: "Checking local oMLX server...",
        color: theme.textMuted,
      });
    } else if (discovery?.authRequired) {
      nodes.push({
        key: "info:omlx-auth",
        kind: "info",
        depth: 2,
        text: "oMLX requires an API key (OMLX_API_KEY / auth.json) · Enter/click to retry",
        color: theme.warning,
        action: "retry-omlx",
      });
    } else if (!discovery || !discovery.running) {
      nodes.push({
        key: "info:omlx-offline",
        kind: "info",
        depth: 2,
        text: `oMLX server offline (${discovery?.baseUrl ?? "?"}) · Enter/click to retry`,
        color: theme.warning,
        action: "retry-omlx",
      });
    } else if (discovery.textModels.length === 0) {
      nodes.push({
        key: "info:omlx-empty",
        kind: "info",
        depth: 2,
        text:
          discovery.models.length > 0
            ? "oMLX is running, no chat/text models available · Enter/click to retry"
            : "oMLX is running but lists no models · Enter/click to retry",
        color: theme.textMuted,
        action: "retry-omlx",
      });
    } else {
      for (const model of discovery.textModels) {
        const meta = [
          model.contextWindow
            ? `${Math.round(model.contextWindow / 1024)}K ctx`
            : undefined,
          model.modelType && model.modelType !== "llm"
            ? model.modelType
            : undefined,
          model.state,
        ]
          .filter(Boolean)
          .join(" · ");
        nodes.push({
          key: `omlx:${model.id}`,
          kind: "omlx-model",
          depth: 2,
          model: model.id,
          ...(meta ? { meta } : {}),
          active: active.provider === "omlx" && active.model === model.id,
        });
      }
    }
    return nodes;
  }

  private buildLeftTreeNodes(): LeftTreeNode[] {
    const nodes: LeftTreeNode[] = [];
    const active = this.state.config.harnessModel;

    // 1. Local AI
    const localExpanded = this.expandedLeft.has("section:local");
    nodes.push({
      key: "section:local",
      kind: "section",
      id: "local",
      label: "Local AI",
      depth: 0,
      expanded: localExpanded,
    });

    if (localExpanded) {
      const ollamaExpanded = this.expandedLeft.has("branch:ollama");
      let statusText = "checking...";
      let statusColor: string = theme.warning;

      if (!this.ollamaLoading && this.ollamaDiscovery) {
        if (this.ollamaDiscovery.running) {
          const count = this.ollamaDiscovery.textModels.length;
          statusText = `${count} text model${count === 1 ? "" : "s"}`;
          statusColor = count > 0 ? theme.success : theme.warning;
        } else if (this.ollamaDiscovery.installed) {
          statusText = "offline";
          statusColor = theme.warning;
        } else {
          statusText = "not installed";
          statusColor = theme.error;
        }
      }

      nodes.push({
        key: "branch:ollama",
        kind: "ollama-branch",
        depth: 1,
        expanded: ollamaExpanded,
        statusText,
        statusColor,
      });

      if (ollamaExpanded) {
        if (this.ollamaLoading) {
          nodes.push({
            key: "info:ollama-loading",
            kind: "info",
            depth: 2,
            text: "Checking local Ollama installation...",
            color: theme.textMuted,
          });
        } else if (!this.ollamaDiscovery || !this.ollamaDiscovery.installed) {
          nodes.push({
            key: "info:ollama-missing",
            kind: "info",
            depth: 2,
            text: "Ollama not detected on this machine (retry)",
            color: theme.textMuted,
            action: "retry-ollama",
          });
        } else if (!this.ollamaDiscovery.running) {
          nodes.push({
            key: "info:ollama-offline",
            kind: "info",
            depth: 2,
            text: "Ollama installed, server offline · Enter/click to retry",
            color: theme.warning,
            action: "retry-ollama",
          });
        } else if (this.ollamaDiscovery.textModels.length === 0) {
          nodes.push({
            key: "info:ollama-empty",
            kind: "info",
            depth: 2,
            text: "No text models installed (run: ollama pull <model>)",
            color: theme.textMuted,
            action: "retry-ollama",
          });
        } else {
          for (const model of this.ollamaDiscovery.textModels) {
            nodes.push({
              key: `ollama:${model.name}`,
              kind: "ollama-model",
              depth: 2,
              model: model.name,
              meta: model.parameterSize,
              active:
                active.provider === "ollama" && active.model === model.name,
            });
          }
        }
      }

      nodes.push(...this.buildPingNodes(active));
      nodes.push(...this.buildOmlxNodes(active));
    }

    // 2. AI Gateways
    const gatewaysExpanded = this.expandedLeft.has("section:gateways");
    nodes.push({
      key: "section:gateways",
      kind: "section",
      id: "gateways",
      label: "AI Gateways",
      depth: 0,
      expanded: gatewaysExpanded,
    });

    if (gatewaysExpanded) {
      const vercelExpanded = this.expandedLeft.has("branch:vercel");
      nodes.push({
        key: "branch:vercel",
        kind: "vercel-branch",
        depth: 1,
        expanded: vercelExpanded,
        configured: this.state.vercelConfigured,
      });

      if (vercelExpanded) {
        if (!this.state.vercelConfigured) {
          nodes.push({
            key: "info:vercel-unconfigured",
            kind: "info",
            depth: 2,
            text: "Enter API key below to enable Vercel models",
            color: theme.warning,
            action: "focus-vercel-key",
          });
        }

        for (const group of this.catalog.harnessGroups) {
          const groupKey = `vercel-group:${group.id}`;
          const expanded = this.expandedLeft.has(groupKey);
          nodes.push({
            key: groupKey,
            kind: "vercel-group",
            groupId: group.id,
            label: group.label,
            count: group.models.length,
            depth: 2,
            expanded,
          });

          if (expanded) {
            if (group.models.length === 0) {
              nodes.push({
                key: `info:vercel-empty-${group.id}`,
                kind: "info",
                depth: 3,
                text: this.catalogLoading
                  ? "Loading catalog..."
                  : "No models found in this group",
                color: theme.textMuted,
              });
            } else {
              for (const model of group.models) {
                nodes.push({
                  key: `vercel:${model.id}`,
                  kind: "vercel-model",
                  depth: 3,
                  modelId: model.id,
                  meta: formatContextTokens(model.contextWindow),
                  active:
                    active.provider === "vercel" && active.model === model.id,
                  locked: !this.state.vercelConfigured,
                });
              }
            }
          }
        }
      }
    }

    return nodes;
  }

  private clearScrollChildren(scrollBox: ScrollBoxRenderable): void {
    for (const child of [...scrollBox.getChildren()]) {
      scrollBox.remove(child);
      if (!child.isDestroyed) {
        child.destroyRecursively();
      }
    }
  }

  private renderLeftTree(): void {
    if (this.destroyed || this.treeScroll.isDestroyed) return;
    this.leftNodes = this.buildLeftTreeNodes();
    if (this.leftCursor >= this.leftNodes.length) {
      this.leftCursor = Math.max(0, this.leftNodes.length - 1);
    }

    this.clearScrollChildren(this.treeScroll);

    const isFocused = this.focusZone === "left-tree";

    this.leftNodes.forEach((node, index) => {
      const selected = index === this.leftCursor && isFocused;
      const rowBg = selected ? theme.selectionBg : theme.surface;
      const indent = "  ".repeat(node.depth);

      const handleTreeRowClick = (event: { stopPropagation(): void }) => {
        event.stopPropagation();
        this.leftCursor = index;
        this.focusZone = "left-tree";
        this.vercelKeyInput?.blur();
        this.mediaSearchInput.blur();
        if (!this.treeScroll.isDestroyed) {
          this.treeScroll.focus();
        }
        this.updatePanelBorders();
        this.handleTreeNodeClick(node);
      };

      const row = new BoxRenderable(this.ctx, {
        width: "100%",
        height: 1,
        flexDirection: "row",
        backgroundColor: rowBg,
        onMouseDown: handleTreeRowClick,
      });

      let content;
      switch (node.kind) {
        case "section": {
          const arrow = node.expanded ? "▾" : "▸";
          content = t`${fg(theme.accent)(arrow)} ${bold(fg(theme.text)(node.label))}`;
          break;
        }
        case "ollama-branch": {
          const arrow = node.expanded ? "▾" : "▸";
          content = t`${indent}${fg(theme.accentSecondary)(`${arrow} +`)} ${bold(fg(theme.text)("Ollama"))} ${fg(node.statusColor)(`(${node.statusText})`)}`;
          break;
        }
        case "ping-branch": {
          const arrow = node.expanded ? "▾" : "▸";
          content = t`${indent}${fg(theme.accentSecondary)(`${arrow} +`)} ${bold(fg(theme.text)("Ping"))} ${fg(node.statusColor)(`(${node.statusText})`)}`;
          break;
        }
        case "omlx-branch": {
          const arrow = node.expanded ? "▾" : "▸";
          content = t`${indent}${fg(theme.accentSecondary)(`${arrow} +`)} ${bold(fg(theme.text)("oMLX"))} ${fg(node.statusColor)(`(${node.statusText})`)}`;
          break;
        }
        case "ollama-model":
        case "ping-model":
        case "omlx-model": {
          const bullet = node.active
            ? bold(fg(theme.success)("●"))
            : fg(theme.textDim)("-");
          const name = node.active
            ? bold(fg(theme.success)(node.model))
            : fg(theme.text)(node.model);
          const meta = node.meta
            ? dim(fg(theme.textMuted)(` ${node.meta}`))
            : "";
          const badge = node.active ? bold(fg(theme.success)(" [active]")) : "";
          content = t`${indent}${bullet} ${name}${meta}${badge}`;
          break;
        }
        case "vercel-branch": {
          const arrow = node.expanded ? "▾" : "▸";
          const status = node.configured
            ? fg(theme.success)("[configured]")
            : fg(theme.warning)("[no key]");
          content = t`${indent}${fg(theme.accentSecondary)(`${arrow} -`)} ${bold(fg(theme.text)("Vercel"))} ${fg(theme.textMuted)("(harness main model)")} ${status}`;
          break;
        }
        case "vercel-group": {
          const arrow = node.expanded ? "▾" : "▸";
          content = t`${indent}${fg(theme.accent)(`${arrow} +`)} ${fg(theme.text)(node.label)} ${dim(fg(theme.textMuted)(`(${node.count})`))}`;
          break;
        }
        case "vercel-model": {
          const bullet = node.active
            ? bold(fg(theme.success)("●"))
            : fg(theme.textDim)("-");
          const nameColor = node.active
            ? theme.success
            : node.locked
              ? theme.textMuted
              : theme.text;
          const name = node.active
            ? bold(fg(nameColor)(node.modelId))
            : fg(nameColor)(node.modelId);
          const meta = node.meta ? dim(fg(theme.textDim)(` ${node.meta}`)) : "";
          const badge = node.active
            ? bold(fg(theme.success)(" [active]"))
            : node.locked
              ? dim(fg(theme.warning)(" [key req]"))
              : "";
          content = t`${indent}${bullet} ${name}${meta}${badge}`;
          break;
        }
        case "info": {
          content = t`${indent}${fg(node.color ?? theme.textMuted)(node.text)}`;
          break;
        }
      }

      row.add(
        new TextRenderable(this.ctx, {
          width: "100%",
          selectable: false,
          wrapMode: "none",
          truncate: true,
          content,
          onMouseDown: handleTreeRowClick,
        }),
      );

      this.treeScroll.add(row);
    });

    this.ensureRowVisible(this.treeScroll, this.leftCursor);
  }

  private renderVercelKeySection(): void {
    if (this.destroyed || this.vercelKeySection.isDestroyed) return;

    for (const child of [...this.vercelKeySection.getChildren()]) {
      this.vercelKeySection.remove(child);
      if (!child.isDestroyed) {
        child.destroyRecursively();
      }
    }
    this.vercelKeyBox = null;
    this.vercelKeyInput = null;

    const showInput = !this.state.vercelConfigured || this.editingVercelKey;

    if (!showInput) {
      const statusBar = new BoxRenderable(this.ctx, {
        width: "100%",
        flexDirection: "row",
        justifyContent: "space-between",
        alignItems: "center",
        border: ["top"],
        borderStyle: "single",
        borderColor: theme.border,
        paddingTop: 0,
        gap: 1,
      });

      const sourceNote = this.state.vercelKeySource === "env" ? " via env" : "";
      statusBar.add(
        new TextRenderable(this.ctx, {
          flexShrink: 1,
          selectable: false,
          wrapMode: "none",
          truncate: true,
          content: t`${fg(theme.success)("●")} ${fg(theme.textMuted)("Vercel Key:")} ${fg(theme.text)(this.state.vercelKeyMasked)}${dim(fg(theme.textDim)(sourceNote))}`,
        }),
      );

      const actionsRow = new BoxRenderable(this.ctx, {
        flexDirection: "row",
        flexShrink: 0,
        gap: 1,
      });

      const editBtn = new TextRenderable(this.ctx, {
        selectable: false,
        wrapMode: "none",
        content: t`${fg(theme.accent)("[Edit (k)]")}`,
        onMouseDown: (event) => {
          event.stopPropagation();
          this.openVercelKeyEditor();
        },
      });
      actionsRow.add(editBtn);

      if (this.state.vercelKeySource === "auth") {
        const clearBtn = new TextRenderable(this.ctx, {
          selectable: false,
          wrapMode: "none",
          content: t`${fg(theme.error)("[Clear]")}`,
          onMouseDown: (event) => {
            event.stopPropagation();
            void this.handleClearVercelKey();
          },
        });
        actionsRow.add(clearBtn);
      }

      statusBar.add(actionsRow);
      this.vercelKeySection.add(statusBar);
      return;
    }

    const keyBox = new BoxRenderable(this.ctx, {
      id: "vercel-api-key-box",
      width: "100%",
      flexDirection: "column",
      border: true,
      borderStyle: "rounded",
      borderColor:
        this.focusZone === "vercel-key" ? theme.borderFocused : theme.warning,
      backgroundColor: theme.surfaceElevated,
      title: " Vercel AI Gateway API Key ",
      titleColor: theme.warning,
      paddingLeft: 1,
      paddingRight: 1,
      onMouseDown: (event) => {
        event.stopPropagation();
        this.setFocusZone("vercel-key");
      },
    });

    keyBox.add(
      new TextRenderable(this.ctx, {
        selectable: false,
        wrapMode: "none",
        truncate: true,
        content: t`${fg(theme.textMuted)("Stored separately in ~/.talice/auth.json")}`,
      }),
    );

    const inputRow = new BoxRenderable(this.ctx, {
      width: "100%",
      height: 1,
      flexDirection: "row",
      alignItems: "center",
      gap: 1,
    });

    const input = new InputRenderable(this.ctx, {
      id: "vercel-api-key-input",
      flexGrow: 1,
      flexShrink: 1,
      minWidth: 8,
      value: "",
      placeholder: "Enter API key (Enter to save)...",
      placeholderColor: theme.textDim,
      textColor: theme.text,
      focusedTextColor: theme.text,
      backgroundColor: theme.surface,
      focusedBackgroundColor: theme.surface,
      cursorColor: theme.accent,
      selectionBg: theme.selectionBg,
      selectionFg: theme.text,
    });

    input.on(InputRenderableEvents.ENTER, (rawValue: string) => {
      void this.handleSaveVercelKey(rawValue);
    });

    this.vercelKeyInput = input;

    const saveBtn = new TextRenderable(this.ctx, {
      id: "vercel-api-key-save",
      flexShrink: 0,
      selectable: false,
      wrapMode: "none",
      content: t`${bold(fg(theme.success)("[Save]"))}`,
      onMouseDown: (event) => {
        event.stopPropagation();
        void this.handleSaveVercelKey(this.vercelKeyInput?.value ?? "");
      },
    });

    inputRow.add(input);
    inputRow.add(saveBtn);

    if (this.editingVercelKey && this.state.vercelConfigured) {
      const cancelBtn = new TextRenderable(this.ctx, {
        flexShrink: 0,
        selectable: false,
        wrapMode: "none",
        content: t`${fg(theme.textMuted)("[Cancel]")}`,
        onMouseDown: (event) => {
          event.stopPropagation();
          this.editingVercelKey = false;
          this.renderVercelKeySection();
          this.setFocusZone("left-tree");
        },
      });
      inputRow.add(cancelBtn);
    }

    this.vercelKeyBox = keyBox;
    keyBox.add(inputRow);
    this.vercelKeySection.add(keyBox);

    if (this.focusZone === "vercel-key") {
      input.focus();
    }
  }

  private renderSearchResults(): void {
    if (this.destroyed || this.searchResultsScroll.isDestroyed) return;

    const matches = searchMediaCatalog(
      this.catalog.mediaCatalog,
      this.searchQuery,
      40,
    );
    const addedSet = new Set(
      this.state.config.mediaModels.map((item) => item.id.toLowerCase()),
    );

    const rows: SearchRowItem[] = matches.map((item) => ({
      kind: "catalog",
      item,
      added: addedSet.has(item.id.toLowerCase()),
    }));

    const trimmedQuery = this.searchQuery.trim();
    if (
      trimmedQuery &&
      !rows.some(
        (r) =>
          r.kind === "catalog" &&
          r.item.id.toLowerCase() === trimmedQuery.toLowerCase(),
      ) &&
      !addedSet.has(trimmedQuery.toLowerCase())
    ) {
      rows.push({
        kind: "custom",
        id: trimmedQuery,
        category: inferMediaCategoryFromId(trimmedQuery),
      });
    }

    this.searchRows = rows;
    if (this.searchCursor >= rows.length) {
      this.searchCursor = Math.max(0, rows.length - 1);
    }

    const matchCountLabel = trimmedQuery
      ? ` Live Search (${matches.length} matches) `
      : ` Live Search (${this.catalog.mediaCatalog.length} models) `;
    this.searchResultsScroll.title = matchCountLabel;

    this.clearScrollChildren(this.searchResultsScroll);

    if (rows.length === 0) {
      this.searchResultsScroll.add(
        new TextRenderable(this.ctx, {
          selectable: false,
          fg: theme.textMuted,
          content: "No matching media models found.",
        }),
      );
      return;
    }

    const isFocused = this.focusZone === "right-search";

    rows.forEach((rowItem, index) => {
      const selected = index === this.searchCursor && isFocused;
      const bg = selected ? theme.selectionBg : theme.surface;

      const handleSearchRowClick = (event: { stopPropagation(): void }) => {
        event.stopPropagation();
        this.searchCursor = index;
        this.focusZone = "right-search";
        this.vercelKeyInput?.blur();
        if (!this.mediaSearchInput.isDestroyed) {
          this.mediaSearchInput.focus();
        }
        this.updatePanelBorders();
        void this.addSearchRow(rowItem);
      };

      const row = new BoxRenderable(this.ctx, {
        width: "100%",
        height: 1,
        flexDirection: "row",
        justifyContent: "space-between",
        backgroundColor: bg,
        onMouseDown: handleSearchRowClick,
      });

      let leftContent;
      let rightContent;
      if (rowItem.kind === "catalog") {
        const badge = shortCategoryBadge(rowItem.item.category);
        const badgeStyled = fg(categoryColor(rowItem.item.category))(
          `[${badge}]`,
        );
        const prefix = selected ? fg(theme.accent)("▸") : " ";
        const idStyled = rowItem.added
          ? fg(theme.textMuted)(rowItem.item.id)
          : fg(theme.text)(rowItem.item.id);
        leftContent = t`${prefix} ${badgeStyled} ${idStyled}`;
        rightContent = rowItem.added
          ? t`${fg(theme.success)("✓ added")}`
          : t`${fg(theme.accent)("+ add")}`;
      } else {
        const prefix = selected ? fg(theme.accent)("▸") : " ";
        const badge = shortCategoryBadge(rowItem.category);
        leftContent = t`${prefix} ${fg(theme.warning)(`[${badge}]`)} ${fg(theme.text)(`Add custom "${rowItem.id}"`)}`;
        rightContent = t`${fg(theme.accent)("+ add")}`;
      }

      row.add(
        new TextRenderable(this.ctx, {
          flexGrow: 1,
          minWidth: 0,
          selectable: false,
          wrapMode: "none",
          truncate: true,
          content: leftContent,
          onMouseDown: handleSearchRowClick,
        }),
      );

      row.add(
        new TextRenderable(this.ctx, {
          flexShrink: 0,
          selectable: false,
          wrapMode: "none",
          content: rightContent,
          onMouseDown: handleSearchRowClick,
        }),
      );

      this.searchResultsScroll.add(row);
    });

    this.ensureRowVisible(this.searchResultsScroll, this.searchCursor);
  }

  private renderAddedModels(): void {
    if (this.destroyed || this.addedModelsScroll.isDestroyed) return;

    const total = this.state.config.mediaModels.length;
    this.addedModelsScroll.title = ` Selected Media Models (${total}) `;

    const rows: AddedRowItem[] = [];
    for (const group of this.state.groupedMediaModels) {
      const expanded = !this.collapsedAddedGroups.has(group.category);
      rows.push({
        kind: "group",
        category: group.category,
        label: group.label,
        count: group.models.length,
        expanded,
      });
      if (expanded) {
        for (const model of group.models) {
          rows.push({ kind: "model", model });
        }
      }
    }

    this.addedRows = rows;
    if (this.addedCursor >= rows.length) {
      this.addedCursor = Math.max(0, rows.length - 1);
    }

    this.clearScrollChildren(this.addedModelsScroll);

    if (rows.length === 0) {
      this.addedModelsScroll.add(
        new TextRenderable(this.ctx, {
          selectable: false,
          fg: theme.textMuted,
          wrapMode: "word",
          content:
            "No media generation models added yet. Search above and press Enter or click a model ID to add it.",
        }),
      );
      return;
    }

    const isFocused = this.focusZone === "right-added";

    rows.forEach((rowItem, index) => {
      const selected = index === this.addedCursor && isFocused;
      const bg = selected ? theme.selectionBg : theme.surface;

      if (rowItem.kind === "group") {
        const arrow = rowItem.expanded ? "▾" : "▸";
        const handleGroupClick = (event: { stopPropagation(): void }) => {
          event.stopPropagation();
          this.addedCursor = index;
          this.focusZone = "right-added";
          this.vercelKeyInput?.blur();
          this.mediaSearchInput.blur();
          if (!this.addedModelsScroll.isDestroyed) {
            this.addedModelsScroll.focus();
          }
          this.updatePanelBorders();
          this.toggleAddedGroup(rowItem.category);
        };
        const row = new BoxRenderable(this.ctx, {
          width: "100%",
          height: 1,
          flexDirection: "row",
          backgroundColor: bg,
          onMouseDown: handleGroupClick,
        });
        row.add(
          new TextRenderable(this.ctx, {
            width: "100%",
            selectable: false,
            wrapMode: "none",
            truncate: true,
            content: t`${fg(categoryColor(rowItem.category))(arrow)} ${bold(fg(categoryColor(rowItem.category))(rowItem.label))} ${dim(fg(theme.textMuted)(`(${rowItem.count})`))}`,
            onMouseDown: handleGroupClick,
          }),
        );
        this.addedModelsScroll.add(row);
        return;
      }

      const handleAddedRowClick = (event: { stopPropagation(): void }) => {
        event.stopPropagation();
        this.addedCursor = index;
        this.focusZone = "right-added";
        this.vercelKeyInput?.blur();
        this.mediaSearchInput.blur();
        if (!this.addedModelsScroll.isDestroyed) {
          this.addedModelsScroll.focus();
        }
        this.updatePanelBorders();
        this.renderAddedModels();
      };

      const row = new BoxRenderable(this.ctx, {
        width: "100%",
        height: 1,
        flexDirection: "row",
        justifyContent: "space-between",
        backgroundColor: bg,
        onMouseDown: handleAddedRowClick,
      });

      row.add(
        new TextRenderable(this.ctx, {
          flexGrow: 1,
          minWidth: 0,
          selectable: false,
          wrapMode: "none",
          truncate: true,
          content: t`  ${fg(theme.textDim)("•")} ${fg(theme.text)(rowItem.model.id)}`,
          onMouseDown: handleAddedRowClick,
        }),
      );

      row.add(
        new TextRenderable(this.ctx, {
          flexShrink: 0,
          selectable: false,
          wrapMode: "none",
          content: t`${fg(theme.error)("[×]")}`,
          onMouseDown: (event) => {
            event.stopPropagation();
            void this.handleRemoveMediaModel(rowItem.model.id);
          },
        }),
      );

      this.addedModelsScroll.add(row);
    });

    this.ensureRowVisible(this.addedModelsScroll, this.addedCursor);
  }

  private ensureRowVisible(
    scrollBox: ScrollBoxRenderable,
    rowIndex: number,
  ): void {
    const visibleHeight = Math.max(1, scrollBox.height - 2);
    if (rowIndex < scrollBox.scrollTop) {
      scrollBox.scrollTop = rowIndex;
    } else if (rowIndex >= scrollBox.scrollTop + visibleHeight) {
      scrollBox.scrollTop = Math.max(0, rowIndex - visibleHeight + 1);
    }
  }

  private updatePanelBorders(): void {
    if (this.destroyed) return;
    const leftActive =
      this.focusZone === "left-tree" || this.focusZone === "vercel-key";
    const rightActive =
      this.focusZone === "right-search" || this.focusZone === "right-added";

    this.leftPanel.borderColor = leftActive
      ? theme.borderFocused
      : theme.border;
    this.rightPanel.borderColor = rightActive
      ? theme.borderFocused
      : theme.border;
    this.searchInputBox.borderColor =
      this.focusZone === "right-search" ? theme.accentSecondary : theme.border;
    this.searchResultsScroll.borderColor =
      this.focusZone === "right-search" ? theme.borderFocused : theme.border;
    this.addedModelsScroll.borderColor =
      this.focusZone === "right-added" ? theme.accentSecondary : theme.border;
    if (this.vercelKeyBox && !this.vercelKeyBox.isDestroyed) {
      this.vercelKeyBox.borderColor =
        this.focusZone === "vercel-key" ? theme.borderFocused : theme.warning;
    }
  }

  private setFocusZone(zone: FocusZone): void {
    if (this.destroyed) return;
    this.focusZone = zone;

    if (
      zone === "vercel-key" &&
      this.vercelKeyInput &&
      !this.vercelKeyInput.isDestroyed
    ) {
      this.mediaSearchInput.blur();
      this.vercelKeyInput.focus();
    } else if (zone === "right-search" && !this.mediaSearchInput.isDestroyed) {
      this.vercelKeyInput?.blur();
      this.mediaSearchInput.focus();
    } else {
      this.vercelKeyInput?.blur();
      this.mediaSearchInput.blur();
      if (zone === "left-tree" && !this.treeScroll.isDestroyed) {
        this.treeScroll.focus();
      } else if (
        zone === "right-added" &&
        !this.addedModelsScroll.isDestroyed
      ) {
        this.addedModelsScroll.focus();
      }
    }

    this.updatePanelBorders();
    this.renderLeftTree();
    this.renderSearchResults();
    this.renderAddedModels();
  }

  private cycleFocusZone(reverse = false): void {
    const zones: FocusZone[] = ["left-tree"];
    if (!this.state.vercelConfigured || this.editingVercelKey) {
      zones.push("vercel-key");
    }
    zones.push("right-search");
    if (this.state.config.mediaModels.length > 0) {
      zones.push("right-added");
    }
    const idx = zones.indexOf(this.focusZone);
    const nextIdx = reverse
      ? (idx - 1 + zones.length) % zones.length
      : (idx + 1) % zones.length;
    this.setFocusZone(zones[nextIdx]!);
  }

  private openVercelKeyEditor(): void {
    this.editingVercelKey = true;
    this.renderVercelKeySection();
    this.setFocusZone("vercel-key");
  }

  private async handleSaveVercelKey(rawValue: string): Promise<void> {
    if (this.savingVercelKey || this.destroyed) return;
    const key = rawValue.trim();
    if (!key) {
      this.setLeftFeedback(
        "Please enter a Vercel AI Gateway API key.",
        theme.warning,
      );
      return;
    }

    this.savingVercelKey = true;
    this.setLeftFeedback(
      "Saving & validating Vercel API key...",
      theme.warning,
    );

    try {
      const { state, validation } = await this.service.configureVercelApiKey(
        key,
        {
          validate: true,
          signal: this.abortController.signal,
        },
      );
      if (this.destroyed) return;
      this.state = state;
      this.editingVercelKey = false;
      this.options.onVercelAuthChanged?.(state);

      if (validation?.ok) {
        this.setLeftFeedback(
          `✓ Key saved to auth.json (${validation.latencyMs}ms)`,
          theme.success,
        );
      } else {
        this.setLeftFeedback(
          `Saved to auth.json (${validation?.detail ?? "unverified"})`,
          theme.warning,
        );
      }

      this.renderVercelKeySection();
      this.setFocusZone("left-tree");
    } catch (err) {
      if (this.destroyed) return;
      this.setLeftFeedback(
        err instanceof Error ? err.message : String(err),
        theme.error,
      );
    } finally {
      this.savingVercelKey = false;
    }
  }

  private async handleClearVercelKey(): Promise<void> {
    if (this.destroyed) return;
    this.state = await this.service.clearVercelApiKey();
    if (this.destroyed) return;
    this.editingVercelKey = false;
    this.options.onVercelAuthChanged?.(this.state);
    this.setLeftFeedback(
      "Vercel API key removed from auth.json.",
      theme.warning,
    );
    this.renderVercelKeySection();
    this.renderLeftTree();
    this.updatePanelBorders();
  }

  /** Single click activates a node; double-clicking a model also closes. */
  private handleTreeNodeClick(node: LeftTreeNode): void {
    const now = performance.now();
    const previous = this.lastTreeClick;
    const isModel =
      node.kind === "ollama-model" ||
      node.kind === "ping-model" ||
      node.kind === "omlx-model" ||
      node.kind === "vercel-model";

    if (
      isModel &&
      previous?.key === node.key &&
      now - previous.at <= DOUBLE_CLICK_MS
    ) {
      // The first click already started the selection; close once it succeeds.
      this.lastTreeClick = null;
      void previous.activation.then((selected) => {
        if (selected && !this.destroyed) this.options.onClose();
      });
      return;
    }

    const activation = this.activateLeftNode(node);
    this.lastTreeClick = { key: node.key, at: now, activation };
  }

  /** Resolves to true only when a harness model was selected. */
  private async activateLeftNode(node: LeftTreeNode): Promise<boolean> {
    switch (node.kind) {
      case "section":
      case "ollama-branch":
      case "ping-branch":
      case "omlx-branch":
      case "vercel-branch":
      case "vercel-group": {
        if (this.expandedLeft.has(node.key)) {
          this.expandedLeft.delete(node.key);
        } else {
          this.expandedLeft.add(node.key);
        }
        this.renderLeftTree();
        return false;
      }
      case "info": {
        if (node.action === "retry-ollama") {
          this.setLeftFeedback("Checking local Ollama...", theme.textMuted);
          await this.loadAsyncData(false);
        } else if (node.action === "retry-ping") {
          this.setLeftFeedback("Checking local Ping...", theme.textMuted);
          await this.loadAsyncData(false);
        } else if (node.action === "retry-omlx") {
          this.setLeftFeedback("Checking local oMLX...", theme.textMuted);
          await this.loadAsyncData(false);
        } else if (node.action === "focus-vercel-key") {
          this.openVercelKeyEditor();
        }
        return false;
      }
      case "ollama-model":
      case "ping-model":
      case "omlx-model": {
        const provider =
          node.kind === "ping-model"
            ? "ping"
            : node.kind === "omlx-model"
              ? "omlx"
              : "ollama";
        try {
          const { state, service } = await this.service.selectHarnessModel({
            provider,
            model: node.model,
          });
          if (this.destroyed) return false;
          this.state = state;
          this.renderActiveHarnessBanner();
          this.renderLeftTree();
          this.setLeftFeedback(
            `✓ Harness model set to ${provider}:${node.model}`,
            theme.success,
          );
          this.options.onHarnessModelChanged?.(service, state);
          return true;
        } catch (err) {
          this.setLeftFeedback(
            err instanceof Error ? err.message : String(err),
            theme.error,
          );
        }
        return false;
      }
      case "vercel-model": {
        if (!this.state.vercelConfigured) {
          this.setLeftFeedback(
            "Enter a Vercel AI Gateway API key first.",
            theme.warning,
          );
          this.openVercelKeyEditor();
          return false;
        }
        try {
          const { state, service } = await this.service.selectHarnessModel({
            provider: "vercel",
            model: node.modelId,
          });
          if (this.destroyed) return false;
          this.state = state;
          this.renderActiveHarnessBanner();
          this.renderLeftTree();
          this.setLeftFeedback(
            `✓ Harness model set to vercel:${node.modelId}`,
            theme.success,
          );
          this.options.onHarnessModelChanged?.(service, state);
          return true;
        } catch (err) {
          this.setLeftFeedback(
            err instanceof Error ? err.message : String(err),
            theme.error,
          );
        }
        return false;
      }
    }
  }

  private async addHighlightedSearchRow(): Promise<void> {
    const row = this.searchRows[this.searchCursor];
    if (!row) return;
    await this.addSearchRow(row);
  }

  private async addSearchRow(row: SearchRowItem): Promise<void> {
    if (this.destroyed) return;
    if (row.kind === "catalog") {
      if (row.added) {
        this.setRightFeedback(
          `${row.item.id} is already added.`,
          theme.textMuted,
        );
        return;
      }
      const { state, added } = await this.service.addMediaModel({
        id: row.item.id,
        provider: row.item.provider,
        category: row.item.category,
        name: row.item.name,
      });
      if (this.destroyed) return;
      this.state = state;
      if (added) {
        this.collapsedAddedGroups.delete(row.item.category);
        this.setRightFeedback(
          `✓ Added ${row.item.id} (${MEDIA_CATEGORY_LABELS[row.item.category]})`,
          theme.success,
        );
        this.options.onMediaModelsChanged?.(state);
      }
      this.renderSearchResults();
      this.renderAddedModels();
      return;
    }

    const { state, added } = await this.service.addMediaModel({
      id: row.id,
      provider: "custom",
      category: row.category,
    });
    if (this.destroyed) return;
    this.state = state;
    if (added) {
      this.collapsedAddedGroups.delete(row.category);
      this.setRightFeedback(`✓ Added custom model ${row.id}`, theme.success);
      this.options.onMediaModelsChanged?.(state);
    }
    this.renderSearchResults();
    this.renderAddedModels();
  }

  private async handleRemoveMediaModel(modelId: string): Promise<void> {
    if (this.destroyed) return;
    this.state = await this.service.removeMediaModel(modelId);
    if (this.destroyed) return;
    this.setRightFeedback(`Removed ${modelId}`, theme.warning);
    this.options.onMediaModelsChanged?.(this.state);
    this.renderSearchResults();
    this.renderAddedModels();
    if (
      this.focusZone === "right-added" &&
      this.state.config.mediaModels.length === 0
    ) {
      this.setFocusZone("right-search");
    }
  }

  private toggleAddedGroup(category: MediaModelCategory): void {
    if (this.collapsedAddedGroups.has(category)) {
      this.collapsedAddedGroups.delete(category);
    } else {
      this.collapsedAddedGroups.add(category);
    }
    this.renderAddedModels();
  }

  focus(): void {
    this.setFocusZone("left-tree");
  }

  handleKey(key: KeyEvent): boolean {
    if (this.destroyed) return false;

    if (key.name === "tab") {
      key.preventDefault();
      this.cycleFocusZone(Boolean(key.shift));
      return true;
    }

    if (key.name === "escape") {
      key.preventDefault();
      if (this.focusZone === "vercel-key" && this.editingVercelKey) {
        this.editingVercelKey = false;
        this.renderVercelKeySection();
        this.setFocusZone("left-tree");
        return true;
      }
      this.options.onClose();
      return true;
    }

    if (this.focusZone === "vercel-key") {
      // Let InputRenderable handle typing, editing, paste, and Enter
      return false;
    }

    if (this.focusZone === "right-search") {
      if (key.name === "down") {
        key.preventDefault();
        if (this.searchRows.length > 0) {
          this.searchCursor = (this.searchCursor + 1) % this.searchRows.length;
          this.renderSearchResults();
        }
        return true;
      }
      if (key.name === "up") {
        key.preventDefault();
        if (this.searchRows.length > 0) {
          this.searchCursor =
            (this.searchCursor - 1 + this.searchRows.length) %
            this.searchRows.length;
          this.renderSearchResults();
        }
        return true;
      }
      // Let mediaSearchInput handle typing, backspace, Enter
      return false;
    }

    if (this.focusZone === "right-added") {
      if (key.name === "down") {
        key.preventDefault();
        if (this.addedRows.length > 0) {
          this.addedCursor = (this.addedCursor + 1) % this.addedRows.length;
          this.renderAddedModels();
        }
        return true;
      }
      if (key.name === "up") {
        key.preventDefault();
        if (this.addedRows.length > 0) {
          this.addedCursor =
            (this.addedCursor - 1 + this.addedRows.length) %
            this.addedRows.length;
          this.renderAddedModels();
        }
        return true;
      }
      if (
        key.name === "return" ||
        key.name === "kpenter" ||
        key.name === "space"
      ) {
        key.preventDefault();
        const row = this.addedRows[this.addedCursor];
        if (row?.kind === "group") {
          this.toggleAddedGroup(row.category);
        } else if (row?.kind === "model") {
          void this.handleRemoveMediaModel(row.model.id);
        }
        return true;
      }
      if (
        key.name === "backspace" ||
        key.name === "delete" ||
        (key.name === "x" && !key.ctrl && !key.meta)
      ) {
        key.preventDefault();
        const row = this.addedRows[this.addedCursor];
        if (row?.kind === "model") {
          void this.handleRemoveMediaModel(row.model.id);
        }
        return true;
      }
      return false;
    }

    // Left tree zone
    if (key.name === "down") {
      key.preventDefault();
      if (this.leftNodes.length > 0) {
        this.leftCursor = (this.leftCursor + 1) % this.leftNodes.length;
        this.renderLeftTree();
      }
      return true;
    }
    if (key.name === "up") {
      key.preventDefault();
      if (this.leftNodes.length > 0) {
        this.leftCursor =
          (this.leftCursor - 1 + this.leftNodes.length) % this.leftNodes.length;
        this.renderLeftTree();
      }
      return true;
    }
    if (key.name === "right") {
      key.preventDefault();
      const node = this.leftNodes[this.leftCursor];
      if (
        node &&
        (node.kind === "section" ||
          node.kind === "ollama-branch" ||
          node.kind === "ping-branch" ||
          node.kind === "omlx-branch" ||
          node.kind === "vercel-branch" ||
          node.kind === "vercel-group") &&
        !this.expandedLeft.has(node.key)
      ) {
        this.expandedLeft.add(node.key);
        this.renderLeftTree();
      }
      return true;
    }
    if (key.name === "left") {
      key.preventDefault();
      const node = this.leftNodes[this.leftCursor];
      if (
        node &&
        (node.kind === "section" ||
          node.kind === "ollama-branch" ||
          node.kind === "ping-branch" ||
          node.kind === "omlx-branch" ||
          node.kind === "vercel-branch" ||
          node.kind === "vercel-group") &&
        this.expandedLeft.has(node.key)
      ) {
        this.expandedLeft.delete(node.key);
        this.renderLeftTree();
      }
      return true;
    }
    if (
      key.name === "return" ||
      key.name === "kpenter" ||
      key.name === "space"
    ) {
      key.preventDefault();
      const node = this.leftNodes[this.leftCursor];
      if (node) {
        void this.activateLeftNode(node);
      }
      return true;
    }
    if (key.name === "k" && !key.ctrl && !key.meta) {
      key.preventDefault();
      this.openVercelKeyEditor();
      return true;
    }
    if (key.name === "r" && !key.ctrl && !key.meta) {
      key.preventDefault();
      this.setLeftFeedback(
        "Refreshing Ollama, Ping, oMLX & Vercel models...",
        theme.textMuted,
      );
      void this.loadAsyncData(true);
      return true;
    }

    return false;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.abortController.abort();
    this.modal.destroy();
  }
}
