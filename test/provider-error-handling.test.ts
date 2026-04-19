import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type WebSocket from "ws";
import { getModel } from "@mariozechner/pi-ai";
import { AuthStorage, ModelRegistry } from "@mariozechner/pi-coding-agent";
import type { AgentSession } from "@mariozechner/pi-coding-agent";
import { buildApp } from "../src/app.js";
import type { AppEnv } from "../src/config/env.js";
import { ApiKeyStore } from "../src/services/api-key-store.js";
import { SdkPiSessionAdapter } from "../src/services/pi/sdk-adapter.js";
import { InMemorySessionPersistence } from "../src/services/session-persistence/in-memory-backend.js";
import type { PiSessionAdapter, PiStreamEvent } from "../src/services/pi/types.js";
import type { MessageRecord, SessionRecord } from "../src/types/api.js";

function makeTestEnv(apiKeysFile: string, overrides: Partial<AppEnv> = {}): AppEnv {
  return {
    NODE_ENV: "test",
    HOST: "127.0.0.1",
    PORT: 0,
    LOG_LEVEL: "silent",
    BODY_LIMIT_BYTES: 1_048_576,
    CORS_ORIGINS: "*",
    API_KEYS_FILE: apiKeysFile,
    RATE_LIMIT_MAX: 1000,
    RATE_LIMIT_WINDOW_MS: 60_000,
    PI_ADAPTER_MODE: "mock",
    PI_PROVIDER: "openai",
    PI_MODEL: "gpt-5.4",
    PI_MODELS_JSON_PATH: undefined,
    IS_LOCAL_LLM: false,
    PI_CWD: process.cwd(),
    ALLOW_WS_QUERY_API_KEY: false,
    WS_MAX_PAYLOAD_BYTES: 65_536,
    SESSION_PERSISTENCE_BACKEND: "local",
    SESSIONS_DATA_DIR: join(apiKeysFile, "..", "sessions"),
    WS_MAX_CONNECTIONS_PER_API_KEY: 10,
    WS_MAX_CONNECTIONS_PER_IP: 20,
    WS_IDLE_TIMEOUT_MS: 60_000,
    WS_HEARTBEAT_INTERVAL_MS: 15_000,
    THINKING_ENABLED: true,
    TOOL_CALL_ENABLED: true,
    DOCS_INDEX_PREFIX: "",
    DOCS_SERVER_URL: undefined,
    ...overrides,
  };
}

class ProviderFailureAdapter implements PiSessionAdapter {
  private readonly sessions = new Map<string, { session: SessionRecord; messages: MessageRecord[] }>();

  async createSession(input: { ownerApiKeyId: string; metadata?: Record<string, unknown> }): Promise<SessionRecord> {
    const now = new Date().toISOString();
    const session: SessionRecord = {
      id: Math.random().toString(36).slice(2, 10),
      ownerApiKeyId: input.ownerApiKeyId,
      status: "idle",
      createdAt: now,
      updatedAt: now,
      ...(input.metadata ? { metadata: input.metadata } : {}),
    };
    this.sessions.set(session.id, { session, messages: [] });
    return session;
  }

  async listSessions(ownerApiKeyId: string): Promise<SessionRecord[]> {
    return [...this.sessions.values()].map((entry) => entry.session).filter((session) => session.ownerApiKeyId === ownerApiKeyId);
  }

  async getSession(sessionId: string): Promise<SessionRecord | undefined> {
    return this.sessions.get(sessionId)?.session;
  }

  async listMessages(sessionId: string): Promise<MessageRecord[]> {
    return this.sessions.get(sessionId)?.messages ?? [];
  }

  async sendMessage(): Promise<MessageRecord[]> {
    throw new Error("Not implemented");
  }

  async streamMessage(input: {
    sessionId: string;
    role: "user" | "system";
    content: string;
    onEvent: (event: PiStreamEvent) => void;
  }): Promise<void> {
    const entry = this.sessions.get(input.sessionId);
    if (!entry) throw new Error("Session not found");

    entry.messages.push({
      id: `u-${Date.now()}`,
      sessionId: input.sessionId,
      role: input.role,
      content: input.content,
      createdAt: new Date().toISOString(),
    });

    if (input.content.includes("rate-limit")) {
      input.onEvent({ type: "error", data: "Rate limit exceeded" });
      const error = Object.assign(new Error("Rate limit exceeded"), { status: 429 });
      throw error;
    }

    input.onEvent({ type: "delta", data: "ok" });
    entry.messages.push({
      id: `a-${Date.now()}`,
      sessionId: input.sessionId,
      role: "assistant",
      content: "ok",
      createdAt: new Date().toISOString(),
    });
    input.onEvent({ type: "done", data: "done-id" });
  }

  async abortSession(sessionId: string): Promise<SessionRecord | undefined> {
    return this.sessions.get(sessionId)?.session;
  }

  async endSession(sessionId: string): Promise<SessionRecord | undefined> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return undefined;
    entry.session.status = "ended";
    return entry.session;
  }
}

async function createFixture(envOverrides: Partial<AppEnv> = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-http-provider-error-test-"));
  const apiKeysFile = join(root, "keys.json");
  const env = makeTestEnv(apiKeysFile, envOverrides);
  const apiKeyStore = new ApiKeyStore(apiKeysFile);
  const piAdapter = new ProviderFailureAdapter();
  const app = await buildApp({ env, apiKeyStore, piAdapter });
  await app.ready();

  return {
    app,
    apiKeyStore,
    cleanup: async () => {
      await app.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe("provider error handling", () => {
  it("maps provider rate limit error to HTTP 429 with explicit code", async () => {
    const fixture = await createFixture();

    try {
      const key = await fixture.apiKeyStore.create("tenant-a");
      const createSessionRes = await fixture.app.inject({
        method: "POST",
        url: "/v1/sessions",
        headers: { "x-api-key": key.plaintextKey, "content-type": "application/json" },
        payload: {},
      });
      const sessionId = createSessionRes.json().data.id as string;

      const post = await fixture.app.inject({
        method: "POST",
        url: `/v1/sessions/${sessionId}/messages`,
        headers: { "x-api-key": key.plaintextKey, "content-type": "application/json" },
        payload: { role: "user", content: "trigger-rate-limit" },
      });

      expect(post.statusCode).toBe(429);
      expect(post.json().error.code).toBe("PROVIDER_RATE_LIMIT");
      expect(post.json().error.message).toMatch(/rate limit/i);

      const list = await fixture.app.inject({
        method: "GET",
        url: `/v1/sessions/${sessionId}/messages`,
        headers: { "x-api-key": key.plaintextKey },
      });
      const messages = list.json().data as MessageRecord[];
      expect(messages.some((message) => message.role === "assistant" && message.content.trim().length === 0)).toBe(false);
      expect(messages.some((message) => message.role === "reasoning" || message.role === "tool_call")).toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it("emits standardized WS error payload for provider failures", async () => {
    const fixture = await createFixture();

    try {
      const key = await fixture.apiKeyStore.create("tenant-a");
      const createSessionRes = await fixture.app.inject({
        method: "POST",
        url: "/v1/sessions",
        headers: { "x-api-key": key.plaintextKey, "content-type": "application/json" },
        payload: {},
      });
      const sessionId = createSessionRes.json().data.id as string;

      const ws = await fixture.app.injectWS(`/v1/ws/sessions/${sessionId}`, {
        headers: { "x-api-key": key.plaintextKey },
      });

      const events: Record<string, unknown>[] = [];
      const onMessage = (raw: WebSocket.RawData) => {
        const event = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        events.push(event);
      };
      ws.on("message", onMessage);

      ws.send(JSON.stringify({ type: "message", payload: { role: "user", content: "ws-rate-limit" } }));

      const errorEvent = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Timed out waiting for WS error event")), 3000);

        const poll = () => {
          const found = events.find((event) => event.type === "error");
          if (found) {
            clearTimeout(timeout);
            resolve(found);
            return;
          }
          setTimeout(poll, 10);
        };

        poll();
      });

      await new Promise((resolve) => setTimeout(resolve, 200));

      const errorEvents = events.filter((event) => event.type === "error");
      expect(errorEvents).toHaveLength(1);
      expect(errorEvent.type).toBe("error");
      expect(errorEvent.sessionId).toBe(sessionId);
      expect(typeof errorEvent.runId).toBe("string");
      expect(errorEvent.data).toBeUndefined();
      expect(errorEvent.error).toBeDefined();

      const errorBody = errorEvent.error as Record<string, unknown>;
      expect(typeof errorBody.code).toBe("string");
      expect(String(errorBody.code).length).toBeGreaterThan(0);
      expect(typeof errorBody.message).toBe("string");
      expect(String(errorBody.message).trim().length).toBeGreaterThan(0);

      ws.off("message", onMessage);
      ws.terminate();
    } finally {
      await fixture.cleanup();
    }
  });

  it("sdk adapter rethrows provider failure and does not persist empty assistant message", async () => {
    const authStorage = AuthStorage.inMemory();
    const modelRegistry = ModelRegistry.inMemory(authStorage);
    const model = getModel("openai", "gpt-5.4");
    if (!model) throw new Error("Expected built-in model openai/gpt-5.4 to exist in test runtime");

    const persistence = new InMemorySessionPersistence();
    const adapter = new SdkPiSessionAdapter({
      model,
      cwd: process.cwd(),
      authStorage,
      modelRegistry,
      persistence,
      thinkingEnabled: true,
      toolCallEnabled: true,
    });

    const sessionId = "sdk-test-session";
    const fakeAgent = {
      subscribe: () => () => {},
      prompt: async () => {
        throw Object.assign(new Error("Rate limit exceeded"), { status: 429 });
      },
      getLastAssistantText: () => "",
      abort: async () => {},
      dispose: () => {},
    } as unknown as AgentSession;

    await persistence.createSession({
      id: sessionId,
      ownerApiKeyId: "owner",
      status: "idle",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    (adapter as unknown as { runtimeSessions: Map<string, unknown> }).runtimeSessions.set(sessionId, {
      agent: fakeAgent,
    });

    const events: PiStreamEvent[] = [];
    await expect(
      adapter.streamMessage({
        sessionId,
        role: "user",
        content: "hello",
        onEvent: (event) => events.push(event),
      }),
    ).rejects.toThrow(/rate limit/i);

    const messages = await adapter.listMessages(sessionId);
    expect(messages.some((message) => message.role === "assistant")).toBe(false);
    expect(messages.some((message) => message.role === "reasoning" || message.role === "tool_call")).toBe(false);
    expect(events.some((event) => event.type === "error" && event.data.trim().length > 0)).toBe(true);
  });
});
