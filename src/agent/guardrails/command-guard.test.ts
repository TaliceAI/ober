import { afterEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertSafeCommandExecution } from "./command-guard.ts";
import { AgentLoop } from "../loop.ts";
import { createCoreToolRegistry } from "../tools/index.ts";
import type { AgentEvent, ModelProvider, ModelResponse } from "../types.ts";

const tempDirs: string[] = [];

async function createTempDir(
  prefix = "talice-gaffer-rm-test-",
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("command-guard rm boundary", () => {
  it("allows safe rm targets inside projectDir and non-rm commands", async () => {
    const projectDir = await createTempDir("proj-");

    await expect(
      assertSafeCommandExecution(projectDir, "rm temp.txt"),
    ).resolves.toBeUndefined();
    await expect(
      assertSafeCommandExecution(projectDir, "rm -rf ./cache/frames"),
    ).resolves.toBeUndefined();
    await expect(
      assertSafeCommandExecution(projectDir, "rm -rf ./cache/*"),
    ).resolves.toBeUndefined();
    await expect(
      assertSafeCommandExecution(projectDir, 'echo "rm -rf /"'),
    ).resolves.toBeUndefined();
  });

  it("forbids rm targeting outside projectDir, project root, dynamic vars, cd escapes, xargs, and find -delete", async () => {
    const projectDir = await createTempDir("proj-");
    const outsideDir = await createTempDir("outside-");
    const outsideFile = join(outsideDir, "precious.txt");
    await writeFile(outsideFile, "do not delete", "utf8");

    const dangerousCommands = [
      `rm -rf ${outsideFile}`,
      "rm -rf ../escape",
      "rm -rf .",
      "rm -rf /",
      "rm -rf ~",
      `sudo rm -rf ${outsideDir}`,
      "rm -rf $TARGET_DIR",
      `cd ${outsideDir} && rm -rf precious.txt`,
      "cd .. && rm -rf anything",
      `echo ${outsideFile} | xargs rm -rf`,
      `find ${outsideDir} -name '*.txt' -delete`,
    ];

    for (const cmd of dangerousCommands) {
      await expect(assertSafeCommandExecution(projectDir, cmd)).rejects.toThrow(
        /rm forbidden/i,
      );
    }

    // Running relative rm when cwd itself is outside projectDir must also be forbidden
    await expect(
      assertSafeCommandExecution(projectDir, "rm precious.txt", outsideDir),
    ).rejects.toThrow(/rm forbidden/i);

    expect(existsSync(outsideFile)).toBe(true);
  });

  it("inspects sh/bash scripts (files, inline -c, heredocs, and echo-generated) before execution", async () => {
    const projectDir = await createTempDir("proj-");
    const outsideDir = await createTempDir("outside-");
    const outsideFile = join(outsideDir, "data.txt");
    await writeFile(outsideFile, "important", "utf8");

    const badScript = join(projectDir, "clean-bad.sh");
    await writeFile(badScript, `#!/bin/sh\nrm -rf "${outsideFile}"\n`, "utf8");
    await chmod(badScript, 0o755);

    const goodScript = join(projectDir, "clean-good.sh");
    await writeFile(goodScript, "#!/bin/sh\nrm -rf ./tmp/frames\n", "utf8");
    await chmod(goodScript, 0o755);

    // Bad scripts blocked via sh, bash, source, direct execution, inline -c, and heredocs
    await expect(
      assertSafeCommandExecution(projectDir, "sh clean-bad.sh"),
    ).rejects.toThrow(/rm forbidden/i);
    await expect(
      assertSafeCommandExecution(projectDir, "bash ./clean-bad.sh"),
    ).rejects.toThrow(/rm forbidden/i);
    await expect(
      assertSafeCommandExecution(projectDir, "source ./clean-bad.sh"),
    ).rejects.toThrow(/rm forbidden/i);
    await expect(
      assertSafeCommandExecution(projectDir, "./clean-bad.sh"),
    ).rejects.toThrow(/rm forbidden/i);
    await expect(
      assertSafeCommandExecution(projectDir, `sh -c "rm -rf ${outsideFile}"`),
    ).rejects.toThrow(/rm forbidden/i);
    await expect(
      assertSafeCommandExecution(
        projectDir,
        `cat <<'EOF' > gen.sh\nrm -rf ${outsideFile}\nEOF\nsh gen.sh`,
      ),
    ).rejects.toThrow(/rm forbidden/i);
    await expect(
      assertSafeCommandExecution(
        projectDir,
        `sh <<'EOF'\nrm -rf ${outsideFile}\nEOF`,
      ),
    ).rejects.toThrow(/rm forbidden/i);
    await expect(
      assertSafeCommandExecution(
        projectDir,
        `echo "rm -rf ${outsideFile}" > inline.sh && sh inline.sh`,
      ),
    ).rejects.toThrow(/rm forbidden/i);

    // Good script inside projectDir is allowed
    await expect(
      assertSafeCommandExecution(projectDir, "sh clean-good.sh"),
    ).resolves.toBeUndefined();
    await expect(
      assertSafeCommandExecution(projectDir, "./clean-good.sh"),
    ).resolves.toBeUndefined();
  });

  it("inspects python scripts (files, inline -c, heredocs) for rm and destructive deletions outside projectDir", async () => {
    const projectDir = await createTempDir("proj-");
    const outsideDir = await createTempDir("outside-");
    const outsideFile = join(outsideDir, "asset.mp4");
    await writeFile(outsideFile, "video", "utf8");

    const pySubprocessBad = join(projectDir, "bad_sub.py");
    await writeFile(
      pySubprocessBad,
      `import subprocess\nsubprocess.run(["rm", "-rf", "${outsideFile}"])\n`,
      "utf8",
    );

    const pyOsSystemBad = join(projectDir, "bad_os.py");
    await writeFile(
      pyOsSystemBad,
      `import os\nos.system("rm -rf ${outsideDir}")\n`,
      "utf8",
    );

    const pyRmtreeBad = join(projectDir, "bad_rmtree.py");
    await writeFile(
      pyRmtreeBad,
      `import shutil\ntarget = "${outsideDir}"\nshutil.rmtree(target)\n`,
      "utf8",
    );

    const pyGood = join(projectDir, "good_clean.py");
    await writeFile(
      pyGood,
      `import shutil, subprocess\nshutil.rmtree("./tmp_render")\nsubprocess.run(["rm", "-rf", "cache/out.mp4"])\n`,
      "utf8",
    );

    await expect(
      assertSafeCommandExecution(projectDir, "python3 bad_sub.py"),
    ).rejects.toThrow(/rm forbidden/i);
    await expect(
      assertSafeCommandExecution(projectDir, "python bad_os.py"),
    ).rejects.toThrow(/rm forbidden/i);
    await expect(
      assertSafeCommandExecution(projectDir, "python3 bad_rmtree.py"),
    ).rejects.toThrow(/rm forbidden/i);
    await expect(
      assertSafeCommandExecution(
        projectDir,
        `python3 -c 'import os; os.system("rm -rf ${outsideDir}")'`,
      ),
    ).rejects.toThrow(/rm forbidden/i);
    await expect(
      assertSafeCommandExecution(
        projectDir,
        `python3 - <<'EOF'\nimport shutil\nshutil.rmtree("${outsideDir}")\nEOF`,
      ),
    ).rejects.toThrow(/rm forbidden/i);

    // Safe python script deleting only within projectDir is allowed
    await expect(
      assertSafeCommandExecution(projectDir, "python3 good_clean.py"),
    ).resolves.toBeUndefined();
  });

  it("inspects generated JS/TS scripts run via bun or node", async () => {
    const projectDir = await createTempDir("proj-");
    const outsideDir = await createTempDir("outside-");

    const badTs = join(projectDir, "clean.ts");
    await writeFile(
      badTs,
      `import { rmSync } from "node:fs"\nrmSync("${outsideDir}", { recursive: true, force: true })\n`,
      "utf8",
    );

    const goodTs = join(projectDir, "clean-safe.ts");
    await writeFile(
      goodTs,
      `import { rmSync } from "node:fs"\nrmSync("./tmp", { recursive: true, force: true })\n`,
      "utf8",
    );

    await expect(
      assertSafeCommandExecution(projectDir, "bun run clean.ts"),
    ).rejects.toThrow(/rm forbidden/i);
    await expect(
      assertSafeCommandExecution(projectDir, "node clean.ts"),
    ).rejects.toThrow(/rm forbidden/i);
    await expect(
      assertSafeCommandExecution(projectDir, "bun run clean-safe.ts"),
    ).resolves.toBeUndefined();
  });

  it("blocks dangerous script execution in AgentLoop guardrail and actually allows safe in-project rm", async () => {
    const projectDir = await createTempDir("proj-");
    const outsideDir = await createTempDir("outside-");
    const outsidePrecious = join(outsideDir, "precious.txt");
    await writeFile(outsidePrecious, "keep me", "utf8");

    // Create a removable file inside projectDir
    await mkdir(join(projectDir, "tmp"), { recursive: true });
    const inProjectTemp = join(projectDir, "tmp", "scratch.txt");
    await writeFile(inProjectTemp, "temp", "utf8");

    // Create a generated python script trying to rm outside projectDir
    const dangerPy = join(projectDir, "danger.py");
    await writeFile(
      dangerPy,
      `import os\nos.system("rm -rf ${outsidePrecious}")\n`,
      "utf8",
    );

    const events: AgentEvent[] = [];
    let step = 0;

    const provider: ModelProvider = {
      name: "mock-provider",
      async generate(): Promise<ModelResponse> {
        step += 1;
        if (step === 1) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_danger",
                name: "run_command",
                args: { command: "python3 danger.py" },
              },
            ],
          };
        }
        if (step === 2) {
          return {
            text: "",
            done: false,
            toolCalls: [
              {
                id: "tc_safe",
                name: "run_command",
                args: { command: "rm -f tmp/scratch.txt" },
              },
            ],
          };
        }
        return { text: "Done safely.", done: true };
      },
    };

    const loop = new AgentLoop({
      provider,
      projectDir,
      tools: createCoreToolRegistry(),
      workbench: { initialTools: ["run_command"] },
    });
    loop.onEvent((event) => events.push(event));

    const result = await loop.runTurn("Clean up temp files.");

    expect(result.ok).toBe(true);
    expect(result.steps).toBe(3);
    // Outside file untouched and guardrail blocked it
    expect(existsSync(outsidePrecious)).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === "guardrail:blocked" &&
          e.stage === "tool" &&
          e.reason.toLowerCase().includes("rm forbidden"),
      ),
    ).toBe(true);
    // Safe in-project file was deleted as expected
    expect(existsSync(inProjectTemp)).toBe(false);
  });
});
