import type { MessageRecord, SessionRecord } from "../../types/api.js";

export interface PiStreamBaseEvent {
  data: string;
}

export interface PiDeltaEvent extends PiStreamBaseEvent {
  type: "delta";
}

export interface PiDoneEvent extends PiStreamBaseEvent {
  type: "done";
}

export interface PiErrorEvent extends PiStreamBaseEvent {
  type: "error";
}

export interface PiStatusEvent extends PiStreamBaseEvent {
  type: "status";
}

export interface PiThinkingStartEvent extends PiStreamBaseEvent {
  type: "thinking_start";
}

export interface PiThinkingDeltaEvent extends PiStreamBaseEvent {
  type: "thinking_delta";
}

export interface PiThinkingEndEvent extends PiStreamBaseEvent {
  type: "thinking_end";
}

export interface PiToolCallStartEvent extends PiStreamBaseEvent {
  type: "toolcall_start";
}

export interface PiToolCallDeltaEvent extends PiStreamBaseEvent {
  type: "toolcall_delta";
}

export interface PiToolCallEndEvent extends PiStreamBaseEvent {
  type: "toolcall_end";
}

export type PiStreamEvent =
  | PiDeltaEvent
  | PiDoneEvent
  | PiErrorEvent
  | PiStatusEvent
  | PiThinkingStartEvent
  | PiThinkingDeltaEvent
  | PiThinkingEndEvent
  | PiToolCallStartEvent
  | PiToolCallDeltaEvent
  | PiToolCallEndEvent;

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
