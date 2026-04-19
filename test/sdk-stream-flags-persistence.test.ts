import { describe, expect, it } from "vitest";
import { getModel } from "@mariozechner/pi-ai";
import { AuthStorage, ModelRegistry } from "@mariozechner/pi-coding-agent";
import type { AgentSession } from "@mariozechner/pi-coding-agent";
import { SdkPiSessionAdapter } from "../src/services/pi/sdk-adapter.js";
import { InMemorySessionPersistence } from "../src/services/session-persistence/in-memory-backend.js";
import type { PiStreamEvent } from "../src/services/pi/types.js";
import type { MessageRole } from "../src/types/api.js";

function createStreamingAgent(): AgentSession {
  const listeners = new Set<(event: unknown) => void>();

  const emit = (assistantMessageEvent: Record<string, unknown>) => {
    const event = {
      type: "message_update",
      assistantMessageEvent,
    };

    for (const listener of listeners) {
      listener(event);
    }
  };

  return {
    subscribe: (listener: (event: unknown) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    prompt: async () => {
      emit({ type: "thinking_start", contentIndex: 0 });
      emit({ type: "thinking_delta", contentIndex: 0, delta: "reasoning chunk" });
      emit({ type: "thinking_end", contentIndex: 0 });

      emit({
        type: "toolcall_start",
        contentIndex: 1,
        partial: {
          content: [undefined, { type: "toolCall", id: "tc-1", name: "search_docs", arguments: {} }],
        },
      });
      emit({
        type: "toolcall_delta",
        contentIndex: 1,
        delta: '{"query":"pi-ai"}',
        partial: {
          content: [undefined, { type: "toolCall", id: "tc-1", name: "search_docs", arguments: { query: "pi-ai" } }],
        },
      });
      emit({
        type: "toolcall_end",
        contentIndex: 1,
        toolCall: { type: "toolCall", id: "tc-1", name: "search_docs", arguments: { query: "pi-ai" } },
      });

      emit({ type: "text_delta", contentIndex: 2, delta: "final answer" });
    },
    getLastAssistantText: () => "final answer",
    abort: async () => {},
    dispose: () => {},
  } as unknown as AgentSession;
}

async function runStream(thinkingEnabled: boolean, toolCallEnabled: boolean): Promise<MessageRole[]> {
  const authStorage = AuthStorage.inMemory();
  const modelRegistry = ModelRegistry.inMemory(authStorage);
  const model = getModel("openai", "gpt-5.4");
  if (!model) throw new Error("Expected built-in model openai/gpt-5.4 to exist in test runtime");

  const persistence = new InMemorySessionPersistence();
  const adapter = new SdkPiSessionAdapter({
    model,
    cwd: process.cwd(),
    authStorage,
    modelRegistry,
    persistence,
    thinkingEnabled,
    toolCallEnabled,
  });

  const sessionId = `sdk-stream-${Math.random().toString(36).slice(2, 8)}`;
  await persistence.createSession({
    id: sessionId,
    ownerApiKeyId: "owner",
    status: "idle",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  const fakeAgent = createStreamingAgent();
  (adapter as unknown as { runtimeSessions: Map<string, unknown> }).runtimeSessions.set(sessionId, {
    agent: fakeAgent,
  });

  await adapter.streamMessage({
    sessionId,
    role: "user",
    content: "hello",
    onEvent: () => {},
  });

  const messages = await adapter.listMessages(sessionId);
  return messages.map((message) => message.role);
}

describe("SdkPiSessionAdapter stream persistence respects feature flags", () => {
  it("emits thinking_start/end as signal-only empty data and skips empty thinking_delta chunks", async () => {
    const authStorage = AuthStorage.inMemory();
    const modelRegistry = ModelRegistry.inMemory(authStorage);
    const model = getModel("openai", "gpt-5.4");
    if (!model) throw new Error("Expected built-in model openai/gpt-5.4 to exist in test runtime");

    const persistence = new InMemorySessionPersistence();
    const adapter = new SdkPiSessionAdapter({
      model,
      cwd: process.cwd(),
      authStorage,
      modelRegistry,
      persistence,
      thinkingEnabled: true,
      toolCallEnabled: false,
    });

    const sessionId = `sdk-stream-signal-${Math.random().toString(36).slice(2, 8)}`;
    await persistence.createSession({
      id: sessionId,
      ownerApiKeyId: "owner",
      status: "idle",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const listeners = new Set<(event: unknown) => void>();
    const fakeAgent = {
      subscribe: (listener: (event: unknown) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      prompt: async () => {
        const emit = (assistantMessageEvent: Record<string, unknown>) => {
          for (const listener of listeners) {
            listener({ type: "message_update", assistantMessageEvent });
          }
        };

        emit({ type: "thinking_start", contentIndex: 0 });
        emit({ type: "thinking_delta", contentIndex: 0, delta: "" });
        emit({ type: "thinking_delta", contentIndex: 0, delta: "reasoning chunk" });
        emit({ type: "thinking_end", contentIndex: 0 });
        emit({ type: "text_delta", contentIndex: 1, delta: "final answer" });
      },
      getLastAssistantText: () => "final answer",
      abort: async () => {},
      dispose: () => {},
    } as unknown as AgentSession;

    (adapter as unknown as { runtimeSessions: Map<string, unknown> }).runtimeSessions.set(sessionId, {
      agent: fakeAgent,
    });

    const events: PiStreamEvent[] = [];
    await adapter.streamMessage({
      sessionId,
      role: "user",
      content: "hello",
      onEvent: (event) => events.push(event),
    });

    const thinkingStart = events.find((event) => event.type === "thinking_start");
    const thinkingEnd = events.find((event) => event.type === "thinking_end");
    const thinkingDeltas = events.filter((event) => event.type === "thinking_delta");

    expect(thinkingStart?.data).toBe("");
    expect(thinkingEnd?.data).toBe("");
    expect(thinkingDeltas).toHaveLength(1);
    expect(thinkingDeltas[0]?.data).toBe("reasoning chunk");

    const messages = await adapter.listMessages(sessionId);
    expect(messages.some((message) => message.role === "reasoning" && message.content.includes("reasoning chunk"))).toBe(true);
  });

  it("persists only user+assistant when both thinking/toolcall flags are false", async () => {
    const roles = await runStream(false, false);
    expect(roles).toEqual(["user", "assistant"]);
  });

  it("persists tool_call but not reasoning when thinking=false and toolcall=true", async () => {
    const roles = await runStream(false, true);
    expect(roles.includes("user")).toBe(true);
    expect(roles.includes("assistant")).toBe(true);
    expect(roles.includes("tool_call")).toBe(true);
    expect(roles.includes("reasoning")).toBe(false);
  });

  it("persists reasoning but not tool_call when thinking=true and toolcall=false", async () => {
    const roles = await runStream(true, false);
    expect(roles.includes("user")).toBe(true);
    expect(roles.includes("assistant")).toBe(true);
    expect(roles.includes("reasoning")).toBe(true);
    expect(roles.includes("tool_call")).toBe(false);
  });
});
