import {
  access,
  chmod,
  mkdir,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_OLLAMA_HOST, DEFAULT_OLLAMA_MODEL } from "../models/ollama.ts";
import { resolveOmlxBaseUrl } from "../models/omlx.ts";
import { DEFAULT_PING_BASE_URL } from "../models/ping.ts";
import type {
  ConfiguredMediaModel,
  OberAuth,
  OberConfig,
  HarnessModelConfig,
  HarnessProviderType,
  InitializeConfigResult,
  MediaModelCategory,
  MediaModelProvider,
  PluginConfigEntry,
  ResolvedApiKey,
} from "./types.ts";

export const TALICE_DIR_NAME = ".talice";
export const OBER_DIR_NAME = "ober";
export const PLUGINS_DIR_NAME = "plugins";
export const CONFIG_FILENAME = "config.json";
export const AUTH_FILENAME = "auth.json";
export const DEFAULT_VERCEL_GATEWAY_URL = "https://ai-gateway.vercel.sh/v1";

const VALID_HARNESS_PROVIDERS = new Set<HarnessProviderType>([
  "ollama",
  "ping",
  "omlx",
  "vercel",
]);

const VALID_MEDIA_CATEGORIES = new Set<MediaModelCategory>([
  "video",
  "image",
  "audio",
  "transcription",
  "other",
]);

const VALID_MEDIA_PROVIDERS = new Set<MediaModelProvider>([
  "vercel",
  "ollama",
  "custom",
]);

export function resolveTaliceConfigDir(options?: {
  configDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  if (options?.configDir) {
    return options.configDir;
  }
  const env = options?.env ?? process.env;
  if (env.TALICE_CONFIG_DIR?.trim()) {
    return env.TALICE_CONFIG_DIR.trim();
  }
  return join(options?.homeDir ?? homedir(), TALICE_DIR_NAME);
}

/**
 * Resolves the install directory for an installable plugin:
 * `~/.talice/ober/plugins/<pluginId>` (respecting `configDir` / `TALICE_CONFIG_DIR`).
 */
export function resolvePluginInstallDir(
  pluginId: string,
  options?: {
    configDir?: string;
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
  },
): string {
  return join(
    resolveTaliceConfigDir(options),
    OBER_DIR_NAME,
    PLUGINS_DIR_NAME,
    pluginId,
  );
}

export function createDefaultConfig(
  env: NodeJS.ProcessEnv = process.env,
): OberConfig {
  return {
    version: 1,
    harnessModel: {
      provider: "ollama",
      model: DEFAULT_OLLAMA_MODEL,
    },
    providers: {
      ollama: {
        baseUrl: (env.OLLAMA_HOST ?? DEFAULT_OLLAMA_HOST).replace(/\/+$/, ""),
      },
      ping: {
        baseUrl: (env.PING_BASE_URL ?? DEFAULT_PING_BASE_URL).replace(
          /\/+$/,
          "",
        ),
      },
      omlx: {
        baseUrl: resolveOmlxBaseUrl(env.OMLX_BASE_URL, env),
      },
      vercel: {
        baseUrl: (
          env.AI_GATEWAY_BASE_URL ?? DEFAULT_VERCEL_GATEWAY_URL
        ).replace(/\/+$/, ""),
      },
    },
    mediaModels: [],
    plugins: {},
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeUrl(raw: unknown, fallback: string): string {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  return raw.trim().replace(/\/+$/, "");
}

function normalizeMediaModels(raw: unknown): ConfiguredMediaModel[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const normalized: ConfiguredMediaModel[] = [];

  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const provider =
      typeof item.provider === "string" &&
      VALID_MEDIA_PROVIDERS.has(item.provider as MediaModelProvider)
        ? (item.provider as MediaModelProvider)
        : "vercel";

    const category =
      typeof item.category === "string" &&
      VALID_MEDIA_CATEGORIES.has(item.category as MediaModelCategory)
        ? (item.category as MediaModelCategory)
        : "other";

    const name =
      typeof item.name === "string" && item.name.trim()
        ? item.name.trim()
        : undefined;

    normalized.push({
      id,
      provider,
      category,
      ...(name ? { name } : {}),
    });
  }

  return normalized;
}

function normalizePlugins(raw: unknown): Record<string, PluginConfigEntry> {
  if (!isRecord(raw)) return {};
  const normalized: Record<string, PluginConfigEntry> = {};

  for (const [rawId, value] of Object.entries(raw)) {
    const id = rawId.trim();
    if (!id || !isRecord(value) || typeof value.enabled !== "boolean") {
      continue;
    }

    const disabledTools: string[] = [];
    if (Array.isArray(value.disabledTools)) {
      const seen = new Set<string>();
      for (const item of value.disabledTools) {
        if (typeof item !== "string") continue;
        const toolName = item.trim();
        if (!toolName || seen.has(toolName)) continue;
        seen.add(toolName);
        disabledTools.push(toolName);
      }
    }

    normalized[id] =
      disabledTools.length > 0
        ? { enabled: value.enabled, disabledTools }
        : { enabled: value.enabled };
  }

  return normalized;
}

export function normalizeConfig(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
): OberConfig {
  const defaults = createDefaultConfig(env);
  if (!isRecord(raw)) return defaults;

  const rawHarness = isRecord(raw.harnessModel) ? raw.harnessModel : {};
  const provider =
    typeof rawHarness.provider === "string" &&
    VALID_HARNESS_PROVIDERS.has(rawHarness.provider as HarnessProviderType)
      ? (rawHarness.provider as HarnessProviderType)
      : defaults.harnessModel.provider;

  const model =
    typeof rawHarness.model === "string" && rawHarness.model.trim()
      ? rawHarness.model.trim()
      : defaults.harnessModel.model;

  const rawProviders = isRecord(raw.providers) ? raw.providers : {};
  const rawOllama = isRecord(rawProviders.ollama) ? rawProviders.ollama : {};
  const rawPing = isRecord(rawProviders.ping) ? rawProviders.ping : {};
  const rawOmlx = isRecord(rawProviders.omlx) ? rawProviders.omlx : {};
  const rawVercel = isRecord(rawProviders.vercel) ? rawProviders.vercel : {};

  return {
    version: 1,
    harnessModel: { provider, model },
    providers: {
      ollama: {
        baseUrl: normalizeUrl(
          rawOllama.baseUrl,
          defaults.providers.ollama.baseUrl,
        ),
      },
      ping: {
        baseUrl: normalizeUrl(rawPing.baseUrl, defaults.providers.ping.baseUrl),
      },
      omlx: {
        baseUrl:
          typeof rawOmlx.baseUrl === "string" && rawOmlx.baseUrl.trim()
            ? resolveOmlxBaseUrl(rawOmlx.baseUrl, env)
            : defaults.providers.omlx.baseUrl,
      },
      vercel: {
        baseUrl: normalizeUrl(
          rawVercel.baseUrl,
          defaults.providers.vercel.baseUrl,
        ),
      },
    },
    mediaModels: normalizeMediaModels(raw.mediaModels),
    plugins: normalizePlugins(raw.plugins),
  };
}

export function normalizeAuth(raw: unknown): OberAuth {
  if (!isRecord(raw)) return {};
  const auth: OberAuth = {};
  if (isRecord(raw.vercel)) {
    const apiKey =
      typeof raw.vercel.apiKey === "string" ? raw.vercel.apiKey.trim() : "";
    if (apiKey) {
      auth.vercel = { apiKey };
    }
  }
  if (isRecord(raw.omlx)) {
    const apiKey =
      typeof raw.omlx.apiKey === "string" ? raw.omlx.apiKey.trim() : "";
    if (apiKey) {
      auth.omlx = { apiKey };
    }
  }
  return auth;
}

export function maskApiKey(apiKey?: string): string {
  if (!apiKey) return "";
  const trimmed = apiKey.trim();
  if (trimmed.length <= 8) {
    return "••••••••";
  }
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function atomicWriteJson(
  filePath: string,
  data: unknown,
  options?: { mode?: number },
): Promise<void> {
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  const tempPath = `${filePath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tempPath, payload, {
    encoding: "utf8",
    mode: options?.mode,
  });
  if (options?.mode !== undefined) {
    await chmod(tempPath, options.mode).catch(() => {});
  }
  await rename(tempPath, filePath);
  if (options?.mode !== undefined) {
    await chmod(filePath, options.mode).catch(() => {});
  }
}

export interface ConfigStoreOptions {
  configDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export class ConfigStore {
  readonly configDir: string;
  readonly configPath: string;
  readonly authPath: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(options?: ConfigStoreOptions) {
    this.env = options?.env ?? process.env;
    this.configDir = resolveTaliceConfigDir(options);
    this.configPath = join(this.configDir, CONFIG_FILENAME);
    this.authPath = join(this.configDir, AUTH_FILENAME);
  }

  async initialize(): Promise<InitializeConfigResult> {
    const dirExisted = await pathExists(this.configDir);
    if (!dirExisted) {
      await mkdir(this.configDir, { recursive: true });
    }

    const configExisted = await pathExists(this.configPath);
    let config: OberConfig;
    if (!configExisted) {
      config = createDefaultConfig(this.env);
      await atomicWriteJson(this.configPath, config);
    } else {
      config = await this.loadConfig();
    }

    const auth = await this.loadAuth();

    return {
      config,
      auth,
      configDir: this.configDir,
      configPath: this.configPath,
      authPath: this.authPath,
      createdDir: !dirExisted,
      createdConfig: !configExisted,
    };
  }

  async loadConfig(): Promise<OberConfig> {
    try {
      const content = await readFile(this.configPath, "utf8");
      return normalizeConfig(JSON.parse(content), this.env);
    } catch {
      return createDefaultConfig(this.env);
    }
  }

  async saveConfig(config: OberConfig): Promise<OberConfig> {
    await mkdir(this.configDir, { recursive: true });
    const sanitized = normalizeConfig(config, this.env);
    await atomicWriteJson(this.configPath, sanitized);
    return sanitized;
  }

  async loadAuth(): Promise<OberAuth> {
    try {
      const content = await readFile(this.authPath, "utf8");
      return normalizeAuth(JSON.parse(content));
    } catch {
      return {};
    }
  }

  async saveAuth(auth: OberAuth): Promise<OberAuth> {
    await mkdir(this.configDir, { recursive: true });
    const sanitized = normalizeAuth(auth);
    await atomicWriteJson(this.authPath, sanitized, { mode: 0o600 });
    return sanitized;
  }

  resolveVercelApiKey(auth?: OberAuth): ResolvedApiKey {
    const fromAuth = auth?.vercel?.apiKey?.trim();
    if (fromAuth) {
      return { apiKey: fromAuth, source: "auth" };
    }
    const fromEnv = this.env.AI_GATEWAY_API_KEY?.trim();
    if (fromEnv) {
      return { apiKey: fromEnv, source: "env" };
    }
    return { source: "none" };
  }

  async setVercelApiKey(apiKey: string): Promise<OberAuth> {
    const current = await this.loadAuth();
    const trimmed = apiKey.trim();
    const next: OberAuth = { ...current };
    if (trimmed) {
      next.vercel = { apiKey: trimmed };
    } else {
      delete next.vercel;
    }
    return this.saveAuth(next);
  }

  resolveOmlxApiKey(auth?: OberAuth): ResolvedApiKey {
    const fromAuth = auth?.omlx?.apiKey?.trim();
    if (fromAuth) {
      return { apiKey: fromAuth, source: "auth" };
    }
    const fromEnv = this.env.OMLX_API_KEY?.trim();
    if (fromEnv) {
      return { apiKey: fromEnv, source: "env" };
    }
    return { source: "none" };
  }

  async setOmlxApiKey(apiKey: string): Promise<OberAuth> {
    const current = await this.loadAuth();
    const trimmed = apiKey.trim();
    const next: OberAuth = { ...current };
    if (trimmed) {
      next.omlx = { apiKey: trimmed };
    } else {
      delete next.omlx;
    }
    return this.saveAuth(next);
  }

  async setHarnessModel(selection: HarnessModelConfig): Promise<OberConfig> {
    const current = await this.loadConfig();
    return this.saveConfig({
      ...current,
      harnessModel: {
        provider: selection.provider,
        model: selection.model.trim(),
      },
    });
  }

  async addMediaModel(model: ConfiguredMediaModel): Promise<OberConfig> {
    const current = await this.loadConfig();
    const id = model.id.trim();
    if (!id) return current;
    const exists = current.mediaModels.some(
      (item) => item.id.toLowerCase() === id.toLowerCase(),
    );
    if (exists) return current;
    return this.saveConfig({
      ...current,
      mediaModels: [...current.mediaModels, { ...model, id }],
    });
  }

  async removeMediaModel(modelId: string): Promise<OberConfig> {
    const current = await this.loadConfig();
    const target = modelId.trim().toLowerCase();
    return this.saveConfig({
      ...current,
      mediaModels: current.mediaModels.filter(
        (item) => item.id.toLowerCase() !== target,
      ),
    });
  }

  async setPluginEnabled(
    pluginId: string,
    enabled: boolean,
  ): Promise<OberConfig> {
    const id = pluginId.trim();
    const current = await this.loadConfig();
    if (!id) return current;
    const existing = current.plugins[id];
    return this.saveConfig({
      ...current,
      plugins: {
        ...current.plugins,
        [id]: {
          ...existing,
          enabled,
        },
      },
    });
  }

  async setPluginToolEnabled(
    pluginId: string,
    toolName: string,
    enabled: boolean,
    defaultPluginEnabled = true,
  ): Promise<OberConfig> {
    const id = pluginId.trim();
    const tool = toolName.trim();
    const current = await this.loadConfig();
    if (!id || !tool) return current;

    const existing = current.plugins[id];
    const pluginEnabled = existing?.enabled ?? defaultPluginEnabled;
    const disabled = new Set(existing?.disabledTools ?? []);
    if (enabled) {
      disabled.delete(tool);
    } else {
      disabled.add(tool);
    }
    const disabledTools = Array.from(disabled);

    return this.saveConfig({
      ...current,
      plugins: {
        ...current.plugins,
        [id]:
          disabledTools.length > 0
            ? { enabled: pluginEnabled, disabledTools }
            : { enabled: pluginEnabled },
      },
    });
  }
}
