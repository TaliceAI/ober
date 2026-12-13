import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoop } from "../loop.ts";
import { createDefaultToolRegistry } from "../tools/index.ts";
import type { AgentEvent, ModelProvider, ModelResponse } from "../types.ts";
import { validatePlanCheckboxOnlyUpdate } from "./plan-guard.ts";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "talice-gaffer-plan-guard-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("validatePlanCheckboxOnlyUpdate", () => {
  const initialPlan = [
    "# PLAN: 5 Cat Facts Reel",
    "",
    "## Tasks",
    "- [ ] Generate 5 vertical cat illustrations with google/gemini-nano-banana-3",
    "- [ ] Synthesize narration audio",
    "- [ ] Render final 10s 9:16 video with FFmpeg",
    "- [ ] Verify final deliverable with probe_media",
    "",
    "---",
    "## Details",
    "Methodology: Static generative images + FFmpeg motion.",
  ].join("\n");

  it("allows initial creation when existing content is empty", () => {
    expect(validatePlanCheckboxOnlyUpdate("", initialPlan)).toEqual({
      allowed: true,
    });
  });

  it("allows toggling checkboxes ([ ] <-> [x], [X], [✓]) with CRLF or trailing space tolerance", () => {
    const updated = initialPlan
      .replace("- [ ] Generate 5", "- [x] Generate 5")
      .replace("- [ ] Synthesize", "- [✓] Synthesize")
      .replace(/\n/g, "\r\n")
      .concat("\r\n");

    expect(validatePlanCheckboxOnlyUpdate(initialPlan, updated)).toEqual({
      allowed: true,
    });
  });

  it("rejects modifying task wording, adding/removing tasks, editing notes, or appending", () => {
    const reworded = initialPlan.replace(
      "Synthesize narration audio",
      "Record narration audio",
    );
    const rewordRes = validatePlanCheckboxOnlyUpdate(initialPlan, reworded);
    expect(rewordRes.allowed).toBe(false);
    expect(rewordRes.reason).toContain("PLAN.md is locked once created");

    const addedTask = `${initialPlan}\n- [ ] Sneaky extra task`;
    expect(validatePlanCheckboxOnlyUpdate(initialPlan, addedTask).allowed).toBe(
      false,
    );

    const editedNotes = initialPlan.replace(
      "Static generative images + FFmpeg motion.",
      "Switched to pure kinetic typography.",
    );
    expect(
      validatePlanCheckboxOnlyUpdate(initialPlan, editedNotes).allowed,
    ).toBe(false);

    const appended = validatePlanCheckboxOnlyUpdate(
      initialPlan,
      "\n- [ ] Appended",
      { append: true },
    );
    expect(appended.allowed).toBe(false);
    expect(appended.reason).toContain("appending text is forbidden");
  });
});

describe("PLAN.md immutability guardrail in AgentLoop", () => {
  it("allows creating PLAN.md and ticking checkboxes, while blocking any text rewrite", async () => {
    const projectDir = await createTempDir();
    const events: AgentEvent[] = [];
    let step = 0;

    const initialPlan = [
      "# PLAN: Cat Reel",
      "",
      "- [ ] Generate images",
      "- [ ] Render video",
      "",
      "---",
      "## Details",
      "Methodology: Static images + FFmpeg.",
    ].join("\n");

    const tickedPlan = initialPlan.replace(
      "- [ ] Generate images",
      "- [x] Generate images",
    );

    const rewrittenPlan = initialPlan.replace(
      "Methodology: Static images + FFmpeg.",
      "Methodology: Completely changed!",
    );

    const provider: ModelProvider = {
      name: "mock-provider",
      async generate(): Promise<ModelResponse> {
        step += 1;
        if (step === 1) {
          return {
            text: "Creating PLAN.md",
            done: false,
            toolCalls: [
              {
                id: "call_create_plan",
                name: "write_file",
                args: { path: "PLAN.md", content: initialPlan },
              },
            ],
          };
        }
        if (step === 2) {
          return {
            text: "Ticking task 1",
            done: false,
            toolCalls: [
              {
                id: "call_tick_plan",
                name: "write_file",
                args: { path: "PLAN.md", content: tickedPlan },
              },
            ],
          };
        }
        if (step === 3) {
          return {
            text: "Trying to rewrite plan",
            done: false,
            toolCalls: [
              {
                id: "call_rewrite_plan",
                name: "write_file",
                args: { path: "PLAN.md", content: rewrittenPlan },
              },
            ],
          };
        }
        return { text: "Kept locked plan intact.", done: true };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createDefaultToolRegistry(),
      logger: false,
    });
    loop.onEvent((event) => events.push(event));

    const result = await loop.runTurn("Build plan and test lock.");
    expect(result.ok).toBe(true);
    expect(result.steps).toBe(4);

    // Step 3 rewrite was blocked by guardrail
    expect(
      events.some(
        (e) =>
          e.type === "guardrail:blocked" &&
          e.stage === "tool" &&
          e.reason.includes("PLAN.md is locked once created"),
      ),
    ).toBe(true);

    // Disk content preserves the ticked plan (step 2), untouched by step 3
    const onDisk = await readFile(join(projectDir, "PLAN.md"), "utf8");
    expect(onDisk).toBe(tickedPlan);
  });
});
