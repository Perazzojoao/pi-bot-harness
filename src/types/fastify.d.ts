import type { AppEnv } from "../config/env.js";
import type { ApiKeyMetadata } from "./api.js";
import type { ApiKeyStore } from "../services/api-key-store.js";
import type { PiSessionAdapter } from "../services/pi/types.js";
import type { SessionPersistence } from "../services/session-persistence/types.js";
import type { SessionRunManager } from "../services/session-run-manager.js";

declare module "fastify" {
  interface FastifyRequest {
    apiKey?: ApiKeyMetadata;
    wsClientIp?: string;
  }

  interface FastifyInstance {
    appEnv: AppEnv;
    apiKeyStore: ApiKeyStore;
    piAdapter: PiSessionAdapter;
    sessionPersistence: SessionPersistence;
    sessionRunManager: SessionRunManager;
  }
}
