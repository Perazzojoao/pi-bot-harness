import type { FastifyBaseLogger } from "fastify";
import type { MessageRecord } from "../types/api.js";
import { randomId } from "../utils/crypto.js";
import type { PiSessionAdapter, PiStreamEvent } from "./pi/types.js";

export type SessionRunEvent = PiStreamEvent & {
  sessionId: string;
  runId: string;
};

interface ActiveRun {
  runId: string;
  ownerApiKeyId: string;
  startedAt: number;
}

export interface ExecuteSessionRunInput {
  sessionId: string;
  ownerApiKeyId: string;
  role: "user" | "system";
  content: string;
  source: "http" | "ws";
}

export interface ExecuteSessionRunOutput {
  runId: string;
  messages: MessageRecord[];
}

export class SessionBusyError extends Error {
  constructor(
    public readonly sessionId: string,
    public readonly runId: string,
  ) {
    super("Session is already processing a run");
    this.name = "SessionBusyError";
  }
}

export class SessionRunManager {
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly subscribers = new Map<string, Set<(event: SessionRunEvent) => void>>();

  constructor(
    private readonly piAdapter: PiSessionAdapter,
    private readonly logger: FastifyBaseLogger,
  ) {}

  subscribe(sessionId: string, onEvent: (event: SessionRunEvent) => void): () => void {
    const listeners = this.subscribers.get(sessionId) ?? new Set<(event: SessionRunEvent) => void>();
    listeners.add(onEvent);
    this.subscribers.set(sessionId, listeners);

    const activeRun = this.activeRuns.get(sessionId);
    if (activeRun) {
      onEvent({
        sessionId,
        runId: activeRun.runId,
        type: "status",
        data: "streaming",
      });
    }

    return () => {
      const current = this.subscribers.get(sessionId);
      if (!current) return;
      current.delete(onEvent);
      if (current.size === 0) this.subscribers.delete(sessionId);
    };
  }

  async executeMessage(input: ExecuteSessionRunInput): Promise<ExecuteSessionRunOutput> {
    const existing = this.activeRuns.get(input.sessionId);
    if (existing) {
      throw new SessionBusyError(input.sessionId, existing.runId);
    }

    const runId = randomId(10);
    this.activeRuns.set(input.sessionId, {
      runId,
      ownerApiKeyId: input.ownerApiKeyId,
      startedAt: Date.now(),
    });

    this.logger.info(
      {
        sessionId: input.sessionId,
        runId,
        ownerApiKeyId: input.ownerApiKeyId,
        source: input.source,
      },
      "session-run-started",
    );

    const beforeMessages = await this.piAdapter.listMessages(input.sessionId);
    const beforeIds = new Set(beforeMessages.map((message) => message.id));
    let streamErrorSent = false;

    try {
      await this.piAdapter.streamMessage({
        sessionId: input.sessionId,
        role: input.role,
        content: input.content,
        onEvent: (event) => {
          if (event.type === "error") {
            streamErrorSent = true;
          }
          this.emit({
            ...event,
            sessionId: input.sessionId,
            runId,
          });
        },
      });

      const afterMessages = await this.piAdapter.listMessages(input.sessionId);
      const createdMessages = afterMessages.filter((message) => !beforeIds.has(message.id));
      const responseMessages =
        input.source === "http"
          ? createdMessages.filter((message) => message.role === "user" || message.role === "assistant")
          : createdMessages;

      this.logger.info(
        {
          sessionId: input.sessionId,
          runId,
          ownerApiKeyId: input.ownerApiKeyId,
          durationMs: Date.now() - (this.activeRuns.get(input.sessionId)?.startedAt ?? Date.now()),
          createdMessages: createdMessages.length,
        },
        "session-run-finished",
      );

      return {
        runId,
        messages: responseMessages,
      };
    } catch (error) {
      if (!streamErrorSent) {
        this.emit({
          sessionId: input.sessionId,
          runId,
          type: "error",
          data: (error as Error).message,
        });
      }

      this.logger.warn(
        {
          sessionId: input.sessionId,
          runId,
          ownerApiKeyId: input.ownerApiKeyId,
          durationMs: Date.now() - (this.activeRuns.get(input.sessionId)?.startedAt ?? Date.now()),
          err: error,
        },
        "session-run-failed",
      );
      throw error;
    } finally {
      this.activeRuns.delete(input.sessionId);
    }
  }

  private emit(event: SessionRunEvent): void {
    const listeners = this.subscribers.get(event.sessionId);
    if (!listeners || listeners.size === 0) return;

    for (const listener of listeners) {
      listener(event);
    }
  }
}
