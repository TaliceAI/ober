import {
  ASCIIFontRenderable,
  bold,
  BoxRenderable,
  dim,
  fg,
  type RenderContext,
  t,
  TextRenderable,
  underline,
} from "@opentui/core";
import type { ModelProvider } from "../../agent/types.ts";
import { theme } from "../theme.ts";

/** Shown next to the model name when its context window is unknown. */
export const UNKNOWN_CONTEXT_LABEL = "!CTX";

export function formatModelLabel(
  provider: Pick<ModelProvider, "name" | "contextWindow">,
): string {
  return provider.contextWindow === undefined
    ? `${provider.name} ${UNKNOWN_CONTEXT_LABEL}`
    : provider.name;
}

export interface ContextUsage {
  tokens: number;
  /** Null when the context window is unknown. */
  contextWindow: number | null;
}

const USAGE_BAR_CELLS = 8;
/** Compaction starts at about 75% of the input budget. */
const USAGE_WARNING_RATIO = 0.75;
const USAGE_CRITICAL_RATIO = 0.9;

function formatTokens(tokens: number): string {
  if (tokens < 1_000) return String(tokens);
  // 999.5k and up would round to "1000k".
  const [value, unit] =
    tokens < 999_500 ? [tokens / 1_000, "k"] : [tokens / 1_000_000, "M"];
  return `${value < 10 ? Number(value.toFixed(1)) : Math.round(value)}${unit}`;
}

/** For example `CTX ▰▰▱▱▱▱▱▱ 32k / 131k (24%)`. */
export function formatContextUsage({ tokens, contextWindow }: ContextUsage): {
  text: string;
  color: string;
} {
  if (!contextWindow) {
    return {
      text: `CTX ${formatTokens(tokens)} / unknown`,
      color: theme.textMuted,
    };
  }
  const ratio = tokens / contextWindow;
  const filled = Math.min(
    USAGE_BAR_CELLS,
    tokens > 0 ? Math.max(1, Math.round(ratio * USAGE_BAR_CELLS)) : 0,
  );
  const bar = "▰".repeat(filled) + "▱".repeat(USAGE_BAR_CELLS - filled);
  return {
    text: `CTX ${bar} ${formatTokens(tokens)} / ${formatTokens(contextWindow)} (${Math.round(ratio * 100)}%)`,
    color:
      ratio >= USAGE_CRITICAL_RATIO
        ? theme.error
        : ratio >= USAGE_WARNING_RATIO
          ? theme.warning
          : theme.textMuted,
  };
}

export type HeaderMenuAction = "model" | "plugins" | "about" | "help";

export interface OberHeaderOptions {
  sessionId: string;
  modelLabel: string;
  projectDir: string;
  version?: string;
  onMenuSelect?: (action: HeaderMenuAction) => void;
}

interface MenuItemSpec {
  action: HeaderMenuAction;
  label: string;
}

const MENU_ITEMS: MenuItemSpec[] = [
  { action: "model", label: "Model" },
  { action: "plugins", label: "Plugins" },
  { action: "about", label: "About" },
  { action: "help", label: "Help" },
];

export class OberHeader {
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
  private contextUsage: ContextUsage | null = null;
  private activeMenu: HeaderMenuAction | null = null;

  constructor(ctx: RenderContext, options: OberHeaderOptions) {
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
      flexDirection: "row",
      gap: 2,
      flexGrow: 1,
      flexShrink: 1,
      minWidth: 0,
    });

    logoBlock.add(
      new ASCIIFontRenderable(ctx, {
        id: "logo-art",
        text: "OBER",
        font: "tiny",
        color: theme.accent,
        backgroundColor: theme.surface,
        selectable: false,
        flexShrink: 0,
      }),
    );
    logoBlock.add(
      new TextRenderable(ctx, {
        id: "logo-title",
        height: 2,
        flexGrow: 1,
        flexShrink: 1,
        minWidth: 0,
        wrapMode: "none",
        truncate: true,
        selectable: false,
        content: t`${bold(fg(theme.accent)("by Talice AI"))} ${dim(version)}\n${fg(theme.textMuted)("Media Generation Harness")}`,
      }),
    );

    const menuRow = new BoxRenderable(ctx, {
      id: "header-menu-row",
      flexDirection: "row",
      flexShrink: 0,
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

    this.sessionInfoText = new TextRenderable(ctx, {
      id: "session-info",
      height: 3,
      flexShrink: 0,
      textAlign: "right",
      content: "",
    });
    this.renderStatus();

    const projectDirText = new TextRenderable(ctx, {
      id: "project-dir",
      height: 1,
      flexGrow: 1,
      flexShrink: 1,
      minWidth: 0,
      content: t`${bold(fg(theme.accentSecondary)("Project:"))} ${fg(
        theme.textMuted,
      )(options.projectDir)}`,
      wrapMode: "none",
      truncate: true,
    });

    headerTopRow.add(logoBlock);
    headerTopRow.add(this.sessionInfoText);
    this.element.add(headerTopRow);

    const headerBottomRow = new BoxRenderable(ctx, {
      id: "header-bottom-row",
      width: "100%",
      flexDirection: "row",
      gap: 2,
    });
    headerBottomRow.add(projectDirText);
    headerBottomRow.add(menuRow);
    this.element.add(headerBottomRow);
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

  setContextUsage(usage: ContextUsage): void {
    this.contextUsage = usage;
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
    const usage = this.contextUsage
      ? formatContextUsage(this.contextUsage)
      : { text: "", color: theme.textMuted };
    this.sessionInfoText.content = t`${fg(this.statusColor)(
      `● ${this.statusLabel}`,
    )}  ${bold(fg(theme.text)(this.sessionId))}\n${fg(theme.textMuted)(
      this.modelLabel,
    )}\n${fg(usage.color)(usage.text)}`;
  }

  private renderMenuButton(action: HeaderMenuAction): void {
    const entry = this.menuButtons.get(action);
    if (!entry || entry.text.isDestroyed) return;
    const isActive = this.activeMenu === action;
    const isHighlighted = isActive || entry.hovered;

    entry.box.backgroundColor = isHighlighted
      ? theme.selectionBg
      : theme.surface;

    // Each label starts with its hotkey, so underline the first character.
    const hotkey = underline(fg(theme.accent)(entry.spec.label.slice(0, 1)));
    const rest = fg(theme.text)(entry.spec.label.slice(1));

    entry.text.content = isHighlighted
      ? t`${bold(hotkey)}${bold(rest)}`
      : t`${hotkey}${rest}`;
  }
}
