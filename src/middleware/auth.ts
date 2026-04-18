import type { FastifyReply, FastifyRequest } from "fastify";

export interface ApiKeyExtractOptions {
  allowQuery?: boolean;
}

export function extractApiKey(request: FastifyRequest, options: ApiKeyExtractOptions = {}): string | undefined {
  const fromHeader = request.headers["x-api-key"];
  if (typeof fromHeader === "string" && fromHeader.trim()) return fromHeader.trim();

  const authHeader = request.headers.authorization;
  if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }

  if (options.allowQuery && typeof request.query === "object" && request.query && "apiKey" in request.query) {
    const queryToken = (request.query as Record<string, unknown>).apiKey;
    if (typeof queryToken === "string" && queryToken.trim()) return queryToken.trim();
  }

  return undefined;
}

export async function authenticateApiKey(
  request: FastifyRequest,
  reply: FastifyReply,
  options: ApiKeyExtractOptions = {},
): Promise<boolean> {
  const apiKey = extractApiKey(request, options);
  if (!apiKey) {
    await reply.code(401).send({
      error: {
        code: "UNAUTHORIZED",
        message: "Missing API key",
      },
    });
    return false;
  }

  const metadata = await request.server.apiKeyStore.verifyAndTouch(apiKey);
  if (!metadata) {
    await reply.code(401).send({
      error: {
        code: "UNAUTHORIZED",
        message: "Invalid API key",
      },
    });
    return false;
  }

  request.apiKey = metadata;
  return true;
}

export async function requireApiKey(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  await authenticateApiKey(request, reply, { allowQuery: false });
}
