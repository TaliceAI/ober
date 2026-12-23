import { describe, expect, it } from "bun:test";
import { ScrollBoxRenderable } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { createMessage } from "../../agent/context/index.ts";
import { WorkspaceFeedController } from "./workspace-feed.ts";

async function createFeedHarness() {
  const setup = await createTestRenderer({ width: 90, height: 32 });
  const feedBox = new ScrollBoxRenderable(setup.renderer, {
    id: "test-chat-feed",
    width: "100%",
    height: "100%",
    flexDirection: "column",
    padding: 1,
    gap: 1,
  });
  setup.renderer.root.add(feedBox);

  const statuses: string[] = [];
  const controller = new WorkspaceFeedController({
    renderer: setup.renderer,
    feedBox,
    getAssistantLabel: () => "OBER (Qwen3.5-9B-MLX-4bit)",
    getTool: () => undefined,
    setStatus: (label) => statuses.push(label),
    loadingIntervalMs: 0,
  });

  const renderFrame = async () => {
    await setup.renderOnce();
    return setup.captureCharFrame();
  };

  return { setup, feedBox, controller, statuses, renderFrame };
}

describe("WorkspaceFeedController ephemeral activity and empty-call suppression", () => {
  it("shows live ephemeral activity for thinking, tool preparation, and unloaded-tool retries without leaving empty OBER headers", async () => {
    const { setup, controller, statuses, renderFrame } =
      await createFeedHarness();

    try {
      controller.handleAgentEvent({
        type: "message",
        message: createMessage("user", "hello what's the project status?"),
      });

      // Step 1: thinking + whitespace-only "\n\n" delta + unloaded tool call
      controller.handleAgentEvent({ type: "turn:start", step: 1 });
      controller.handleAgentEvent({
        type: "activity",
        step: 1,
        kind: "thinking",
        label: "Thinking",
        detail: "Let me inspect the workspace first.",
      });

      // Even if a raw whitespace-only delta arrives, ephemeral activity stays visible
      controller.handleAgentEvent({
        type: "message:delta",
        delta: "\n\n",
        accumulated: "\n\n",
      });

      let frame = await renderFrame();
      expect(frame).toContain("Thinking");
      expect(frame).toContain("Let me inspect the workspace first.");
      expect(controller.hasActiveLoading).toBe(true);

      // Model starts streaming tool arguments
      controller.handleAgentEvent({
        type: "activity",
        step: 1,
        kind: "preparing_tool",
        label: "Preparing list_files",
      });
      frame = await renderFrame();
      expect(frame).toContain("Preparing list_files");
      expect(frame).not.toContain("Let me inspect the workspace first.");

      // Assistant tool-call carrier message has empty content: keep ephemeral spinner
      controller.handleAgentEvent({
        type: "message",
        message: createMessage("assistant", "", {
          toolCalls: [{ id: "tc_1", name: "list_files", args: {} }],
        }),
      });
      expect(controller.hasActiveLoading).toBe(true);

      // Unloaded workbench tool emits sticky loading_tool activity
      controller.handleAgentEvent({
        type: "activity",
        step: 1,
        kind: "loading_tool",
        label: "Loading tool list_files",
        detail: "Requesting schema via search",
      });

      // Next step starts 1ms later: sticky loading_tool carries over into prefill
      controller.handleAgentEvent({ type: "turn:start", step: 2 });
      frame = await renderFrame();
      expect(frame).toContain("Loading tool list_files");
      expect(frame).toContain("Requesting schema via search");

      // Step 2 calls `search`: ephemeral indicator disappears and tool card renders
      controller.handleAgentEvent({
        type: "message",
        message: createMessage("assistant", "", {
          toolCalls: [
            { id: "tc_2", name: "search", args: { tools: ["list_files"] } },
          ],
        }),
      });
      controller.handleAgentEvent({
        type: "tool:start",
        call: { id: "tc_2", name: "search", args: { tools: ["list_files"] } },
      });
      controller.handleAgentEvent({
        type: "tool:end",
        result: {
          toolCallId: "tc_2",
          name: "search",
          ok: true,
          output: { activeTools: ["list_files"] },
          durationMs: 0,
        },
      });

      frame = await renderFrame();
      expect(controller.hasActiveLoading).toBe(false);
      expect(frame).not.toContain("Loading tool list_files");
      expect(frame).not.toContain("Preparing list_files");
      expect(frame).toContain("Tool · search");
      // ZERO empty `OBER (Qwen3.5-9B-MLX-4bit)` headers remain in the transcript
      expect(frame).not.toContain("OBER (Qwen3.5-9B-MLX-4bit)");

      // Step 3: final answer with leading "\n\n" renders cleanly once
      controller.handleAgentEvent({ type: "turn:start", step: 3 });
      controller.handleAgentEvent({
        type: "message:delta",
        delta: "\n\nAll caught up!",
        accumulated: "\n\nAll caught up!",
      });
      controller.handleAgentEvent({
        type: "message",
        message: createMessage("assistant", "\n\nAll caught up!"),
      });
      controller.handleAgentEvent({
        type: "turn:complete",
        step: 3,
        finalText: "All caught up!",
      });

      frame = await renderFrame();
      expect(controller.hasActiveLoading).toBe(false);
      expect(frame).toContain("All caught up!");
      const headerMatches = frame.match(/OBER \(Qwen3\.5-9B-MLX-4bit\)/g) ?? [];
      expect(headerMatches).toHaveLength(1);
      expect(statuses.at(-1)).toBe("READY");
    } finally {
      controller.destroy();
      setup.renderer.destroy();
    }
  });

  it("shows compact ephemeral tool preparation below streamed prose without duplicating the OBER header", async () => {
    const { setup, controller, renderFrame } = await createFeedHarness();

    try {
      controller.handleAgentEvent({ type: "turn:start", step: 1 });
      controller.handleAgentEvent({
        type: "message:delta",
        delta: "Checking configured models now.",
        accumulated: "Checking configured models now.",
      });
      controller.handleAgentEvent({
        type: "activity",
        step: 1,
        kind: "preparing_tool",
        label: "Preparing get_configured_models",
      });

      let frame = await renderFrame();
      expect(frame).toContain("Checking configured models now.");
      expect(frame).toContain("Preparing get_configured_models");
      // Only one OBER header: the compact ephemeral spinner does not repeat it
      const headersDuringPrep =
        frame.match(/OBER \(Qwen3\.5-9B-MLX-4bit\)/g) ?? [];
      expect(headersDuringPrep).toHaveLength(1);

      // Finalized prose trims trailing newlines; tool:start clears compact spinner
      controller.handleAgentEvent({
        type: "message",
        message: createMessage("assistant", "Checking configured models now.", {
          toolCalls: [{ id: "tc_m", name: "get_configured_models", args: {} }],
        }),
      });
      controller.handleAgentEvent({
        type: "tool:start",
        call: { id: "tc_m", name: "get_configured_models", args: {} },
      });
      controller.handleAgentEvent({
        type: "tool:end",
        result: {
          toolCallId: "tc_m",
          name: "get_configured_models",
          ok: true,
          output: {},
          durationMs: 1,
        },
      });

      frame = await renderFrame();
      expect(frame).not.toContain("Preparing get_configured_models");
      expect(frame).toContain("Checking configured models now.");
      expect(frame).toContain("Tool · get_configured_models");
    } finally {
      controller.destroy();
      setup.renderer.destroy();
    }
  });

  it("removes the writing indicator when streamed text continues", async () => {
    const { setup, controller, statuses } = await createFeedHarness();
    try {
      controller.handleAgentEvent({
        type: "message:delta",
        delta: "First",
        accumulated: "First",
      });
      controller.handleAgentEvent({
        type: "activity",
        step: 1,
        kind: "writing",
        label: "Writing",
      });
      expect(statuses.at(-1)).toBe("WRITING (step 1)");
      expect(controller.hasActiveLoading).toBe(true);

      controller.handleAgentEvent({
        type: "message:delta",
        delta: " second",
        accumulated: "First second",
      });
      expect(controller.hasActiveLoading).toBe(false);
      expect(statuses.at(-1)).toBe("STREAMING");
    } finally {
      controller.destroy();
      setup.renderer.destroy();
    }
  });
});
