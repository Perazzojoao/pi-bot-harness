import type { Api, Model } from "@mariozechner/pi-ai";
import { SessionManager, SettingsManager, createAgentSession } from "@mariozechner/pi-coding-agent";
import type { AgentSession, AuthStorage, ModelRegistry } from "@mariozechner/pi-coding-agent";
import type { FastifyBaseLogger } from "fastify";
import type { MessageRecord, SessionRecord } from "../../types/api.js";
import { randomId } from "../../utils/crypto.js";
import { nowIso } from "../../utils/time.js";
import type { SessionPersistence } from "../session-persistence/types.js";
import type { PiSessionAdapter, PiStreamEvent } from "./types.js";

type RuntimeSession = {
  agent: AgentSession;
  abortController?: AbortController;
};

export class SdkPiSessionAdapter implements PiSessionAdapter {
  private readonly runtimeSessions = new Map<string, RuntimeSession>();

  constructor(
    private readonly config: {
      model: Model<Api>;
      cwd: string;
      authStorage: AuthStorage;
      modelRegistry: ModelRegistry;
      persistence: SessionPersistence;
      thinkingEnabled: boolean;
      toolCallEnabled: boolean;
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

    await this.config.persistence.createSession(record);
    this.runtimeSessions.set(record.id, { agent: session });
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
    return this.config.persistence.listSessions(ownerApiKeyId);
  }

  async getSession(sessionId: string): Promise<SessionRecord | undefined> {
    return this.config.persistence.getSession(sessionId);
  }

  async listMessages(sessionId: string): Promise<MessageRecord[]> {
    return this.config.persistence.listMessages(sessionId);
  }

  async sendMessage(input: { sessionId: string; role: "user" | "system"; content: string }): Promise<MessageRecord[]> {
    const session = await this.getSessionOrThrow(input.sessionId);
    if (session.status === "ended") throw new Error("Session ended");

    const entry = await this.getOrCreateRuntimeSession(input.sessionId);
    const out: MessageRecord[] = [];

    const user = this.createMessage(input.sessionId, input.role, input.content);
    await this.config.persistence.appendMessages(input.sessionId, [user]);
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

    const assistant = this.createMessage(input.sessionId, "assistant", assistantText);
    await this.config.persistence.appendMessages(input.sessionId, [assistant]);
    out.push(assistant);

    await this.touchSession(input.sessionId, "idle");
    return out;
  }

  async streamMessage(input: {
    sessionId: string;
    role: "user" | "system";
    content: string;
    onEvent: (event: PiStreamEvent) => void;
  }): Promise<void> {
    const session = await this.getSessionOrThrow(input.sessionId);
    if (session.status === "ended") throw new Error("Session ended");

    const entry = await this.getOrCreateRuntimeSession(input.sessionId);

    const user = this.createMessage(input.sessionId, input.role, input.content);
    await this.config.persistence.appendMessages(input.sessionId, [user]);
    await this.touchSession(input.sessionId, "streaming");

    const abortController = new AbortController();
    entry.abortController = abortController;

    const thinkingBlocks = new Map<number, string>();
    const toolCallBlocks = new Map<number, { id?: string; name?: string; argumentsText: string; arguments?: unknown }>();

    let completeText = "";
    let deltaCount = 0;
    let lastEventType: string | undefined;
    let lastAssistantEventType: string | undefined;

    const unsubscribe = entry.agent.subscribe((event) => {
      lastEventType = event.type;
      if (event.type !== "message_update") return;

      const assistantEvent = event.assistantMessageEvent as {
        type: string;
        contentIndex?: number;
        delta?: string;
        toolCall?: { id?: string; name?: string; arguments?: unknown };
        partial?: { content?: Array<{ type?: string; id?: string; name?: string; arguments?: unknown }> };
      };

      lastAssistantEventType = assistantEvent.type;
      const contentIndex = typeof assistantEvent.contentIndex === "number" ? assistantEvent.contentIndex : 0;

      switch (assistantEvent.type) {
        case "text_delta": {
          const delta = typeof assistantEvent.delta === "string" ? assistantEvent.delta : "";
          if (!delta) return;
          deltaCount += 1;
          completeText += delta;
          input.onEvent({ type: "delta", data: delta });
          return;
        }
        case "thinking_start": {
          if (!this.config.thinkingEnabled) return;
          input.onEvent({ type: "thinking_start", data: "" });
          return;
        }
        case "thinking_delta": {
          if (!this.config.thinkingEnabled) return;
          const delta = typeof assistantEvent.delta === "string" ? assistantEvent.delta : "";
          if (!delta) return;
          thinkingBlocks.set(contentIndex, `${thinkingBlocks.get(contentIndex) ?? ""}${delta}`);
          input.onEvent({ type: "thinking_delta", data: delta });
          return;
        }
        case "thinking_end": {
          if (!this.config.thinkingEnabled) return;
          input.onEvent({ type: "thinking_end", data: "" });
          return;
        }
        case "toolcall_start": {
          if (!this.config.toolCallEnabled) return;
          const current = toolCallBlocks.get(contentIndex) ?? { argumentsText: "" };
          const partialBlock = assistantEvent.partial?.content?.[contentIndex];
          if (partialBlock?.name) current.name = partialBlock.name;
          if (partialBlock?.id) current.id = partialBlock.id;
          toolCallBlocks.set(contentIndex, current);
          input.onEvent({
            type: "toolcall_start",
            data: JSON.stringify({ contentIndex, id: current.id, name: current.name }),
          });
          return;
        }
        case "toolcall_delta": {
          if (!this.config.toolCallEnabled) return;
          const current = toolCallBlocks.get(contentIndex) ?? { argumentsText: "" };
          const partialBlock = assistantEvent.partial?.content?.[contentIndex];
          const delta = typeof assistantEvent.delta === "string" ? assistantEvent.delta : "";
          if (partialBlock?.name) current.name = partialBlock.name;
          if (partialBlock?.id) current.id = partialBlock.id;
          if (partialBlock && partialBlock.arguments !== undefined) current.arguments = partialBlock.arguments;
          if (delta) current.argumentsText += delta;
          toolCallBlocks.set(contentIndex, current);
          input.onEvent({ type: "toolcall_delta", data: delta });
          return;
        }
        case "toolcall_end": {
          if (!this.config.toolCallEnabled) return;
          const current = toolCallBlocks.get(contentIndex) ?? { argumentsText: "" };
          if (assistantEvent.toolCall?.id) current.id = assistantEvent.toolCall.id;
          if (assistantEvent.toolCall?.name) current.name = assistantEvent.toolCall.name;
          if (assistantEvent.toolCall?.arguments !== undefined) current.arguments = assistantEvent.toolCall.arguments;
          toolCallBlocks.set(contentIndex, current);
          input.onEvent({
            type: "toolcall_end",
            data: JSON.stringify({
              contentIndex,
              id: current.id,
              name: current.name,
              arguments: current.arguments,
            }),
          });
          return;
        }
      }
    });

    try {
      if (abortController.signal.aborted) {
        input.onEvent({ type: "error", data: "aborted" });
        await this.touchSession(input.sessionId, "aborted");
        return;
      }

      await entry.agent.prompt(input.content);

      const assistantContent = (completeText || entry.agent.getLastAssistantText() || "").trim();
      if (!assistantContent) {
        throw new Error(this.buildEmptyAssistantError({ deltaCount, lastEventType, lastAssistantEventType }));
      }

      const reasoningMessages = this.config.thinkingEnabled
        ? [...thinkingBlocks.entries()]
        .sort(([left], [right]) => left - right)
        .map(([contentIndex, content]) => ({ contentIndex, content: content.trim() }))
        .filter((entryItem) => entryItem.content.length > 0)
        .map((entryItem) =>
          this.createMessage(input.sessionId, "reasoning", entryItem.content, {
            contentIndex: entryItem.contentIndex,
            streamEventType: "thinking",
          }),
        )
        : [];

      const toolCallMessages = this.config.toolCallEnabled
        ? [...toolCallBlocks.entries()]
          .sort(([left], [right]) => left - right)
          .map(([contentIndex, item]) => ({
            contentIndex,
            item,
          }))
          .filter(({ item }) => !!item.name || item.argumentsText.trim().length > 0 || item.arguments !== undefined)
          .map(({ contentIndex, item }) =>
            this.createMessage(
              input.sessionId,
              "tool_call",
              JSON.stringify(
                {
                  id: item.id,
                  name: item.name,
                  arguments: item.arguments ?? item.argumentsText,
                },
                null,
                2,
              ),
              {
                contentIndex,
                streamEventType: "toolcall",
                ...(item.id ? { toolCallId: item.id } : {}),
                ...(item.name ? { toolName: item.name } : {}),
              },
            ),
          )
        : [];

      const assistant = this.createMessage(input.sessionId, "assistant", assistantContent);
      const messagesToPersist = [...reasoningMessages, ...toolCallMessages, assistant];
      await this.config.persistence.appendMessages(input.sessionId, messagesToPersist);
      await this.touchSession(input.sessionId, "idle");
      input.onEvent({ type: "done", data: assistant.id });
    } catch (error) {
      await this.touchSession(input.sessionId, "aborted");
      input.onEvent({ type: "error", data: (error as Error).message || "Provider request failed" });
      throw error;
    } finally {
      unsubscribe();
      delete entry.abortController;
    }
  }

  async abortSession(sessionId: string, reason?: string): Promise<SessionRecord | undefined> {
    const session = await this.config.persistence.getSession(sessionId);
    if (!session) return undefined;
    if (session.status === "ended") return session;

    const entry = this.runtimeSessions.get(sessionId);
    if (entry) {
      entry.abortController?.abort(reason);
      await entry.agent.abort();
    }

    return this.touchSession(sessionId, "aborted");
  }

  async endSession(sessionId: string): Promise<SessionRecord | undefined> {
    const session = await this.config.persistence.getSession(sessionId);
    if (!session) return undefined;

    const entry = this.runtimeSessions.get(sessionId);
    if (entry) {
      entry.agent.dispose();
      this.runtimeSessions.delete(sessionId);
    }

    return this.touchSession(sessionId, "ended");
  }

  private async getOrCreateRuntimeSession(sessionId: string): Promise<RuntimeSession> {
    const existing = this.runtimeSessions.get(sessionId);
    if (existing) return existing;

    const { session: agent } = await createAgentSession({
      model: this.config.model,
      cwd: this.config.cwd,
      authStorage: this.config.authStorage,
      modelRegistry: this.config.modelRegistry,
      sessionManager: SessionManager.inMemory(this.config.cwd),
      settingsManager: SettingsManager.inMemory(),
    });

    const runtime: RuntimeSession = { agent };
    this.runtimeSessions.set(sessionId, runtime);
    return runtime;
  }

  private async getSessionOrThrow(sessionId: string): Promise<SessionRecord> {
    const session = await this.config.persistence.getSession(sessionId);
    if (!session) throw new Error("Session not found");
    return session;
  }

  private async touchSession(sessionId: string, status: SessionRecord["status"]): Promise<SessionRecord> {
    const session = await this.getSessionOrThrow(sessionId);
    const updated: SessionRecord = {
      ...session,
      status,
      updatedAt: nowIso(),
    };
    await this.config.persistence.updateSession(updated);
    return updated;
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

  private createMessage(
    sessionId: string,
    role: MessageRecord["role"],
    content: string,
    metadata?: Record<string, unknown>,
  ): MessageRecord {
    return {
      id: randomId(8),
      sessionId,
      role,
      content,
      createdAt: nowIso(),
      ...(metadata ? { metadata } : {}),
    };
  }
}

/**
 * NOTE: Pi SDK surface can change between minor versions.
 * This adapter intentionally limits API usage to createAgentSession/prompt/abort/subscribe/getLastAssistantText.
 * TODO: migrate to a dedicated stable runtime API if/when exposed by Pi SDK.
 */
