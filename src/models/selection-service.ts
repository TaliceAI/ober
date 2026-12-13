import type {
  ConfiguredModelsSnapshot,
  MediaRuntimeAccess,
} from "../agent/tools.ts";
import {
  ConfigStore,
  createDefaultConfig,
  maskApiKey,
  type ConfigStoreOptions,
} from "../config/store.ts";
import type {
  ConfiguredMediaModel,
  CredentialSource,
  GafferAuth,
  GafferConfig,
  HarnessModelConfig,
  InitializeConfigResult,
} from "../config/types.ts";
import { ModelManager } from "./manager.ts";
import {
  DEFAULT_OLLAMA_THINK,
  discoverOllama,
  OllamaProvider,
  type OllamaDiscoveryResult,
} from "./ollama.ts";
import type { ManagedModelService, ModelServiceHealth } from "./types.ts";
import {
  buildMediaGenerationCatalog,
  buildVercelHarnessGroups,
  fetchVercelModels,
  groupConfiguredMediaModels,
  inferMediaCategoryFromId,
  VercelGatewayProvider,
  verifyVercelApiKey,
  type GroupedMediaModels,
  type MediaCatalogItem,
  type VercelCatalogModel,
  type VercelHarnessGroup,
} from "./vercel.ts";

export interface ModelSelectionState {
  config: GafferConfig;
  configDir: string;
  configPath: string;
  authPath: string;
  vercelConfigured: boolean;
  vercelKeySource: CredentialSource;
  vercelKeyMasked: string;
  activeService: ManagedModelService;
  groupedMediaModels: GroupedMediaModels[];
}

export interface VercelCatalogSnapshot {
  models: VercelCatalogModel[];
  harnessGroups: VercelHarnessGroup[];
  mediaCatalog: MediaCatalogItem[];
  source: "live" | "cache" | "fallback";
  error?: string;
}

export interface ModelSelectionServiceOptions extends ConfigStoreOptions {
  store?: ConfigStore;
  manager?: ModelManager;
  discoverOllamaFn?: typeof discoverOllama;
  fetchVercelModelsFn?: typeof fetchVercelModels;
  verifyVercelApiKeyFn?: typeof verifyVercelApiKey;
}

export class ModelSelectionService {
  readonly store: ConfigStore;
  readonly manager: ModelManager;

  private readonly discoverOllamaFn: typeof discoverOllama;
  private readonly fetchVercelModelsFn: typeof fetchVercelModels;
  private readonly verifyVercelApiKeyFn: typeof verifyVercelApiKey;

  private config: GafferConfig;
  private auth: GafferAuth = {};
  private activeService!: ManagedModelService;
  private cachedCatalog: VercelCatalogModel[] = [];

  constructor(options?: ModelSelectionServiceOptions) {
    this.store = options?.store ?? new ConfigStore(options);
    this.manager = options?.manager ?? new ModelManager();
    this.discoverOllamaFn = options?.discoverOllamaFn ?? discoverOllama;
    this.fetchVercelModelsFn =
      options?.fetchVercelModelsFn ?? fetchVercelModels;
    this.verifyVercelApiKeyFn =
      options?.verifyVercelApiKeyFn ?? verifyVercelApiKey;
    this.config = createDefaultConfig(options?.env);
    this.syncActiveService();
  }

  async initialize(): Promise<{
    init: InitializeConfigResult;
    state: ModelSelectionState;
  }> {
    const init = await this.store.initialize();
    this.config = init.config;
    this.auth = init.auth;
    this.syncActiveService();
    return { init, state: this.getState() };
  }

  getState(): ModelSelectionState {
    const resolvedKey = this.store.resolveVercelApiKey(this.auth);
    return {
      config: structuredClone(this.config),
      configDir: this.store.configDir,
      configPath: this.store.configPath,
      authPath: this.store.authPath,
      vercelConfigured: Boolean(resolvedKey.apiKey),
      vercelKeySource: resolvedKey.source,
      vercelKeyMasked: maskApiKey(resolvedKey.apiKey),
      activeService: this.activeService,
      groupedMediaModels: groupConfiguredMediaModels(this.config.mediaModels),
    };
  }

  getConfiguredModelsSnapshot(): ConfiguredModelsSnapshot {
    const resolvedKey = this.store.resolveVercelApiKey(this.auth);
    return {
      harnessModel: {
        provider: this.config.harnessModel.provider,
        model: this.config.harnessModel.model,
        locality:
          this.config.harnessModel.provider === "ollama" ? "local" : "remote",
      },
      providers: {
        ollama: {
          baseUrl: this.config.providers.ollama.baseUrl,
        },
        vercel: {
          baseUrl: this.config.providers.vercel.baseUrl,
          configured: Boolean(resolvedKey.apiKey),
          keySource: resolvedKey.source,
        },
      },
      mediaModels: this.config.mediaModels.map((model) => ({ ...model })),
    };
  }

  getMediaRuntimeAccess(): MediaRuntimeAccess {
    return {
      getConfiguredModels: () => this.getConfiguredModelsSnapshot(),
      getVercelCredentials: () => {
        const resolvedKey = this.store.resolveVercelApiKey(this.auth);
        return {
          apiKey: resolvedKey.apiKey,
          baseUrl: this.config.providers.vercel.baseUrl,
        };
      },
    };
  }

  async discoverLocalOllama(
    signal?: AbortSignal,
  ): Promise<OllamaDiscoveryResult> {
    return this.discoverOllamaFn({
      baseUrl: this.config.providers.ollama.baseUrl,
      signal,
    });
  }

  async loadVercelCatalog(options?: {
    signal?: AbortSignal;
    forceRefresh?: boolean;
  }): Promise<VercelCatalogSnapshot> {
    const resolvedKey = this.store.resolveVercelApiKey(this.auth);
    const result = await this.fetchVercelModelsFn({
      baseUrl: this.config.providers.vercel.baseUrl,
      apiKey: resolvedKey.apiKey,
      signal: options?.signal,
      forceRefresh: options?.forceRefresh,
    });
    this.cachedCatalog = result.models;
    return {
      models: result.models,
      harnessGroups: buildVercelHarnessGroups(result.models),
      mediaCatalog: buildMediaGenerationCatalog(result.models),
      source: result.source,
      error: result.error,
    };
  }

  async configureVercelApiKey(
    apiKey: string,
    options?: { validate?: boolean; signal?: AbortSignal },
  ): Promise<{
    state: ModelSelectionState;
    validation?: ModelServiceHealth;
  }> {
    const trimmed = apiKey.trim();
    if (!trimmed) {
      throw new Error("Vercel AI Gateway API key cannot be empty");
    }

    this.auth = await this.store.setVercelApiKey(trimmed);
    this.syncActiveService();

    let validation: ModelServiceHealth | undefined;
    if (options?.validate !== false) {
      validation = await this.verifyVercelApiKeyFn({
        apiKey: trimmed,
        baseUrl: this.config.providers.vercel.baseUrl,
        signal: options?.signal,
      });
    }

    return {
      state: this.getState(),
      validation,
    };
  }

  async clearVercelApiKey(): Promise<ModelSelectionState> {
    this.auth = await this.store.setVercelApiKey("");
    this.syncActiveService();
    return this.getState();
  }

  async selectHarnessModel(selection: HarnessModelConfig): Promise<{
    state: ModelSelectionState;
    service: ManagedModelService;
  }> {
    const model = selection.model.trim();
    if (!model) {
      throw new Error("Model ID cannot be empty");
    }

    if (selection.provider === "vercel") {
      const resolvedKey = this.store.resolveVercelApiKey(this.auth);
      if (!resolvedKey.apiKey) {
        throw new Error(
          "Configure a Vercel AI Gateway API key before selecting a Vercel model.",
        );
      }
    }

    this.config = await this.store.setHarnessModel({
      provider: selection.provider,
      model,
    });
    this.syncActiveService();

    return {
      state: this.getState(),
      service: this.activeService,
    };
  }

  async addMediaModel(
    input: Pick<ConfiguredMediaModel, "id"> &
      Partial<Pick<ConfiguredMediaModel, "provider" | "category" | "name">>,
  ): Promise<{
    state: ModelSelectionState;
    added: boolean;
  }> {
    const id = input.id.trim();
    if (!id) {
      return { state: this.getState(), added: false };
    }

    const alreadyPresent = this.config.mediaModels.some(
      (item) => item.id.toLowerCase() === id.toLowerCase(),
    );
    if (alreadyPresent) {
      return { state: this.getState(), added: false };
    }

    const catalogMatch = this.cachedCatalog.find(
      (item) => item.id.toLowerCase() === id.toLowerCase(),
    );
    const category =
      input.category ?? inferMediaCategoryFromId(catalogMatch?.id ?? id);
    const provider = input.provider ?? (catalogMatch ? "vercel" : "custom");
    const name = input.name ?? catalogMatch?.name;

    this.config = await this.store.addMediaModel({
      id: catalogMatch?.id ?? id,
      provider,
      category,
      ...(name ? { name } : {}),
    });
    this.manager.setMediaModels(this.config.mediaModels);

    return { state: this.getState(), added: true };
  }

  async removeMediaModel(modelId: string): Promise<ModelSelectionState> {
    this.config = await this.store.removeMediaModel(modelId);
    this.manager.setMediaModels(this.config.mediaModels);
    return this.getState();
  }

  private syncActiveService(): void {
    this.manager.setMediaModels(this.config.mediaModels);
    const { provider, model } = this.config.harnessModel;

    if (provider === "vercel") {
      const resolvedKey = this.store.resolveVercelApiKey(this.auth);
      const catalogEntry = this.cachedCatalog.find((m) => m.id === model);
      const vercelProvider = new VercelGatewayProvider({
        model,
        apiKey: resolvedKey.apiKey,
        baseUrl: this.config.providers.vercel.baseUrl,
        contextWindow: catalogEntry?.contextWindow,
        maxOutputTokens: catalogEntry?.maxTokens,
      });

      const service: ManagedModelService = {
        id: "vercel-gateway",
        provider: vercelProvider,
        locality: "remote",
        modalities: ["text"],
        model: vercelProvider.model,
        baseUrl: vercelProvider.baseUrl,
        healthCheck: (signal) => vercelProvider.healthCheck(signal),
      };

      this.manager.register(service, { setAsDefault: true });
      this.activeService = service;
      return;
    }

    const ollamaProvider = new OllamaProvider({
      model,
      baseUrl: this.config.providers.ollama.baseUrl,
      think: DEFAULT_OLLAMA_THINK,
    });

    const service: ManagedModelService = {
      id: "local-ollama",
      provider: ollamaProvider,
      locality: "local",
      modalities: ["text"],
      model: ollamaProvider.model,
      baseUrl: ollamaProvider.baseUrl,
      healthCheck: (signal) => ollamaProvider.healthCheck(signal),
    };

    this.manager.register(service, { setAsDefault: true });
    this.activeService = service;
  }
}
