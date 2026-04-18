import { getModel } from "@mariozechner/pi-ai";
import {
  AuthStorage,
  ModelRegistry,
  SessionManager,
  SettingsManager,
  createAgentSession,
} from "@mariozechner/pi-coding-agent";
import type { FastifyBaseLogger } from "fastify";
import type { AppEnv } from "../../config/env.js";
import { MockPiSessionAdapter } from "./mock-adapter.js";
import { SdkPiSessionAdapter } from "./sdk-adapter.js";
import type { PiSessionAdapter } from "./types.js";

async function runSdkPreflight(env: AppEnv): Promise<void> {
  const model = getModel(env.PI_PROVIDER as never, env.PI_MODEL as never);

  const authStorage = AuthStorage.inMemory();
  if (env.PI_API_KEY?.trim()) {
    authStorage.setRuntimeApiKey(env.PI_PROVIDER, env.PI_API_KEY.trim());
  }

  const modelRegistry = ModelRegistry.inMemory(authStorage);
  const requestAuth = await modelRegistry.getApiKeyAndHeaders(model);
  if (!requestAuth.ok) {
    throw new Error(`Credential preflight failed: ${requestAuth.error}`);
  }

  const { session } = await createAgentSession({
    model,
    cwd: env.PI_CWD,
    authStorage,
    modelRegistry,
    sessionManager: SessionManager.inMemory(env.PI_CWD),
    settingsManager: SettingsManager.inMemory(),
  });
  session.dispose();
}

export async function createPiAdapter(env: AppEnv, logger: FastifyBaseLogger): Promise<PiSessionAdapter> {
  if (env.PI_ADAPTER_MODE === "mock") {
    logger.warn("Using mock Pi adapter (PI_ADAPTER_MODE=mock)");
    return new MockPiSessionAdapter();
  }

  try {
    await runSdkPreflight(env);

    return new SdkPiSessionAdapter({
      provider: env.PI_PROVIDER,
      model: env.PI_MODEL,
      ...(env.PI_API_KEY ? { apiKey: env.PI_API_KEY } : {}),
      cwd: env.PI_CWD,
    });
  } catch (error) {
    logger.error({ err: error }, "Failed SDK adapter preflight");

    if (env.NODE_ENV === "production") {
      throw new Error(
        `SDK preflight failed in production (provider=${env.PI_PROVIDER}, model=${env.PI_MODEL}). Startup aborted: ${(error as Error).message}`,
      );
    }

    logger.warn("Falling back to mock adapter (allowed only in non-production)");
    return new MockPiSessionAdapter();
  }
}
