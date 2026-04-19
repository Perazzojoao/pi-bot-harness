import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { MessageRecord, SessionRecord } from "../../types/api.js";
import { randomId } from "../../utils/crypto.js";
import type { SessionPersistence } from "./types.js";

interface SessionIndexFile {
  version: 1;
  sessions: SessionRecord[];
}

interface SessionFile {
  version: 1;
  session: SessionRecord;
  messages: MessageRecord[];
}

interface LockFilePayload {
  pid: number;
  createdAt: number;
  token: string;
}

interface LocalJsonSessionPersistenceOptions {
  lockRetryMs?: number;
  lockTimeoutMs?: number;
  lockStaleMs?: number;
}

const DEFAULT_LOCK_RETRY_MS = 25;
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_LOCK_STALE_MS = 30_000;
const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_INDEX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SESSION_FILE_BYTES = 8 * 1024 * 1024;

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export class LocalJsonSessionPersistence implements SessionPersistence {
  private queue: Promise<void> = Promise.resolve();

  private readonly baseDirPath: string;
  private readonly indexPath: string;
  private readonly lockPath: string;
  private readonly lockRetryMs: number;
  private readonly lockTimeoutMs: number;
  private readonly lockStaleMs: number;

  constructor(baseDir: string, options: LocalJsonSessionPersistenceOptions = {}) {
    this.baseDirPath = resolve(baseDir);
    this.indexPath = join(this.baseDirPath, "index.json");
    this.lockPath = join(this.baseDirPath, ".lock");
    this.lockRetryMs = options.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS;
    this.lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.lockStaleMs = options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
  }

  async createSession(session: SessionRecord): Promise<void> {
    await this.withLock(async () => {
      const index = await this.readIndexUnsafe();
      if (index.sessions.some((entry) => entry.id === session.id)) {
        throw new Error(`Session already exists: ${session.id}`);
      }

      await this.writeSessionFileUnsafe(session.id, {
        version: 1,
        session,
        messages: [],
      });

      index.sessions.push(session);
      await this.writeIndexUnsafe(index);
    });
  }

  async listSessions(ownerApiKeyId: string): Promise<SessionRecord[]> {
    return this.withLock(async () => {
      const index = await this.readIndexUnsafe();
      return index.sessions
        .filter((session) => session.ownerApiKeyId === ownerApiKeyId)
        .map((session) => ({ ...session }));
    });
  }

  async getSession(sessionId: string): Promise<SessionRecord | undefined> {
    return this.withLock(async () => {
      const normalizedSessionId = this.validateSessionId(sessionId);
      const index = await this.readIndexUnsafe();
      const found = index.sessions.find((session) => session.id === normalizedSessionId);
      return found ? { ...found } : undefined;
    });
  }

  async listMessages(sessionId: string): Promise<MessageRecord[]> {
    return this.withLock(async () => {
      const normalizedSessionId = this.validateSessionId(sessionId);
      const data = await this.readSessionFileUnsafe(normalizedSessionId);
      return data?.messages.map((message) => ({ ...message })) ?? [];
    });
  }

  async appendMessages(sessionId: string, messages: MessageRecord[]): Promise<void> {
    if (messages.length === 0) return;

    await this.withLock(async () => {
      const normalizedSessionId = this.validateSessionId(sessionId);
      const data = await this.readSessionFileUnsafe(normalizedSessionId);
      if (!data) throw new Error("Session not found");

      data.messages.push(...messages.map((message) => ({ ...message })));
      await this.writeSessionFileUnsafe(normalizedSessionId, data);
    });
  }

  async updateSession(session: SessionRecord): Promise<void> {
    await this.withLock(async () => {
      const normalizedSessionId = this.validateSessionId(session.id);
      const index = await this.readIndexUnsafe();
      const idx = index.sessions.findIndex((entry) => entry.id === normalizedSessionId);
      if (idx === -1) throw new Error("Session not found");

      const data = await this.readSessionFileUnsafe(normalizedSessionId);
      if (!data) throw new Error("Session not found");

      data.session = { ...session };
      index.sessions[idx] = { ...session };

      await this.writeSessionFileUnsafe(normalizedSessionId, data);
      await this.writeIndexUnsafe(index);
    });
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.queue;
    let releaseInMemoryLock!: () => void;
    this.queue = new Promise<void>((resolveQueue) => {
      releaseInMemoryLock = resolveQueue;
    });

    await previous;

    let releaseFileLock: (() => Promise<void>) | undefined;
    try {
      releaseFileLock = await this.acquireFileLock();
      return await fn();
    } finally {
      try {
        if (releaseFileLock) {
          await releaseFileLock();
        }
      } finally {
        releaseInMemoryLock();
      }
    }
  }

  private async acquireFileLock(): Promise<() => Promise<void>> {
    await this.ensureBaseDir();

    const deadline = Date.now() + this.lockTimeoutMs;
    while (true) {
      try {
        const token = randomId(12);
        const handle = await open(this.lockPath, "wx", 0o600);
        const payload: LockFilePayload = {
          pid: process.pid,
          createdAt: Date.now(),
          token,
        };
        await handle.writeFile(`${JSON.stringify(payload)}\n`);
        await handle.close();

        return async () => {
          await this.releaseFileLock(token);
        };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") throw error;

        const clearedStaleLock = await this.tryClearStaleLock();
        if (clearedStaleLock) {
          continue;
        }

        if (Date.now() >= deadline) {
          throw new Error(`Timed out acquiring session persistence lock: ${this.lockPath}`);
        }
        await sleep(this.lockRetryMs);
      }
    }
  }

  private async releaseFileLock(expectedToken: string): Promise<void> {
    try {
      const payload = await this.readLockPayload();
      if (!payload || payload.token !== expectedToken) return;
      await rm(this.lockPath, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }

  private async tryClearStaleLock(): Promise<boolean> {
    try {
      const lockStat = await stat(this.lockPath);
      const payload = await this.readLockPayload();
      const createdAt = payload?.createdAt ?? lockStat.mtimeMs;
      const ageMs = Math.max(0, Date.now() - createdAt);

      const staleByAge = ageMs >= this.lockStaleMs;
      const staleByDeadProcess =
        !!payload && !isProcessAlive(payload.pid) && ageMs >= this.lockRetryMs * 2;

      if (!staleByAge && !staleByDeadProcess) return false;

      await rm(this.lockPath, { force: true });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw error;
    }
  }

  private validateSessionId(sessionId: string): string {
    if (!SESSION_ID_PATTERN.test(sessionId)) {
      throw new Error("Invalid session id");
    }
    return sessionId;
  }

  private sessionFilePath(sessionId: string): string {
    const normalizedSessionId = this.validateSessionId(sessionId);
    const filePath = resolve(this.baseDirPath, `${normalizedSessionId}.json`);
    this.assertPathInBaseDir(filePath);
    return filePath;
  }

  private assertPathInBaseDir(targetPath: string): void {
    const baseWithSep = this.baseDirPath.endsWith(sep) ? this.baseDirPath : `${this.baseDirPath}${sep}`;
    if (targetPath === this.baseDirPath || targetPath.startsWith(baseWithSep)) return;
    throw new Error("Unsafe session persistence path");
  }

  private async ensureBaseDir(): Promise<void> {
    await mkdir(this.baseDirPath, { recursive: true, mode: 0o700 });
  }

  private async readFileChecked(path: string, maxBytes: number): Promise<string> {
    const info = await stat(path);
    if (info.size > maxBytes) {
      throw new Error(`Session persistence file exceeds safe size limit: ${path}`);
    }
    return readFile(path, "utf8");
  }

  private async readLockPayload(): Promise<LockFilePayload | undefined> {
    try {
      const raw = await readFile(this.lockPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<LockFilePayload>;
      if (
        typeof parsed.pid !== "number" ||
        !Number.isFinite(parsed.pid) ||
        typeof parsed.createdAt !== "number" ||
        !Number.isFinite(parsed.createdAt) ||
        typeof parsed.token !== "string" ||
        parsed.token.length === 0
      ) {
        return undefined;
      }
      return {
        pid: parsed.pid,
        createdAt: parsed.createdAt,
        token: parsed.token,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      return undefined;
    }
  }

  private async readIndexUnsafe(): Promise<SessionIndexFile> {
    await this.ensureBaseDir();

    try {
      const raw = await this.readFileChecked(this.indexPath, MAX_INDEX_FILE_BYTES);
      const parsed = JSON.parse(raw) as SessionIndexFile;
      if (parsed.version !== 1 || !Array.isArray(parsed.sessions)) {
        throw new Error("Invalid session index format");
      }
      return {
        version: 1,
        sessions: parsed.sessions.map((session) => ({ ...session })),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { version: 1, sessions: [] };
      }
      throw error;
    }
  }

  private async readSessionFileUnsafe(sessionId: string): Promise<SessionFile | undefined> {
    try {
      const raw = await this.readFileChecked(this.sessionFilePath(sessionId), MAX_SESSION_FILE_BYTES);
      const parsed = JSON.parse(raw) as SessionFile;
      if (parsed.version !== 1 || !parsed.session || !Array.isArray(parsed.messages)) {
        throw new Error(`Invalid session file format for ${sessionId}`);
      }
      return {
        version: 1,
        session: { ...parsed.session },
        messages: parsed.messages.map((message) => ({ ...message })),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  private async writeIndexUnsafe(index: SessionIndexFile): Promise<void> {
    await this.writeJsonAtomic(this.indexPath, index);
  }

  private async writeSessionFileUnsafe(sessionId: string, data: SessionFile): Promise<void> {
    await this.writeJsonAtomic(this.sessionFilePath(sessionId), data);
  }

  private async writeJsonAtomic(path: string, data: unknown): Promise<void> {
    this.assertPathInBaseDir(path);
    await this.ensureBaseDir();
    const tmpPath = `${path}.${randomId(6)}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    await rename(tmpPath, path);
  }
}
