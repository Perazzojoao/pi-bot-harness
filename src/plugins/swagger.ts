import { readFile } from "node:fs/promises";
import path from "node:path";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import type { FastifyInstance } from "fastify";
import type { AppEnv } from "../config/env.js";

const websocketPathDoc = {
  get: {
    tags: ["websocket"],
    summary: "WebSocket session stream upgrade",
    description: `WebSocket upgrade endpoint for real-time agent streaming.

Authentication during handshake:
- x-api-key header OR Authorization: Bearer <api-key>
- optional ?apiKey=... only if ALLOW_WS_QUERY_API_KEY=true

Client -> Server messages (JSON):
- {"type":"message","payload":{"role":"user"|"system","content":"..."}}
- {"type":"abort","payload":{"reason":"optional"}}
- {"type":"ping"}

Server -> Client events (JSON):
- {"type":"ready","sessionId":"..."}
- {"type":"status","data":"streaming|aborted|idle|ended"}
- {"type":"delta","data":"partial chunk"}
- {"type":"thinking_start","data":"<contentIndex>"}
- {"type":"thinking_delta","data":"partial reasoning chunk"}
- {"type":"thinking_end","data":"<contentIndex>"}
- {"type":"toolcall_start","data":"{\"contentIndex\":0,\"id\":\"...\",\"name\":\"...\"}"}
- {"type":"toolcall_delta","data":"partial tool arguments json"}
- {"type":"toolcall_end","data":"{\"contentIndex\":0,\"id\":\"...\",\"name\":\"...\",\"arguments\":{}}"}
- {"type":"done","data":"completed"}
- {"type":"error","error":{"code":"...","message":"..."}}
- heartbeat ping/pong events`,
    security: [{ ApiKeyAuth: [] }, { BearerAuth: [] }],
    parameters: [
      {
        name: "sessionId",
        in: "path",
        required: true,
        schema: {
          type: "string",
          pattern: "^[a-zA-Z0-9_-]+$",
          minLength: 1,
          maxLength: 128,
          example: "a1b2c3d4",
        },
      },
      {
        name: "apiKey",
        in: "query",
        required: false,
        schema: { type: "string", example: "pk_live_xxx" },
        description: "Optional compatibility API key query param (disabled by default; controlled by ALLOW_WS_QUERY_API_KEY).",
      },
    ],
    responses: {
      101: {
        description: "Switching Protocols (successful WebSocket upgrade)",
      },
      400: {
        description: "Non-upgrade HTTP call to websocket endpoint",
      },
      401: { description: "Unauthorized" },
      404: { description: "Session not found" },
    },
  },
} as const;

const swaggerUiStaticRoot = path.join(process.cwd(), "node_modules", "@fastify", "swagger-ui", "static");

const staticAssets: Array<{ file: string; contentType: string }> = [
  { file: "swagger-ui.css", contentType: "text/css; charset=utf-8" },
  { file: "index.css", contentType: "text/css; charset=utf-8" },
  { file: "swagger-ui-bundle.js", contentType: "application/javascript; charset=utf-8" },
  { file: "swagger-ui-standalone-preset.js", contentType: "application/javascript; charset=utf-8" },
  { file: "swagger-ui.js", contentType: "application/javascript; charset=utf-8" },
  { file: "favicon-32x32.png", contentType: "image/png" },
  { file: "favicon-16x16.png", contentType: "image/png" },
  { file: "logo.svg", contentType: "image/svg+xml" },
  { file: "oauth2-redirect.js", contentType: "application/javascript; charset=utf-8" },
  { file: "oauth2-redirect.html", contentType: "text/html; charset=utf-8" },
];

export async function registerSwaggerDocs(app: FastifyInstance, env: AppEnv): Promise<void> {
  if (env.NODE_ENV !== "development") return;

  const docsServerUrl = env.DOCS_SERVER_URL?.trim() || "/";

  await app.register(swagger, {
    openapi: {
      openapi: "3.0.3",
      info: {
        title: "Pi HTTP Server API",
        description:
          "HTTP + WebSocket gateway para sessões de agente Pi com autenticação por API key e isolamento multi-tenant.",
        version: "0.1.0",
      },
      servers: [{ url: docsServerUrl, description: "Swagger Try it out base URL" }],
      tags: [
        { name: "health", description: "Service health endpoints" },
        { name: "sessions", description: "Session lifecycle and messaging APIs" },
        { name: "websocket", description: "WebSocket upgrade endpoint and protocol" },
      ],
      components: {
        securitySchemes: {
          ApiKeyAuth: {
            type: "apiKey",
            in: "header",
            name: "x-api-key",
            description: "Primary API key auth header",
          },
          BearerAuth: {
            type: "http",
            scheme: "bearer",
            description: "Alternative bearer token using API key as token",
          },
        },
      },
    },
    transformObject: (documentObject) => {
      if ("openapiObject" in documentObject) {
        const document = documentObject.openapiObject as Record<string, any>;
        document.paths ??= {};
        document.paths["/v1/ws/sessions/{sessionId}"] = websocketPathDoc;
        return document;
      }

      return documentObject.swaggerObject;
    },
  });

  await app.register(swaggerUi, {
    routePrefix: "/docs",
    indexPrefix: env.DOCS_INDEX_PREFIX || "",
    uiConfig: {
      docExpansion: "list",
      deepLinking: true,
      displayRequestDuration: true,
    },
    staticCSP: false,
  });

  // Workaround for swagger-ui static wildcard mismatch under some Fastify setups.
  // Explicit routes ensure assets are always reachable at /docs/static/*.
  for (const asset of staticAssets) {
    const routePath = `/docs/static/${asset.file}`;
    if (app.hasRoute({ method: "GET", url: routePath })) continue;

    app.get(routePath, { schema: { hide: true } }, async (_request, reply) => {
      const fileBuffer = await readFile(path.join(swaggerUiStaticRoot, asset.file));
      return reply.header("content-type", asset.contentType).send(fileBuffer);
    });
  }
}
