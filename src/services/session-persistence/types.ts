import type { MessageRecord, SessionRecord } from "../../types/api.js";

export interface SessionPersistence {
  createSession(session: SessionRecord): Promise<void>;
  listSessions(ownerApiKeyId: string): Promise<SessionRecord[]>;
  getSession(sessionId: string): Promise<SessionRecord | undefined>;
  listMessages(sessionId: string): Promise<MessageRecord[]>;
  appendMessages(sessionId: string, messages: MessageRecord[]): Promise<void>;
  updateSession(session: SessionRecord): Promise<void>;
}
