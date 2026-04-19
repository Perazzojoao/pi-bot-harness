import type { FastifyBaseLogger } from "fastify";
import type { AppEnv } from "../../config/env.js";
import { InMemorySessionPersistence } from "./in-memory-backend.js";
import { LocalJsonSessionPersistence } from "./local-json-backend.js";
import type { SessionPersistence } from "./types.js";

export function createSessionPersistence(env: AppEnv, logger: FastifyBaseLogger): SessionPersistence {
  if (env.SESSION_PERSISTENCE_BACKEND === "local") {
    logger.info({ backend: "local", path: env.SESSIONS_DATA_DIR }, "Session persistence backend configured");
    return new LocalJsonSessionPersistence(env.SESSIONS_DATA_DIR);
  }

  logger.warn({ backend: env.SESSION_PERSISTENCE_BACKEND }, "Unknown persistence backend, using in-memory fallback");
  return new InMemorySessionPersistence();
}
