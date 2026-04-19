export interface NormalizedProviderError {
  httpStatus: number;
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object") return undefined;
  return value as Record<string, unknown>;
}

function toMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message.trim();
  const record = asRecord(error);
  const message = record?.message;
  if (typeof message === "string" && message.trim().length > 0) return message.trim();
  return "Provider request failed";
}

function toStatus(error: unknown): number | undefined {
  const record = asRecord(error);
  const candidates = [record?.status, record?.statusCode, record?.httpStatus];
  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
  }
  return undefined;
}

function includesAny(haystack: string, needles: string[]): boolean {
  return needles.some((needle) => haystack.includes(needle));
}

export function normalizeProviderError(error: unknown): NormalizedProviderError {
  const message = toMessage(error);
  const lower = message.toLowerCase();
  const status = toStatus(error);

  const details: Record<string, unknown> = {
    ...(status === undefined ? {} : { status }),
    ...(error instanceof Error && error.name ? { name: error.name } : {}),
  };

  if (
    status === 429 ||
    includesAny(lower, ["rate limit", "too many requests", "quota exceeded", "429"])
  ) {
    return {
      httpStatus: 429,
      code: "PROVIDER_RATE_LIMIT",
      message: "Provider rate limit exceeded. Try again shortly.",
      details,
    };
  }

  if (
    status === 504 ||
    includesAny(lower, ["timeout", "timed out", "deadline exceeded", "etimedout", "econnaborted"])
  ) {
    return {
      httpStatus: 504,
      code: "PROVIDER_TIMEOUT",
      message: "Provider request timed out.",
      details,
    };
  }

  if (
    status === 401 ||
    status === 403 ||
    includesAny(lower, ["invalid api key", "unauthorized", "forbidden", "authentication", "auth failed"])
  ) {
    return {
      httpStatus: 502,
      code: "PROVIDER_AUTH_ERROR",
      message: "Provider authentication/configuration failed upstream.",
      details,
    };
  }

  if (
    status === 503 ||
    status === 502 ||
    includesAny(lower, ["service unavailable", "temporarily unavailable", "overloaded", "upstream unavailable"])
  ) {
    return {
      httpStatus: 503,
      code: "PROVIDER_UNAVAILABLE",
      message: "Provider is temporarily unavailable.",
      details,
    };
  }

  if (status === 400 || includesAny(lower, ["bad request", "invalid request", "malformed request", "context length"])) {
    return {
      httpStatus: 400,
      code: "PROVIDER_BAD_REQUEST",
      message: "Provider rejected the request payload.",
      details,
    };
  }

  return {
    httpStatus: 500,
    code: "PROVIDER_ERROR",
    message: "Provider request failed",
    ...(Object.keys(details).length > 0 ? { details } : {}),
  };
}
