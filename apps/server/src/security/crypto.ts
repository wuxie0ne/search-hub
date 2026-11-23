import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import argon2 from "argon2";

const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 65_536,
  timeCost: 3,
  parallelism: 1,
  hashLength: 32
} as const;

const WEAK_PASSWORDS = new Set([
  "password",
  "password123",
  "admin",
  "admin123",
  "searchhub",
  "changeme",
  "12345678"
]);

export function validateAdminPassword(password: string): string[] {
  const failures: string[] = [];
  if (password.length < 12) failures.push("Password must contain at least 12 characters");
  if (password.length > 256) failures.push("Password must contain at most 256 characters");
  if (WEAK_PASSWORDS.has(password.toLowerCase())) failures.push("Password is too common");
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
    failures.push("Password must include letters and numbers");
  }
  return failures;
}

export async function hashPassword(password: string): Promise<string> {
  const failures = validateAdminPassword(password);
  if (failures.length > 0) throw new Error(failures.join("; "));
  return argon2.hash(password, ARGON2_OPTIONS);
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function generateApiToken(): { token: string; prefix: string; hash: string } {
  const random = randomBytes(24).toString("base64url");
  const token = `sh_live_${random}`;
  return {
    token,
    prefix: token.slice(0, 14),
    hash: hashToken(token)
  };
}

export function generateSessionToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashToken(token) };
}

export function readBearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1]?.trim();
  return token ? token : null;
}

export class SecretBox {
  readonly #key: Buffer;
  constructor(base64Key: string) {
    const key = Buffer.from(base64Key, "base64");
    if (key.length !== 32) throw new Error("Encryption key must be 32 bytes");
    this.#key = key;
  }

  encrypt(plaintext: string, aad: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString("base64")}.${tag.toString("base64")}.${encrypted.toString("base64")}`;
  }

  decrypt(payload: string, aad: string): string {
    const parts = payload.split(".");
    if (parts.length !== 3) throw new Error("Malformed encrypted secret");
    const [ivB64, tagB64, dataB64] = parts;
    const decipher = createDecipheriv("aes-256-gcm", this.#key, Buffer.from(ivB64!, "base64"));
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(Buffer.from(tagB64!, "base64"));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataB64!, "base64")),
      decipher.final()
    ]);
    return decrypted.toString("utf8");
  }
}
