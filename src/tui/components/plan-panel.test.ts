import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestRenderer } from "@opentui/core/testing";
import {
  EMPTY_PLAN_MESSAGE,
  PLAN_FILENAME,
  PlanPanel,
  parsePlanMarkdown,
} from "./plan-panel.ts";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "talice-ober-plan-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("parsePlanMarkdown", () => {
  it("parses headings, checked/unchecked checkboxes, bare [] tasks, bullets, and text", () => {
    const sample = [
      "# PLAN: Sample Video",
      "",
      "## Overview",
      "Short intro paragraph.",
      "",
      "### 1. Script",
      "- [x] Write narration",
      "  - Nested detail bullet",
      "- [X] Review timing",
      "- [ ] Generate visuals",
      "[] Bare checkbox format",
      "* [ ] Starred task",
    ].join("\n");

    const parsed = parsePlanMarkdown(sample);

    expect(parsed.totalTasks).toBe(5);
    expect(parsed.completedTasks).toBe(2);
    expect(parsed.lines).toEqual([
      { kind: "heading", level: 1, text: "PLAN: Sample Video" },
      { kind: "heading", level: 2, text: "Overview" },
      { kind: "text", text: "Short intro paragraph." },
      { kind: "heading", level: 3, text: "1. Script" },
      { kind: "task", indent: 0, checked: true, text: "Write narration" },
      { kind: "bullet", indent: 1, text: "Nested detail bullet" },
      { kind: "task", indent: 0, checked: true, text: "Review timing" },
      { kind: "task", indent: 0, checked: false, text: "Generate visuals" },
      { kind: "task", indent: 0, checked: false, text: "Bare checkbox format" },
      { kind: "task", indent: 0, checked: false, text: "Starred task" },
    ]);
  });

  it("parses the workspaces/primes/PLAN.md sample file accurately", async () => {
    const content = await readFile(
      join(process.cwd(), "workspaces/primes/PLAN.md"),
      "utf8",
    );
    const parsed = parsePlanMarkdown(content);

    expect(parsed.totalTasks).toBeGreaterThan(0);
    expect(parsed.completedTasks).toBeGreaterThan(0);
    expect(parsed.lines[0]).toEqual({
      kind: "heading",
      level: 1,
      text: "PLAN: Factoring Integers – Why It's Hard",
    });
  });
});

function extractInnerText(frame: string): string {
  return frame
    .split("\n")
    .map((line) => line.replace(/[╭╮╰╯─│]/g, "").trim())
    .filter(Boolean)
    .join(" ");
}

describe("PlanPanel live TUI component", () => {
  it("displays centered empty message when PLAN.md is missing and live-updates on create, edit, and delete", async () => {
    const projectDir = await createTempDir();
    const setup = await createTestRenderer({ width: 64, height: 22 });
    const panel = new PlanPanel(setup.renderer, {
      projectDir,
      pollIntervalMs: 0,
      debounceMs: 10,
    });

    try {
      setup.renderer.root.add(panel.element);
      await panel.refresh();
      await setup.renderOnce();

      const emptyFrame = setup.captureCharFrame();
      expect(extractInnerText(emptyFrame)).toContain(EMPTY_PLAN_MESSAGE);

      // Verify message is vertically centered (not pinned to top row of inner box)
      const emptyLines = emptyFrame.split("\n");
      const firstMsgRow = emptyLines.findIndex((line) =>
        line.includes("No plan created yet"),
      );
      expect(firstMsgRow).toBeGreaterThan(4);

      // Create PLAN.md with mixed checked/unchecked tasks
      const planPath = join(projectDir, PLAN_FILENAME);
      await writeFile(
        planPath,
        [
          "# PLAN: Demo",
          "",
          "### 1. Script",
          "- [x] Write script",
          "  - Keep it short",
          "- [ ] Render final video",
        ].join("\n"),
        "utf8",
      );

      await panel.refresh();
      await setup.renderOnce();

      const planFrame = setup.captureCharFrame();
      expect(planFrame).toContain("Plan (1/2)");
      expect(planFrame).toContain("PLAN: Demo");
      expect(planFrame).toContain("[✓] Write script");
      expect(planFrame).toContain("• Keep it short");
      expect(planFrame).toContain("[ ] Render final video");

      // Show approval state indicator in PlanPanel title
      panel.setApprovalStatus("pending_approval");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain(
        "Plan (1/2) · Awaiting Approval",
      );

      panel.setApprovalStatus("approved");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("Plan (1/2)");
      expect(setup.captureCharFrame()).not.toContain("Awaiting Approval");

      // Tick the remaining checkbox and verify live update
      await writeFile(
        planPath,
        [
          "# PLAN: Demo",
          "",
          "### 1. Script",
          "- [x] Write script",
          "- [x] Render final video",
        ].join("\n"),
        "utf8",
      );

      await panel.refresh();
      await setup.renderOnce();

      const updatedFrame = setup.captureCharFrame();
      expect(updatedFrame).toContain("Plan (2/2)");
      expect(updatedFrame).toContain("[✓] Render final video");

      // Delete PLAN.md and verify return to empty state
      await unlink(planPath);
      await panel.refresh();
      await setup.renderOnce();

      expect(extractInnerText(setup.captureCharFrame())).toContain(
        EMPTY_PLAN_MESSAGE,
      );
    } finally {
      panel.destroy();
      await setup.dispose();
    }
  });

  it("aligns wrapped task and bullet lines with the start of their label", async () => {
    const projectDir = await createTempDir();
    await writeFile(
      join(projectDir, PLAN_FILENAME),
      [
        "- [ ] Alpha landscapes with brutalist architecture",
        "- [x] Bravo landscapes with brutalist architecture",
        "  - Charlie landscapes with brutalist architecture",
        "- [ ] Delta",
      ].join("\n"),
      "utf8",
    );
    const setup = await createTestRenderer({ width: 36, height: 16 });
    const panel = new PlanPanel(setup.renderer, {
      projectDir,
      pollIntervalMs: 0,
      debounceMs: 10,
    });

    try {
      setup.renderer.root.add(panel.element);
      for (let i = 0; i < 30; i++) {
        await panel.refresh();
        await setup.renderOnce();
        if (setup.captureCharFrame().includes("Delta")) break;
        await Bun.sleep(10);
      }

      const lines = setup.captureCharFrame().split("\n");
      for (const label of ["Alpha", "Bravo", "Charlie"]) {
        const row = lines.findIndex((line) => line.includes(label));
        expect(row).toBeGreaterThan(0);
        const wrapped = lines[row + 1]!.replace(/│/g, " ");
        expect(wrapped.trim()).not.toBe("");
        expect(wrapped.search(/\S/)).toBe(lines[row]!.indexOf(label));
      }
      expect(lines.some((line) => line.includes("[ ] Delta"))).toBe(true);
    } finally {
      panel.destroy();
      await setup.dispose();
    }
  });
});
