export type HarnessProviderType = "ollama" | "ping" | "omlx" | "vercel";

/** Harness providers that run on this machine. */
export const LOCAL_HARNESS_PROVIDERS: readonly HarnessProviderType[] = [
  "ollama",
  "ping",
  "omlx",
];

export type MediaModelCategory =
  "video" | "image" | "audio" | "transcription" | "other";

export type MediaModelProvider = "vercel" | "ollama" | "custom";

export interface HarnessModelConfig {
  provider: HarnessProviderType;
  model: string;
}

export interface ConfiguredMediaModel {
  id: string;
  provider: MediaModelProvider;
  category: MediaModelCategory;
  name?: string;
}

export interface PluginConfigEntry {
  enabled: boolean;
  disabledTools?: string[];
}

export interface GafferConfig {
  version: 1;
  harnessModel: HarnessModelConfig;
  providers: {
    ollama: {
      baseUrl: string;
    };
    ping: {
      baseUrl: string;
    };
    omlx: {
      baseUrl: string;
    };
    vercel: {
      baseUrl: string;
    };
  };
  mediaModels: ConfiguredMediaModel[];
  plugins: Record<string, PluginConfigEntry>;
}

export interface GafferAuth {
  vercel?: {
    apiKey?: string;
  };
  omlx?: {
    apiKey?: string;
  };
}

export type CredentialSource = "auth" | "env" | "none";

export interface ResolvedApiKey {
  apiKey?: string;
  source: CredentialSource;
}

export interface InitializeConfigResult {
  config: GafferConfig;
  auth: GafferAuth;
  configDir: string;
  configPath: string;
  authPath: string;
  createdDir: boolean;
  createdConfig: boolean;
}
