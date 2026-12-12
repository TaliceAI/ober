import type { ModelProvider } from "../agent/types.ts";

export type ModelLocality = "local" | "remote";
export type ModelModality = "text" | "video" | "audio" | "image";

export interface ModelServiceHealth {
  ok: boolean;
  latencyMs: number;
  detail?: string;
}

export interface ManagedModelService {
  id: string;
  provider: ModelProvider;
  locality: ModelLocality;
  modalities: ModelModality[];
  model: string;
  baseUrl?: string;
  healthCheck?: (signal?: AbortSignal) => Promise<ModelServiceHealth>;
}
