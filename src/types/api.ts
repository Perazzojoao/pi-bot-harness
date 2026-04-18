export type SessionStatus = "idle" | "streaming" | "aborted" | "ended";

export interface SessionRecord {
  id: string;
  ownerApiKeyId: string;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  metadata?: Record<string, unknown>;
}

export interface MessageRecord {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  content: string;
  createdAt: string;
}

export interface ApiErrorResponse {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export interface ApiKeyMetadata {
  id: string;
  prefix: string;
  label: string;
  createdAt: string;
  revokedAt?: string;
  lastUsedAt?: string;
}
