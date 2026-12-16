import { ConfigStore } from "../../config/store.ts";
import { LOCAL_HARNESS_PROVIDERS } from "../../config/types.ts";
import type {
  ConfiguredMediaModel,
  MediaModelCategory,
} from "../../config/types.ts";
import type {
  AgentTool,
  ConfiguredModelsSnapshot,
  ToolContext,
} from "../tools.ts";

const VALID_CATEGORIES = new Set<MediaModelCategory>([
  "video",
  "image",
  "audio",
  "transcription",
  "other",
]);

export interface GetConfiguredModelsArgs extends Record<string, unknown> {
  category?: MediaModelCategory;
}

export async function resolveConfiguredModelsSnapshot(
  ctx?: ToolContext,
): Promise<ConfiguredModelsSnapshot> {
  if (ctx?.mediaRuntime) {
    return ctx.mediaRuntime.getConfiguredModels();
  }

  const store = new ConfigStore();
  const [config, auth] = await Promise.all([
    store.loadConfig(),
    store.loadAuth(),
  ]);
  const resolvedKey = store.resolveVercelApiKey(auth);

  return {
    harnessModel: {
      provider: config.harnessModel.provider,
      model: config.harnessModel.model,
      locality: LOCAL_HARNESS_PROVIDERS.includes(config.harnessModel.provider)
        ? "local"
        : "remote",
    },
    providers: {
      ollama: {
        baseUrl: config.providers.ollama.baseUrl,
      },
      ping: {
        baseUrl: config.providers.ping.baseUrl,
      },
      omlx: {
        baseUrl: config.providers.omlx.baseUrl,
      },
      vercel: {
        baseUrl: config.providers.vercel.baseUrl,
        configured: Boolean(resolvedKey.apiKey),
        keySource: resolvedKey.source,
      },
    },
    mediaModels: config.mediaModels.map((model) => ({ ...model })),
  };
}

export async function resolveVercelGatewayCredentials(
  ctx?: ToolContext,
): Promise<{ apiKey?: string; baseUrl: string }> {
  if (ctx?.mediaRuntime?.getVercelCredentials) {
    return ctx.mediaRuntime.getVercelCredentials();
  }

  const store = new ConfigStore();
  const [config, auth] = await Promise.all([
    store.loadConfig(),
    store.loadAuth(),
  ]);
  const resolvedKey = store.resolveVercelApiKey(auth);

  return {
    apiKey: resolvedKey.apiKey,
    baseUrl: config.providers.vercel.baseUrl,
  };
}

function isMediaModelReady(
  model: ConfiguredMediaModel,
  snapshot: ConfiguredModelsSnapshot,
): boolean {
  if (model.provider === "vercel") {
    return snapshot.providers.vercel.configured;
  }
  return false;
}

export const getConfiguredModelsTool: AgentTool<GetConfiguredModelsArgs> = {
  name: "get_configured_models",
  description:
    "Return configured harness LLM, gateway readiness (Vercel/Ollama/Ping/oMLX), user-configured media models (video, image, audio, transcription), and enabled local plugins.",
  category: "system",
  sideEffects: "none",
  formatSummary(args) {
    const category =
      typeof args.category === "string" && args.category
        ? ` (${args.category})`
        : "";
    return `Inspecting configured models${category}`;
  },
  parameters: {
    type: "object",
    properties: {
      category: {
        type: "string",
        enum: ["video", "image", "audio", "transcription", "other"],
        description: "Optional media category filter.",
      },
    },
  },
  async execute(args, ctx) {
    if (
      args.category !== undefined &&
      (typeof args.category !== "string" ||
        !VALID_CATEGORIES.has(args.category as MediaModelCategory))
    ) {
      throw new Error(
        `Invalid category "${String(args.category)}". Expected one of: video, image, audio, transcription, other.`,
      );
    }

    const snapshot = await resolveConfiguredModelsSnapshot(ctx);
    const allAnnotated = snapshot.mediaModels.map((model) => ({
      ...model,
      ready: isMediaModelReady(model, snapshot),
    }));

    const filtered = args.category
      ? allAnnotated.filter((model) => model.category === args.category)
      : allAnnotated;

    const byCategory: Record<MediaModelCategory, typeof allAnnotated> = {
      video: [],
      image: [],
      audio: [],
      transcription: [],
      other: [],
    };
    for (const model of filtered) {
      byCategory[model.category].push(model);
    }

    const enabledPlugins =
      ctx.pluginRuntime?.getEnabledPlugins().map((plugin) => ({
        id: plugin.id,
        name: plugin.name,
        version: plugin.version,
        description: plugin.description,
        tools: plugin.tools.map((tool) => tool.name),
      })) ?? [];

    return {
      harnessModel: snapshot.harnessModel,
      gateways: {
        vercel: snapshot.providers.vercel,
        ollama: snapshot.providers.ollama,
        ping: snapshot.providers.ping,
        omlx: snapshot.providers.omlx,
      },
      mediaModels: filtered,
      byCategory,
      capabilities: {
        canGenerateVideo: allAnnotated.some(
          (model) => model.category === "video" && model.ready,
        ),
        canGenerateImage: allAnnotated.some(
          (model) => model.category === "image" && model.ready,
        ),
        canGenerateAudio: allAnnotated.some(
          (model) => model.category === "audio" && model.ready,
        ),
        canTranscribeAudio: allAnnotated.some(
          (model) => model.category === "transcription" && model.ready,
        ),
      },
      enabledPlugins,
      ...(ctx.workbench?.enabled
        ? {
            note: 'Model configuration is now in history. Call dispose with {"tools": ["get_configured_models"]} once you no longer need this tool.',
          }
        : {}),
    };
  },
};
