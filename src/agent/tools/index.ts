import { type AgentTool, ToolRegistry } from "../tools.ts";
import { askQuestionTool } from "./ask-question.ts";
import { ffmpegCompressImageTool } from "./ffmpeg-compress-image.ts";
import { ffmpegRenderTool } from "./ffmpeg-render.ts";
import { generateMediaTool } from "./generate-media.ts";
import { getConfiguredModelsTool } from "./get-configured-models.ts";
import { listFilesTool } from "./list-files.ts";
import { requestPlanApprovalTool, updatePlanTasksTool } from "./plan-tools.ts";
import { probeMediaTool } from "./probe-media.ts";
import { readFileTool } from "./read-file.ts";
import { runCommandTool } from "./run-command.ts";
import { writeFileTool } from "./write-file.ts";

export { listFilesTool } from "./list-files.ts";
export { readFileTool } from "./read-file.ts";
export { writeFileTool } from "./write-file.ts";
export { runCommandTool } from "./run-command.ts";
export { probeMediaTool } from "./probe-media.ts";
export { ffmpegRenderTool } from "./ffmpeg-render.ts";
export { ffmpegCompressImageTool } from "./ffmpeg-compress-image.ts";
export { askQuestionTool } from "./ask-question.ts";
export { getConfiguredModelsTool } from "./get-configured-models.ts";
export { generateMediaTool } from "./generate-media.ts";
export { requestPlanApprovalTool, updatePlanTasksTool } from "./plan-tools.ts";

export const defaultTools: AgentTool[] = [
  listFilesTool as unknown as AgentTool,
  readFileTool as unknown as AgentTool,
  writeFileTool as unknown as AgentTool,
  runCommandTool as unknown as AgentTool,
  probeMediaTool as unknown as AgentTool,
  ffmpegRenderTool as unknown as AgentTool,
  ffmpegCompressImageTool as unknown as AgentTool,
  askQuestionTool as unknown as AgentTool,
  getConfiguredModelsTool as unknown as AgentTool,
  generateMediaTool as unknown as AgentTool,
  requestPlanApprovalTool as unknown as AgentTool,
  updatePlanTasksTool as unknown as AgentTool,
];

export function registerDefaultTools(registry: ToolRegistry): ToolRegistry {
  for (const tool of defaultTools) {
    if (!registry.has(tool.name)) {
      registry.register(tool);
    }
  }
  return registry;
}

export function createDefaultToolRegistry(): ToolRegistry {
  return registerDefaultTools(new ToolRegistry());
}
