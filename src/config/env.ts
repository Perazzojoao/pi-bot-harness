import { isAbsolute, resolve } from "node:path";
import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const booleanFromEnv = z.preprocess((value) => {
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(normalized)) return true;
    if (["0", "false", "no", "off", ""].includes(normalized)) return false;
  }
  return value;
}, z.boolean());

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  BODY_LIMIT_BYTES: z.coerce.number().int().positive().default(1_048_576),
  CORS_ORIGINS: z.string().default("*"),
  API_KEYS_FILE: z.string().default("./data/api-keys.json"),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(120),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  PI_ADAPTER_MODE: z.enum(["mock", "sdk"]).default("mock"),
  PI_PROVIDER: z.string().default("openai"),
  PI_MODEL: z.string().default("gpt-5.4"),
  PI_API_KEY: z.string().optional(),
  PI_MODELS_JSON_PATH: z.string().optional(),
  IS_LOCAL_LLM: booleanFromEnv.default(false),
  PI_CWD: z.string().default(process.cwd()),
  ALLOW_WS_QUERY_API_KEY: booleanFromEnv.default(false),
  WS_MAX_PAYLOAD_BYTES: z.coerce.number().int().positive().default(65_536),
  SESSION_PERSISTENCE_BACKEND: z.enum(["local"]).default("local"),
  SESSIONS_DATA_DIR: z.string().default("./data/sessions"),
  WS_MAX_CONNECTIONS_PER_API_KEY: z.coerce.number().int().positive().default(5),
  WS_MAX_CONNECTIONS_PER_IP: z.coerce.number().int().positive().default(20),
  WS_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  WS_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().positive().default(15_000),
  THINKING_ENABLED: booleanFromEnv.default(true),
  TOOL_CALL_ENABLED: booleanFromEnv.default(true),
  DOCS_INDEX_PREFIX: z.string().default(""),
  DOCS_SERVER_URL: z.string().optional(),
});

export type AppEnv = z.infer<typeof EnvSchema>;

export function resolveAppPath(value: string): string {
  return isAbsolute(value) ? value : resolve(process.cwd(), value);
}

export function loadEnv(raw: NodeJS.ProcessEnv = process.env): AppEnv {
  const parsed = EnvSchema.safeParse(raw);

  if (!parsed.success) {
    const message = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${message}`);
  }

  const env = parsed.data;

  if (env.NODE_ENV === "production" && env.CORS_ORIGINS.trim() === "*") {
    throw new Error("Invalid environment configuration: CORS_ORIGINS cannot be '*' in production");
  }

  if (env.DOCS_SERVER_URL?.includes("0.0.0.0")) {
    throw new Error("Invalid environment configuration: DOCS_SERVER_URL cannot contain 0.0.0.0");
  }

  return env;
}

export function parseCorsOrigins(corsOrigins: string): true | string[] {
  if (corsOrigins.trim() === "*") return true;
  return corsOrigins
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}
