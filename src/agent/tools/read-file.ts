import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { AgentTool } from "../tools.ts";

export interface ReadFileArgs extends Record<string, unknown> {
  path: string;
  maxBytes?: number;
}

export const readFileTool: AgentTool<ReadFileArgs> = {
  name: "read_file",
  description: "Read UTF-8 text content from a file on disk.",
  category: "filesystem",
  sideEffects: "none",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Path to the file to read.",
      },
      maxBytes: {
        type: "number",
        description: "Maximum number of bytes to read. Defaults to 65536.",
      },
    },
    required: ["path"],
  },
  async execute(args, ctx) {
    if (!args.path || typeof args.path !== "string") {
      throw new Error("Missing required argument: path");
    }

    const projectDir = resolve(ctx.projectDir ?? process.cwd());
    const filePath = resolve(projectDir, args.path);
    const maxBytes = Math.max(1, Math.min(args.maxBytes ?? 65_536, 1_048_576));
    const buffer = await readFile(filePath);
    const truncated = buffer.byteLength > maxBytes;
    const content = buffer.subarray(0, maxBytes).toString("utf8");

    return {
      path: filePath,
      bytes: buffer.byteLength,
      truncated,
      content,
    };
  },
};
