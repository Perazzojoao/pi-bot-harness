import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import type { AppEnv } from "../src/config/env.js";
import { ApiKeyStore } from "../src/services/api-key-store.js";
import type { PiSessionAdapter, PiStreamEvent } from "../src/services/pi/types.js";
import type { MessageRecord, SessionRecord } from "../src/types/api.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeTestEnv(apiKeysFile: string): AppEnv {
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
    DOCS_INDEX_PREFIX: "",
    DOCS_SERVER_URL: undefined,
  };
}

class Deferred {
  promise: Promise<void>;
  private resolveFn!: () => void;

  constructor() {
    this.promise = new Promise<void>((resolve) => {
      this.resolveFn = resolve;
    });
  }

  resolve(): void {
    this.resolveFn();
  }
}

class DelayedStreamAdapter implements PiSessionAdapter {
  private readonly sessions = new Map<string, { session: SessionRecord; messages: MessageRecord[] }>();
  readonly runStartedBySession = new Map<string, Deferred>();
  readonly runContinueBySession = new Map<string, Deferred>();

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
    this.runStartedBySession.set(session.id, new Deferred());
    this.runContinueBySession.set(session.id, new Deferred());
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

    entry.session.status = "streaming";
    entry.session.updatedAt = new Date().toISOString();

    const user: MessageRecord = {
      id: `u-${Date.now()}`,
      sessionId: input.sessionId,
      role: input.role,
      content: input.content,
      createdAt: new Date().toISOString(),
    };
    entry.messages.push(user);

    this.runStartedBySession.get(input.sessionId)?.resolve();
    await this.runContinueBySession.get(input.sessionId)?.promise;

    await sleep(80);
    input.onEvent({ type: "status", data: "streaming" });
    await sleep(80);
    input.onEvent({ type: "delta", data: "chunk-1" });
    await sleep(80);
    input.onEvent({ type: "delta", data: "chunk-2" });
    await sleep(80);

    const assistant: MessageRecord = {
      id: `a-${Date.now()}`,
      sessionId: input.sessionId,
      role: "assistant",
      content: "chunk-1chunk-2",
      createdAt: new Date().toISOString(),
    };
    entry.messages.push(assistant);

    entry.session.status = "idle";
    entry.session.updatedAt = new Date().toISOString();
    input.onEvent({ type: "done", data: assistant.id });
  }

  async abortSession(sessionId: string): Promise<SessionRecord | undefined> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return undefined;
    entry.session.status = "aborted";
    entry.session.updatedAt = new Date().toISOString();
    return entry.session;
  }

  async endSession(sessionId: string): Promise<SessionRecord | undefined> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return undefined;
    entry.session.status = "ended";
    entry.session.updatedAt = new Date().toISOString();
    return entry.session;
  }
}

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), "pi-http-server-stream-test-"));
  const apiKeysFile = join(root, "keys.json");
  const env = makeTestEnv(apiKeysFile);
  const apiKeyStore = new ApiKeyStore(apiKeysFile);
  const piAdapter = new DelayedStreamAdapter();
  const app = await buildApp({ env, apiKeyStore, piAdapter });
  await app.ready();

  return {
    app,
    apiKeyStore,
    piAdapter,
    cleanup: async () => {
      await app.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe("session run streaming orchestration", () => {
  it("streams HTTP POST run to WS clients connected mid-run", async () => {
    const fixture = await createFixture();
    let socket: WebSocket | undefined;

    try {
      const key = await fixture.apiKeyStore.create("tenant-a");
      const createSessionRes = await fixture.app.inject({
        method: "POST",
        url: "/v1/sessions",
        headers: { "x-api-key": key.plaintextKey, "content-type": "application/json" },
        payload: {},
      });
      const sessionId = createSessionRes.json().data.id as string;

      const postPromise = fixture.app.inject({
        method: "POST",
        url: `/v1/sessions/${sessionId}/messages`,
        headers: { "x-api-key": key.plaintextKey, "content-type": "application/json" },
        payload: { role: "user", content: "stream this" },
      });

      await fixture.piAdapter.runStartedBySession.get(sessionId)?.promise;

      const ws = await fixture.app.injectWS(`/v1/ws/sessions/${sessionId}`, {
        headers: { "x-api-key": key.plaintextKey },
      });
      socket = ws;

      const events: Array<{ type: string; data?: string; error?: { code?: string; message?: string } }> = [];
      ws.on("message", (raw) => {
        const event = JSON.parse(raw.toString("utf8")) as { type: string; data?: string; error?: { code?: string; message?: string } };
        events.push(event);
      });

      ws.send(JSON.stringify({ type: "ping" }));
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`Timed out waiting WS pong. Events: ${JSON.stringify(events)}`)), 3000);

        const onMessage = (raw: WebSocket.RawData) => {
          const event = JSON.parse(raw.toString("utf8")) as { type: string };
          if (event.type === "pong") {
            clearTimeout(timeout);
            ws.off("message", onMessage);
            resolve();
          }
        };

        ws.on("message", onMessage);
        ws.once("error", (error) => {
          clearTimeout(timeout);
          ws.off("message", onMessage);
          reject(error);
        });
      });

      fixture.piAdapter.runContinueBySession.get(sessionId)?.resolve();

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`Timed out waiting for WS done event. Events: ${JSON.stringify(events)}`)), 3000);

        const onMessage = (raw: WebSocket.RawData) => {
          const event = JSON.parse(raw.toString("utf8")) as { type: string };
          if (event.type === "done") {
            clearTimeout(timeout);
            ws.off("message", onMessage);
            resolve();
          }
        };

        ws.on("message", onMessage);
        ws.once("close", (code, reason) => {
          clearTimeout(timeout);
          ws.off("message", onMessage);
          reject(new Error(`WS closed before done: code=${code} reason=${reason.toString()}`));
        });
        ws.once("error", (error) => {
          clearTimeout(timeout);
          ws.off("message", onMessage);
          reject(error);
        });
      });

      const postResponse = await postPromise;
      expect(postResponse.statusCode).toBe(201);
      expect(events.some((event) => event.type === "delta")).toBe(true);
      expect(events.some((event) => event.type === "done")).toBe(true);
    } finally {
      socket?.close();
      await fixture.cleanup();
    }
  });

  it("returns 409 SESSION_BUSY when a second run starts concurrently in the same session", async () => {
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

      const firstPostPromise = fixture.app.inject({
        method: "POST",
        url: `/v1/sessions/${sessionId}/messages`,
        headers: { "x-api-key": key.plaintextKey, "content-type": "application/json" },
        payload: { role: "user", content: "first" },
      });

      await fixture.piAdapter.runStartedBySession.get(sessionId)?.promise;
      fixture.piAdapter.runContinueBySession.get(sessionId)?.resolve();
      await sleep(20);

      const secondPost = await fixture.app.inject({
        method: "POST",
        url: `/v1/sessions/${sessionId}/messages`,
        headers: { "x-api-key": key.plaintextKey, "content-type": "application/json" },
        payload: { role: "user", content: "second" },
      });

      expect(secondPost.statusCode).toBe(409);
      expect(secondPost.json().error.code).toBe("SESSION_BUSY");

      const firstPost = await firstPostPromise;
      expect(firstPost.statusCode).toBe(201);
    } finally {
      await fixture.cleanup();
    }
  });
});
