import type { FastifyInstance } from "fastify";

export async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/health",
    {
      schema: {
        tags: ["health"],
        summary: "Health check",
        description: "Public endpoint to verify service availability.",
        response: {
          200: {
            type: "object",
            required: ["ok", "service", "timestamp"],
            properties: {
              ok: { type: "boolean", examples: [true] },
              service: { type: "string", examples: ["pi-http-server"] },
              timestamp: { type: "string", format: "date-time", examples: ["2026-04-18T16:15:00.000Z"] },
            },
          },
        },
      },
    },
    async () => {
      return {
        ok: true,
        service: "pi-http-server",
        timestamp: new Date().toISOString(),
      };
    },
  );
}
