import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalJsonSessionPersistence } from "../src/services/session-persistence/local-json-backend.js";
import type { MessageRecord, SessionRecord } from "../src/types/api.js";

function buildSession(id: string, ownerApiKeyId = "owner"): SessionRecord {
  const now = new Date().toISOString();
  return {
    id,
    ownerApiKeyId,
    status: "idle",
    createdAt: now,
    updatedAt: now,
  };
}

function buildMessage(sessionId: string, role: MessageRecord["role"], content: string): MessageRecord {
  return {
    id: `${role}-${Math.random().toString(36).slice(2, 8)}`,
    sessionId,
    role,
    content,
    createdAt: new Date().toISOString(),
  };
}

describe("LocalJsonSessionPersistence", () => {
  it("persists sessions, index and messages on disk", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-session-persistence-"));
    const baseDir = join(root, "data", "sessions");
    const persistence = new LocalJsonSessionPersistence(baseDir);

    try {
      const session = buildSession("s1", "owner-a");
      await persistence.createSession(session);

      const listed = await persistence.listSessions("owner-a");
      expect(listed).toHaveLength(1);
      expect(listed[0]).toBeDefined();
      expect(listed[0]?.id).toBe("s1");

      const user = buildMessage("s1", "user", "hello");
      const reasoning = {
        ...buildMessage("s1", "reasoning", "thinking chunk"),
        metadata: {
          streamEventType: "thinking",
          contentIndex: 0,
        },
      };
      const toolCall = {
        ...buildMessage("s1", "tool_call", JSON.stringify({ name: "search_docs", arguments: { q: "pi" } })),
        metadata: {
          streamEventType: "toolcall",
          contentIndex: 1,
          toolName: "search_docs",
        },
      };
      const assistant = buildMessage("s1", "assistant", "world");
      await persistence.appendMessages("s1", [user, reasoning, toolCall, assistant]);

      const messages = await persistence.listMessages("s1");
      expect(messages).toHaveLength(4);
      expect(messages[0]).toBeDefined();
      expect(messages[1]).toBeDefined();
      expect(messages[2]).toBeDefined();
      expect(messages[3]).toBeDefined();
      expect(messages[0]?.content).toBe("hello");
      expect(messages[1]?.role).toBe("reasoning");
      expect(messages[2]?.role).toBe("tool_call");
      expect(messages[1]?.metadata).toEqual({ streamEventType: "thinking", contentIndex: 0 });
      expect(messages[2]?.metadata).toEqual({ streamEventType: "toolcall", contentIndex: 1, toolName: "search_docs" });
      expect(messages[3]?.content).toBe("world");

      const indexRaw = await readFile(join(baseDir, "index.json"), "utf8");
      const index = JSON.parse(indexRaw) as { version: number; sessions: SessionRecord[] };
      expect(index.version).toBe(1);
      expect(index.sessions.some((entry) => entry.id === "s1")).toBe(true);

      const sessionRaw = await readFile(join(baseDir, "s1.json"), "utf8");
      const sessionFile = JSON.parse(sessionRaw) as {
        version: number;
        session: SessionRecord;
        messages: MessageRecord[];
      };
      expect(sessionFile.version).toBe(1);
      expect(sessionFile.messages).toHaveLength(4);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("releases in-memory lock when file-lock acquisition fails (no deadlock)", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-session-persistence-deadlock-"));
    const baseDir = join(root, "data", "sessions");
    const lockPath = join(baseDir, ".lock");

    try {
      await mkdir(baseDir, { recursive: true });
      await writeFile(lockPath, "not-json\n", { mode: 0o600 });

      const blocked = new LocalJsonSessionPersistence(baseDir, {
        lockTimeoutMs: 60,
        lockRetryMs: 10,
        lockStaleMs: 60_000,
      });

      await expect(blocked.listSessions("owner-a")).rejects.toThrow(/Timed out acquiring session persistence lock/);

      await rm(lockPath, { force: true });

      const recovered = new LocalJsonSessionPersistence(baseDir, {
        lockTimeoutMs: 300,
        lockRetryMs: 10,
        lockStaleMs: 60_000,
      });

      await expect(recovered.listSessions("owner-a")).resolves.toEqual([]);
      await expect(recovered.getSession("s1")).resolves.toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("clears stale lock from dead process payload and proceeds", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-session-persistence-stale-"));
    const baseDir = join(root, "data", "sessions");
    const lockPath = join(baseDir, ".lock");

    try {
      await mkdir(baseDir, { recursive: true });
      await writeFile(
        lockPath,
        `${JSON.stringify({ pid: 9_999_999, createdAt: Date.now() - 1_000, token: "stale-token" })}\n`,
        { mode: 0o600 },
      );

      const persistence = new LocalJsonSessionPersistence(baseDir, {
        lockTimeoutMs: 500,
        lockRetryMs: 10,
        lockStaleMs: 10_000,
      });

      await expect(persistence.listSessions("owner-a")).resolves.toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("serializes concurrent writes without losing messages", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-session-persistence-concurrency-"));
    const baseDir = join(root, "data", "sessions");
    const persistence = new LocalJsonSessionPersistence(baseDir);

    try {
      await persistence.createSession(buildSession("s2", "owner-b"));

      await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          persistence.appendMessages("s2", [buildMessage("s2", "user", `msg-${index}`)]),
        ),
      );

      const messages = await persistence.listMessages("s2");
      expect(messages).toHaveLength(20);
      const payloads = new Set(messages.map((message) => message.content));
      expect(payloads.size).toBe(20);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects invalid session ids to prevent path traversal", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-session-persistence-path-"));
    const baseDir = join(root, "data", "sessions");
    const persistence = new LocalJsonSessionPersistence(baseDir);

    try {
      await expect(persistence.getSession("../evil")).rejects.toThrow("Invalid session id");
      await expect(persistence.listMessages("../../etc/passwd")).rejects.toThrow("Invalid session id");
      await expect(
        persistence.appendMessages("..\\..\\windows", [buildMessage("s", "user", "x")]),
      ).rejects.toThrow("Invalid session id");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects oversized persistence files to mitigate DoS", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-session-persistence-size-"));
    const baseDir = join(root, "data", "sessions");
    const persistence = new LocalJsonSessionPersistence(baseDir);

    try {
      await mkdir(baseDir, { recursive: true });
      await writeFile(
        join(baseDir, "index.json"),
        JSON.stringify({ version: 1, sessions: [] }) + "\n" + " ".repeat(2_500_000),
        "utf8",
      );

      await expect(persistence.listSessions("owner")).rejects.toThrow("exceeds safe size limit");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
