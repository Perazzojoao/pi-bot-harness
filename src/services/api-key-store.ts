import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ApiKeyMetadata } from "../types/api.js";
import { buildApiKeyPrefix, generateApiKey, randomId, safeEqualHex, sha256 } from "../utils/crypto.js";
import { nowIso } from "../utils/time.js";

interface StoredApiKey extends ApiKeyMetadata {
  hash: string;
}

interface ApiKeyFile {
  version: 1;
  keys: StoredApiKey[];
}

export class ApiKeyStore {
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async create(label: string): Promise<{ plaintextKey: string; metadata: ApiKeyMetadata }> {
    return this.withLock(async () => {
      const data = await this.readDataUnsafe();
      const plaintextKey = generateApiKey();
      const now = nowIso();

      const entry: StoredApiKey = {
        id: randomId(10),
        label,
        prefix: buildApiKeyPrefix(plaintextKey),
        hash: sha256(plaintextKey),
        createdAt: now,
      };

      data.keys.push(entry);
      await this.writeDataUnsafe(data);

      return {
        plaintextKey,
        metadata: this.withoutHash(entry),
      };
    });
  }

  async list(): Promise<ApiKeyMetadata[]> {
    return this.withLock(async () => {
      const data = await this.readDataUnsafe();
      return data.keys.map((entry) => this.withoutHash(entry));
    });
  }

  async revokeByPrefix(prefix: string): Promise<ApiKeyMetadata | undefined> {
    return this.withLock(async () => {
      const data = await this.readDataUnsafe();
      const entry = data.keys.find((key) => key.prefix === prefix && !key.revokedAt);
      if (!entry) return undefined;

      entry.revokedAt = nowIso();
      await this.writeDataUnsafe(data);
      return this.withoutHash(entry);
    });
  }

  async verifyAndTouch(plaintextKey: string): Promise<ApiKeyMetadata | undefined> {
    return this.withLock(async () => {
      const data = await this.readDataUnsafe();
      const hash = sha256(plaintextKey);

      let match: StoredApiKey | undefined;
      for (const key of data.keys) {
        if (key.revokedAt) continue;
        if (safeEqualHex(key.hash, hash)) {
          match = key;
          break;
        }
      }

      if (!match) return undefined;

      match.lastUsedAt = nowIso();
      await this.writeDataUnsafe(data);

      return this.withoutHash(match);
    });
  }

  private withoutHash(entry: StoredApiKey): ApiKeyMetadata {
    const { hash: _hash, ...metadata } = entry;
    return metadata;
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });

    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async readDataUnsafe(): Promise<ApiKeyFile> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as ApiKeyFile;

      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.keys)) {
        throw new Error("Invalid API key store file structure");
      }

      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { version: 1, keys: [] };
      }
      throw error;
    }
  }

  private async writeDataUnsafe(data: ApiKeyFile): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${randomId(6)}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    await rename(tmpPath, this.filePath);
  }
}
