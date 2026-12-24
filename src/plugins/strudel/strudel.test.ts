import { afterEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePluginInstallDir } from "../../config/store.ts";
import {
  createDefaultPluginManager,
  createSelectedToolRegistry,
  createStrudelPlugin,
  FFMPEG_PLUGIN_ID,
  PluginManager,
  STRUDEL_PLUGIN_ID,
  STRUDEL_SKILL,
} from "../index.ts";

const tempDirs: string[] = [];

async function createTempDir(prefix = "talice-ober-strudel-"): Promise<string> {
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

describe("Strudel plugin & installable plugin architecture", () => {
  it("resolves plugin install dir under <configDir>/ober/plugins/<plugin-name>", () => {
    expect(
      resolvePluginInstallDir("strudel", { configDir: "/tmp/talice-test" }),
    ).toBe("/tmp/talice-test/ober/plugins/strudel");
    expect(
      resolvePluginInstallDir("strudel", { homeDir: "/Users/demo", env: {} }),
    ).toBe("/Users/demo/.talice/ober/plugins/strudel");
  });

  it("is registered disabled by default alongside enabled FFmpeg plugin", async () => {
    const configDir = await createTempDir("talice-ober-cfg-");
    const manager = createDefaultPluginManager({ configDir });
    await manager.initialize();

    expect(manager.isEnabled(FFMPEG_PLUGIN_ID)).toBe(true);
    expect(manager.isEnabled(STRUDEL_PLUGIN_ID)).toBe(false);

    const state = manager.getState(STRUDEL_PLUGIN_ID);
    expect(state?.plugin.defaultEnabled).toBe(false);
    expect(state?.plugin.capabilities?.installable).toBe(true);
    expect(state?.plugin.skill).toBe(STRUDEL_SKILL);
    expect(state?.installStatus?.installed).toBe(false);
    expect(state?.installStatus?.installDir).toBe(
      join(configDir, "ober", "plugins", "strudel"),
    );

    const registry = createSelectedToolRegistry({ pluginManager: manager });
    expect(registry.has("strudel_render")).toBe(false);
  });

  it("blocks enabling Strudel before installation and checks for Node.js during install", async () => {
    const configDir = await createTempDir("talice-ober-strudel-no-node-");
    const plugin = createStrudelPlugin({
      checkNodeFn: async () => ({ ok: false, error: "ENOENT: node not found" }),
    });
    const manager = new PluginManager({ configDir, plugins: [plugin] });
    await manager.initialize();

    await expect(
      manager.setPluginEnabled(STRUDEL_PLUGIN_ID, true),
    ).rejects.toThrow(/must be installed/i);

    await expect(manager.installPlugin(STRUDEL_PLUGIN_ID)).rejects.toThrow(
      /Node\.js is required/i,
    );

    const installDir = manager.getInstallDir(STRUDEL_PLUGIN_ID);
    expect(existsSync(join(installDir, "render.mjs"))).toBe(false);
    expect(manager.isEnabled(STRUDEL_PLUGIN_ID)).toBe(false);
  });

  it("copies adapter files, runs npm install, enables Strudel, and exposes its skill guide", async () => {
    const configDir = await createTempDir("talice-ober-strudel-install-");
    const progress: string[] = [];
    let npmInstalledIn = "";

    const plugin = createStrudelPlugin({
      checkNodeFn: async () => ({ ok: true, version: "v22.12.0" }),
      checkHealthFn: async () => ({
        available: true,
        version: "v22.12.0",
        detail: "Node.js v22.12.0 · Chrome found",
      }),
      runNpmInstallFn: async (installDir) => {
        npmInstalledIn = installDir;
        await mkdir(join(installDir, "node_modules", "@strudel", "web"), {
          recursive: true,
        });
        return { ok: true };
      },
    });

    const manager = new PluginManager({ configDir, plugins: [plugin] });
    await manager.initialize();

    const installed = await manager.installPlugin(STRUDEL_PLUGIN_ID, {
      onProgress: (msg) => progress.push(msg),
    });
    const installDir = manager.getInstallDir(STRUDEL_PLUGIN_ID);

    expect(installed.installStatus?.installed).toBe(true);
    expect(npmInstalledIn).toBe(installDir);
    expect(progress.some((p) => p.includes("Node.js"))).toBe(true);
    expect(existsSync(join(installDir, "package.json"))).toBe(true);
    expect(existsSync(join(installDir, "browser.mjs"))).toBe(true);
    expect(existsSync(join(installDir, "render.mjs"))).toBe(true);

    const pkg = JSON.parse(
      await readFile(join(installDir, "package.json"), "utf8"),
    ) as { dependencies: Record<string, string> };
    expect(pkg.dependencies["@strudel/web"]).toBe("1.4.0");
    expect(pkg.dependencies["@strudel/soundfonts"]).toBe("1.4.0");

    // Now it can be enabled and exposes strudel_render + skill.
    await manager.setPluginEnabled(STRUDEL_PLUGIN_ID, true);
    expect(manager.isEnabled(STRUDEL_PLUGIN_ID)).toBe(true);

    const descriptors = manager.getEnabledPluginDescriptors();
    const strudelDesc = descriptors.find((d) => d.id === STRUDEL_PLUGIN_ID);
    expect(strudelDesc?.skill).toContain("setcpm");
    expect(strudelDesc?.tools.map((t) => t.name)).toEqual(["strudel_render"]);

    const registry = createSelectedToolRegistry({ pluginManager: manager });
    expect(registry.has("strudel_render")).toBe(true);
  });

  it("rejects rendering when not installed or when outputPath escapes projectDir", async () => {
    const configDir = await createTempDir("talice-ober-strudel-guard-");
    const projectDir = await createTempDir("talice-ober-proj-");
    await writeFile(join(projectDir, "song.strudel"), "setcpm(120/4)\n");

    const plugin = createStrudelPlugin({
      checkNodeFn: async () => ({ ok: true, version: "v22.12.0" }),
      runNpmInstallFn: async (installDir) => {
        await mkdir(join(installDir, "node_modules", "@strudel", "web"), {
          recursive: true,
        });
        return { ok: true };
      },
    });
    const manager = new PluginManager({ configDir, plugins: [plugin] });
    await manager.initialize();
    await manager.installPlugin(STRUDEL_PLUGIN_ID);
    await manager.setPluginEnabled(STRUDEL_PLUGIN_ID, true);

    const registry = createSelectedToolRegistry({ pluginManager: manager });
    const escape = await registry.execute(
      {
        id: "tc_1",
        name: "strudel_render",
        args: { inputPath: "song.strudel", outputPath: "../escape.wav" },
      },
      { sessionId: "ses_test", projectDir },
    );
    expect(escape.ok).toBe(false);
    expect(escape.error).toContain("outside project directory");

    const missing = await registry.execute(
      {
        id: "tc_2",
        name: "strudel_render",
        args: { inputPath: "missing.strudel" },
      },
      { sessionId: "ses_test", projectDir },
    );
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("not found");
  });
});
