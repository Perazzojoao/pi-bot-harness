import { z } from "zod";

export const sessionIdParamSchema = z.object({
  sessionId: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/),
});

export const createSessionSchema = z.object({
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const sendMessageSchema = z.object({
  role: z.enum(["user", "system"]).default("user"),
  content: z.string().min(1).max(20_000),
});

export const abortSessionSchema = z.object({
  reason: z.string().max(200).optional(),
});

export const wsClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("message"),
    payload: z.object({
      role: z.enum(["user", "system"]).default("user"),
      content: z.string().min(1).max(20_000),
    }),
  }),
  z.object({
    type: z.literal("abort"),
    payload: z.object({
      reason: z.string().max(200).optional(),
    }).optional(),
  }),
  z.object({
    type: z.literal("ping"),
  }),
]);
