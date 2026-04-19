import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import { loadEnv, parseCorsOrigins, resolveAppPath, type AppEnv } from "./config/env.js";
import { requireApiKey } from "./middleware/auth.js";
import { healthRoutes } from "./routes/health.js";
import { registerSwaggerDocs } from "./plugins/swagger.js";
import { sessionRoutes } from "./routes/sessions.js";
import { websocketRoutes } from "./routes/ws.js";
import { ApiKeyStore } from "./services/api-key-store.js";
import { createPiAdapter } from "./services/pi/factory.js";
import type { PiSessionAdapter } from "./services/pi/types.js";
import { createSessionPersistence } from "./services/session-persistence/factory.js";
import type { SessionPersistence } from "./services/session-persistence/types.js";
import { SessionRunManager } from "./services/session-run-manager.js";

interface BuildAppOptions {
  env?: AppEnv;
  apiKeyStore?: ApiKeyStore;
  piAdapter?: PiSessionAdapter;
  sessionPersistence?: SessionPersistence;
}

const PUBLIC_PATHS = ["/health"];

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const env = options.env ?? loadEnv();
  if (env.NODE_ENV === "production" && env.CORS_ORIGINS.trim() === "*") {
    throw new Error("CORS_ORIGINS cannot be '*' in production");
  }

  const apiKeysFilePath = resolveAppPath(env.API_KEYS_FILE);
  const sessionsDataDir = resolveAppPath(env.SESSIONS_DATA_DIR);

  const app = Fastify({
    logger: {
      level: env.LOG_LEVEL,
      redact: ["req.headers.authorization", "req.headers.x-api-key", "req.query.apiKey"],
    },
    bodyLimit: env.BODY_LIMIT_BYTES,
    disableRequestLogging: env.NODE_ENV === "production",
    trustProxy: false,
  });

  app.decorate("appEnv", env);
  app.decorate("apiKeyStore", options.apiKeyStore ?? new ApiKeyStore(apiKeysFilePath));

  const sessionPersistence = options.sessionPersistence ?? createSessionPersistence({ ...env, SESSIONS_DATA_DIR: sessionsDataDir }, app.log);
  app.decorate("sessionPersistence", sessionPersistence);

  const piAdapter = options.piAdapter ?? (await createPiAdapter({ ...env, SESSIONS_DATA_DIR: sessionsDataDir }, app.log, sessionPersistence));
  app.decorate("piAdapter", piAdapter);
  app.decorate("sessionRunManager", new SessionRunManager(piAdapter, app.log));

  await app.register(websocket, {
    options: {
      maxPayload: env.WS_MAX_PAYLOAD_BYTES,
    },
  });

  await registerSwaggerDocs(app, env);

  await app.register(helmet, {
    contentSecurityPolicy: false,
    global: true,
  });

  await app.register(rateLimit, {
    global: true,
    max: env.RATE_LIMIT_MAX,
    timeWindow: env.RATE_LIMIT_WINDOW_MS,
    skipOnError: true,
  });

  await app.register(cors, {
    origin: parseCorsOrigins(env.CORS_ORIGINS),
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["content-type", "authorization", "x-api-key"],
  });

  app.addHook("onRequest", async (request, reply) => {
    const path = request.url.split("?")[0] ?? request.url;
    if (PUBLIC_PATHS.includes(path)) return;
    if (path.startsWith("/v1/ws/")) return;
    if (env.NODE_ENV === "development" && path.startsWith("/docs")) return;
    await requireApiKey(request, reply);
  });

  app.setErrorHandler((error, request, reply) => {
    request.log.error({ err: error }, "unhandled-error");
    if (!reply.sent) {
      void reply.code(500).send({
        error: {
          code: "INTERNAL_ERROR",
          message: "Internal server error",
        },
      });
    }
  });

  await app.register(healthRoutes);
  await app.register(sessionRoutes);
  await app.register(websocketRoutes);

  return app;
}
