import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export function sha256(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function generateApiKey(): string {
  return `pk_live_${randomBytes(24).toString("base64url")}`;
}

export function buildApiKeyPrefix(plaintextKey: string): string {
  return plaintextKey.slice(0, 12);
}

export function safeEqualHex(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, "hex");
  const b = Buffer.from(bHex, "hex");

  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function randomId(length = 16): string {
  return randomBytes(length).toString("hex");
}
