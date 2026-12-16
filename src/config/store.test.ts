import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUTH_FILENAME,
  CONFIG_FILENAME,
  ConfigStore,
  TALICE_DIR_NAME,
  maskApiKey,
  resolveTaliceConfigDir,
} from "./store.ts";

const tempDirs: string[] = [];

async function createTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "talice-gaffer-config-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("ConfigStore", () => {
  it("resolves ~/.talice by default and supports TALICE_CONFIG_DIR override", () => {
    expect(resolveTaliceConfigDir({ homeDir: "/tmp/demo-home", env: {} })).toBe(
      join("/tmp/demo-home", TALICE_DIR_NAME),
    );
    expect(
      resolveTaliceConfigDir({
        homeDir: "/tmp/demo-home",
        env: { TALICE_CONFIG_DIR: "/tmp/custom-talice" },
      }),
    ).toBe("/tmp/custom-talice");
  });

  it("creates .talice folder and default config.json on first startup without overwriting on subsequent starts", async () => {
    const fakeHome = await createTempHome();
    const store = new ConfigStore({ homeDir: fakeHome, env: {} });

    const first = await store.initialize();
    expect(first.createdDir).toBe(true);
    expect(first.createdConfig).toBe(true);
    expect(first.configDir).toBe(join(fakeHome, ".talice"));
    expect(first.configPath).toBe(join(fakeHome, ".talice", CONFIG_FILENAME));
    expect(first.authPath).toBe(join(fakeHome, ".talice", AUTH_FILENAME));
    expect(first.config.harnessModel.provider).toBe("ollama");
    expect(first.config.mediaModels).toEqual([]);

    const rawConfig = JSON.parse(await readFile(first.configPath, "utf8"));
    expect(rawConfig.version).toBe(1);
    expect(rawConfig.harnessModel.provider).toBe("ollama");

    // Mutate config and re-initialize to ensure existing config is preserved
    await store.setHarnessModel({ provider: "ollama", model: "llama3.2:8b" });
    const second = await store.initialize();
    expect(second.createdDir).toBe(false);
    expect(second.createdConfig).toBe(false);
    expect(second.config.harnessModel).toEqual({
      provider: "ollama",
      model: "llama3.2:8b",
    });
  });

  it("stores API keys separately in auth.json with restricted permissions and never in config.json", async () => {
    const fakeHome = await createTempHome();
    const store = new ConfigStore({ homeDir: fakeHome, env: {} });
    await store.initialize();

    const secretKey = "vck_live_super_secret_token_9876";
    const auth = await store.setVercelApiKey(secretKey);
    expect(auth.vercel?.apiKey).toBe(secretKey);

    const resolved = store.resolveVercelApiKey(auth);
    expect(resolved).toEqual({ apiKey: secretKey, source: "auth" });
    expect(maskApiKey(secretKey)).toBe("vck_••••9876");

    const authRaw = await readFile(store.authPath, "utf8");
    expect(JSON.parse(authRaw)).toEqual({ vercel: { apiKey: secretKey } });

    const configRaw = await readFile(store.configPath, "utf8");
    expect(configRaw).not.toContain(secretKey);
    expect(configRaw).not.toContain("apiKey");

    const authStat = await stat(store.authPath);
    expect(authStat.mode & 0o777).toBe(0o600);

    // Clearing removes key from auth.json
    const cleared = await store.setVercelApiKey("");
    expect(cleared).toEqual({});
    expect(store.resolveVercelApiKey(cleared)).toEqual({ source: "none" });
  });

  it("falls back to AI_GATEWAY_API_KEY env var when auth.json has no Vercel key", async () => {
    const fakeHome = await createTempHome();
    const store = new ConfigStore({
      homeDir: fakeHome,
      env: { AI_GATEWAY_API_KEY: "vck_env_fallback_1234" },
    });
    const init = await store.initialize();
    expect(store.resolveVercelApiKey(init.auth)).toEqual({
      apiKey: "vck_env_fallback_1234",
      source: "env",
    });
  });

  it("stores optional oMLX API key in auth.json and falls back to OMLX_API_KEY env var", async () => {
    const fakeHome = await createTempHome();
    const store = new ConfigStore({
      homeDir: fakeHome,
      env: { OMLX_API_KEY: "omlx_env_fallback_9999" },
    });
    const init = await store.initialize();
    expect(store.resolveOmlxApiKey(init.auth)).toEqual({
      apiKey: "omlx_env_fallback_9999",
      source: "env",
    });

    await store.setVercelApiKey("vck_keep_me_1234");
    const withOmlx = await store.setOmlxApiKey("omlx_auth_secret_5678");
    expect(store.resolveOmlxApiKey(withOmlx)).toEqual({
      apiKey: "omlx_auth_secret_5678",
      source: "auth",
    });
    expect(store.resolveVercelApiKey(withOmlx)).toEqual({
      apiKey: "vck_keep_me_1234",
      source: "auth",
    });

    const configRaw = await readFile(store.configPath, "utf8");
    expect(configRaw).not.toContain("omlx_auth_secret_5678");

    const clearedOmlx = await store.setOmlxApiKey("");
    expect(clearedOmlx).toEqual({ vercel: { apiKey: "vck_keep_me_1234" } });
    expect(store.resolveOmlxApiKey(clearedOmlx)).toEqual({
      apiKey: "omlx_env_fallback_9999",
      source: "env",
    });
  });

  it("adds, deduplicates, and removes configured media models in config.json", async () => {
    const fakeHome = await createTempHome();
    const store = new ConfigStore({ homeDir: fakeHome, env: {} });
    await store.initialize();

    await store.addMediaModel({
      id: "bytedance/seedance-2.0",
      provider: "vercel",
      category: "video",
      name: "Seedance 2.0",
    });
    await store.addMediaModel({
      id: "BYTEDANCE/SEEDANCE-2.0",
      provider: "vercel",
      category: "video",
    });
    await store.addMediaModel({
      id: "bfl/flux-2-pro",
      provider: "vercel",
      category: "image",
      name: "FLUX.2 Pro",
    });

    const loaded = await store.loadConfig();
    expect(loaded.mediaModels).toHaveLength(2);
    expect(loaded.mediaModels.map((m) => m.id)).toEqual([
      "bytedance/seedance-2.0",
      "bfl/flux-2-pro",
    ]);

    const afterRemove = await store.removeMediaModel("bytedance/seedance-2.0");
    expect(afterRemove.mediaModels.map((m) => m.id)).toEqual([
      "bfl/flux-2-pro",
    ]);
  });

  it("persists plugin enabled/disabled state and per-tool overrides in config.json", async () => {
    const fakeHome = await createTempHome();
    const store = new ConfigStore({ homeDir: fakeHome, env: {} });
    await store.initialize();

    const initial = await store.loadConfig();
    expect(initial.plugins).toEqual({});

    await store.setPluginEnabled("ffmpeg", false);
    const afterDisable = await store.loadConfig();
    expect(afterDisable.plugins.ffmpeg).toEqual({ enabled: false });

    await store.setPluginToolEnabled("ffmpeg", "probe_media", false);
    const afterToolDisable = await store.loadConfig();
    expect(afterToolDisable.plugins.ffmpeg).toEqual({
      enabled: false,
      disabledTools: ["probe_media"],
    });

    await store.setPluginEnabled("ffmpeg", true);
    const afterEnable = await store.loadConfig();
    expect(afterEnable.plugins.ffmpeg).toEqual({
      enabled: true,
      disabledTools: ["probe_media"],
    });

    await store.setPluginToolEnabled("ffmpeg", "probe_media", true);
    const afterToolEnable = await store.loadConfig();
    expect(afterToolEnable.plugins.ffmpeg).toEqual({ enabled: true });
  });
});
