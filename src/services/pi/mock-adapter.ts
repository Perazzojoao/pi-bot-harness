import type { MessageRecord, SessionRecord } from "../../types/api.js";
import { randomId } from "../../utils/crypto.js";
import { nowIso } from "../../utils/time.js";
import type { PiSessionAdapter } from "./types.js";

interface InMemorySession {
  session: SessionRecord;
  messages: MessageRecord[];
  aborted: boolean;
}

export class MockPiSessionAdapter implements PiSessionAdapter {
  private readonly sessions = new Map<string, InMemorySession>();

  async createSession(input: { ownerApiKeyId: string; metadata?: Record<string, unknown> }): Promise<SessionRecord> {
    const now = nowIso();
    const session: SessionRecord = {
      id: randomId(8),
      ownerApiKeyId: input.ownerApiKeyId,
      status: "idle",
      createdAt: now,
      updatedAt: now,
      ...(input.metadata ? { metadata: input.metadata } : {}),
    };

    this.sessions.set(session.id, { session, messages: [], aborted: false });
    return session;
  }

  async listSessions(ownerApiKeyId: string): Promise<SessionRecord[]> {
    return Array.from(this.sessions.values())
      .map((entry) => entry.session)
      .filter((session) => session.ownerApiKeyId === ownerApiKeyId);
  }

  async getSession(sessionId: string): Promise<SessionRecord | undefined> {
    return this.sessions.get(sessionId)?.session;
  }

  async listMessages(sessionId: string): Promise<MessageRecord[]> {
    return this.sessions.get(sessionId)?.messages ?? [];
  }

  async sendMessage(input: { sessionId: string; role: "user" | "system"; content: string }): Promise<MessageRecord[]> {
    const entry = this.sessions.get(input.sessionId);
    if (!entry) throw new Error("Session not found");
    if (entry.session.status === "ended") throw new Error("Session ended");

    const userMessage = this.createMessage(input.sessionId, input.role, input.content);
    entry.messages.push(userMessage);
    this.markSession(entry, "streaming");

    const assistantContent = this.generateAssistantResponse(input.content);
    const assistantMessage = this.createMessage(input.sessionId, "assistant", assistantContent);
    entry.messages.push(assistantMessage);
    this.markSession(entry, "idle");

    return [userMessage, assistantMessage];
  }

  async streamMessage(input: {
    sessionId: string;
    role: "user" | "system";
    content: string;
    onEvent: (event: { type: "delta" | "done" | "error" | "status"; data: string }) => void;
  }): Promise<void> {
    const entry = this.sessions.get(input.sessionId);
    if (!entry) throw new Error("Session not found");
    if (entry.session.status === "ended") throw new Error("Session ended");

    const userMessage = this.createMessage(input.sessionId, input.role, input.content);
    entry.messages.push(userMessage);

    this.markSession(entry, "streaming");
    entry.aborted = false;
    input.onEvent({ type: "status", data: "streaming" });

    const assistantResponse = this.generateAssistantResponse(input.content);
    const chunks = assistantResponse.match(/.{1,20}/g) ?? [assistantResponse];
    let built = "";

    for (const chunk of chunks) {
      if (entry.aborted) {
        this.markSession(entry, "aborted");
        input.onEvent({ type: "error", data: "aborted" });
        return;
      }

      built += chunk;
      input.onEvent({ type: "delta", data: chunk });
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    const assistantMessage = this.createMessage(input.sessionId, "assistant", built);
    entry.messages.push(assistantMessage);
    this.markSession(entry, "idle");
    input.onEvent({ type: "done", data: assistantMessage.id });
  }

  async abortSession(sessionId: string): Promise<SessionRecord | undefined> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return undefined;
    if (entry.session.status === "ended") return entry.session;
    entry.aborted = true;
    this.markSession(entry, "aborted");
    return entry.session;
  }

  async endSession(sessionId: string): Promise<SessionRecord | undefined> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return undefined;
    this.markSession(entry, "ended");
    return entry.session;
  }

  private createMessage(sessionId: string, role: MessageRecord["role"], content: string): MessageRecord {
    return {
      id: randomId(8),
      sessionId,
      role,
      content,
      createdAt: nowIso(),
    };
  }

  private markSession(entry: InMemorySession, status: SessionRecord["status"]): void {
    entry.session.status = status;
    entry.session.updatedAt = nowIso();
  }

  private generateAssistantResponse(content: string): string {
    return `Mock Pi response: ${content}`;
  }
}
