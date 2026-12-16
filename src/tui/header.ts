import {
  BoxRenderable,
  TextRenderable,
  bold,
  dim,
  fg,
  t,
  type RenderContext,
} from "@opentui/core";
import { theme } from "./theme.ts";

export type HeaderMenuAction = "model" | "plugins" | "about" | "help";

export interface GafferHeaderOptions {
  sessionId: string;
  modelLabel: string;
  projectDir: string;
  version?: string;
  onMenuSelect?: (action: HeaderMenuAction) => void;
}

interface MenuItemSpec {
  action: HeaderMenuAction;
  label: string;
  shortcut: string;
}

const MENU_ITEMS: MenuItemSpec[] = [
  { action: "model", label: "Model", shortcut: "m" },
  { action: "plugins", label: "Plugins", shortcut: "p" },
  { action: "about", label: "About", shortcut: "a" },
  { action: "help", label: "Help", shortcut: "h" },
];

export class GafferHeader {
  readonly element: BoxRenderable;

  private readonly sessionId: string;
  private readonly sessionInfoText: TextRenderable;
  private readonly menuButtons = new Map<
    HeaderMenuAction,
    {
      box: BoxRenderable;
      text: TextRenderable;
      spec: MenuItemSpec;
      hovered: boolean;
    }
  >();
  private modelLabel: string;
  private statusLabel = "CONNECTING";
  private statusColor: string = theme.warning;
  private activeMenu: HeaderMenuAction | null = null;

  constructor(ctx: RenderContext, options: GafferHeaderOptions) {
    this.sessionId = options.sessionId;
    this.modelLabel = options.modelLabel;
    const version = options.version ?? "v0.1";

    this.element = new BoxRenderable(ctx, {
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

    const headerTopRow = new BoxRenderable(ctx, {
      id: "header-top-row",
      width: "100%",
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "flex-start",
      gap: 2,
    });

    const logoBlock = new BoxRenderable(ctx, {
      id: "logo-block",
      flexDirection: "column",
      flexGrow: 1,
      flexShrink: 1,
      minWidth: 0,
    });

    logoBlock.add(
      new TextRenderable(ctx, {
        id: "logo-title",
        width: "100%",
        wrapMode: "none",
        truncate: true,
        selectable: false,
        content: t`${bold(fg(theme.accent)("◆ TALICE GAFFER"))} ${dim(version)} ${fg(theme.textDim)("·")} ${fg(theme.textMuted)("Autonomous Media Generation Harness")}`,
      }),
    );

    const menuRow = new BoxRenderable(ctx, {
      id: "header-menu-row",
      flexDirection: "row",
      alignItems: "center",
      gap: 2,
    });

    for (const spec of MENU_ITEMS) {
      const itemBox = new BoxRenderable(ctx, {
        id: `header-menu-${spec.action}`,
        paddingLeft: 0,
        paddingRight: 0,
        backgroundColor: theme.surface,
        onMouseDown: (event) => {
          event.stopPropagation();
          options.onMenuSelect?.(spec.action);
        },
        onMouseOver: () => {
          const entry = this.menuButtons.get(spec.action);
          if (!entry) return;
          entry.hovered = true;
          this.renderMenuButton(spec.action);
        },
        onMouseOut: () => {
          const entry = this.menuButtons.get(spec.action);
          if (!entry) return;
          entry.hovered = false;
          this.renderMenuButton(spec.action);
        },
      });

      const itemText = new TextRenderable(ctx, {
        id: `header-menu-text-${spec.action}`,
        selectable: false,
        wrapMode: "none",
        content: "",
        onMouseDown: (event) => {
          event.stopPropagation();
          options.onMenuSelect?.(spec.action);
        },
      });

      itemBox.add(itemText);
      menuRow.add(itemBox);
      this.menuButtons.set(spec.action, {
        box: itemBox,
        text: itemText,
        spec,
        hovered: false,
      });
      this.renderMenuButton(spec.action);
    }

    logoBlock.add(menuRow);

    this.sessionInfoText = new TextRenderable(ctx, {
      id: "session-info",
      height: 2,
      flexShrink: 0,
      textAlign: "right",
      selectable: false,
      content: "",
    });
    this.renderStatus();

    const projectDirText = new TextRenderable(ctx, {
      id: "project-dir",
      width: "100%",
      content: t`${bold(fg(theme.accentSecondary)("Project:"))} ${fg(theme.textMuted)(options.projectDir)}`,
      wrapMode: "none",
      truncate: true,
    });

    headerTopRow.add(logoBlock);
    headerTopRow.add(this.sessionInfoText);
    this.element.add(headerTopRow);
    this.element.add(projectDirText);
  }

  setStatus(label: string, color: string, subtitle?: string): void {
    this.statusLabel = label;
    this.statusColor = color;
    if (subtitle !== undefined) {
      this.modelLabel = subtitle;
    }
    this.renderStatus();
  }

  setModelLabel(modelLabel: string): void {
    this.modelLabel = modelLabel;
    this.renderStatus();
  }

  setActiveMenu(action: HeaderMenuAction | null): void {
    const prev = this.activeMenu;
    this.activeMenu = action;
    if (prev) this.renderMenuButton(prev);
    if (action) this.renderMenuButton(action);
  }

  private renderStatus(): void {
    if (this.sessionInfoText.isDestroyed) return;
    this.sessionInfoText.content = t`${fg(this.statusColor)(`● ${this.statusLabel}`)}  ${bold(fg(theme.text)(this.sessionId))}\n${fg(theme.textMuted)(this.modelLabel)}`;
  }

  private renderMenuButton(action: HeaderMenuAction): void {
    const entry = this.menuButtons.get(action);
    if (!entry || entry.text.isDestroyed) return;
    const isActive = this.activeMenu === action;
    const isHighlighted = isActive || entry.hovered;

    entry.box.backgroundColor = isHighlighted
      ? theme.selectionBg
      : theme.surface;

    const labelText = isHighlighted
      ? bold(fg(theme.text)(entry.spec.label))
      : fg(theme.text)(entry.spec.label);
    const keyText = isHighlighted
      ? bold(fg(theme.accent)(`(${entry.spec.shortcut})`))
      : fg(theme.accent)(`(${entry.spec.shortcut})`);

    entry.text.content = t`${labelText} ${keyText}`;
  }
}
