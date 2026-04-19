import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadEnv, resolveAppPath, type AppEnv } from "../src/config/env.js";
import { ApiKeyStore } from "../src/services/api-key-store.js";
import { MockPiSessionAdapter } from "../src/services/pi/mock-adapter.js";
import { SdkPiSessionAdapter } from "../src/services/pi/sdk-adapter.js";
import { InMemorySessionPersistence } from "../src/services/session-persistence/in-memory-backend.js";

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
    SESSIONS_DATA_DIR: join(dirname(apiKeysFile), "sessions"),
    WS_MAX_CONNECTIONS_PER_API_KEY: 5,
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

const projectModelsJsonPath = resolveAppPath(".pi/agent/models.json");
const homeModelsJsonPath = join(homedir(), ".pi", "agent", "models.json");

type FileSnapshot = {
  existed: boolean;
  content?: string;
};

async function snapshotFile(path: string): Promise<FileSnapshot> {
  try {
    const content = await readFile(path, "utf8");
    return { existed: true, content };
  } catch {
    return { existed: false };
  }
}

async function writeModelsJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2), "utf8");
}

async function restoreFile(path: string, snapshot: FileSnapshot): Promise<void> {
  if (snapshot.existed) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, snapshot.content ?? "", "utf8");
    return;
  }

  await rm(path, { force: true });
}

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), "pi-http-server-test-"));
  const apiKeysFile = join(root, "keys.json");
  const env = makeTestEnv(apiKeysFile);
  const apiKeyStore = new ApiKeyStore(apiKeysFile);
  const piAdapter = new MockPiSessionAdapter(new InMemorySessionPersistence());
  const app = await buildApp({ env, apiKeyStore, piAdapter });

  return {
    app,
    apiKeyStore,
    cleanup: async () => {
      await app.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe("auth + tenant isolation + route protection", () => {
  it("GET /health is public", async () => {
    const fixture = await createFixture();
    try {
      const res = await fixture.app.inject({ method: "GET", url: "/health" });
      expect(res.statusCode).toBe(200);
      expect(res.json().ok).toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it("blocks protected routes without API key", async () => {
    const fixture = await createFixture();
    try {
      const res = await fixture.app.inject({ method: "GET", url: "/v1/sessions" });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe("UNAUTHORIZED");
    } finally {
      await fixture.cleanup();
    }
  });

  it("does not accept apiKey in query for HTTP routes", async () => {
    const fixture = await createFixture();
    try {
      const key = await fixture.apiKeyStore.create("query-test");
      const res = await fixture.app.inject({ method: "GET", url: `/v1/sessions?apiKey=${key.plaintextKey}` });
      expect(res.statusCode).toBe(401);
    } finally {
      await fixture.cleanup();
    }
  });

  it("isolates sessions by owner API key", async () => {
    const fixture = await createFixture();
    try {
      const keyA = await fixture.apiKeyStore.create("tenant-a");
      const keyB = await fixture.apiKeyStore.create("tenant-b");

      const createA = await fixture.app.inject({
        method: "POST",
        url: "/v1/sessions",
        headers: { "x-api-key": keyA.plaintextKey, "content-type": "application/json" },
        payload: { metadata: { tenant: "a" } },
      });
      expect(createA.statusCode).toBe(201);

      const createB = await fixture.app.inject({
        method: "POST",
        url: "/v1/sessions",
        headers: { "x-api-key": keyB.plaintextKey, "content-type": "application/json" },
        payload: { metadata: { tenant: "b" } },
      });
      expect(createB.statusCode).toBe(201);

      const sessionA = createA.json().data.id as string;
      const sessionB = createB.json().data.id as string;

      const listA = await fixture.app.inject({ method: "GET", url: "/v1/sessions", headers: { "x-api-key": keyA.plaintextKey } });
      expect(listA.statusCode).toBe(200);
      expect(listA.json().data).toHaveLength(1);
      expect(listA.json().data[0].id).toBe(sessionA);

      const getBAsA = await fixture.app.inject({
        method: "GET",
        url: `/v1/sessions/${sessionB}`,
        headers: { "x-api-key": keyA.plaintextKey },
      });
      expect(getBAsA.statusCode).toBe(404);

      const postBAsA = await fixture.app.inject({
        method: "POST",
        url: `/v1/sessions/${sessionB}/messages`,
        headers: { "x-api-key": keyA.plaintextKey, "content-type": "application/json" },
        payload: { role: "user", content: "forbidden" },
      });
      expect(postBAsA.statusCode).toBe(404);
    } finally {
      await fixture.cleanup();
    }
  });

  it("blocks new messages on ended session", async () => {
    const fixture = await createFixture();
    try {
      const key = await fixture.apiKeyStore.create("tenant-a");
      const create = await fixture.app.inject({
        method: "POST",
        url: "/v1/sessions",
        headers: { "x-api-key": key.plaintextKey, "content-type": "application/json" },
        payload: {},
      });
      const sessionId = create.json().data.id as string;

      const end = await fixture.app.inject({
        method: "POST",
        url: `/v1/sessions/${sessionId}/end`,
        headers: { "x-api-key": key.plaintextKey },
      });
      expect(end.statusCode).toBe(200);

      const post = await fixture.app.inject({
        method: "POST",
        url: `/v1/sessions/${sessionId}/messages`,
        headers: { "x-api-key": key.plaintextKey, "content-type": "application/json" },
        payload: { role: "user", content: "should fail" },
      });
      expect(post.statusCode).toBe(409);
      expect(post.json().error.code).toBe("SESSION_ENDED");
    } finally {
      await fixture.cleanup();
    }
  });
});

describe("env validation", () => {
  it("fails startup config when CORS_ORIGINS='*' in production", () => {
    expect(() =>
      loadEnv({
        NODE_ENV: "production",
        CORS_ORIGINS: "*",
      }),
    ).toThrow(/CORS_ORIGINS cannot be '\*' in production/);
  });
});

describe("swagger docs exposure", () => {
  it("enables /docs and /docs/json in development with complete spec", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-http-server-docs-dev-"));
    const apiKeysFile = join(root, "keys.json");

    try {
      const env = makeTestEnv(apiKeysFile, {
        NODE_ENV: "development",
      });
      const app = await buildApp({ env });

      const docsNoSlash = await app.inject({ method: "GET", url: "/docs" });
      expect([200, 302]).toContain(docsNoSlash.statusCode);

      const ui = await app.inject({ method: "GET", url: "/docs/" });
      expect(ui.statusCode).toBe(200);
      expect(ui.body.length).toBeGreaterThan(200);
      expect(ui.body.toLowerCase()).toContain("swagger");

      const asset = await app.inject({ method: "GET", url: "/docs/static/swagger-ui-bundle.js" });
      expect(asset.statusCode).toBe(200);
      expect(asset.headers["content-type"]).toContain("javascript");

      const json = await app.inject({ method: "GET", url: "/docs/json" });
      expect(json.statusCode).toBe(200);
      expect(json.headers["content-type"]).toContain("application/json");
      const spec = json.json();

      expect(spec.openapi).toBeDefined();
      expect(spec.paths["/health"]).toBeDefined();
      expect(spec.paths["/v1/sessions"]).toBeDefined();
      expect(spec.paths["/v1/sessions/{sessionId}"]).toBeDefined();
      expect(spec.paths["/v1/sessions/{sessionId}/messages"]).toBeDefined();
      expect(spec.paths["/v1/sessions/{sessionId}/abort"]).toBeDefined();
      expect(spec.paths["/v1/sessions/{sessionId}/end"]).toBeDefined();
      expect(spec.paths["/v1/ws/sessions/{sessionId}"]).toBeDefined();

      expect(spec.paths["/v1/sessions"].get.summary).toBeTruthy();
      expect(spec.paths["/v1/sessions/{sessionId}/messages"].post.description).toBeTruthy();
      expect(spec.paths["/v1/sessions/{sessionId}/messages"].post.requestBody).toBeDefined();

      const messageBodySchema = spec.paths["/v1/sessions/{sessionId}/messages"].post.requestBody.content["application/json"].schema;
      expect(messageBodySchema.properties.content).toBeDefined();

      expect(Array.isArray(spec.servers)).toBe(true);
      expect(spec.servers[0].url).toBe("/");
      expect(String(spec.servers[0].url)).not.toContain("0.0.0.0");

      const wsDescription = spec.paths["/v1/ws/sessions/{sessionId}"].get.description as string;
      expect(wsDescription).toContain("WebSocket upgrade endpoint");
      expect(wsDescription).toContain("Client -> Server messages");

      await app.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not expose docs in production", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-http-server-docs-prod-"));
    const apiKeysFile = join(root, "keys.json");

    try {
      const env = makeTestEnv(apiKeysFile, {
        NODE_ENV: "production",
        CORS_ORIGINS: "https://allowed.example",
      });
      const app = await buildApp({ env, piAdapter: new MockPiSessionAdapter(new InMemorySessionPersistence()) });
      const key = await app.apiKeyStore.create("docs-prod-test");

      const ui = await app.inject({ method: "GET", url: "/docs", headers: { "x-api-key": key.plaintextKey } });
      const json = await app.inject({ method: "GET", url: "/docs/json", headers: { "x-api-key": key.plaintextKey } });
      const asset = await app.inject({ method: "GET", url: "/docs/static/swagger-ui-bundle.js", headers: { "x-api-key": key.plaintextKey } });

      expect(ui.statusCode).toBe(404);
      expect(json.statusCode).toBe(404);
      expect(asset.statusCode).toBe(404);

      await app.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("swagger server url config", () => {
  it("uses DOCS_SERVER_URL override in development", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-http-server-docs-server-url-"));
    const apiKeysFile = join(root, "keys.json");

    try {
      const env = makeTestEnv(apiKeysFile, {
        NODE_ENV: "development",
        DOCS_SERVER_URL: "https://dev.api.example.com/base",
      });
      const app = await buildApp({ env, piAdapter: new MockPiSessionAdapter(new InMemorySessionPersistence()) });

      const json = await app.inject({ method: "GET", url: "/docs/json" });
      expect(json.statusCode).toBe(200);
      const spec = json.json();
      expect(spec.servers[0].url).toBe("https://dev.api.example.com/base");

      await app.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects DOCS_SERVER_URL containing 0.0.0.0", () => {
    expect(() =>
      loadEnv({
        DOCS_SERVER_URL: "http://0.0.0.0:3000",
      }),
    ).toThrow(/DOCS_SERVER_URL cannot contain 0.0.0.0/);
  });
});

describe("production sdk fail-fast", () => {
  it("aborts startup when sdk preflight fails in production", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-http-server-prod-failfast-"));
    const apiKeysFile = join(root, "keys.json");

    try {
      const env = makeTestEnv(apiKeysFile, {
        NODE_ENV: "production",
        CORS_ORIGINS: "https://allowed.example",
        PI_ADAPTER_MODE: "sdk",
        PI_PROVIDER: "openai",
        PI_MODEL: "__invalid_model__",
      });

      let thrown: unknown;
      try {
        await buildApp({ env });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toMatch(/SDK preflight failed in production/);
      expect((thrown as Error).message).toMatch(/unknown model/i);
      expect((thrown as Error).message).toMatch(/openai\/__invalid_model__/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("falls back to mock in test mode when sdk preflight fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-http-server-test-fallback-"));
    const apiKeysFile = join(root, "keys.json");

    try {
      const env = makeTestEnv(apiKeysFile, {
        PI_ADAPTER_MODE: "sdk",
        PI_PROVIDER: "openai",
        PI_MODEL: "__invalid_model__",
      });

      const app = await buildApp({ env });
      const created = await app.apiKeyStore.create("fallback-test");
      const res = await app.inject({ method: "GET", url: "/v1/sessions", headers: { "x-api-key": created.plaintextKey } });
      expect(res.statusCode).toBe(200);
      await app.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("loads custom model from PI_MODELS_JSON_PATH and falls back to mock in test when auth preflight fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-http-server-custom-model-fallback-"));
    const apiKeysFile = join(root, "keys.json");
    const modelsFile = join(root, "models.json");

    try {
      await writeFile(
        modelsFile,
        JSON.stringify(
          {
            providers: {
              customopenai: {
                api: "openai",
                baseUrl: "https://api.openai.com/v1",
                apiKey: "",
                models: [
                  {
                    id: "custom-gpt",
                    name: "Custom GPT",
                    reasoning: false,
                    input: ["text"],
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    contextWindow: 128000,
                    maxTokens: 8192,
                  },
                ],
              },
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      const env = makeTestEnv(apiKeysFile, {
        PI_ADAPTER_MODE: "sdk",
        PI_PROVIDER: "customopenai",
        PI_MODEL: "custom-gpt",
        PI_MODELS_JSON_PATH: modelsFile,
        IS_LOCAL_LLM: true,
      });

      const app = await buildApp({ env });
      const created = await app.apiKeyStore.create("custom-model-fallback-test");
      const res = await app.inject({ method: "GET", url: "/v1/sessions", headers: { "x-api-key": created.plaintextKey } });
      expect(res.statusCode).toBe(200);
      await app.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("falls back to next compatible candidate when PI_MODELS_JSON_PATH is invalid", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-http-server-models-env-invalid-fallback-"));
    const apiKeysFile = join(root, "keys.json");
    const envModelsPath = join(root, "invalid-models.json");
    const projectSnapshot = await snapshotFile(projectModelsJsonPath);
    const homeSnapshot = await snapshotFile(homeModelsJsonPath);

    try {
      await writeFile(envModelsPath, "{ invalid-json", "utf8");

      await writeModelsJson(projectModelsJsonPath, {
        providers: {
          projectprovider: {
            api: "openai",
            baseUrl: "http://127.0.0.1:11434/v1",
            apiKey: "project-key",
            models: [
              {
                id: "project-model",
                name: "Project Model",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 8192,
                maxTokens: 2048,
              },
            ],
          },
        },
      });

      await writeModelsJson(homeModelsJsonPath, {
        providers: {
          homeprovider: {
            api: "openai",
            baseUrl: "http://127.0.0.1:11434/v1",
            apiKey: "home-key",
            models: [
              {
                id: "home-model",
                name: "Home Model",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 8192,
                maxTokens: 2048,
              },
            ],
          },
        },
      });

      const env = makeTestEnv(apiKeysFile, {
        NODE_ENV: "production",
        CORS_ORIGINS: "https://allowed.example",
        PI_ADAPTER_MODE: "sdk",
        PI_PROVIDER: "projectprovider",
        PI_MODEL: "project-model",
        PI_MODELS_JSON_PATH: envModelsPath,
        IS_LOCAL_LLM: true,
      });

      const app = await buildApp({ env });
      expect(app.piAdapter).toBeInstanceOf(SdkPiSessionAdapter);
      await app.close();
    } finally {
      await restoreFile(projectModelsJsonPath, projectSnapshot);
      await restoreFile(homeModelsJsonPath, homeSnapshot);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses project .pi models path when PI_MODELS_JSON_PATH is unset", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-http-server-models-project-path-"));
    const apiKeysFile = join(root, "keys.json");
    const projectSnapshot = await snapshotFile(projectModelsJsonPath);
    const homeSnapshot = await snapshotFile(homeModelsJsonPath);

    try {
      await writeModelsJson(projectModelsJsonPath, {
        providers: {
          projectprovider: {
            api: "openai",
            baseUrl: "http://127.0.0.1:11434/v1",
            apiKey: "project-key",
            models: [
              {
                id: "project-model",
                name: "Project Model",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 8192,
                maxTokens: 2048,
              },
            ],
          },
        },
      });

      await writeModelsJson(homeModelsJsonPath, {
        providers: {
          homeprovider: {
            api: "openai",
            baseUrl: "http://127.0.0.1:11434/v1",
            apiKey: "home-key",
            models: [
              {
                id: "home-model",
                name: "Home Model",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 8192,
                maxTokens: 2048,
              },
            ],
          },
        },
      });

      const env = makeTestEnv(apiKeysFile, {
        NODE_ENV: "production",
        CORS_ORIGINS: "https://allowed.example",
        PI_ADAPTER_MODE: "sdk",
        PI_PROVIDER: "projectprovider",
        PI_MODEL: "project-model",
        IS_LOCAL_LLM: true,
      });

      const app = await buildApp({ env });
      expect(app.piAdapter).toBeInstanceOf(SdkPiSessionAdapter);
      await app.close();
    } finally {
      await restoreFile(projectModelsJsonPath, projectSnapshot);
      await restoreFile(homeModelsJsonPath, homeSnapshot);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("falls back to home models path when project models.json is invalid", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-http-server-models-home-fallback-invalid-project-"));
    const apiKeysFile = join(root, "keys.json");
    const projectSnapshot = await snapshotFile(projectModelsJsonPath);
    const homeSnapshot = await snapshotFile(homeModelsJsonPath);

    try {
      await mkdir(dirname(projectModelsJsonPath), { recursive: true });
      await writeFile(projectModelsJsonPath, "{ invalid-project-json", "utf8");
      await writeModelsJson(homeModelsJsonPath, {
        providers: {
          homeprovider: {
            api: "openai",
            baseUrl: "http://127.0.0.1:11434/v1",
            apiKey: "home-key",
            models: [
              {
                id: "home-model",
                name: "Home Model",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 8192,
                maxTokens: 2048,
              },
            ],
          },
        },
      });

      const env = makeTestEnv(apiKeysFile, {
        NODE_ENV: "production",
        CORS_ORIGINS: "https://allowed.example",
        PI_ADAPTER_MODE: "sdk",
        PI_PROVIDER: "homeprovider",
        PI_MODEL: "home-model",
        IS_LOCAL_LLM: true,
      });

      const app = await buildApp({ env });
      expect(app.piAdapter).toBeInstanceOf(SdkPiSessionAdapter);
      await app.close();
    } finally {
      await restoreFile(projectModelsJsonPath, projectSnapshot);
      await restoreFile(homeModelsJsonPath, homeSnapshot);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("starts with SDK adapter in production for valid custom model preflight", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-http-server-prod-custom-model-success-"));
    const apiKeysFile = join(root, "keys.json");
    const modelsFile = join(root, "models.json");

    try {
      await writeFile(
        modelsFile,
        JSON.stringify(
          {
            providers: {
              prodlocal: {
                api: "openai",
                baseUrl: "http://127.0.0.1:11434/v1",
                apiKey: "local",
                models: [
                  {
                    id: "prod-model",
                    name: "Prod Local Model",
                    reasoning: false,
                    input: ["text"],
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    contextWindow: 8192,
                    maxTokens: 2048,
                  },
                ],
              },
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      const env = makeTestEnv(apiKeysFile, {
        NODE_ENV: "production",
        CORS_ORIGINS: "https://allowed.example",
        PI_ADAPTER_MODE: "sdk",
        PI_PROVIDER: "prodlocal",
        PI_MODEL: "prod-model",
        PI_MODELS_JSON_PATH: modelsFile,
        IS_LOCAL_LLM: true,
      });

      const app = await buildApp({ env });
      expect(app.piAdapter).toBeInstanceOf(SdkPiSessionAdapter);
      await app.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("ignores local models when IS_LOCAL_LLM=false and built-ins still work", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-http-server-ignore-local-models-"));
    const apiKeysFile = join(root, "keys.json");
    const modelsFile = join(root, "models.json");

    try {
      await writeFile(
        modelsFile,
        JSON.stringify(
          {
            providers: {
              localonly: {
                api: "openai",
                baseUrl: "http://127.0.0.1:11434/v1",
                apiKey: "local",
                models: [
                  {
                    id: "local-model",
                    name: "Local Model",
                    reasoning: false,
                    input: ["text"],
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    contextWindow: 8192,
                    maxTokens: 2048,
                  },
                ],
              },
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      const env = makeTestEnv(apiKeysFile, {
        NODE_ENV: "production",
        CORS_ORIGINS: "https://allowed.example",
        PI_ADAPTER_MODE: "sdk",
        PI_PROVIDER: "openai",
        PI_MODEL: "gpt-5.4",
        PI_API_KEY: "test-openai-key",
        PI_MODELS_JSON_PATH: modelsFile,
        IS_LOCAL_LLM: false,
      });

      const app = await buildApp({ env });
      expect(app.piAdapter).toBeInstanceOf(SdkPiSessionAdapter);
      await app.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("returns friendly provider/model not found error in production", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-http-server-prod-provider-model-not-found-"));
    const apiKeysFile = join(root, "keys.json");

    try {
      const env = makeTestEnv(apiKeysFile, {
        NODE_ENV: "production",
        CORS_ORIGINS: "https://allowed.example",
        PI_ADAPTER_MODE: "sdk",
        PI_PROVIDER: "unknown-provider",
        PI_MODEL: "unknown-model",
      });

      let thrown: unknown;
      try {
        await buildApp({ env });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toMatch(/SDK preflight failed in production/);
      expect((thrown as Error).message).toMatch(/unknown model/i);
      expect((thrown as Error).message).toMatch(/unknown-provider\/unknown-model/i);
      expect((thrown as Error).message).toMatch(/No models were found for provider/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
