import { describe, expect, it } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { theme } from "../theme.ts";
import { formatContextUsage, formatModelLabel, OberHeader } from "./header.ts";

describe("formatModelLabel", () => {
  it("adds !CTX only when the context window is unknown", () => {
    expect(formatModelLabel({ name: "ping:m" })).toBe("ping:m !CTX");
    expect(formatModelLabel({ name: "ping:m", contextWindow: 16_384 })).toBe(
      "ping:m",
    );
  });
});

describe("context usage", () => {
  it("shows the load, the window size and a warning color when nearly full", () => {
    expect(
      formatContextUsage({ tokens: 32_000, contextWindow: 131_072 }),
    ).toEqual({
      text: "CTX ▰▰▱▱▱▱▱▱ 32k / 131k (24%)",
      color: theme.textMuted,
    });
    expect(
      formatContextUsage({ tokens: 800, contextWindow: 1_000_000 }).text,
    ).toBe("CTX ▰▱▱▱▱▱▱▱ 800 / 1M (0%)");
    expect(formatContextUsage({ tokens: 80, contextWindow: 100 }).color).toBe(
      theme.warning,
    );
    // Possible right after switching to a model with a smaller window.
    expect(
      formatContextUsage({ tokens: 12_000, contextWindow: 8_000 }),
    ).toEqual({
      text: "CTX ▰▰▰▰▰▰▰▰ 12k / 8k (150%)",
      color: theme.error,
    });
    expect(
      formatContextUsage({ tokens: 4_200, contextWindow: null }).text,
    ).toBe("CTX 4.2k / unknown");
  });

  it("is drawn right under the model name", async () => {
    const setup = await createTestRenderer({ width: 80, height: 8 });
    try {
      const header = new OberHeader(setup.renderer, {
        sessionId: "abc",
        modelLabel: "ping:m",
        projectDir: "/tmp/project",
      });
      setup.renderer.root.add(header.element);
      header.setContextUsage({ tokens: 32_000, contextWindow: 131_072 });
      await setup.renderOnce();
      const lines = setup.captureCharFrame().split("\n");
      const modelRow = lines.findIndex((line) => line.includes("ping:m"));
      expect(lines[modelRow + 1]).toContain("CTX ▰▰▱▱▱▱▱▱ 32k / 131k (24%)");
      expect(lines[modelRow + 2]).toContain("Project:");
    } finally {
      await setup.dispose();
    }
  });
});
