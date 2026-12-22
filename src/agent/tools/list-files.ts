import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AgentTool } from "../tools.ts";

const IGNORED_NAMES = new Set(["node_modules", ".git", ".ober"]);

export interface ListFilesArgs extends Record<string, unknown> {
  path?: string;
  recursive?: boolean;
  maxEntries?: number;
}

interface FileEntry {
  path: string;
  type: "file" | "directory" | "other";
}

export const listFilesTool: AgentTool<ListFilesArgs> = {
  name: "list_files",
  description: "List files and directories inside a given directory path.",
  category: "filesystem",
  sideEffects: "none",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description:
          "Directory path to list. Defaults to the current working directory.",
      },
      recursive: {
        type: "boolean",
        description: "Whether to list files recursively. Defaults to false.",
      },
      maxEntries: {
        type: "number",
        description: "Maximum number of entries to return. Defaults to 100.",
      },
    },
  },
  async execute(args, ctx) {
    const projectDir = resolve(ctx.projectDir ?? process.cwd());
    const targetDir = resolve(projectDir, args.path ?? ".");
    const recursive = Boolean(args.recursive);
    const maxEntries = Math.max(1, Math.min(args.maxEntries ?? 100, 1000));
    const entries: FileEntry[] = [];

    const walk = async (dir: string, prefix = "") => {
      if (entries.length >= maxEntries) return;
      const items = await readdir(dir, { withFileTypes: true });
      for (const item of items) {
        if (entries.length >= maxEntries) break;
        if (IGNORED_NAMES.has(item.name)) continue;
        const relPath = prefix ? join(prefix, item.name) : item.name;
        const type = item.isDirectory()
          ? "directory"
          : item.isFile()
            ? "file"
            : "other";
        entries.push({ path: relPath, type });
        if (recursive && item.isDirectory()) {
          await walk(join(dir, item.name), relPath);
        }
      }
    };

    await walk(targetDir);

    return {
      directory: targetDir,
      count: entries.length,
      truncated: entries.length >= maxEntries,
      entries,
    };
  },
};
