export const sessionSchema = {
  type: "object",
  required: ["id", "ownerApiKeyId", "status", "createdAt", "updatedAt"],
  properties: {
    id: { type: "string", examples: ["a1b2c3d4"] },
    ownerApiKeyId: { type: "string", examples: ["7af12e9f"] },
    status: { type: "string", enum: ["idle", "streaming", "aborted", "ended"], examples: ["idle"] },
    createdAt: { type: "string", format: "date-time", examples: ["2026-04-18T16:10:00.000Z"] },
    updatedAt: { type: "string", format: "date-time", examples: ["2026-04-18T16:10:10.000Z"] },
    metadata: {
      type: "object",
      additionalProperties: true,
      examples: [
        {
          source: "curl",
        },
      ],
    },
  },
} as const;

export const messageSchema = {
  type: "object",
  required: ["id", "sessionId", "role", "content", "createdAt"],
  properties: {
    id: { type: "string", examples: ["m1a2b3"] },
    sessionId: { type: "string", examples: ["a1b2c3d4"] },
    role: { type: "string", enum: ["user", "assistant", "system", "reasoning", "tool_call"], examples: ["user"] },
    content: { type: "string", examples: ["Explique o plano em 3 passos."] },
    createdAt: { type: "string", format: "date-time", examples: ["2026-04-18T16:10:30.000Z"] },
    metadata: {
      type: "object",
      additionalProperties: true,
      examples: [{ streamEventType: "thinking", contentIndex: 0 }],
    },
  },
} as const;

export const apiErrorSchema = {
  type: "object",
  required: ["error"],
  properties: {
    error: {
      type: "object",
      required: ["code", "message"],
      properties: {
        code: { type: "string", examples: ["NOT_FOUND"] },
        message: { type: "string", examples: ["Session not found"] },
        details: { type: ["object", "array", "string", "number", "boolean", "null"] },
      },
    },
  },
} as const;

export const sessionDataResponseSchema = {
  type: "object",
  required: ["data"],
  properties: {
    data: sessionSchema,
  },
} as const;

export const sessionsDataResponseSchema = {
  type: "object",
  required: ["data"],
  properties: {
    data: {
      type: "array",
      items: sessionSchema,
    },
  },
} as const;

export const messagesDataResponseSchema = {
  type: "object",
  required: ["data"],
  properties: {
    data: {
      type: "array",
      items: messageSchema,
    },
  },
} as const;

export const authSecurity = [{ ApiKeyAuth: [] }, { BearerAuth: [] }] as const;
