import { watch, type FSWatcher } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import {
  BoxRenderable,
  ScrollBoxRenderable,
  TextRenderable,
  bold,
  dim,
  fg,
  t,
  type RenderContext,
} from "@opentui/core";
import { PLAN_FILENAME } from "./plan-panel.ts";
import { theme } from "./theme.ts";

export const EMPTY_PROJECT_FILES_MESSAGE = "No project files yet";

const IGNORED_NAMES = new Set([".git", "node_modules", ".DS_Store"]);

const MEDIA_EXTENSIONS = new Set([
  ".mp4",
  ".mov",
  ".webm",
  ".mkv",
  ".avi",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".wav",
  ".mp3",
  ".aac",
  ".m4a",
  ".ogg",
  ".flac",
]);

const DEFAULT_MAX_DEPTH = 4;
const DEFAULT_MAX_ENTRIES = 150;
const DEFAULT_POLL_INTERVAL_MS = 1500;
const DEFAULT_DEBOUNCE_MS = 100;

export interface ProjectFileEntry {
  relPath: string;
  name: string;
  type: "directory" | "file";
  depth: number;
  sizeBytes?: number;
}

export interface ProjectFilesSnapshot {
  entries: ProjectFileEntry[];
  totalFiles: number;
  truncated: boolean;
}

export function formatFileSize(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export async function scanProjectFiles(
  projectDir: string,
  options?: { maxDepth?: number; maxEntries?: number },
): Promise<ProjectFilesSnapshot> {
  const maxDepth = Math.max(0, options?.maxDepth ?? DEFAULT_MAX_DEPTH);
  const maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const entries: ProjectFileEntry[] = [];
  let totalFiles = 0;
  let truncated = false;

  const walk = async (dir: string, prefix: string, depth: number) => {
    let dirItems;
    try {
      dirItems = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    const visible = dirItems
      .filter((item) => !IGNORED_NAMES.has(item.name))
      .sort((a, b) => {
        const aDir = a.isDirectory() ? 0 : 1;
        const bDir = b.isDirectory() ? 0 : 1;
        if (aDir !== bDir) return aDir - bDir;
        return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
      });

    for (const item of visible) {
      const isDir = item.isDirectory();
      const isFile = item.isFile();
      if (!isDir && !isFile) continue;

      if (isFile) {
        totalFiles += 1;
      }

      if (entries.length >= maxEntries) {
        truncated = true;
        if (isDir && depth < maxDepth) {
          await walk(
            join(dir, item.name),
            prefix ? `${prefix}/${item.name}` : item.name,
            depth + 1,
          );
        }
        continue;
      }

      const relPath = prefix ? `${prefix}/${item.name}` : item.name;
      if (isDir) {
        entries.push({
          relPath,
          name: item.name,
          type: "directory",
          depth,
        });
        if (depth < maxDepth) {
          await walk(join(dir, item.name), relPath, depth + 1);
        }
      } else {
        let sizeBytes: number | undefined;
        try {
          const info = await stat(join(dir, item.name));
          sizeBytes = info.size;
        } catch {
          sizeBytes = undefined;
        }
        entries.push({
          relPath,
          name: item.name,
          type: "file",
          depth,
          sizeBytes,
        });
      }
    }
  };

  await walk(projectDir, "", 0);
  return { entries, totalFiles, truncated };
}

function fingerprintSnapshot(snapshot: ProjectFilesSnapshot): string {
  return JSON.stringify({
    totalFiles: snapshot.totalFiles,
    truncated: snapshot.truncated,
    entries: snapshot.entries.map((entry) => [
      entry.relPath,
      entry.type,
      entry.sizeBytes ?? -1,
    ]),
  });
}

export interface ProjectFilesPanelOptions {
  projectDir: string;
  height?: number | `${number}%` | "auto";
  maxDepth?: number;
  maxEntries?: number;
  pollIntervalMs?: number;
  debounceMs?: number;
}

export class ProjectFilesPanel {
  readonly element: BoxRenderable;

  private readonly ctx: RenderContext;
  private readonly projectDir: string;
  private readonly maxDepth: number;
  private readonly maxEntries: number;
  private readonly debounceMs: number;
  private readonly pollIntervalMs: number;

  private activeBody: BoxRenderable | ScrollBoxRenderable | null = null;
  private watcher: FSWatcher | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lastFingerprint: string | null = null;
  private destroyed = false;
  private refreshing = false;
  private pendingRefresh = false;

  constructor(ctx: RenderContext, options: ProjectFilesPanelOptions) {
    this.ctx = ctx;
    this.projectDir = options.projectDir;
    this.maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

    this.element = new BoxRenderable(ctx, {
      id: "project-files-panel",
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
      title: " Project Files ",
      titleColor: theme.accent,
    });

    this.renderEmptyState();
    this.startWatching();
    void this.refresh();
  }

  async refresh(): Promise<void> {
    if (this.destroyed || this.element.isDestroyed) return;
    if (this.refreshing) {
      this.pendingRefresh = true;
      return;
    }

    this.refreshing = true;
    try {
      const snapshot = await scanProjectFiles(this.projectDir, {
        maxDepth: this.maxDepth,
        maxEntries: this.maxEntries,
      });
      if (this.destroyed || this.element.isDestroyed) return;

      const fingerprint = fingerprintSnapshot(snapshot);
      if (fingerprint === this.lastFingerprint) return;

      this.lastFingerprint = fingerprint;
      if (snapshot.entries.length === 0) {
        this.renderEmptyState();
      } else {
        this.renderEntries(snapshot);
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
    this.element.title = " Project Files ";
    this.element.titleColor = theme.accent;

    const emptyBox = new BoxRenderable(this.ctx, {
      id: "project-files-empty-state",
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
        content: EMPTY_PROJECT_FILES_MESSAGE,
        fg: theme.textMuted,
        textAlign: "center",
        wrapMode: "word",
      }),
    );

    this.activeBody = emptyBox;
    this.element.add(emptyBox);
  }

  private renderEntries(snapshot: ProjectFilesSnapshot): void {
    this.clearActiveBody();
    this.element.title = ` Project Files (${snapshot.totalFiles}) `;
    this.element.titleColor = theme.accent;

    const scrollBox = new ScrollBoxRenderable(this.ctx, {
      id: "project-files-scroll",
      width: "100%",
      flexGrow: 1,
      minHeight: 0,
      flexDirection: "column",
      paddingLeft: 1,
      paddingRight: 1,
      paddingTop: 0,
      paddingBottom: 0,
      border: false,
      backgroundColor: theme.surface,
    });

    for (const entry of snapshot.entries) {
      const indent = "  ".repeat(entry.depth);
      if (entry.type === "directory") {
        scrollBox.add(
          new TextRenderable(this.ctx, {
            content: t`${indent}${bold(fg(theme.accent)(`▾ ${entry.name}/`))}`,
            wrapMode: "none",
          }),
        );
        continue;
      }

      const ext = extname(entry.name).toLowerCase();
      const isMedia = MEDIA_EXTENSIONS.has(ext);
      const isPlan = entry.relPath === PLAN_FILENAME;
      const sizeStr = formatFileSize(entry.sizeBytes);
      const sizeSuffix = sizeStr ? dim(fg(theme.textDim)(`  ${sizeStr}`)) : "";

      const content = isMedia
        ? t`${indent}${fg(theme.success)("◆")} ${fg(theme.success)(entry.name)}${sizeSuffix}`
        : isPlan
          ? t`${indent}${fg(theme.accentSecondary)("•")} ${fg(theme.accentSecondary)(entry.name)}${sizeSuffix}`
          : t`${indent}${fg(theme.textDim)("•")} ${fg(theme.text)(entry.name)}${sizeSuffix}`;

      scrollBox.add(
        new TextRenderable(this.ctx, {
          content,
          wrapMode: "none",
        }),
      );
    }

    if (snapshot.truncated) {
      scrollBox.add(
        new TextRenderable(this.ctx, {
          content: t`${dim(fg(theme.textMuted)(`… showing first ${snapshot.entries.length} entries (${snapshot.totalFiles} files total)`))}`,
          wrapMode: "word",
        }),
      );
    }

    this.activeBody = scrollBox;
    this.element.add(scrollBox);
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
      this.watcher = watch(this.projectDir, { recursive: true }, () => {
        this.scheduleRefresh();
      });
      this.watcher.on("error", () => {
        // Fallback polling remains active.
      });
    } catch {
      try {
        this.watcher = watch(this.projectDir, () => {
          this.scheduleRefresh();
        });
        this.watcher.on("error", () => {
          // Fallback polling remains active.
        });
      } catch {
        // Fallback polling remains active.
      }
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
