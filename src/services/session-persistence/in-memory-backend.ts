import type { MessageRecord, SessionRecord } from "../../types/api.js";
import type { SessionPersistence } from "./types.js";

interface MemorySessionState {
  session: SessionRecord;
  messages: MessageRecord[];
}

export class InMemorySessionPersistence implements SessionPersistence {
  private readonly sessions = new Map<string, MemorySessionState>();

  async createSession(session: SessionRecord): Promise<void> {
    this.sessions.set(session.id, {
      session: { ...session },
      messages: [],
    });
  }

  async listSessions(ownerApiKeyId: string): Promise<SessionRecord[]> {
    return [...this.sessions.values()]
      .map((entry) => ({ ...entry.session }))
      .filter((session) => session.ownerApiKeyId === ownerApiKeyId);
  }

  async getSession(sessionId: string): Promise<SessionRecord | undefined> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return undefined;
    return { ...entry.session };
  }

  async listMessages(sessionId: string): Promise<MessageRecord[]> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return [];
    return entry.messages.map((message) => ({ ...message }));
  }

  async appendMessages(sessionId: string, messages: MessageRecord[]): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry) throw new Error("Session not found");
    entry.messages.push(...messages.map((message) => ({ ...message })));
  }

  async updateSession(session: SessionRecord): Promise<void> {
    const existing = this.sessions.get(session.id);
    if (!existing) throw new Error("Session not found");
    existing.session = { ...session };
  }
}
