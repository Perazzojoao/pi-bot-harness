import type { FastifyInstance, FastifyRequest } from "fastify";
import type WebSocket from "ws";
import { authenticateApiKey } from "../middleware/auth.js";
import { sessionIdParamSchema, wsClientMessageSchema } from "../utils/validation.js";

function socketSend(socket: WebSocket, payload: unknown): void {
  if (socket.readyState === socket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

function getClientIp(request: FastifyRequest): string {
  return (request.headers["x-forwarded-for"] as string | undefined)?.split(",")[0]?.trim() || request.ip;
}

export async function websocketRoutes(app: FastifyInstance): Promise<void> {
  const connectionsByApiKey = new Map<string, number>();
  const connectionsByIp = new Map<string, number>();

  app.route({
    method: "GET",
    url: "/v1/ws/sessions/:sessionId",
    websocket: true,
    schema: {
      hide: true,
    },
    preValidation: async (request, reply) => {
      const allowQuery = app.appEnv.ALLOW_WS_QUERY_API_KEY;
      const authenticated = await authenticateApiKey(request, reply, { allowQuery });
      if (!authenticated) return;
      request.wsClientIp = getClientIp(request);
    },
    handler: (_request, reply) => {
      void reply.code(400).send({ error: { code: "BAD_REQUEST", message: "Expected websocket upgrade" } });
    },
    wsHandler: (socket, request) => {
      const apiKey = request.apiKey;
      const clientIp = request.wsClientIp ?? request.ip;

      if (!apiKey) {
        socket.close(1008, "unauthorized");
        return;
      }

      const keyCount = connectionsByApiKey.get(apiKey.id) ?? 0;
      if (keyCount >= app.appEnv.WS_MAX_CONNECTIONS_PER_API_KEY) {
        socketSend(socket, { type: "error", error: { code: "WS_LIMIT", message: "Too many websocket connections for API key" } });
        socket.close(1013, "ws-key-limit");
        return;
      }

      const ipCount = connectionsByIp.get(clientIp) ?? 0;
      if (ipCount >= app.appEnv.WS_MAX_CONNECTIONS_PER_IP) {
        socketSend(socket, { type: "error", error: { code: "WS_LIMIT", message: "Too many websocket connections for IP" } });
        socket.close(1013, "ws-ip-limit");
        return;
      }

      connectionsByApiKey.set(apiKey.id, keyCount + 1);
      connectionsByIp.set(clientIp, ipCount + 1);

      let idleTimer: NodeJS.Timeout | undefined;
      let heartbeatTimer: NodeJS.Timeout | undefined;

      const cleanup = (): void => {
        const currentByKey = connectionsByApiKey.get(apiKey.id) ?? 1;
        const nextByKey = Math.max(0, currentByKey - 1);
        if (nextByKey === 0) connectionsByApiKey.delete(apiKey.id);
        else connectionsByApiKey.set(apiKey.id, nextByKey);

        const currentByIp = connectionsByIp.get(clientIp) ?? 1;
        const nextByIp = Math.max(0, currentByIp - 1);
        if (nextByIp === 0) connectionsByIp.delete(clientIp);
        else connectionsByIp.set(clientIp, nextByIp);

        if (idleTimer) clearTimeout(idleTimer);
        if (heartbeatTimer) clearInterval(heartbeatTimer);
      };

      const resetIdleTimer = (): void => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          socketSend(socket, { type: "error", error: { code: "WS_IDLE_TIMEOUT", message: "Idle timeout" } });
          socket.close(1001, "idle-timeout");
        }, app.appEnv.WS_IDLE_TIMEOUT_MS);
      };

      resetIdleTimer();
      heartbeatTimer = setInterval(() => {
        socketSend(socket, { type: "ping", ts: Date.now() });
      }, app.appEnv.WS_HEARTBEAT_INTERVAL_MS);

      socket.on("error", (err) => {
        request.log.warn({ err, sessionId: (request.params as Record<string, string>).sessionId }, "ws-socket-error");
      });
      socket.on("close", cleanup);

      const paramsResult = sessionIdParamSchema.safeParse(request.params);
      if (!paramsResult.success) {
        socketSend(socket, {
          type: "error",
          error: { code: "VALIDATION_ERROR", message: "Invalid session id" },
        });
        socket.close(1008, "invalid-session");
        return;
      }

      const sessionId = paramsResult.data.sessionId;
      void app.piAdapter.getSession(sessionId).then((session) => {
        if (!session || session.ownerApiKeyId !== apiKey.id) {
          socketSend(socket, {
            type: "error",
            error: { code: "NOT_FOUND", message: "Session not found" },
          });
          socket.close(1008, "session-not-found");
          return;
        }

        socketSend(socket, { type: "ready", sessionId });

        socket.on("message", (raw) => {
          resetIdleTimer();

          const byteLength = Buffer.byteLength(raw.toString("utf8"), "utf8");
          if (byteLength > app.appEnv.WS_MAX_PAYLOAD_BYTES) {
            socketSend(socket, {
              type: "error",
              error: { code: "PAYLOAD_TOO_LARGE", message: "Websocket payload too large" },
            });
            socket.close(1009, "payload-too-large");
            return;
          }

          let parsed: unknown;
          try {
            parsed = JSON.parse(raw.toString("utf8"));
          } catch {
            socketSend(socket, {
              type: "error",
              error: { code: "BAD_JSON", message: "Payload must be valid JSON" },
            });
            return;
          }

          const input = wsClientMessageSchema.safeParse(parsed);
          if (!input.success) {
            socketSend(socket, {
              type: "error",
              error: { code: "VALIDATION_ERROR", message: "Invalid websocket message shape" },
            });
            return;
          }

          if (input.data.type === "ping") {
            socketSend(socket, { type: "pong", ts: Date.now() });
            return;
          }

          if (input.data.type === "abort") {
            void app.piAdapter.abortSession(sessionId, input.data.payload?.reason).then((updated) => {
              if (!updated || updated.ownerApiKeyId !== apiKey.id) {
                socketSend(socket, {
                  type: "error",
                  error: { code: "NOT_FOUND", message: "Session not found" },
                });
                return;
              }

              socketSend(socket, { type: "status", data: updated.status });
            });
            return;
          }

          void app.piAdapter
            .streamMessage({
              sessionId,
              role: input.data.payload.role,
              content: input.data.payload.content,
              onEvent: (event) => socketSend(socket, event),
            })
            .catch((error) => {
              const message = (error as Error).message;
              socketSend(socket, {
                type: "error",
                error: {
                  code: message.toLowerCase().includes("session ended") ? "SESSION_ENDED" : "STREAM_FAILED",
                  message,
                },
              });
            });
        });
      });
    },
  });
}
