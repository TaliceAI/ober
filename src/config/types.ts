export type HarnessProviderType = "ollama" | "vercel";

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

export interface GafferConfig {
  version: 1;
  harnessModel: HarnessModelConfig;
  providers: {
    ollama: {
      baseUrl: string;
    };
    vercel: {
      baseUrl: string;
    };
  };
  mediaModels: ConfiguredMediaModel[];
}

export interface GafferAuth {
  vercel?: {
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
