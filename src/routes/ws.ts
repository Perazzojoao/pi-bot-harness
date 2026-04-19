import type { FastifyInstance, FastifyRequest } from "fastify";
import type WebSocket from "ws";
import { authenticateApiKey } from "../middleware/auth.js";
import { SessionBusyError } from "../services/session-run-manager.js";
import { normalizeProviderError } from "../utils/provider-error.js";
import { sessionIdParamSchema, wsClientMessageSchema } from "../utils/validation.js";

function socketSend(socket: WebSocket, payload: unknown): void {
  if (socket.readyState === 1) {
    socket.send(JSON.stringify(payload));
  }
}

function getClientIp(request: FastifyRequest): string {
  return (request.headers["x-forwarded-for"] as string | undefined)?.split(",")[0]?.trim() || request.ip;
}

function sendWsError(
  socket: WebSocket,
  error: { code: string; message: string; details?: unknown },
  context?: { sessionId?: string; runId?: string },
): void {
  socketSend(socket, {
    type: "error",
    error: {
      code: error.code,
      message: error.message?.trim() || "Unknown websocket error",
      ...(error.details === undefined ? {} : { details: error.details }),
    },
    ...(context?.sessionId ? { sessionId: context.sessionId } : {}),
    ...(context?.runId ? { runId: context.runId } : {}),
  });
}

export async function websocketRoutes(app: FastifyInstance): Promise<void> {
  const connectionsByApiKey = new Map<string, number>();
  const connectionsByIp = new Map<string, number>();

  app.route({
    method: "GET",
    url: "/v1/ws/sessions/:sessionId",
    schema: {
      hide: true,
    },
    preValidation: async (request, reply) => {
      const allowQuery = app.appEnv.ALLOW_WS_QUERY_API_KEY;
      const authenticated = await authenticateApiKey(request, reply, { allowQuery });
      if (!authenticated) return;
      request.wsClientIp = getClientIp(request);
    },
    handler: () => {
      // HTTP fallback is handled by @fastify/websocket internals during upgrade path.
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
        sendWsError(socket, { code: "WS_LIMIT", message: "Too many websocket connections for API key" });
        socket.close(1013, "ws-key-limit");
        return;
      }

      const ipCount = connectionsByIp.get(clientIp) ?? 0;
      if (ipCount >= app.appEnv.WS_MAX_CONNECTIONS_PER_IP) {
        sendWsError(socket, { code: "WS_LIMIT", message: "Too many websocket connections for IP" });
        socket.close(1013, "ws-ip-limit");
        return;
      }

      connectionsByApiKey.set(apiKey.id, keyCount + 1);
      connectionsByIp.set(clientIp, ipCount + 1);

      let idleTimer: NodeJS.Timeout | undefined;
      let heartbeatTimer: NodeJS.Timeout | undefined;
      let unsubscribeFromRunBus: (() => void) | undefined;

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
        unsubscribeFromRunBus?.();
      };

      const resetIdleTimer = (): void => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          sendWsError(socket, { code: "WS_IDLE_TIMEOUT", message: "Idle timeout" });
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
        sendWsError(socket, { code: "VALIDATION_ERROR", message: "Invalid session id" });
        socket.close(1008, "invalid-session");
        return;
      }

      const sessionId = paramsResult.data.sessionId;
      void app.piAdapter.getSession(sessionId).then((session) => {
        if (!session || session.ownerApiKeyId !== apiKey.id) {
          sendWsError(socket, { code: "NOT_FOUND", message: "Session not found" }, { sessionId });
          socket.close(1008, "session-not-found");
          return;
        }

        unsubscribeFromRunBus = app.sessionRunManager.subscribe(sessionId, (event) => {
          if (event.type === "error") {
            const mapped = normalizeProviderError(new Error(event.data));
            sendWsError(
              socket,
              {
                code: mapped.code,
                message: mapped.message,
                ...(mapped.details ? { details: mapped.details } : {}),
              },
              { sessionId: event.sessionId, runId: event.runId },
            );
            return;
          }

          if (!app.appEnv.THINKING_ENABLED && (event.type === "thinking_start" || event.type === "thinking_delta" || event.type === "thinking_end")) {
            return;
          }

          if (!app.appEnv.TOOL_CALL_ENABLED && (event.type === "toolcall_start" || event.type === "toolcall_delta" || event.type === "toolcall_end")) {
            return;
          }

          socketSend(socket, {
            type: event.type,
            data: event.data,
            runId: event.runId,
            sessionId: event.sessionId,
          });
        });

        socketSend(socket, { type: "ready", sessionId });

        socket.on("message", (raw) => {
          resetIdleTimer();

          const byteLength = Buffer.byteLength(raw.toString("utf8"), "utf8");
          if (byteLength > app.appEnv.WS_MAX_PAYLOAD_BYTES) {
            sendWsError(socket, { code: "PAYLOAD_TOO_LARGE", message: "Websocket payload too large" }, { sessionId });
            socket.close(1009, "payload-too-large");
            return;
          }

          let parsed: unknown;
          try {
            parsed = JSON.parse(raw.toString("utf8"));
          } catch {
            sendWsError(socket, { code: "BAD_JSON", message: "Payload must be valid JSON" }, { sessionId });
            return;
          }

          const input = wsClientMessageSchema.safeParse(parsed);
          if (!input.success) {
            sendWsError(socket, { code: "VALIDATION_ERROR", message: "Invalid websocket message shape" }, { sessionId });
            return;
          }

          if (input.data.type === "ping") {
            socketSend(socket, { type: "pong", ts: Date.now() });
            return;
          }

          if (input.data.type === "abort") {
            void app.piAdapter.abortSession(sessionId, input.data.payload?.reason).then((updated) => {
              if (!updated || updated.ownerApiKeyId !== apiKey.id) {
                sendWsError(socket, { code: "NOT_FOUND", message: "Session not found" }, { sessionId });
                return;
              }

              socketSend(socket, { type: "status", data: updated.status });
            });
            return;
          }

          if (input.data.type === "message") {
            const { role, content } = input.data.payload;

            void app.piAdapter.getSession(sessionId).then((currentSession) => {
              if (!currentSession || currentSession.ownerApiKeyId !== apiKey.id) {
                sendWsError(socket, { code: "NOT_FOUND", message: "Session not found" }, { sessionId });
                return;
              }

              if (currentSession.status === "ended") {
                sendWsError(socket, { code: "SESSION_ENDED", message: "Session has been ended and cannot accept new messages" }, { sessionId });
                return;
              }

              void app.sessionRunManager
                .executeMessage({
                  sessionId,
                  ownerApiKeyId: apiKey.id,
                  role,
                  content,
                  source: "ws",
                })
                .catch((error) => {
                  if (error instanceof SessionBusyError) {
                    sendWsError(
                      socket,
                      {
                        code: "SESSION_BUSY",
                        message: "Session is already processing another run",
                        details: {
                          sessionId: error.sessionId,
                          runId: error.runId,
                        },
                      },
                      { sessionId, runId: error.runId },
                    );
                    return;
                  }

                  if ((error as Error).message.toLowerCase().includes("session ended")) {
                    sendWsError(socket, { code: "SESSION_ENDED", message: "Session has been ended and cannot accept new messages" }, { sessionId });
                    return;
                  }

                  request.log.warn({ err: error, sessionId }, "ws-run-execute-failed; awaiting run-bus error event");
                });
            });
          }
        });
      });
    },
  });
}
