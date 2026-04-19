import type { Api, Model } from "@mariozechner/pi-ai";
import { SessionManager, SettingsManager, createAgentSession } from "@mariozechner/pi-coding-agent";
import type { AgentSession, AuthStorage, ModelRegistry } from "@mariozechner/pi-coding-agent";
import type { FastifyBaseLogger } from "fastify";
import type { MessageRecord, SessionRecord } from "../../types/api.js";
import { randomId } from "../../utils/crypto.js";
import { nowIso } from "../../utils/time.js";
import type { PiSessionAdapter, PiStreamEvent } from "./types.js";

type RuntimeSession = {
  session: SessionRecord;
  agent: AgentSession;
  messages: MessageRecord[];
  abortController?: AbortController;
};

export class SdkPiSessionAdapter implements PiSessionAdapter {
  private readonly sessions = new Map<string, RuntimeSession>();

  constructor(
    private readonly config: {
      model: Model<Api>;
      cwd: string;
      authStorage: AuthStorage;
      modelRegistry: ModelRegistry;
      logger?: FastifyBaseLogger;
    },
  ) {}

  async createSession(input: { ownerApiKeyId: string; metadata?: Record<string, unknown> }): Promise<SessionRecord> {
    const { session } = await createAgentSession({
      model: this.config.model,
      cwd: this.config.cwd,
      authStorage: this.config.authStorage,
      modelRegistry: this.config.modelRegistry,
      sessionManager: SessionManager.inMemory(this.config.cwd),
      settingsManager: SettingsManager.inMemory(),
    });

    const now = nowIso();
    const record: SessionRecord = {
      id: randomId(8),
      ownerApiKeyId: input.ownerApiKeyId,
      status: "idle",
      createdAt: now,
      updatedAt: now,
      ...(input.metadata ? { metadata: input.metadata } : {}),
    };

    this.sessions.set(record.id, { session: record, agent: session, messages: [] });
    this.config.logger?.info(
      {
        sessionId: record.id,
        provider: this.config.model.provider,
        model: this.config.model.id,
        api: this.config.model.api,
        baseUrl: this.config.model.baseUrl,
      },
      "sdk-session-created",
    );
    return record;
  }

  async listSessions(ownerApiKeyId: string): Promise<SessionRecord[]> {
    return [...this.sessions.values()]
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
    const entry = this.getOrThrow(input.sessionId);
    if (entry.session.status === "ended") throw new Error("Session ended");

    const out: MessageRecord[] = [];

    const user = this.pushMessage(entry, input.role, input.content);
    out.push(user);

    let deltaCount = 0;
    let lastEventType: string | undefined;
    let lastAssistantEventType: string | undefined;

    const unsubscribe = entry.agent.subscribe((event) => {
      lastEventType = event.type;
      if (event.type === "message_update") {
        lastAssistantEventType = event.assistantMessageEvent.type;
        if (event.assistantMessageEvent.type === "text_delta") {
          deltaCount += 1;
        }
      }
    });

    try {
      await entry.agent.prompt(input.content);
    } finally {
      unsubscribe();
    }

    const assistantText = (entry.agent.getLastAssistantText() ?? "").trim();
    if (!assistantText) {
      throw new Error(this.buildEmptyAssistantError({ deltaCount, lastEventType, lastAssistantEventType }));
    }

    const assistant = this.pushMessage(entry, "assistant", assistantText);
    out.push(assistant);

    this.touchSession(entry, "idle");
    return out;
  }

  async streamMessage(input: {
    sessionId: string;
    role: "user" | "system";
    content: string;
    onEvent: (event: PiStreamEvent) => void;
  }): Promise<void> {
    const entry = this.getOrThrow(input.sessionId);
    if (entry.session.status === "ended") throw new Error("Session ended");

    this.pushMessage(entry, input.role, input.content);
    this.touchSession(entry, "streaming");

    const abortController = new AbortController();
    entry.abortController = abortController;

    let completeText = "";
    let deltaCount = 0;
    let lastEventType: string | undefined;
    let lastAssistantEventType: string | undefined;

    const unsubscribe = entry.agent.subscribe((event) => {
      lastEventType = event.type;
      if (event.type === "message_update") {
        lastAssistantEventType = event.assistantMessageEvent.type;
      }

      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
        deltaCount += 1;
        completeText += event.assistantMessageEvent.delta;
        input.onEvent({ type: "delta", data: event.assistantMessageEvent.delta });
      }
    });

    try {
      if (abortController.signal.aborted) {
        input.onEvent({ type: "error", data: "aborted" });
        this.touchSession(entry, "aborted");
        return;
      }

      await entry.agent.prompt(input.content);

      const assistantContent = (completeText || entry.agent.getLastAssistantText() || "").trim();
      if (!assistantContent) {
        throw new Error(this.buildEmptyAssistantError({ deltaCount, lastEventType, lastAssistantEventType }));
      }

      const assistant = this.pushMessage(entry, "assistant", assistantContent);
      this.touchSession(entry, "idle");
      input.onEvent({ type: "done", data: assistant.id });
    } catch (error) {
      this.touchSession(entry, "aborted");
      input.onEvent({ type: "error", data: (error as Error).message || "Provider request failed" });
      throw error;
    } finally {
      unsubscribe();
      delete entry.abortController;
    }
  }

  async abortSession(sessionId: string, reason?: string): Promise<SessionRecord | undefined> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return undefined;
    if (entry.session.status === "ended") return entry.session;

    entry.abortController?.abort(reason);
    await entry.agent.abort();
    this.touchSession(entry, "aborted");
    return entry.session;
  }

  async endSession(sessionId: string): Promise<SessionRecord | undefined> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return undefined;

    entry.agent.dispose();
    this.touchSession(entry, "ended");
    return entry.session;
  }

  private getOrThrow(sessionId: string): RuntimeSession {
    const entry = this.sessions.get(sessionId);
    if (!entry) throw new Error("Session not found");
    return entry;
  }

  private touchSession(entry: RuntimeSession, status: SessionRecord["status"]): void {
    entry.session.status = status;
    entry.session.updatedAt = nowIso();
  }

  private buildEmptyAssistantError(input: {
    deltaCount: number;
    lastEventType: string | undefined;
    lastAssistantEventType: string | undefined;
  }): string {
    return (
      "Provider returned empty assistant response " +
      `provider=${this.config.model.provider} model=${this.config.model.id} api=${this.config.model.api} baseUrl=${this.config.model.baseUrl} ` +
      `deltaCount=${input.deltaCount} lastEventType=${input.lastEventType ?? "none"} ` +
      `lastAssistantEventType=${input.lastAssistantEventType ?? "none"}`
    );
  }

  private pushMessage(entry: RuntimeSession, role: MessageRecord["role"], content: string): MessageRecord {
    const message: MessageRecord = {
      id: randomId(8),
      sessionId: entry.session.id,
      role,
      content,
      createdAt: nowIso(),
    };
    entry.messages.push(message);
    return message;
  }
}

/**
 * NOTE: Pi SDK surface can change between minor versions.
 * This adapter intentionally limits API usage to createAgentSession/prompt/abort/subscribe/getLastAssistantText.
 * TODO: migrate to a dedicated stable runtime API if/when exposed by Pi SDK.
 */
