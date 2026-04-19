export type SessionStatus = "idle" | "streaming" | "aborted" | "ended";

export interface SessionRecord {
  id: string;
  ownerApiKeyId: string;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  metadata?: Record<string, unknown>;
}

export type MessageRole = "user" | "assistant" | "system" | "reasoning" | "tool_call";

export interface MessageRecord {
  id: string;
  sessionId: string;
  role: MessageRole;
  content: string;
  createdAt: string;
  metadata?: Record<string, unknown>;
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
