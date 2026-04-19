import type { FastifyInstance, FastifyRequest } from "fastify";
import { ZodError } from "zod";
import {
  apiErrorSchema,
  authSecurity,
  messagesDataResponseSchema,
  sessionDataResponseSchema,
  sessionsDataResponseSchema,
} from "../plugins/openapi-schemas.js";
import { sendError } from "../utils/http.js";
import {
  abortSessionSchema,
  createSessionSchema,
  sendMessageSchema,
  sessionIdParamSchema,
} from "../utils/validation.js";
import { SessionBusyError } from "../services/session-run-manager.js";
import { normalizeProviderError } from "../utils/provider-error.js";

const sessionIdParamsJsonSchema = {
  type: "object",
  required: ["sessionId"],
  properties: {
    sessionId: {
      type: "string",
      pattern: "^[a-zA-Z0-9_-]+$",
      minLength: 1,
      maxLength: 128,
      examples: ["a1b2c3d4"],
    },
  },
} as const;

async function getOwnedSessionOrReply(
  app: FastifyInstance,
  request: FastifyRequest,
  sessionId: string,
): Promise<Awaited<ReturnType<typeof app.piAdapter.getSession>> | undefined> {
  const session = await app.piAdapter.getSession(sessionId);
  if (!session) return undefined;
  if (!request.apiKey || session.ownerApiKeyId !== request.apiKey.id) return undefined;
  return session;
}

function isSessionEndedError(error: unknown): boolean {
  return error instanceof Error && error.message.toLowerCase().includes("session ended");
}

export async function sessionRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/v1/sessions",
    {
      schema: {
        tags: ["sessions"],
        summary: "List sessions for authenticated tenant",
        description: "Returns only sessions owned by the API key owner (multi-tenant isolation).",
        security: authSecurity,
        response: {
          200: sessionsDataResponseSchema,
          401: apiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      if (!request.apiKey) return sendError(reply, 401, "UNAUTHORIZED", "Missing API key context");
      const sessions = await app.piAdapter.listSessions(request.apiKey.id);
      return reply.send({ data: sessions });
    },
  );

  app.post(
    "/v1/sessions",
    {
      schema: {
        tags: ["sessions"],
        summary: "Create session",
        description: "Creates a new session linked to the authenticated API key owner.",
        security: authSecurity,
        body: {
          type: "object",
          properties: {
            metadata: {
              type: "object",
              additionalProperties: true,
              examples: [{ source: "curl", project: "billing-assistant" }],
            },
          },
          examples: [{ metadata: { source: "curl", project: "billing-assistant" } }],
        },
        response: {
          201: sessionDataResponseSchema,
          400: apiErrorSchema,
          401: apiErrorSchema,
          500: apiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      try {
        if (!request.apiKey) return sendError(reply, 401, "UNAUTHORIZED", "Missing API key context");
        const payload = createSessionSchema.parse(request.body ?? {});
        const session = await app.piAdapter.createSession({
          ownerApiKeyId: request.apiKey.id,
          ...(payload.metadata ? { metadata: payload.metadata } : {}),
        });
        return reply.code(201).send({ data: session });
      } catch (error) {
        if (error instanceof ZodError) {
          return sendError(reply, 400, "VALIDATION_ERROR", "Invalid session payload", error.flatten());
        }
        return sendError(reply, 500, "INTERNAL_ERROR", "Failed to create session");
      }
    },
  );

  app.get(
    "/v1/sessions/:sessionId",
    {
      schema: {
        tags: ["sessions"],
        summary: "Get session by ID",
        description: "Retrieves session details if session belongs to authenticated owner; otherwise returns 404.",
        security: authSecurity,
        params: sessionIdParamsJsonSchema,
        response: {
          200: sessionDataResponseSchema,
          400: apiErrorSchema,
          401: apiErrorSchema,
          404: apiErrorSchema,
          500: apiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      try {
        const { sessionId } = sessionIdParamSchema.parse(request.params);
        const session = await getOwnedSessionOrReply(app, request, sessionId);
        if (!session) return sendError(reply, 404, "NOT_FOUND", "Session not found");
        return reply.send({ data: session });
      } catch (error) {
        if (error instanceof ZodError) {
          return sendError(reply, 400, "VALIDATION_ERROR", "Invalid session ID", error.flatten());
        }
        return sendError(reply, 500, "INTERNAL_ERROR", "Failed to read session");
      }
    },
  );

  app.get(
    "/v1/sessions/:sessionId/messages",
    {
      schema: {
        tags: ["sessions"],
        summary: "List session messages",
        description: "Returns ordered messages from a tenant-owned session.",
        security: authSecurity,
        params: sessionIdParamsJsonSchema,
        response: {
          200: messagesDataResponseSchema,
          400: apiErrorSchema,
          401: apiErrorSchema,
          404: apiErrorSchema,
          500: apiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      try {
        const { sessionId } = sessionIdParamSchema.parse(request.params);
        const session = await getOwnedSessionOrReply(app, request, sessionId);
        if (!session) return sendError(reply, 404, "NOT_FOUND", "Session not found");

        const messages = await app.piAdapter.listMessages(sessionId);
        return reply.send({ data: messages });
      } catch (error) {
        if (error instanceof ZodError) {
          return sendError(reply, 400, "VALIDATION_ERROR", "Invalid session ID", error.flatten());
        }
        return sendError(reply, 500, "INTERNAL_ERROR", "Failed to list messages");
      }
    },
  );

  app.post(
    "/v1/sessions/:sessionId/messages",
    {
      schema: {
        tags: ["sessions"],
        summary: "Send message to session",
        description:
          "Adds a user/system message to an owned session and returns created user+assistant messages. Returns 409 for ended sessions.",
        security: authSecurity,
        params: sessionIdParamsJsonSchema,
        body: {
          type: "object",
          required: ["content"],
          properties: {
            role: { type: "string", enum: ["user", "system"], default: "user", examples: ["user"] },
            content: { type: "string", minLength: 1, maxLength: 20000, examples: ["Resuma os próximos passos."] },
          },
          examples: [{ role: "user", content: "Resuma os próximos passos." }],
        },
        response: {
          201: messagesDataResponseSchema,
          400: apiErrorSchema,
          401: apiErrorSchema,
          404: apiErrorSchema,
          409: {
            ...apiErrorSchema,
            properties: {
              error: {
                ...apiErrorSchema.properties.error,
                properties: {
                  ...apiErrorSchema.properties.error.properties,
                  code: { type: "string", examples: ["SESSION_ENDED", "SESSION_BUSY"] },
                  message: {
                    type: "string",
                    examples: [
                      "Session has been ended and cannot accept new messages",
                      "Session is already processing another run",
                    ],
                  },
                },
              },
            },
          },
          429: apiErrorSchema,
          502: apiErrorSchema,
          503: apiErrorSchema,
          504: apiErrorSchema,
          500: apiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      try {
        const { sessionId } = sessionIdParamSchema.parse(request.params);
        const payload = sendMessageSchema.parse(request.body);
        const session = await getOwnedSessionOrReply(app, request, sessionId);
        if (!session) return sendError(reply, 404, "NOT_FOUND", "Session not found");
        if (!request.apiKey) return sendError(reply, 401, "UNAUTHORIZED", "Missing API key context");
        if (session.status === "ended") {
          return sendError(reply, 409, "SESSION_ENDED", "Session has been ended and cannot accept new messages");
        }

        const { messages } = await app.sessionRunManager.executeMessage({
          sessionId,
          ownerApiKeyId: request.apiKey.id,
          role: payload.role,
          content: payload.content,
          source: "http",
        });
        return reply.code(201).send({ data: messages });
      } catch (error) {
        if (error instanceof ZodError) {
          return sendError(reply, 400, "VALIDATION_ERROR", "Invalid message payload", error.flatten());
        }
        if (isSessionEndedError(error)) {
          return sendError(reply, 409, "SESSION_ENDED", "Session has been ended and cannot accept new messages");
        }
        if (error instanceof SessionBusyError) {
          return sendError(reply, 409, "SESSION_BUSY", "Session is already processing another run", {
            sessionId: error.sessionId,
            runId: error.runId,
          });
        }

        const mapped = normalizeProviderError(error);
        request.log.error({ err: error, mapped }, "send-message-failed");
        return sendError(reply, mapped.httpStatus, mapped.code, mapped.message, mapped.details);
      }
    },
  );

  app.post(
    "/v1/sessions/:sessionId/abort",
    {
      schema: {
        tags: ["sessions"],
        summary: "Abort session execution",
        description: "Aborts current generation/stream for an owned session.",
        security: authSecurity,
        params: sessionIdParamsJsonSchema,
        body: {
          type: "object",
          properties: {
            reason: { type: "string", maxLength: 200, examples: ["user_cancelled"] },
          },
          examples: [{ reason: "user_cancelled" }],
        },
        response: {
          200: sessionDataResponseSchema,
          400: apiErrorSchema,
          401: apiErrorSchema,
          404: apiErrorSchema,
          500: apiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      try {
        const { sessionId } = sessionIdParamSchema.parse(request.params);
        const payload = abortSessionSchema.parse(request.body ?? {});
        const session = await getOwnedSessionOrReply(app, request, sessionId);
        if (!session) return sendError(reply, 404, "NOT_FOUND", "Session not found");
        const updated = await app.piAdapter.abortSession(sessionId, payload.reason);
        if (!updated) return sendError(reply, 404, "NOT_FOUND", "Session not found");
        return reply.send({ data: updated });
      } catch (error) {
        if (error instanceof ZodError) {
          return sendError(reply, 400, "VALIDATION_ERROR", "Invalid abort payload", error.flatten());
        }
        return sendError(reply, 500, "INTERNAL_ERROR", "Failed to abort session");
      }
    },
  );

  app.post(
    "/v1/sessions/:sessionId/end",
    {
      schema: {
        tags: ["sessions"],
        summary: "End session permanently",
        description: "Marks owned session as ended. Ended sessions reject new messages.",
        security: authSecurity,
        params: sessionIdParamsJsonSchema,
        response: {
          200: sessionDataResponseSchema,
          400: apiErrorSchema,
          401: apiErrorSchema,
          404: apiErrorSchema,
          500: apiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      try {
        const { sessionId } = sessionIdParamSchema.parse(request.params);
        const session = await getOwnedSessionOrReply(app, request, sessionId);
        if (!session) return sendError(reply, 404, "NOT_FOUND", "Session not found");
        const updated = await app.piAdapter.endSession(sessionId);
        if (!updated) return sendError(reply, 404, "NOT_FOUND", "Session not found");
        return reply.send({ data: updated });
      } catch (error) {
        if (error instanceof ZodError) {
          return sendError(reply, 400, "VALIDATION_ERROR", "Invalid session ID", error.flatten());
        }
        return sendError(reply, 500, "INTERNAL_ERROR", "Failed to end session");
      }
    },
  );
}
