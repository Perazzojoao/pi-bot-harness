import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ApiKeyStore } from "../src/services/api-key-store.js";

describe("ApiKeyStore concurrency safety", () => {
  it("does not lose revocation under concurrent verifyAndTouch operations", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-key-store-test-"));
    const filePath = join(root, "keys.json");
    const store = new ApiKeyStore(filePath);

    try {
      const created = await store.create("concurrency-key");
      const prefix = created.metadata.prefix;

      const verifies = Array.from({ length: 25 }, () => store.verifyAndTouch(created.plaintextKey));
      const revokePromise = store.revokeByPrefix(prefix);

      await Promise.all([...verifies, revokePromise]);

      const revokedList = await store.list();
      const revokedEntry = revokedList.find((entry) => entry.prefix === prefix);
      expect(revokedEntry).toBeDefined();
      expect(revokedEntry?.revokedAt).toBeDefined();

      const verifyAfter = await store.verifyAndTouch(created.plaintextKey);
      expect(verifyAfter).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
