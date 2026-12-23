import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoop } from "../loop.ts";
import {
  createCoreToolRegistry,
  requestPlanApprovalTool,
} from "../tools/index.ts";
import type { AgentEvent, ModelProvider, ModelResponse } from "../types.ts";
import {
  applyPlanTaskUpdates,
  dropNewTicks,
  formatPlanProgress,
  isBareContinuationPrompt,
  PlanWorkflowController,
  validatePlanCheckboxOnlyUpdate,
} from "./index.ts";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "talice-ober-plan-"));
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
      tools: createCoreToolRegistry(),
      workbench: { initialTools: ["write_file"] },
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

describe("applyPlanTaskUpdates and continuation detection", () => {
  it("surgically toggles checkboxes by 1-based taskIndex or substring match without altering prose or punctuation", () => {
    const plan = [
      "# PLAN: Crab Dad Joke — 4-shot short",
      "",
      "- [ ] Generate 3 consistent keyframes (OTS → CU)",
      "2. [ ] Animate shot 1 — riddle",
      "- [ ] Render final.mp4",
      "",
      "---",
      "Details: preserve exact Unicode — arrows → and quotes “smart”.",
    ].join("\n");

    const res = applyPlanTaskUpdates(plan, [
      { taskIndex: 1, completed: true },
      { match: "animate shot 1", completed: true },
    ]);

    expect(res.completedTasks).toBe(2);
    expect(res.totalTasks).toBe(3);
    expect(res.remainingTasks).toEqual([
      { index: 3, text: "Render final.mp4" },
    ]);
    expect(res.content).toContain(
      "- [x] Generate 3 consistent keyframes (OTS → CU)",
    );
    expect(res.content).toContain("2. [x] Animate shot 1 — riddle");
    expect(res.content).toContain("- [ ] Render final.mp4");
    expect(validatePlanCheckboxOnlyUpdate(plan, res.content).allowed).toBe(
      true,
    );
  });

  it("distinguishes bare continuation prompts from substantive edit requests", () => {
    expect(isBareContinuationPrompt("continue")).toBe(true);
    expect(isBareContinuationPrompt("  Please continue. ")).toBe(true);
    expect(isBareContinuationPrompt("resume")).toBe(true);
    expect(
      isBareContinuationPrompt(
        "continue, I've seen the clips and the shot with the woman is bad, make it silent",
      ),
    ).toBe(false);
    expect(isBareContinuationPrompt("change shot 2 background")).toBe(false);
  });
});

describe("Interactive plan approval gate & user-requested plan revisions", () => {
  it("requires user approval before execution, allows revisions before approval, ticks checkboxes via update_plan_tasks, and unlocks PLAN.md on user edit turns", async () => {
    const projectDir = await createTempDir();
    const events: AgentEvent[] = [];
    const approvalAnswers = [
      // First approval request: user asks for a change before approving
      { answer: "Make shot 2 completely silent with reverse kitchen angle" },
      // Second approval request: user approves revised initial plan
      { answer: "approve", selectedIndex: 0 },
      // Third approval request (after Turn 3 user edit request): user approves updated plan
      { answer: "approve", selectedIndex: 0 },
    ];
    let approvalIdx = 0;

    const draftPlanV1 = [
      "# PLAN: Crab Joke",
      "",
      "- [ ] Generate keyframes",
      "- [ ] Render clips and final.mp4",
      "",
      "---",
      "Shot 2: woman says Huh?",
    ].join("\n");

    const draftPlanV2 = [
      "# PLAN: Crab Joke",
      "",
      "- [ ] Generate keyframes",
      "- [ ] Render clips and final.mp4",
      "",
      "---",
      "Shot 2: woman stays silent with reverse kitchen angle",
    ].join("\n");

    const revisedPlanTurn3 = [
      "# PLAN: Crab Joke",
      "",
      "- [x] Generate keyframes",
      "- [ ] Re-cut shot 4 using second half and re-render final.mp4",
      "",
      "---",
      "Shot 2: silent reverse kitchen angle; Shot 4: use second half.",
    ].join("\n");

    let step = 0;
    const provider: ModelProvider = {
      name: "mock-approval-provider",
      async generate(): Promise<ModelResponse> {
        step += 1;
        // --- TURN 1 ---
        // Step 1: Attempt to write asset before PLAN.md exists -> blocked by plan-approval-gate
        if (step === 1) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_early_write",
                name: "write_file",
                args: { path: "build.sh", content: "echo early" },
              },
            ],
          };
        }
        // Step 2: Write initial draft PLAN.md -> enters pending_approval
        if (step === 2) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_plan_v1",
                name: "write_file",
                args: { path: "PLAN.md", content: draftPlanV1 },
              },
            ],
          };
        }
        // Step 3: Attempt to run_command before approval -> blocked
        if (step === 3) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_early_cmd",
                name: "run_command",
                args: { command: "echo sneak" },
              },
            ],
          };
        }
        // Step 4: Request approval -> user requests changes
        if (step === 4) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_approve_1",
                name: "request_plan_approval",
                args: { summary: "Initial 2-task plan" },
              },
            ],
          };
        }
        // Step 5: Revise draft PLAN.md (allowed in pending_approval!)
        if (step === 5) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_plan_v2",
                name: "write_file",
                args: { path: "PLAN.md", content: draftPlanV2 },
              },
            ],
          };
        }
        // Step 6: Request approval again -> user approves!
        if (step === 6) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_approve_2",
                name: "request_plan_approval",
                args: { summary: "Revised plan with silent reverse shot 2" },
              },
            ],
          };
        }
        // Step 7: Now approved! Write build.sh AND tick task 1 using update_plan_tasks
        if (step === 7) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_write_script",
                name: "write_file",
                args: { path: "build.sh", content: "#!/bin/bash\necho v1\n" },
              },
              {
                id: "tc_tick_1",
                name: "update_plan_tasks",
                args: { updates: [{ taskIndex: 1, completed: true }] },
              },
            ],
          };
        }
        // Step 8: Unilateral rewrite of PLAN.md text while approved -> blocked!
        if (step === 8) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_unilateral_rewrite",
                name: "write_file",
                args: {
                  path: "PLAN.md",
                  content: "# PLAN: Completely Different",
                },
              },
            ],
          };
        }
        if (step === 9) {
          return { text: "Turn 1 done.", done: true };
        }

        // --- TURN 2 ("continue") ---
        // Step 10: Continues executing without needing re-approval!
        if (step === 10) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_cont_cmd",
                name: "run_command",
                args: { command: "echo continuing" },
              },
            ],
          };
        }
        if (step === 11) {
          return { text: "Continued smoothly.", done: true };
        }

        // --- TURN 3 (user requests edits) ---
        // Step 12: Trying to edit build.sh before updating PLAN.md -> blocked!
        if (step === 12) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_skip_plan_update",
                name: "write_file",
                args: { path: "build.sh", content: "#!/bin/bash\necho v2\n" },
              },
            ],
          };
        }
        // Step 13: Update PLAN.md with user's edits -> allowed (revision_pending -> pending_approval)
        if (step === 13) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_plan_v3",
                name: "write_file",
                args: { path: "PLAN.md", content: revisedPlanTurn3 },
              },
            ],
          };
        }
        // Step 14: Request approval on updated plan -> approved
        if (step === 14) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_approve_3",
                name: "request_plan_approval",
                args: { summary: "Updated plan with clip 4 second-half cut" },
              },
            ],
          };
        }
        // Step 15: Execute edit & tick task 2 via update_plan_tasks
        if (step === 15) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_write_v2",
                name: "write_file",
                args: { path: "build.sh", content: "#!/bin/bash\necho v2\n" },
              },
              {
                id: "tc_tick_2",
                name: "update_plan_tasks",
                args: {
                  updates: [{ match: "Re-cut shot 4", completed: true }],
                },
              },
            ],
          };
        }
        return { text: "Edits applied and plan completed!", done: true };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      workbench: {
        initialTools: [
          "write_file",
          "run_command",
          "request_plan_approval",
          "update_plan_tasks",
        ],
      },
      logger: false,
      askQuestion: async (req) => {
        const next = approvalAnswers[approvalIdx++] ?? {
          answer: "approve",
          selectedIndex: 0,
        };
        return {
          questionId: req.id,
          type: req.type,
          answer: next.answer,
          selectedIndex: next.selectedIndex,
        };
      },
    });
    loop.onEvent((e) => events.push(e));

    // Turn 1: initial draft -> feedback -> revise -> approve -> execute -> unilateral rewrite blocked
    const t1 = await loop.runTurn("Create a crab dad joke video.");
    expect(t1.ok).toBe(true);
    expect(loop.planStatus).toBe("approved");
    expect(await readFile(join(projectDir, "build.sh"), "utf8")).toContain(
      "echo v1",
    );

    const planAfterT1 = await readFile(join(projectDir, "PLAN.md"), "utf8");
    expect(planAfterT1).toContain("- [x] Generate keyframes");
    expect(planAfterT1).toContain("silent with reverse kitchen angle");

    // Verify all 3 Turn 1 blocks happened
    const blockedReasons = events
      .filter(
        (e): e is Extract<AgentEvent, { type: "guardrail:blocked" }> =>
          e.type === "guardrail:blocked",
      )
      .map((e) => e.reason);
    expect(
      blockedReasons.some((r) => r.includes("No approved PLAN.md exists yet")),
    ).toBe(true);
    expect(
      blockedReasons.some((r) => r.includes("awaiting user approval")),
    ).toBe(true);
    expect(
      blockedReasons.some((r) => r.includes("PLAN.md is locked once created")),
    ).toBe(true);

    // Turn 2: bare "continue" stays approved without prompting user again
    const t2 = await loop.runTurn("continue");
    expect(t2.ok).toBe(true);
    expect(approvalIdx).toBe(2); // No extra approval prompt on bare continue

    // Turn 3: user requests edits -> must update PLAN.md & re-approve before writing build.sh
    const t3 = await loop.runTurn(
      "continue, also use the second half of clip 4 and re-render",
    );
    expect(t3.ok).toBe(true);
    expect(approvalIdx).toBe(3);
    expect(loop.planStatus).toBe("approved");
    expect(await readFile(join(projectDir, "build.sh"), "utf8")).toContain(
      "echo v2",
    );

    const finalPlan = await readFile(join(projectDir, "PLAN.md"), "utf8");
    expect(finalPlan).toContain("- [x] Generate keyframes");
    expect(finalPlan).toContain(
      "- [x] Re-cut shot 4 using second half and re-render final.mp4",
    );
  });
});

describe("PlanWorkflowController execution gate", () => {
  it("blocks run_command and asset tools in every state before approval, but never inspection tools", () => {
    const workflow = new PlanWorkflowController();
    for (const status of ["none", "pending_approval", "revision_pending"]) {
      if (status === "pending_approval") workflow.markChangesRequested();
      if (status === "revision_pending") {
        workflow.markApproved();
        workflow.syncForTurnStart({
          userPrompt: "Change shot 2 please",
          planExistsOnDisk: true,
        });
      }
      expect(workflow.status).toBe(status as typeof workflow.status);
      for (const toolName of [
        "run_command",
        "generate_media",
        "ffmpeg_render",
      ]) {
        expect(
          workflow.checkToolExecution({ toolName, sideEffects: "mutating" })
            .allowed,
        ).toBe(false);
      }
      expect(
        workflow.checkToolExecution({
          toolName: "write_file",
          isPlanTarget: true,
          sideEffects: "mutating",
        }).allowed,
      ).toBe(true);
      for (const toolName of ["read_file", "list_files", "probe_media"]) {
        expect(
          workflow.checkToolExecution({ toolName, sideEffects: "none" })
            .allowed,
        ).toBe(true);
      }
    }
  });

  it("notifies onChange only on actual status transitions", () => {
    const changes: string[] = [];
    const workflow = new PlanWorkflowController({
      onChange: (status) => changes.push(status),
    });
    workflow.onPlanWritten({ isCheckboxOnly: false });
    workflow.onPlanWritten({ isCheckboxOnly: false });
    workflow.markApproved();
    workflow.onPlanWritten({ isCheckboxOnly: true });
    expect(changes).toEqual(["pending_approval", "approved"]);
  });
});

describe("dropNewTicks", () => {
  it("unticks work a new plan claims is done", () => {
    expect(dropNewTicks(null, "# P\r\n- [x] A\r\n- [ ] B\r\n")).toEqual({
      content: "# P\r\n- [ ] A\r\n- [ ] B\r\n",
      dropped: 1,
    });
  });

  it("keeps ticks that the existing plan already has", () => {
    expect(
      dropNewTicks("- [x] A\n- [ ] B\n", "- [x] A\n- [x] B\n- [x] C\n"),
    ).toEqual({ content: "- [x] A\n- [ ] B\n- [ ] C\n", dropped: 2 });
  });
});

describe("formatPlanProgress", () => {
  it("lists tasks, marks the next one and shortens long plans", () => {
    const text = formatPlanProgress("# P\n- [x] A\n- [ ] B\n- [ ] C\n")!;
    expect(text).toContain("1 of 3 tasks done");
    expect(text).toContain("2. [ ] B  <- next");
    expect(text.match(/<- next/g)).toHaveLength(1);
    expect(formatPlanProgress("# P\n- [x] A\n")).toContain("All tasks");
    expect(
      formatPlanProgress("- [ ] A\n\n---\n- **Video**: 1920x1080, 5 s\n"),
    ).toContain("Plan details:\n- **Video**: 1920x1080, 5 s\nWork on");
    expect(formatPlanProgress("# No tasks")).toBeUndefined();

    const long = Array.from(
      { length: 40 },
      (_, i) => `- [${i < 30 ? "x" : " "}] T${i + 1}`,
    ).join("\n");
    expect(formatPlanProgress(long)).toContain("31. [ ] T31  <- next");
    expect(formatPlanProgress(long)).not.toContain("T30");
  });
});

describe("request_plan_approval answer handling", () => {
  it("treats free-text 'approve' as change feedback, not as the approve button", async () => {
    const projectDir = await createTempDir();
    await writeFile(join(projectDir, "PLAN.md"), "# PLAN: x\n\n- [ ] Task\n");
    const workflow = new PlanWorkflowController();
    workflow.onPlanWritten({ isCheckboxOnly: false });

    const output = (await requestPlanApprovalTool.execute(
      {},
      {
        sessionId: "ses_test",
        projectDir,
        planControl: workflow,
        askQuestion: async (req) => ({
          questionId: req.id,
          type: "select",
          answer: "approve",
        }),
      },
    )) as { status: string };

    expect(output.status).toBe("changes_requested");
    expect(workflow.status).toBe("pending_approval");
  });
});
