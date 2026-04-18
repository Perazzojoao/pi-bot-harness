import type { MessageRecord, SessionRecord } from "../../types/api.js";

export interface PiStreamEvent {
  type: "delta" | "done" | "error" | "status";
  data: string;
}

export interface PiSessionAdapter {
  createSession(input: { ownerApiKeyId: string; metadata?: Record<string, unknown> }): Promise<SessionRecord>;
  listSessions(ownerApiKeyId: string): Promise<SessionRecord[]>;
  getSession(sessionId: string): Promise<SessionRecord | undefined>;
  listMessages(sessionId: string): Promise<MessageRecord[]>;
  sendMessage(input: {
    sessionId: string;
    role: "user" | "system";
    content: string;
  }): Promise<MessageRecord[]>;
  streamMessage(input: {
    sessionId: string;
    role: "user" | "system";
    content: string;
    onEvent: (event: PiStreamEvent) => void;
  }): Promise<void>;
  abortSession(sessionId: string, reason?: string): Promise<SessionRecord | undefined>;
  endSession(sessionId: string): Promise<SessionRecord | undefined>;
}
