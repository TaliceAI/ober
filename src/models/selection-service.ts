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
  OberAuth,
  OberConfig,
  HarnessModelConfig,
  InitializeConfigResult,
} from "../config/types.ts";
import { LOCAL_HARNESS_PROVIDERS } from "../config/types.ts";
import { ModelManager } from "./manager.ts";
import {
  DEFAULT_OLLAMA_THINK,
  discoverOllama,
  fetchOllamaContextWindow,
  OllamaProvider,
  type OllamaDiscoveryResult,
} from "./ollama.ts";
import {
  discoverOmlx,
  OmlxProvider,
  type OmlxDiscoveryResult,
  type OmlxModelInfo,
} from "./omlx.ts";
import {
  discoverPing,
  PingProvider,
  type PingDiscoveryResult,
  type PingModelInfo,
} from "./ping.ts";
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
  config: OberConfig;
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
  fetchOllamaContextWindowFn?: typeof fetchOllamaContextWindow;
  discoverPingFn?: typeof discoverPing;
  discoverOmlxFn?: typeof discoverOmlx;
  fetchVercelModelsFn?: typeof fetchVercelModels;
  verifyVercelApiKeyFn?: typeof verifyVercelApiKey;
}

export class ModelSelectionService {
  readonly store: ConfigStore;
  readonly manager: ModelManager;

  private readonly discoverOllamaFn: typeof discoverOllama;
  private readonly fetchOllamaContextWindowFn: typeof fetchOllamaContextWindow;
  private readonly discoverPingFn: typeof discoverPing;
  private readonly discoverOmlxFn: typeof discoverOmlx;
  private readonly fetchVercelModelsFn: typeof fetchVercelModels;
  private readonly verifyVercelApiKeyFn: typeof verifyVercelApiKey;

  private config: OberConfig;
  private auth: OberAuth = {};
  private activeService!: ManagedModelService;
  private cachedCatalog: VercelCatalogModel[] = [];
  private cachedPingModels: PingModelInfo[] = [];
  private cachedOmlxModels: OmlxModelInfo[] = [];
  private readonly ollamaContextWindows = new Map<string, number>();

  constructor(options?: ModelSelectionServiceOptions) {
    this.store = options?.store ?? new ConfigStore(options);
    this.manager = options?.manager ?? new ModelManager();
    this.discoverOllamaFn = options?.discoverOllamaFn ?? discoverOllama;
    this.fetchOllamaContextWindowFn =
      options?.fetchOllamaContextWindowFn ?? fetchOllamaContextWindow;
    this.discoverPingFn = options?.discoverPingFn ?? discoverPing;
    this.discoverOmlxFn = options?.discoverOmlxFn ?? discoverOmlx;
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

  /**
   * Asks the active provider for its model's context window if it is not known
   * yet. When the provider is unreachable or reports nothing, the window stays
   * undefined; call again later to retry. `initialize()` does not call this, so
   * a slow network never delays startup.
   */
  async resolveContextWindow(): Promise<ManagedModelService> {
    if (this.activeService.provider.contextWindow !== undefined) {
      return this.activeService;
    }
    const { provider, model } = this.config.harnessModel;
    try {
      if (provider === "vercel") {
        await this.loadVercelCatalog();
      } else if (provider === "ping") {
        await this.discoverLocalPing();
      } else if (provider === "omlx") {
        await this.discoverLocalOmlx();
      } else {
        const contextWindow = await this.fetchOllamaContextWindowFn({
          model,
          baseUrl: this.config.providers.ollama.baseUrl,
        });
        if (contextWindow) this.ollamaContextWindows.set(model, contextWindow);
      }
    } catch {
      // Unknown window: the provider health check reports connection problems.
    }
    this.syncActiveService();
    return this.activeService;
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
        locality: LOCAL_HARNESS_PROVIDERS.includes(
          this.config.harnessModel.provider,
        )
          ? "local"
          : "remote",
      },
      providers: {
        ollama: {
          baseUrl: this.config.providers.ollama.baseUrl,
        },
        ping: {
          baseUrl: this.config.providers.ping.baseUrl,
        },
        omlx: {
          baseUrl: this.config.providers.omlx.baseUrl,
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

  async discoverLocalPing(signal?: AbortSignal): Promise<PingDiscoveryResult> {
    const result = await this.discoverPingFn({
      baseUrl: this.config.providers.ping.baseUrl,
      signal,
    });
    if (result.running) {
      // Used for the real context window when a Ping model is selected.
      this.cachedPingModels = result.models;
    }
    return result;
  }

  async discoverLocalOmlx(signal?: AbortSignal): Promise<OmlxDiscoveryResult> {
    const resolvedKey = this.store.resolveOmlxApiKey(this.auth);
    const result = await this.discoverOmlxFn({
      baseUrl: this.config.providers.omlx.baseUrl,
      apiKey: resolvedKey.apiKey ?? "",
      signal,
    });
    if (result.running && !result.authRequired) {
      // Used for the real context window when an oMLX model is selected.
      this.cachedOmlxModels = result.models;
    }
    return result;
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

  async configureOmlxApiKey(apiKey: string): Promise<ModelSelectionState> {
    this.auth = await this.store.setOmlxApiKey(apiKey);
    this.syncActiveService();
    return this.getState();
  }

  async clearOmlxApiKey(): Promise<ModelSelectionState> {
    this.auth = await this.store.setOmlxApiKey("");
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
    await this.resolveContextWindow();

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

    if (provider === "ping") {
      const modelInfo = this.cachedPingModels.find((m) => m.id === model);
      const pingProvider = new PingProvider({
        model,
        baseUrl: this.config.providers.ping.baseUrl,
        contextWindow: modelInfo?.contextWindow,
      });

      const service: ManagedModelService = {
        id: "local-ping",
        provider: pingProvider,
        locality: "local",
        modalities: ["text"],
        model: pingProvider.model,
        baseUrl: pingProvider.baseUrl,
        healthCheck: (signal) => pingProvider.healthCheck(signal),
      };

      this.manager.register(service, { setAsDefault: true });
      this.activeService = service;
      return;
    }

    if (provider === "omlx") {
      const modelInfo = this.cachedOmlxModels.find((m) => m.id === model);
      const resolvedKey = this.store.resolveOmlxApiKey(this.auth);
      const omlxProvider = new OmlxProvider({
        model,
        baseUrl: this.config.providers.omlx.baseUrl,
        apiKey: resolvedKey.apiKey ?? "",
        contextWindow: modelInfo?.contextWindow,
      });

      const service: ManagedModelService = {
        id: "local-omlx",
        provider: omlxProvider,
        locality: "local",
        modalities: ["text"],
        model: omlxProvider.model,
        baseUrl: omlxProvider.baseUrl,
        healthCheck: (signal) => omlxProvider.healthCheck(signal),
      };

      this.manager.register(service, { setAsDefault: true });
      this.activeService = service;
      return;
    }

    const ollamaProvider = new OllamaProvider({
      model,
      baseUrl: this.config.providers.ollama.baseUrl,
      think: DEFAULT_OLLAMA_THINK,
      contextWindow: this.ollamaContextWindows.get(model),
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
