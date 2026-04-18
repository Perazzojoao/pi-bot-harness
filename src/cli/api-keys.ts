#!/usr/bin/env node
import { loadEnv, resolveAppPath } from "../config/env.js";
import { ApiKeyStore } from "../services/api-key-store.js";

function printHelp(): void {
  console.log(`Usage:
  npm run keys -- create --label "my service"
  npm run keys -- list
  npm run keys -- revoke --prefix pk_live_abcd
`);
}

async function main(): Promise<void> {
  const env = loadEnv();
  const store = new ApiKeyStore(resolveAppPath(env.API_KEYS_FILE));
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || ["-h", "--help"].includes(command)) {
    printHelp();
    return;
  }

  if (command === "create") {
    const labelIndex = args.findIndex((arg) => arg === "--label");
    const label = labelIndex >= 0 ? args[labelIndex + 1] : undefined;
    if (!label) {
      throw new Error("Missing --label for create command");
    }

    const created = await store.create(label);
    console.log("API key created (store this now, it won't be shown again):");
    console.log(created.plaintextKey);
    console.log("metadata:", created.metadata);
    return;
  }

  if (command === "list") {
    const keys = await store.list();
    if (!keys.length) {
      console.log("No API keys found");
      return;
    }

    for (const key of keys) {
      console.log(
        `${key.prefix} | ${key.label} | created=${key.createdAt} | revoked=${key.revokedAt ?? "no"} | lastUsed=${key.lastUsedAt ?? "never"}`,
      );
    }
    return;
  }

  if (command === "revoke") {
    const prefixIndex = args.findIndex((arg) => arg === "--prefix");
    const prefix = prefixIndex >= 0 ? args[prefixIndex + 1] : undefined;
    if (!prefix) {
      throw new Error("Missing --prefix for revoke command");
    }

    const revoked = await store.revokeByPrefix(prefix);
    if (!revoked) {
      console.log(`No active key found with prefix ${prefix}`);
      return;
    }

    console.log("Key revoked:", revoked);
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main().catch((error) => {
  console.error((error as Error).message);
  process.exit(1);
});
