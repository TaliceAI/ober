import { watch, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BoxRenderable,
  ScrollBoxRenderable,
  TextRenderable,
  bold,
  fg,
  strikethrough,
  t,
  type RenderContext,
  type StyledText,
} from "@opentui/core";
import type { PlanApprovalStatus } from "../../agent/types.ts";
import { enableAreaSelection } from "../utils/selection-clipboard.ts";
import { theme } from "../theme.ts";

export const PLAN_FILENAME = "PLAN.md";
export const EMPTY_PLAN_MESSAGE =
  "No plan created yet, talk to OBER about your idea and let it create for you or create your own PLAN.md file";

export type PlanLine =
  | { kind: "heading"; level: number; text: string }
  | { kind: "task"; indent: number; checked: boolean; text: string }
  | { kind: "bullet"; indent: number; text: string }
  | { kind: "text"; text: string };

export interface ParsedPlan {
  lines: PlanLine[];
  totalTasks: number;
  completedTasks: number;
}

const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const TASK_RE = /^(\s*)(?:(?:[-*+]|\d+[.)])\s+)?\[([ xX✓✔]?)\]\s+(.*)$/;
const BULLET_RE = /^(\s*)[-*+]\s+(.*)$/;

export function parsePlanMarkdown(markdown: string): ParsedPlan {
  const lines: PlanLine[] = [];
  let totalTasks = 0;
  let completedTasks = 0;

  for (const rawLine of markdown.replace(/\r\n/g, "\n").split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const headingMatch = HEADING_RE.exec(trimmed);
    if (headingMatch) {
      lines.push({
        kind: "heading",
        level: headingMatch[1]!.length,
        text: headingMatch[2]!.trim(),
      });
      continue;
    }

    const taskMatch = TASK_RE.exec(rawLine);
    if (taskMatch) {
      const indent = Math.floor(taskMatch[1]!.replace(/\t/g, "  ").length / 2);
      const marker = taskMatch[2] ?? "";
      const checked = marker !== "" && marker !== " ";
      totalTasks += 1;
      if (checked) completedTasks += 1;
      lines.push({
        kind: "task",
        indent,
        checked,
        text: taskMatch[3]!.trim(),
      });
      continue;
    }

    const bulletMatch = BULLET_RE.exec(rawLine);
    if (bulletMatch) {
      const indent = Math.floor(
        bulletMatch[1]!.replace(/\t/g, "  ").length / 2,
      );
      lines.push({
        kind: "bullet",
        indent,
        text: bulletMatch[2]!.trim(),
      });
      continue;
    }

    lines.push({ kind: "text", text: trimmed });
  }

  return { lines, totalTasks, completedTasks };
}

export async function readPlanFile(projectDir: string): Promise<string | null> {
  try {
    const content = await readFile(join(projectDir, PLAN_FILENAME), "utf8");
    return content;
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code?: string }).code === "ENOENT"
    ) {
      return null;
    }
    return null;
  }
}

export interface PlanPanelOptions {
  projectDir: string;
  height?: number | `${number}%` | "auto";
  pollIntervalMs?: number;
  debounceMs?: number;
}

const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_DEBOUNCE_MS = 80;

export class PlanPanel {
  readonly element: BoxRenderable;

  private readonly ctx: RenderContext;
  private readonly projectDir: string;
  private readonly debounceMs: number;
  private readonly pollIntervalMs: number;

  private activeBody: BoxRenderable | ScrollBoxRenderable | null = null;
  private watcher: FSWatcher | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lastContent: string | null | undefined = undefined;
  private approvalStatus: PlanApprovalStatus = "none";
  private destroyed = false;
  private refreshing = false;
  private pendingRefresh = false;

  constructor(ctx: RenderContext, options: PlanPanelOptions) {
    this.ctx = ctx;
    this.projectDir = options.projectDir;
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

    this.element = new BoxRenderable(ctx, {
      id: "plan-panel",
      width: "100%",
      ...(options.height !== undefined
        ? { height: options.height, flexGrow: 0, flexShrink: 0 }
        : { flexGrow: 1 }),
      minHeight: 0,
      flexDirection: "column",
      border: true,
      borderStyle: "rounded",
      borderColor: theme.border,
      backgroundColor: theme.surface,
      title: " Plan ",
      titleColor: theme.accentSecondary,
    });

    this.renderEmptyState();
    this.startWatching();
    void this.refresh();
  }

  setApprovalStatus(status: PlanApprovalStatus): void {
    if (this.destroyed || this.element.isDestroyed) return;
    if (this.approvalStatus === status) return;
    this.approvalStatus = status;
    if (this.lastContent && this.lastContent.trim()) {
      this.applyTitle(parsePlanMarkdown(this.lastContent));
    }
  }

  private applyTitle(parsed: ParsedPlan): void {
    const statusSuffix =
      this.approvalStatus === "pending_approval"
        ? " · Awaiting Approval"
        : this.approvalStatus === "revision_pending"
          ? " · Revision"
          : "";

    if (parsed.totalTasks > 0) {
      this.element.title = ` Plan (${parsed.completedTasks}/${parsed.totalTasks})${statusSuffix} `;
      this.element.titleColor =
        this.approvalStatus === "pending_approval" ||
        this.approvalStatus === "revision_pending"
          ? theme.warning
          : parsed.completedTasks === parsed.totalTasks
            ? theme.success
            : theme.accentSecondary;
    } else {
      this.element.title = ` Plan · ${PLAN_FILENAME}${statusSuffix} `;
      this.element.titleColor =
        this.approvalStatus === "pending_approval" ||
        this.approvalStatus === "revision_pending"
          ? theme.warning
          : theme.accentSecondary;
    }
  }

  async refresh(): Promise<void> {
    if (this.destroyed || this.element.isDestroyed) return;
    if (this.refreshing) {
      this.pendingRefresh = true;
      return;
    }

    this.refreshing = true;
    try {
      const content = await readPlanFile(this.projectDir);
      if (this.destroyed || this.element.isDestroyed) return;
      if (content === this.lastContent) return;

      this.lastContent = content;
      if (content === null || !content.trim()) {
        this.renderEmptyState();
      } else {
        this.renderPlan(content);
      }
    } finally {
      this.refreshing = false;
      if (this.pendingRefresh && !this.destroyed) {
        this.pendingRefresh = false;
        void this.refresh();
      }
    }
  }

  private clearActiveBody(): void {
    if (!this.activeBody) return;
    const prev = this.activeBody;
    this.activeBody = null;
    if (!this.element.isDestroyed) {
      this.element.remove(prev);
    }
    if (!prev.isDestroyed) {
      prev.destroyRecursively();
    }
  }

  private renderEmptyState(): void {
    this.clearActiveBody();
    this.element.title = " Plan ";
    this.element.titleColor = theme.accentSecondary;

    const emptyBox = new BoxRenderable(this.ctx, {
      id: "plan-empty-state",
      width: "100%",
      flexGrow: 1,
      flexDirection: "column",
      justifyContent: "center",
      alignItems: "center",
      paddingLeft: 2,
      paddingRight: 2,
      paddingTop: 1,
      paddingBottom: 1,
    });

    emptyBox.add(
      new TextRenderable(this.ctx, {
        content: EMPTY_PLAN_MESSAGE,
        fg: theme.textMuted,
        textAlign: "center",
        wrapMode: "word",
      }),
    );
    enableAreaSelection(this.ctx, emptyBox);

    this.activeBody = emptyBox;
    this.element.add(emptyBox);
  }

  private renderPlan(markdown: string): void {
    const parsed = parsePlanMarkdown(markdown);
    if (parsed.lines.length === 0) {
      this.renderEmptyState();
      return;
    }

    this.clearActiveBody();
    this.applyTitle(parsed);

    const scrollBox = new ScrollBoxRenderable(this.ctx, {
      id: "plan-scroll-content",
      width: "100%",
      flexGrow: 1,
      flexDirection: "column",
      padding: 1,
      border: false,
      backgroundColor: theme.surface,
    });
    scrollBox.focusable = false;
    enableAreaSelection(this.ctx, scrollBox);

    parsed.lines.forEach((line, index) => {
      const isFirst = index === 0;
      if (line.kind === "heading") {
        const headingColor =
          line.level === 1
            ? theme.accent
            : line.level === 2
              ? theme.accentSecondary
              : theme.warning;
        scrollBox.add(
          new TextRenderable(this.ctx, {
            marginTop: isFirst ? 0 : 1,
            content: t`${bold(fg(headingColor)(line.text))}`,
            wrapMode: "word",
          }),
        );
        return;
      }

      if (line.kind === "task") {
        const pad = "  ".repeat(line.indent);
        scrollBox.add(
          line.checked
            ? this.createListRow(
                t`${pad}${bold(fg(theme.success)("[✓]"))} `,
                t`${strikethrough(fg(theme.textMuted)(line.text))}`,
              )
            : this.createListRow(
                t`${pad}${fg(theme.textDim)("[ ]")} `,
                t`${fg(theme.text)(line.text)}`,
              ),
        );
        return;
      }

      if (line.kind === "bullet") {
        const pad = "  ".repeat(line.indent);
        scrollBox.add(
          this.createListRow(
            t`${pad}${fg(theme.textDim)("•")} `,
            t`${fg(theme.textMuted)(line.text)}`,
          ),
        );
        return;
      }

      scrollBox.add(
        new TextRenderable(this.ctx, {
          content: line.text,
          fg: theme.textMuted,
          wrapMode: "word",
        }),
      );
    });

    this.activeBody = scrollBox;
    this.element.add(scrollBox);
  }

  /**
   * Lays out a list item as two columns so wrapped label lines align with the
   * label's start. The marker keeps its trailing space because selections join
   * same-row segments without a separator.
   */
  private createListRow(marker: StyledText, label: StyledText): BoxRenderable {
    const row = new BoxRenderable(this.ctx, {
      width: "100%",
      flexDirection: "row",
      flexShrink: 0,
    });
    row.add(
      new TextRenderable(this.ctx, {
        content: marker,
        wrapMode: "none",
        flexShrink: 0,
      }),
    );
    row.add(
      new TextRenderable(this.ctx, {
        content: label,
        wrapMode: "word",
        flexGrow: 1,
        flexShrink: 1,
        flexBasis: 0,
        minWidth: 0,
      }),
    );
    return row;
  }

  private scheduleRefresh(): void {
    if (this.destroyed) return;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.refresh();
    }, this.debounceMs);
  }

  private startWatching(): void {
    try {
      this.watcher = watch(this.projectDir, (_eventType, filename) => {
        if (!filename || filename === PLAN_FILENAME) {
          this.scheduleRefresh();
        }
      });
      this.watcher.on("error", () => {
        // Fallback polling remains active if fs.watch emits an error.
      });
    } catch {
      // Fallback polling remains active if directory watching isn't supported.
    }

    if (this.pollIntervalMs > 0) {
      this.pollTimer = setInterval(() => {
        void this.refresh();
      }, this.pollIntervalMs);
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }

    this.activeBody = null;
    if (!this.element.isDestroyed) {
      this.element.destroyRecursively();
    }
  }
}
