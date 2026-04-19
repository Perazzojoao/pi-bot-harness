import type { MessageRecord, SessionRecord } from "../../types/api.js";
import { randomId } from "../../utils/crypto.js";
import { nowIso } from "../../utils/time.js";
import type { SessionPersistence } from "../session-persistence/types.js";
import type { PiSessionAdapter } from "./types.js";

export class MockPiSessionAdapter implements PiSessionAdapter {
  private readonly abortedSessions = new Set<string>();

  constructor(private readonly persistence: SessionPersistence) {}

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

    await this.persistence.createSession(session);
    return session;
  }

  async listSessions(ownerApiKeyId: string): Promise<SessionRecord[]> {
    return this.persistence.listSessions(ownerApiKeyId);
  }

  async getSession(sessionId: string): Promise<SessionRecord | undefined> {
    return this.persistence.getSession(sessionId);
  }

  async listMessages(sessionId: string): Promise<MessageRecord[]> {
    return this.persistence.listMessages(sessionId);
  }

  async sendMessage(input: { sessionId: string; role: "user" | "system"; content: string }): Promise<MessageRecord[]> {
    const session = await this.persistence.getSession(input.sessionId);
    if (!session) throw new Error("Session not found");
    if (session.status === "ended") throw new Error("Session ended");

    const userMessage = this.createMessage(input.sessionId, input.role, input.content);
    await this.persistence.appendMessages(input.sessionId, [userMessage]);
    await this.markSessionStatus(input.sessionId, "streaming");

    const assistantContent = this.generateAssistantResponse(input.content);
    const assistantMessage = this.createMessage(input.sessionId, "assistant", assistantContent);
    await this.persistence.appendMessages(input.sessionId, [assistantMessage]);
    await this.markSessionStatus(input.sessionId, "idle");

    return [userMessage, assistantMessage];
  }

  async streamMessage(input: {
    sessionId: string;
    role: "user" | "system";
    content: string;
    onEvent: (event: { type: "delta" | "done" | "error" | "status"; data: string }) => void;
  }): Promise<void> {
    const session = await this.persistence.getSession(input.sessionId);
    if (!session) throw new Error("Session not found");
    if (session.status === "ended") throw new Error("Session ended");

    const userMessage = this.createMessage(input.sessionId, input.role, input.content);
    await this.persistence.appendMessages(input.sessionId, [userMessage]);

    await this.markSessionStatus(input.sessionId, "streaming");
    this.abortedSessions.delete(input.sessionId);
    input.onEvent({ type: "status", data: "streaming" });

    const assistantResponse = this.generateAssistantResponse(input.content);
    const chunks = assistantResponse.match(/.{1,20}/g) ?? [assistantResponse];
    let built = "";

    for (const chunk of chunks) {
      if (this.abortedSessions.has(input.sessionId)) {
        await this.markSessionStatus(input.sessionId, "aborted");
        input.onEvent({ type: "error", data: "aborted" });
        return;
      }

      built += chunk;
      input.onEvent({ type: "delta", data: chunk });
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    const assistantMessage = this.createMessage(input.sessionId, "assistant", built);
    await this.persistence.appendMessages(input.sessionId, [assistantMessage]);
    await this.markSessionStatus(input.sessionId, "idle");
    input.onEvent({ type: "done", data: assistantMessage.id });
  }

  async abortSession(sessionId: string): Promise<SessionRecord | undefined> {
    const session = await this.persistence.getSession(sessionId);
    if (!session) return undefined;
    if (session.status === "ended") return session;

    this.abortedSessions.add(sessionId);
    return this.markSessionStatus(sessionId, "aborted");
  }

  async endSession(sessionId: string): Promise<SessionRecord | undefined> {
    const session = await this.persistence.getSession(sessionId);
    if (!session) return undefined;
    return this.markSessionStatus(sessionId, "ended");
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

  private async markSessionStatus(
    sessionId: string,
    status: SessionRecord["status"],
  ): Promise<SessionRecord> {
    const session = await this.persistence.getSession(sessionId);
    if (!session) throw new Error("Session not found");

    const updated: SessionRecord = {
      ...session,
      status,
      updatedAt: nowIso(),
    };
    await this.persistence.updateSession(updated);
    return updated;
  }

  private generateAssistantResponse(content: string): string {
    return `Mock Pi response: ${content}`;
  }
}
