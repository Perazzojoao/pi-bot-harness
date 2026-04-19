import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getModel } from "@mariozechner/pi-ai";
import {
  AuthStorage,
  ModelRegistry,
  SessionManager,
  SettingsManager,
  createAgentSession,
} from "@mariozechner/pi-coding-agent";
import type { Api, Model } from "@mariozechner/pi-ai";
import type { FastifyBaseLogger } from "fastify";
import { resolveAppPath, type AppEnv } from "../../config/env.js";
import type { SessionPersistence } from "../session-persistence/types.js";
import { MockPiSessionAdapter } from "./mock-adapter.js";
import { SdkPiSessionAdapter } from "./sdk-adapter.js";
import type { PiSessionAdapter } from "./types.js";

type ModelsSource = "env" | "project" | "home";

type ModelsCandidate = {
  source: ModelsSource;
  path: string;
};

type ModelRegistrySelection = {
  source: ModelsSource | "builtin";
  path: string;
  modelRegistry: ModelRegistry;
};

type RuntimeSdkContext = {
  model: Model<Api>;
  authStorage: AuthStorage;
  modelRegistry: ModelRegistry;
};

function buildModelsCandidates(env: AppEnv): ModelsCandidate[] {
  const candidates: ModelsCandidate[] = [];
  const envPath = env.PI_MODELS_JSON_PATH?.trim();

  if (envPath) {
    candidates.push({
      source: "env",
      path: resolveAppPath(envPath),
    });
  }

  candidates.push(
    {
      source: "project",
      path: resolveAppPath(".pi/agent/models.json"),
    },
    {
      source: "home",
      path: join(homedir(), ".pi", "agent", "models.json"),
    },
  );

  return candidates;
}

function selectCompatibleLocalModelRegistry(
  authStorage: AuthStorage,
  env: AppEnv,
  logger: FastifyBaseLogger,
): ModelRegistrySelection {
  logger.info(
    {
      isLocalLlm: true,
      hierarchy: [
        "PI_MODELS_JSON_PATH (if set)",
        "<project-root>/.pi/agent/models.json",
        "~/.pi/agent/models.json",
      ],
    },
    "Local model loading enabled (IS_LOCAL_LLM=true); probing models hierarchy",
  );

  const candidates = buildModelsCandidates(env);
  const attempts: string[] = [];
  let anyCandidateFileExists = false;

  for (const candidate of candidates) {
    const exists = existsSync(candidate.path);
    anyCandidateFileExists ||= exists;

    const registry = ModelRegistry.create(authStorage, candidate.path);
    const loadError = registry.getError();

    if (loadError) {
      attempts.push(`[${candidate.source}] ${candidate.path} -> incompatible: ${loadError}`);
      logger.warn(
        {
          modelsJsonSource: candidate.source,
          modelsJsonPath: candidate.path,
          loadError,
        },
        "Skipping incompatible models.json candidate",
      );
      continue;
    }

    if (!exists) {
      attempts.push(`[${candidate.source}] ${candidate.path} -> file not found`);
      logger.info(
        {
          modelsJsonSource: candidate.source,
          modelsJsonPath: candidate.path,
        },
        "models.json candidate not found; trying next source",
      );
      continue;
    }

    logger.info(
      {
        modelsJsonSource: candidate.source,
        modelsJsonPath: candidate.path,
      },
      "Selected compatible models.json source",
    );

    return {
      source: candidate.source,
      path: candidate.path,
      modelRegistry: registry,
    };
  }

  if (!anyCandidateFileExists) {
    logger.info(
      {
        modelsHierarchy: candidates.map((candidate) => `${candidate.source}:${candidate.path}`),
      },
      "No models.json file found in hierarchy; using built-in/default ModelRegistry behavior",
    );

    return {
      source: "builtin",
      path: "builtin/default",
      modelRegistry: ModelRegistry.create(authStorage),
    };
  }

  throw new Error(
    `Model registry preflight failed: no compatible models source found. Attempts: ${attempts.join(" | ")}`,
  );
}

function selectBuiltInModelRegistry(authStorage: AuthStorage, logger: FastifyBaseLogger): ModelRegistrySelection {
  logger.info(
    {
      isLocalLlm: false,
      modelsJsonSource: "builtin",
    },
    "Local model loading disabled (IS_LOCAL_LLM=false); using built-in models only",
  );

  return {
    source: "builtin",
    path: "builtin/default",
    modelRegistry: ModelRegistry.inMemory(authStorage),
  };
}

function resolveModelOrThrow(modelRegistry: ModelRegistry, provider: string, modelId: string): Model<Api> {
  const modelFromRegistry = modelRegistry.find(provider, modelId);
  if (modelFromRegistry) {
    return modelFromRegistry;
  }

  const builtInModel = getModel(provider as never, modelId as never);
  if (builtInModel) {
    return builtInModel;
  }

  const sample = modelRegistry
    .getAll()
    .filter((model) => model.provider === provider)
    .slice(0, 5)
    .map((model) => model.id);

  const hint = sample.length > 0
    ? ` Available models for provider "${provider}": ${sample.join(", ")}${sample.length === 5 ? ", ..." : ""}.`
    : ` No models were found for provider "${provider}" in built-ins or models registry.`;

  throw new Error(`Model preflight failed: unknown model "${provider}/${modelId}".${hint}`);
}

function hasNonEmptyHeaderValue(headers: Record<string, string> | undefined): boolean {
  if (!headers) return false;
  return Object.values(headers).some((value) => typeof value === "string" && value.trim().length > 0);
}

async function runAuthPreflight(modelRegistry: ModelRegistry, model: Model<Api>, provider: string): Promise<void> {
  const requestAuth = await modelRegistry.getApiKeyAndHeaders(model);
  if (!requestAuth.ok) {
    throw new Error(
      `Credential preflight failed for provider "${provider}": ${requestAuth.error}. ` +
        "Set PI_API_KEY, configure auth.json, or configure models.json auth/apiKey for the provider.",
    );
  }

  const hasToken = typeof requestAuth.apiKey === "string" && requestAuth.apiKey.trim().length > 0;
  const hasHeaders = hasNonEmptyHeaderValue(requestAuth.headers);
  if (!hasToken && !hasHeaders) {
    throw new Error(
      `Credential preflight failed for provider "${provider}": no API key or non-empty auth headers resolved. ` +
        "Set PI_API_KEY, configure auth.json, or configure models.json auth/header settings.",
    );
  }
}

async function runSessionPreflight(env: AppEnv, runtime: RuntimeSdkContext): Promise<void> {
  const { session } = await createAgentSession({
    model: runtime.model,
    cwd: env.PI_CWD,
    authStorage: runtime.authStorage,
    modelRegistry: runtime.modelRegistry,
    sessionManager: SessionManager.inMemory(env.PI_CWD),
    settingsManager: SettingsManager.inMemory(),
  });
  session.dispose();
}

function buildRuntimeSdkContext(
  env: AppEnv,
  logger: FastifyBaseLogger,
): RuntimeSdkContext & Pick<ModelRegistrySelection, "source" | "path"> {
  const authStorage = AuthStorage.inMemory();
  if (env.PI_API_KEY?.trim()) {
    authStorage.setRuntimeApiKey(env.PI_PROVIDER, env.PI_API_KEY.trim());
  }

  const selected = env.IS_LOCAL_LLM
    ? selectCompatibleLocalModelRegistry(authStorage, env, logger)
    : selectBuiltInModelRegistry(authStorage, logger);
  const model = resolveModelOrThrow(selected.modelRegistry, env.PI_PROVIDER, env.PI_MODEL);

  return {
    model,
    authStorage,
    modelRegistry: selected.modelRegistry,
    source: selected.source,
    path: selected.path,
  };
}

export async function createPiAdapter(
  env: AppEnv,
  logger: FastifyBaseLogger,
  persistence: SessionPersistence,
): Promise<PiSessionAdapter> {
  if (env.PI_ADAPTER_MODE === "mock") {
    logger.warn("Using mock Pi adapter (PI_ADAPTER_MODE=mock)");
    return new MockPiSessionAdapter(persistence);
  }

  try {
    const runtime = buildRuntimeSdkContext(env, logger);
    await runAuthPreflight(runtime.modelRegistry, runtime.model, env.PI_PROVIDER);
    await runSessionPreflight(env, runtime);

    logger.info(
      {
        provider: env.PI_PROVIDER,
        model: env.PI_MODEL,
        isLocalLlm: env.IS_LOCAL_LLM,
        modelsJsonPath: runtime.path,
        modelsJsonSource: runtime.source,
      },
      "SDK preflight succeeded",
    );

    return new SdkPiSessionAdapter({
      model: runtime.model,
      cwd: env.PI_CWD,
      authStorage: runtime.authStorage,
      modelRegistry: runtime.modelRegistry,
      persistence,
      thinkingEnabled: env.THINKING_ENABLED,
      toolCallEnabled: env.TOOL_CALL_ENABLED,
      logger,
    });
  } catch (error) {
    logger.error(
      {
        err: error,
        provider: env.PI_PROVIDER,
        model: env.PI_MODEL,
        nodeEnv: env.NODE_ENV,
      },
      "Failed SDK adapter preflight",
    );

    if (env.NODE_ENV === "production") {
      throw new Error(
        `SDK preflight failed in production (provider=${env.PI_PROVIDER}, model=${env.PI_MODEL}). Startup aborted: ${(error as Error).message}`,
      );
    }

    logger.warn(
      {
        provider: env.PI_PROVIDER,
        model: env.PI_MODEL,
        reason: (error as Error).message,
      },
      "Falling back to mock adapter in non-production because SDK preflight failed",
    );
    return new MockPiSessionAdapter(persistence);
  }
}
