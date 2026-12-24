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
import type { PluginManager } from "../../plugins/manager.ts";
import type { PluginState } from "../../plugins/types.ts";
import type { ActiveModalController } from "./info-modals.ts";
import { ModalDialog } from "./modal.ts";
import { theme } from "../theme.ts";

type FocusZone = "plugins" | "tools";

export interface PluginsModalOptions {
  manager: PluginManager;
  onClose: () => void;
  onPluginsChanged?: (states: PluginState[]) => void;
}

function clearBoxChildren(
  container: BoxRenderable | ScrollBoxRenderable,
): void {
  for (const child of [...container.getChildren()]) {
    container.remove(child);
    if (!child.isDestroyed) {
      child.destroyRecursively();
    }
  }
}

function sideEffectBadge(sideEffects?: string): {
  label: string;
  color: string;
} {
  if (sideEffects === "none") {
    return { label: "read-only", color: theme.accentSecondary };
  }
  if (sideEffects === "interactive") {
    return { label: "interactive", color: theme.warning };
  }
  return { label: "mutating", color: theme.accent };
}

export class PluginsModal implements ActiveModalController {
  readonly element: BoxRenderable;

  private readonly ctx: RenderContext;
  private readonly manager: PluginManager;
  private readonly options: PluginsModalOptions;
  private readonly modal: ModalDialog;

  private readonly leftPanel: BoxRenderable;
  private readonly activeSummaryText: TextRenderable;
  private readonly pluginsScroll: ScrollBoxRenderable;
  private readonly leftFeedbackText: TextRenderable;

  private readonly rightPanel: BoxRenderable;
  private readonly detailsBox: BoxRenderable;
  private readonly toolsScroll: ScrollBoxRenderable;
  private readonly rightFeedbackText: TextRenderable;

  private states: PluginState[];
  private focusZone: FocusZone = "plugins";
  private pluginCursor = 0;
  private toolCursor = 0;
  private healthChecking = true;
  private readonly installingIds = new Set<string>();
  private destroyed = false;
  private abortController = new AbortController();
  private unsubscribeManager?: () => void;

  constructor(ctx: RenderContext, options: PluginsModalOptions) {
    this.ctx = ctx;
    this.manager = options.manager;
    this.options = options;
    this.states = this.manager.getStates();

    this.modal = new ModalDialog(ctx, {
      id: "plugins-modal",
      title: "Plugins",
      subtitle: "Local Execution Plugins & Tool Selection",
      width: "88%",
      height: "80%",
      minWidth: 70,
      minHeight: 20,
      bottomHint:
        "Tab: switch panel · ↑/↓: navigate · Space/Enter: toggle · i: install · r: health · Esc: close",
      onClose: options.onClose,
    });
    this.element = this.modal.backdrop;

    const splitRow = new BoxRenderable(ctx, {
      id: "plugins-modal-split",
      width: "100%",
      flexGrow: 1,
      minHeight: 0,
      flexDirection: "row",
      gap: 1,
    });

    // =========================================================================
    // LEFT PANEL: PLUGIN DEFINITIONS & ENABLE/DISABLE LIFECYCLE
    // =========================================================================
    this.leftPanel = new BoxRenderable(ctx, {
      id: "plugins-left-panel",
      flexGrow: 1,
      flexBasis: 0,
      minWidth: 0,
      height: "100%",
      flexDirection: "column",
      border: true,
      borderStyle: "rounded",
      borderColor: theme.borderFocused,
      backgroundColor: theme.surface,
      title: " Plugins ",
      titleColor: theme.accent,
      paddingLeft: 1,
      paddingRight: 1,
      paddingTop: 0,
      paddingBottom: 0,
      gap: 0,
      onMouseDown: () => {
        this.setFocusZone("plugins");
      },
    });

    this.activeSummaryText = new TextRenderable(ctx, {
      id: "plugins-active-summary",
      width: "100%",
      height: 1,
      marginBottom: 1,
      flexShrink: 0,
      selectable: false,
      wrapMode: "none",
      truncate: true,
      content: "",
    });

    this.pluginsScroll = new ScrollBoxRenderable(ctx, {
      id: "plugins-list-scroll",
      width: "100%",
      flexGrow: 1,
      minHeight: 0,
      flexDirection: "column",
      border: false,
      backgroundColor: theme.surface,
    });

    this.leftFeedbackText = new TextRenderable(ctx, {
      id: "plugins-left-feedback",
      width: "100%",
      height: 1,
      flexShrink: 0,
      selectable: false,
      wrapMode: "none",
      truncate: true,
      content: " ",
    });

    this.leftPanel.add(this.activeSummaryText);
    this.leftPanel.add(this.pluginsScroll);
    this.leftPanel.add(this.leftFeedbackText);

    // =========================================================================
    // RIGHT PANEL: PLUGIN DETAILS & TOOL SELECTION
    // =========================================================================
    this.rightPanel = new BoxRenderable(ctx, {
      id: "plugins-right-panel",
      flexGrow: 1,
      flexBasis: 0,
      minWidth: 0,
      height: "100%",
      flexDirection: "column",
      border: true,
      borderStyle: "rounded",
      borderColor: theme.border,
      backgroundColor: theme.surface,
      title: " Plugin Details & Tools ",
      titleColor: theme.accentSecondary,
      paddingLeft: 1,
      paddingRight: 1,
      paddingTop: 0,
      paddingBottom: 0,
      gap: 1,
      onMouseDown: () => {
        this.setFocusZone("tools");
      },
    });

    this.detailsBox = new BoxRenderable(ctx, {
      id: "plugins-detail-box",
      width: "100%",
      flexShrink: 0,
      flexDirection: "column",
      paddingLeft: 1,
      paddingRight: 1,
      border: true,
      borderStyle: "rounded",
      borderColor: theme.border,
      backgroundColor: theme.surfaceElevated,
      title: " Description ",
      titleColor: theme.textMuted,
    });

    this.toolsScroll = new ScrollBoxRenderable(ctx, {
      id: "plugins-tools-scroll",
      width: "100%",
      flexGrow: 1,
      minHeight: 4,
      flexDirection: "column",
      border: true,
      borderStyle: "rounded",
      borderColor: theme.border,
      backgroundColor: theme.surface,
      title: " Tool Selection ",
      titleColor: theme.accentSecondary,
      paddingLeft: 1,
      paddingRight: 1,
      onMouseDown: (event) => {
        event.stopPropagation();
        this.setFocusZone("tools");
      },
    });

    this.rightFeedbackText = new TextRenderable(ctx, {
      id: "plugins-right-feedback",
      width: "100%",
      height: 1,
      flexShrink: 0,
      selectable: false,
      wrapMode: "none",
      truncate: true,
      content: " ",
    });

    this.rightPanel.add(this.detailsBox);
    this.rightPanel.add(this.toolsScroll);
    this.rightPanel.add(this.rightFeedbackText);

    splitRow.add(this.leftPanel);
    splitRow.add(this.rightPanel);
    this.modal.body.add(splitRow);

    this.unsubscribeManager = this.manager.onChange((nextStates) => {
      if (this.destroyed) return;
      this.states = nextStates;
      this.renderAll();
      this.options.onPluginsChanged?.(nextStates);
    });

    this.renderAll();
    void this.refreshHealth();
  }

  focus(): void {
    if (this.destroyed) return;
    if (this.focusZone === "tools" && !this.toolsScroll.isDestroyed) {
      this.toolsScroll.focus();
    } else if (!this.pluginsScroll.isDestroyed) {
      this.pluginsScroll.focus();
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.abortController.abort();
    this.unsubscribeManager?.();
    this.unsubscribeManager = undefined;
    this.modal.destroy();
  }

  handleKey(key: KeyEvent): boolean {
    if (this.destroyed) return false;

    if (
      key.name === "escape" ||
      (key.name === "q" && !key.ctrl && !key.meta && !key.option)
    ) {
      key.preventDefault();
      this.options.onClose();
      return true;
    }

    if (key.name === "tab") {
      key.preventDefault();
      this.setFocusZone(this.focusZone === "plugins" ? "tools" : "plugins");
      return true;
    }

    if (key.name === "r" && !key.ctrl && !key.meta && !key.option) {
      key.preventDefault();
      void this.refreshHealth();
      return true;
    }

    if (key.name === "i" && !key.ctrl && !key.meta && !key.option) {
      key.preventDefault();
      const selected = this.getSelectedPlugin();
      if (selected && this.needsInstall(selected)) {
        void this.installPlugin(selected.plugin.id);
      }
      return true;
    }

    if (this.focusZone === "plugins") {
      if (key.name === "up") {
        key.preventDefault();
        if (this.states.length > 0) {
          this.pluginCursor = Math.max(0, this.pluginCursor - 1);
          this.toolCursor = 0;
          this.renderAll();
        }
        return true;
      }
      if (key.name === "down") {
        key.preventDefault();
        if (this.states.length > 0) {
          this.pluginCursor = Math.min(
            this.states.length - 1,
            this.pluginCursor + 1,
          );
          this.toolCursor = 0;
          this.renderAll();
        }
        return true;
      }
      if (
        key.name === "space" ||
        key.name === "return" ||
        key.name === "kpenter"
      ) {
        key.preventDefault();
        const selected = this.getSelectedPlugin();
        if (selected) {
          if (this.needsInstall(selected)) {
            void this.installPlugin(selected.plugin.id);
          } else {
            void this.togglePlugin(selected.plugin.id);
          }
        }
        return true;
      }
      return false;
    }

    // focusZone === "tools"
    const selectedPlugin = this.getSelectedPlugin();
    const tools = selectedPlugin?.tools ?? [];

    if (key.name === "up") {
      key.preventDefault();
      if (tools.length > 0) {
        this.toolCursor = Math.max(0, this.toolCursor - 1);
        this.renderToolsList();
      }
      return true;
    }
    if (key.name === "down") {
      key.preventDefault();
      if (tools.length > 0) {
        this.toolCursor = Math.min(tools.length - 1, this.toolCursor + 1);
        this.renderToolsList();
      }
      return true;
    }
    if (
      key.name === "space" ||
      key.name === "return" ||
      key.name === "kpenter"
    ) {
      key.preventDefault();
      const tool = tools[this.toolCursor];
      if (selectedPlugin && tool) {
        void this.toggleTool(selectedPlugin.plugin.id, tool.definition.name);
      }
      return true;
    }

    return false;
  }

  private getSelectedPlugin(): PluginState | undefined {
    if (this.states.length === 0) return undefined;
    if (this.pluginCursor >= this.states.length) {
      this.pluginCursor = Math.max(0, this.states.length - 1);
    }
    return this.states[this.pluginCursor];
  }

  private setFocusZone(zone: FocusZone): void {
    if (this.focusZone === zone) {
      this.focus();
      return;
    }
    this.focusZone = zone;
    this.updatePanelBorders();
    this.renderPluginsList();
    this.renderToolsList();
    this.focus();
  }

  private updatePanelBorders(): void {
    if (this.destroyed) return;
    const pluginsFocused = this.focusZone === "plugins";
    this.leftPanel.borderColor = pluginsFocused
      ? theme.borderFocused
      : theme.border;
    this.rightPanel.borderColor = pluginsFocused
      ? theme.border
      : theme.borderFocused;
    this.toolsScroll.borderColor = pluginsFocused
      ? theme.border
      : theme.accentSecondary;
  }

  private setLeftFeedback(
    message: string,
    color: string = theme.textMuted,
  ): void {
    if (this.destroyed || this.leftFeedbackText.isDestroyed) return;
    this.leftFeedbackText.content = message ? t`${fg(color)(message)}` : " ";
  }

  private setRightFeedback(
    message: string,
    color: string = theme.textMuted,
  ): void {
    if (this.destroyed || this.rightFeedbackText.isDestroyed) return;
    this.rightFeedbackText.content = message ? t`${fg(color)(message)}` : " ";
  }

  private needsInstall(state: PluginState): boolean {
    return (
      Boolean(state.plugin.backend.install) &&
      state.installStatus?.installed === false
    );
  }

  private async installPlugin(pluginId: string): Promise<void> {
    if (this.installingIds.has(pluginId)) return;
    this.installingIds.add(pluginId);
    this.setLeftFeedback(`Installing ${pluginId}...`, theme.warning);
    this.renderAll();

    try {
      const updated = await this.manager.installPlugin(pluginId, {
        signal: this.abortController.signal,
        onProgress: (message) => {
          if (this.destroyed) return;
          const firstLine = message.split(/\r?\n/, 1)[0]?.trim() ?? "";
          if (firstLine) {
            this.setLeftFeedback(firstLine, theme.warning);
          }
        },
      });
      if (this.destroyed) return;
      this.setLeftFeedback(
        `Installed ${updated.plugin.name}. Press Space/Enter to enable.`,
        theme.success,
      );
    } catch (err) {
      if (this.destroyed) return;
      this.setLeftFeedback(
        err instanceof Error ? err.message : String(err),
        theme.error,
      );
    } finally {
      this.installingIds.delete(pluginId);
      if (!this.destroyed) {
        this.states = this.manager.getStates();
        this.renderAll();
      }
    }
  }

  private async refreshHealth(): Promise<void> {
    this.healthChecking = true;
    this.renderAll();

    try {
      await this.manager.checkAllHealth(this.abortController.signal);
    } catch {
      // Individual plugin health failures are surfaced inside PluginHealthStatus.
    }

    if (this.destroyed) return;
    this.healthChecking = false;
    this.states = this.manager.getStates();
    this.renderAll();
  }

  private activatePlugin(state: PluginState): void {
    if (this.needsInstall(state)) {
      void this.installPlugin(state.plugin.id);
    } else {
      void this.togglePlugin(state.plugin.id);
    }
  }

  private async togglePlugin(pluginId: string): Promise<void> {
    try {
      const updated = await this.manager.togglePlugin(pluginId);
      if (this.destroyed) return;
      const activeTools = updated.tools.filter((tool) => tool.enabled).length;
      if (updated.enabled) {
        this.setLeftFeedback(
          `Enabled ${updated.plugin.name} (${activeTools} tool${activeTools === 1 ? "" : "s"} exposed to LLM)`,
          theme.success,
        );
      } else {
        this.setLeftFeedback(
          `Disabled ${updated.plugin.name} (tools removed from LLM context)`,
          theme.warning,
        );
      }
    } catch (err) {
      if (this.destroyed) return;
      this.setLeftFeedback(
        err instanceof Error ? err.message : String(err),
        theme.error,
      );
    }
  }

  private async toggleTool(pluginId: string, toolName: string): Promise<void> {
    try {
      const updated = await this.manager.toggleTool(pluginId, toolName);
      if (this.destroyed) return;
      const toolState = updated.tools.find(
        (item) => item.definition.name === toolName,
      );
      if (toolState?.enabled) {
        this.setRightFeedback(
          `Enabled tool "${toolName}" in ${updated.plugin.name}`,
          theme.success,
        );
      } else {
        this.setRightFeedback(
          `Disabled tool "${toolName}" in ${updated.plugin.name}`,
          theme.warning,
        );
      }
    } catch (err) {
      if (this.destroyed) return;
      this.setRightFeedback(
        err instanceof Error ? err.message : String(err),
        theme.error,
      );
    }
  }

  private renderAll(): void {
    if (this.destroyed) return;
    this.renderSummaryBanner();
    this.renderPluginsList();
    this.renderPluginDetails();
    this.renderToolsList();
    this.updatePanelBorders();
  }

  private renderSummaryBanner(): void {
    if (this.destroyed || this.activeSummaryText.isDestroyed) return;
    const enabledPlugins = this.states.filter((s) => s.enabled);
    const activeToolCount = enabledPlugins.reduce(
      (sum, state) => sum + state.tools.filter((tool) => tool.enabled).length,
      0,
    );

    this.leftPanel.title = ` Plugins (${enabledPlugins.length}/${this.states.length} enabled) `;
    this.activeSummaryText.content = t`${fg(theme.textMuted)("Active:")} ${bold(fg(enabledPlugins.length > 0 ? theme.success : theme.textMuted)(`${enabledPlugins.length} plugin${enabledPlugins.length === 1 ? "" : "s"}`))} ${fg(theme.textDim)("·")} ${fg(theme.text)(`${activeToolCount} tool${activeToolCount === 1 ? "" : "s"} in LLM context`)}`;
  }

  private renderPluginsList(): void {
    if (this.destroyed || this.pluginsScroll.isDestroyed) return;
    clearBoxChildren(this.pluginsScroll);

    if (this.states.length === 0) {
      this.pluginsScroll.add(
        new TextRenderable(this.ctx, {
          content: t`${fg(theme.textMuted)("No plugins registered.")}`,
        }),
      );
      return;
    }

    if (this.pluginCursor >= this.states.length) {
      this.pluginCursor = Math.max(0, this.states.length - 1);
    }

    const listFocused = this.focusZone === "plugins";

    this.states.forEach((state, index) => {
      const isSelected = index === this.pluginCursor;
      const rowBg =
        isSelected && listFocused
          ? theme.selectionBg
          : isSelected
            ? theme.surfaceElevated
            : theme.surface;

      const selectedTools = state.tools.filter((tool) => tool.enabled).length;
      const totalTools = state.tools.length;

      let healthLabel = "checking...";
      let healthColor: string = theme.warning;
      if (!this.healthChecking) {
        if (state.health) {
          healthLabel = state.health.available
            ? state.health.version
              ? `ready (${state.health.version})`
              : "ready"
            : "unavailable";
          healthColor = state.health.available ? theme.success : theme.error;
        } else {
          healthLabel = "unknown";
          healthColor = theme.textMuted;
        }
      }

      const row = new BoxRenderable(this.ctx, {
        id: `plugin-row-${state.plugin.id}`,
        width: "100%",
        flexDirection: "column",
        paddingLeft: 1,
        paddingRight: 1,
        marginBottom: 1,
        backgroundColor: rowBg,
        onMouseDown: (event) => {
          event.stopPropagation();
          const alreadySelected = this.pluginCursor === index;
          this.pluginCursor = index;
          this.toolCursor = 0;
          this.focusZone = "plugins";
          if (alreadySelected) {
            this.activatePlugin(state);
          } else {
            this.renderAll();
          }
          this.focus();
        },
      });

      const headerLine = new BoxRenderable(this.ctx, {
        width: "100%",
        height: 1,
        flexDirection: "row",
        justifyContent: "space-between",
        backgroundColor: rowBg,
      });

      const toggleBox = new BoxRenderable(this.ctx, {
        id: `plugin-toggle-${state.plugin.id}`,
        flexShrink: 0,
        backgroundColor: rowBg,
        onMouseDown: (event) => {
          event.stopPropagation();
          this.pluginCursor = index;
          this.toolCursor = 0;
          this.focusZone = "plugins";
          this.activatePlugin(state);
          this.focus();
        },
      });

      const checkbox = state.enabled
        ? bold(fg(theme.success)("[✓]"))
        : fg(theme.textDim)("[ ]");
      const nameText = state.enabled
        ? bold(fg(theme.text)(state.plugin.name))
        : fg(theme.textMuted)(state.plugin.name);
      const versionText = dim(fg(theme.textMuted)(`v${state.plugin.version}`));

      toggleBox.add(
        new TextRenderable(this.ctx, {
          selectable: false,
          wrapMode: "none",
          content: t`${checkbox} ${nameText} ${versionText}`,
          onMouseDown: (event) => {
            event.stopPropagation();
            this.pluginCursor = index;
            this.toolCursor = 0;
            this.focusZone = "plugins";
            this.activatePlugin(state);
            this.focus();
          },
        }),
      );

      const statusBadge = new TextRenderable(this.ctx, {
        selectable: false,
        wrapMode: "none",
        flexShrink: 0,
        content: this.installingIds.has(state.plugin.id)
          ? t`${fg(theme.warning)("[installing...]")}`
          : this.needsInstall(state)
            ? t`${fg(theme.warning)("[not installed]")}`
            : state.enabled
              ? t`${bold(fg(theme.success)("[enabled]"))}`
              : t`${fg(theme.textDim)("[disabled]")}`,
      });

      headerLine.add(toggleBox);
      headerLine.add(statusBadge);

      const metaLine = new TextRenderable(this.ctx, {
        selectable: false,
        wrapMode: "none",
        truncate: true,
        content: t`    ${fg(theme.textMuted)(`${selectedTools}/${totalTools} tools`)} ${fg(theme.textDim)("·")} ${fg(healthColor)(`● ${healthLabel}`)}`,
      });

      row.add(headerLine);
      row.add(metaLine);
      this.pluginsScroll.add(row);
    });
  }

  private renderPluginDetails(): void {
    if (this.destroyed || this.detailsBox.isDestroyed) return;
    clearBoxChildren(this.detailsBox);

    const selected = this.getSelectedPlugin();
    if (!selected) {
      this.detailsBox.add(
        new TextRenderable(this.ctx, {
          content: t`${fg(theme.textMuted)("Select a plugin to view its description and tools.")}`,
          wrapMode: "word",
        }),
      );
      return;
    }

    const { plugin, enabled, health } = selected;
    const capBadges = [
      "local-mcp",
      ...(plugin.capabilities?.streaming ? ["streamable"] : []),
      ...(plugin.capabilities?.installable ? ["installable"] : []),
    ].join(" · ");

    this.detailsBox.title = ` ${plugin.name} (${plugin.id}) `;

    const stateLabel = this.installingIds.has(plugin.id)
      ? fg(theme.warning)("installing...")
      : this.needsInstall(selected)
        ? fg(theme.warning)("not installed")
        : enabled
          ? bold(fg(theme.success)("enabled"))
          : fg(theme.warning)("disabled");

    this.detailsBox.add(
      new TextRenderable(this.ctx, {
        selectable: false,
        wrapMode: "word",
        content: t`${bold(fg(theme.text)(plugin.name))} ${dim(fg(theme.textMuted)(`v${plugin.version}`))} ${fg(theme.textDim)("·")} ${fg(theme.accentSecondary)(capBadges)} ${fg(theme.textDim)("·")} ${stateLabel}`,
      }),
    );

    if (selected.installStatus?.installDir) {
      const installText = selected.installStatus.installed
        ? t`${fg(theme.success)(`● Installed: ${selected.installStatus.installDir}`)}`
        : t`${fg(theme.warning)(`○ Not installed (${selected.installStatus.installDir}) · Press i to install`)}`;
      this.detailsBox.add(
        new TextRenderable(this.ctx, {
          selectable: false,
          wrapMode: "word",
          content: installText,
        }),
      );
    }

    const healthText = this.healthChecking
      ? t`${fg(theme.warning)("● Checking backend availability...")}`
      : health
        ? t`${fg(health.available ? theme.success : theme.error)(`● ${health.detail}`)}`
        : t`${fg(theme.textMuted)("● Health status unavailable")}`;

    this.detailsBox.add(
      new TextRenderable(this.ctx, {
        selectable: false,
        wrapMode: "word",
        content: healthText,
      }),
    );

    this.detailsBox.add(
      new TextRenderable(this.ctx, {
        selectable: false,
        wrapMode: "word",
        content: plugin.description,
        fg: theme.text,
      }),
    );
  }

  private renderToolsList(): void {
    if (this.destroyed || this.toolsScroll.isDestroyed) return;
    clearBoxChildren(this.toolsScroll);

    const selected = this.getSelectedPlugin();
    if (!selected) {
      this.toolsScroll.title = " Tool Selection ";
      return;
    }

    const enabledCount = selected.tools.filter((tool) => tool.enabled).length;
    const totalCount = selected.tools.length;

    this.toolsScroll.title = selected.enabled
      ? ` Tool Selection (${enabledCount}/${totalCount} active) `
      : ` Tool Selection (plugin disabled · ${totalCount} tools) `;

    if (selected.tools.length === 0) {
      this.toolsScroll.add(
        new TextRenderable(this.ctx, {
          content: t`${fg(theme.textMuted)("This plugin does not expose any tools.")}`,
        }),
      );
      return;
    }

    if (this.toolCursor >= selected.tools.length) {
      this.toolCursor = Math.max(0, selected.tools.length - 1);
    }

    if (!selected.enabled) {
      this.setRightFeedback(
        this.needsInstall(selected)
          ? `Press i on the left to install ${selected.plugin.name} before enabling.`
          : `Enable ${selected.plugin.name} on the left to expose its tools to the LLM.`,
        theme.textMuted,
      );
    }

    const toolsFocused = this.focusZone === "tools";

    selected.tools.forEach((toolState, index) => {
      const isSelected = index === this.toolCursor && toolsFocused;
      const rowBg = isSelected ? theme.selectionBg : theme.surface;
      const isActive = selected.enabled && toolState.enabled;
      const badge = sideEffectBadge(
        toolState.definition.annotations?.sideEffects,
      );

      const row = new BoxRenderable(this.ctx, {
        id: `plugin-tool-row-${toolState.definition.name}`,
        width: "100%",
        flexDirection: "column",
        paddingLeft: 1,
        paddingRight: 1,
        marginBottom: 0,
        backgroundColor: rowBg,
        onMouseDown: (event) => {
          event.stopPropagation();
          this.toolCursor = index;
          this.focusZone = "tools";
          this.updatePanelBorders();
          void this.toggleTool(selected.plugin.id, toolState.definition.name);
          this.focus();
        },
      });

      const checkText = toolState.enabled
        ? bold(fg(selected.enabled ? theme.success : theme.textMuted)("[✓]"))
        : fg(theme.textDim)("[ ]");
      const toolNameText = isActive
        ? bold(fg(theme.text)(toolState.definition.name))
        : fg(theme.textMuted)(toolState.definition.name);
      const badgeText = fg(selected.enabled ? badge.color : theme.textDim)(
        `[${badge.label}]`,
      );

      row.add(
        new TextRenderable(this.ctx, {
          selectable: false,
          wrapMode: "none",
          truncate: true,
          content: t`${checkText} ${toolNameText} ${badgeText}`,
          onMouseDown: (event) => {
            event.stopPropagation();
            this.toolCursor = index;
            this.focusZone = "tools";
            this.updatePanelBorders();
            void this.toggleTool(selected.plugin.id, toolState.definition.name);
            this.focus();
          },
        }),
      );

      row.add(
        new TextRenderable(this.ctx, {
          selectable: false,
          width: "100%",
          wrapMode: "none",
          truncate: true,
          content: `    ${toolState.definition.description}`,
          fg: isActive ? theme.textMuted : theme.textDim,
        }),
      );

      this.toolsScroll.add(row);
    });
  }
}
