import type { ModelProvider } from "../agent/types.ts";
import type { ConfiguredMediaModel } from "../config/types.ts";
import {
  DEFAULT_OLLAMA_MODEL,
  DEFAULT_OLLAMA_THINK,
  OllamaProvider,
  type OllamaProviderConfig,
} from "./ollama.ts";
import type {
  ManagedModelService,
  ModelLocality,
  ModelModality,
  ModelServiceHealth,
} from "./types.ts";

export class ModelManager {
  private readonly services = new Map<string, ManagedModelService>();
  private defaultServiceId?: string;
  private mediaModels: ConfiguredMediaModel[] = [];

  setMediaModels(models: ConfiguredMediaModel[]): void {
    this.mediaModels = models.map((model) => ({ ...model }));
  }

  getMediaModels(): ConfiguredMediaModel[] {
    return this.mediaModels.map((model) => ({ ...model }));
  }

  register(
    service: ManagedModelService,
    options?: { setAsDefault?: boolean },
  ): this {
    this.services.set(service.id, service);
    if (options?.setAsDefault || !this.defaultServiceId) {
      this.defaultServiceId = service.id;
    }
    return this;
  }

  unregister(id: string): boolean {
    const deleted = this.services.delete(id);
    if (deleted && this.defaultServiceId === id) {
      this.defaultServiceId = this.services.keys().next().value;
    }
    return deleted;
  }

  setDefault(id: string): void {
    if (!this.services.has(id)) {
      throw new Error(`Model service "${id}" is not registered`);
    }
    this.defaultServiceId = id;
  }

  get(id: string): ManagedModelService | undefined {
    return this.services.get(id);
  }

  getDefault(): ManagedModelService | undefined {
    return this.defaultServiceId
      ? this.services.get(this.defaultServiceId)
      : undefined;
  }

  getProvider(id?: string): ModelProvider {
    const service = id ? this.services.get(id) : this.getDefault();
    if (!service) {
      throw new Error(
        id
          ? `Model service "${id}" is not registered`
          : "No default model service registered",
      );
    }
    return service.provider;
  }

  list(filter?: {
    locality?: ModelLocality;
    modality?: ModelModality;
  }): ManagedModelService[] {
    let items = Array.from(this.services.values());
    if (filter?.locality) {
      items = items.filter((service) => service.locality === filter.locality);
    }
    if (filter?.modality) {
      items = items.filter((service) =>
        service.modalities.includes(filter.modality!),
      );
    }
    return items;
  }

  async checkHealth(
    id: string,
    signal?: AbortSignal,
  ): Promise<ModelServiceHealth> {
    const service = this.services.get(id);
    if (!service) {
      return {
        ok: false,
        latencyMs: 0,
        detail: `Model service "${id}" is not registered`,
      };
    }
    if (!service.healthCheck) {
      return { ok: true, latencyMs: 0, detail: "No health check configured" };
    }
    return service.healthCheck(signal);
  }

  async checkAllHealth(
    signal?: AbortSignal,
  ): Promise<Record<string, ModelServiceHealth>> {
    const entries = await Promise.all(
      Array.from(this.services.keys()).map(
        async (id) => [id, await this.checkHealth(id, signal)] as const,
      ),
    );
    return Object.fromEntries(entries);
  }
}

/**
 * Creates a ModelManager preconfigured with the local Ollama provider
 * targeting `qwen3:0.6b` for local development and testing.
 */
export function createDefaultModelManager(
  ollamaConfig?: OllamaProviderConfig,
): ModelManager {
  const manager = new ModelManager();
  const ollama = new OllamaProvider({
    model: DEFAULT_OLLAMA_MODEL,
    think: DEFAULT_OLLAMA_THINK,
    ...ollamaConfig,
  });

  manager.register(
    {
      id: "local-ollama",
      provider: ollama,
      locality: "local",
      modalities: ["text"],
      model: ollama.model,
      baseUrl: ollama.baseUrl,
      healthCheck: (signal) => ollama.healthCheck(signal),
    },
    { setAsDefault: true },
  );

  return manager;
}
