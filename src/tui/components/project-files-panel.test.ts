import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoxRenderable } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { PLAN_FILENAME, PlanPanel } from "./plan-panel.ts";
import {
  EMPTY_PROJECT_FILES_MESSAGE,
  OPEN_FOLDER_LABEL,
  ProjectFilesPanel,
  formatFileSize,
  scanProjectFiles,
} from "./project-files-panel.ts";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "talice-ober-files-panel-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("scanProjectFiles & formatFileSize", () => {
  it("formats file sizes concisely", () => {
    expect(formatFileSize(420)).toBe("420 B");
    expect(formatFileSize(2048)).toBe("2.0 KB");
    expect(formatFileSize(2.5 * 1024 * 1024)).toBe("2.5 MB");
  });

  it("recursively lists project files, sorts dirs before files, and ignores .git / node_modules / .DS_Store", async () => {
    const projectDir = await createTempDir();
    await mkdir(join(projectDir, ".git"), { recursive: true });
    await mkdir(join(projectDir, "node_modules/pkg"), { recursive: true });
    await mkdir(join(projectDir, "out"), { recursive: true });
    await mkdir(join(projectDir, "assets"), { recursive: true });

    await writeFile(join(projectDir, ".git/HEAD"), "ref: refs/heads/main");
    await writeFile(join(projectDir, "node_modules/pkg/index.js"), "x");
    await writeFile(join(projectDir, ".DS_Store"), "junk");
    await writeFile(join(projectDir, "PLAN.md"), "# PLAN\n- [ ] Do thing\n");
    await writeFile(join(projectDir, "assets/cat.png"), "png-bytes");
    await writeFile(join(projectDir, "out/reel.mp4"), "mp4-bytes-payload");

    const snapshot = await scanProjectFiles(projectDir);
    expect(snapshot.totalFiles).toBe(3);
    expect(snapshot.truncated).toBe(false);
    expect(
      snapshot.entries.map((e) => `${e.depth}:${e.type}:${e.relPath}`),
    ).toEqual([
      "0:directory:assets",
      "1:file:assets/cat.png",
      "0:directory:out",
      "1:file:out/reel.mp4",
      "0:file:PLAN.md",
    ]);
  });
});

describe("ProjectFilesPanel and 70%/30% sidebar layout", () => {
  it("renders Plan at top (70% height) and dynamically updating Project Files below it", async () => {
    const projectDir = await createTempDir();
    const setup = await createTestRenderer({ width: 52, height: 40 });

    const sidebar = new BoxRenderable(setup.renderer, {
      id: "sidebar",
      width: "100%",
      height: "100%",
      flexDirection: "column",
      gap: 1,
    });

    const planPanel = new PlanPanel(setup.renderer, {
      projectDir,
      height: "70%",
      pollIntervalMs: 0,
      debounceMs: 10,
    });
    const filesPanel = new ProjectFilesPanel(setup.renderer, {
      projectDir,
      pollIntervalMs: 0,
      debounceMs: 10,
    });

    try {
      sidebar.add(planPanel.element);
      sidebar.add(filesPanel.element);
      setup.renderer.root.add(sidebar);

      await Promise.all([planPanel.refresh(), filesPanel.refresh()]);
      await setup.renderOnce();

      // Verify layout order and 70% Plan height
      expect(planPanel.element.y).toBe(0);
      expect(planPanel.element.height).toBe(28); // 70% of 40
      expect(filesPanel.element.y).toBeGreaterThanOrEqual(
        planPanel.element.y + planPanel.element.height,
      );
      expect(
        filesPanel.element.y + filesPanel.element.height,
      ).toBeLessThanOrEqual(40);

      const emptyFrame = setup.captureCharFrame();
      expect(emptyFrame).toContain("Plan");
      expect(emptyFrame).toContain("Project Files");
      expect(emptyFrame).toContain(EMPTY_PROJECT_FILES_MESSAGE);
      expect(emptyFrame).not.toContain("Session History");

      // Create PLAN.md and media assets, refresh, and verify live updates
      await mkdir(join(projectDir, "assets"), { recursive: true });
      await writeFile(
        join(projectDir, PLAN_FILENAME),
        "# PLAN: Demo\n- [ ] Generate clip\n- [x] Verify\n",
      );
      await writeFile(
        join(projectDir, "assets/shot1.png"),
        Buffer.alloc(2048, 1),
      );

      await Promise.all([planPanel.refresh(), filesPanel.refresh()]);
      await setup.renderOnce();

      const populatedFrame = setup.captureCharFrame();
      expect(populatedFrame).toContain("Plan (1/2)");
      expect(populatedFrame).toContain("Project Files (2)");
      expect(populatedFrame).toContain("▾ assets/");
      expect(populatedFrame).toContain("◆ shot1.png");
      expect(populatedFrame).toContain("2.0 KB");
      expect(populatedFrame).toContain("PLAN.md");

      // Delete asset and verify live removal
      await unlink(join(projectDir, "assets/shot1.png"));
      await filesPanel.refresh();
      await setup.renderOnce();

      const afterDeleteFrame = setup.captureCharFrame();
      expect(afterDeleteFrame).toContain("Project Files (1)");
      expect(afterDeleteFrame).not.toContain("shot1.png");
    } finally {
      planPanel.destroy();
      filesPanel.destroy();
      await setup.dispose();
    }
  });
});

describe("ProjectFilesPanel click-to-open", () => {
  it("opens a clicked file or directory with the system handler without leaving it highlighted", async () => {
    const projectDir = await createTempDir();
    await mkdir(join(projectDir, "output"), { recursive: true });
    await writeFile(join(projectDir, "output/clip.mp4"), Buffer.alloc(10, 1));

    const opened: Array<{ path: string; isDirectory: boolean }> = [];
    const setup = await createTestRenderer({ width: 50, height: 12 });
    const panel = new ProjectFilesPanel(setup.renderer, {
      projectDir,
      pollIntervalMs: 0,
      debounceMs: 10,
      openPath: async (path, isDirectory) => {
        opened.push({ path, isDirectory });
        return isDirectory
          ? { action: "opened" }
          : { action: "revealed", detail: "no default viewer" };
      },
    });

    try {
      setup.renderer.root.add(panel.element);
      // The constructor's initial scan may still be in flight.
      for (let i = 0; i < 50; i++) {
        await panel.refresh();
        await setup.renderOnce();
        if (setup.captureCharFrame().includes("clip.mp4")) break;
        await Bun.sleep(10);
      }

      const lines = setup.captureCharFrame().split("\n");
      const fileRow = lines.findIndex((line) => line.includes("clip.mp4"));
      const dirRow = lines.findIndex((line) => line.includes("output/"));
      expect(fileRow).toBeGreaterThan(0);

      const rowBackground = (label: string) =>
        setup
          .captureSpans()
          .lines.flatMap((line) => line.spans)
          .find((span) => span.text.includes(label))!
          .bg.toInts();
      const idleBackground = rowBackground("clip.mp4");

      await setup.mockMouse.moveTo(
        lines[fileRow]!.indexOf("clip.mp4") + 1,
        fileRow,
      );
      await setup.renderOnce();
      expect(rowBackground("clip.mp4")).not.toEqual(idleBackground);

      await setup.mockMouse.click(
        lines[fileRow]!.indexOf("clip.mp4") + 1,
        fileRow,
      );
      await Bun.sleep(0);
      await setup.renderOnce();

      expect(opened).toEqual([
        { path: join(projectDir, "output/clip.mp4"), isDirectory: false },
      ]);
      expect(rowBackground("clip.mp4")).toEqual(idleBackground);
      // No viewer available: the item is revealed in the file explorer.
      expect(setup.captureCharFrame()).toContain("Revealed clip.mp4");

      await setup.mockMouse.moveTo(4, dirRow);
      await setup.renderOnce();
      await setup.mockMouse.click(4, dirRow);
      await Bun.sleep(0);
      await setup.renderOnce();
      expect(opened[1]).toEqual({
        path: join(projectDir, "output"),
        isDirectory: true,
      });
      expect(rowBackground("output/")).toEqual(idleBackground);
      expect(setup.captureCharFrame()).toContain("Opened output/");
    } finally {
      panel.destroy();
      await setup.dispose();
    }
  });

  it("shows an [open] link after the header that opens the project folder", async () => {
    const projectDir = await createTempDir();
    await writeFile(join(projectDir, "a.txt"), "hi");

    const opened: Array<{ path: string; isDirectory: boolean }> = [];
    const setup = await createTestRenderer({ width: 50, height: 10 });
    const panel = new ProjectFilesPanel(setup.renderer, {
      projectDir,
      pollIntervalMs: 0,
      debounceMs: 10,
      openPath: async (path, isDirectory) => {
        opened.push({ path, isDirectory });
        return { action: "opened" };
      },
    });

    try {
      setup.renderer.root.add(panel.element);
      for (let i = 0; i < 50; i++) {
        await panel.refresh();
        await setup.renderOnce();
        if (setup.captureCharFrame().includes("a.txt")) break;
        await Bun.sleep(10);
      }

      const header = setup.captureCharFrame().split("\n")[0]!;
      expect(header).toContain(`Project Files (1) ${OPEN_FOLDER_LABEL}`);

      await setup.mockMouse.click(header.indexOf(OPEN_FOLDER_LABEL) + 1, 0);
      await Bun.sleep(0);
      await setup.renderOnce();

      expect(opened).toEqual([{ path: projectDir, isDirectory: true }]);
      expect(setup.captureCharFrame()).toContain("Opened project folder");
    } finally {
      panel.destroy();
      await setup.dispose();
    }
  });
});
