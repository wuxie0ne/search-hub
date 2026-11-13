import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface EncryptionEnvelope {
  readonly version: number;
  readonly ciphertext: string;
}

export class SecretEncryptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretEncryptionError";
  }
}

export class AesGcmSecretBox {
  readonly #keys: ReadonlyMap<number, Buffer>;
  readonly #currentVersion: number;
  constructor(keys: ReadonlyMap<number, Buffer>, currentVersion: number) {
    if (!Number.isInteger(currentVersion) || currentVersion < 1)
      throw new Error("Encryption key version must be positive");
    const current = keys.get(currentVersion);
    if (!current || current.length !== 32)
      throw new Error("Current encryption key must contain exactly 32 bytes");
    for (const [version, key] of keys) {
      if (!Number.isInteger(version) || version < 1 || key.length !== 32) {
        throw new Error("Every encryption key needs a positive version and exactly 32 bytes");
      }
    }
    this.#keys = new Map(keys);
    this.#currentVersion = currentVersion;
  }

  static fromBase64(
    keys: Readonly<Record<number, string>>,
    currentVersion: number
  ): AesGcmSecretBox {
    const decoded = new Map<number, Buffer>();
    for (const [rawVersion, encoded] of Object.entries(keys)) {
      const version = Number(rawVersion);
      const key = Buffer.from(encoded, "base64");
      if (key.length !== 32)
        throw new Error(`Encryption key v${rawVersion} must decode to 32 bytes`);
      decoded.set(version, key);
    }
    return new AesGcmSecretBox(decoded, currentVersion);
  }

  get currentVersion(): number {
    return this.#currentVersion;
  }

  encrypt(secret: string, associatedData: string): EncryptionEnvelope {
    if (!secret) throw new SecretEncryptionError("Secret must not be empty");
    const key = this.#keys.get(this.#currentVersion);
    if (!key) throw new SecretEncryptionError("Encryption key is unavailable");
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(Buffer.from(associatedData, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      version: this.#currentVersion,
      ciphertext: [iv, tag, ciphertext].map((part) => part.toString("base64url")).join(".")
    };
  }

  decrypt(ciphertext: string, version: number, associatedData: string): string {
    const key = this.#keys.get(version);
    if (!key) throw new SecretEncryptionError(`Encryption key version ${version} is unavailable`);
    const parts = ciphertext.split(".");
    if (parts.length !== 3)
      throw new SecretEncryptionError("Encrypted secret has an invalid envelope");
    const [iv, tag, encrypted] = parts.map((part) => Buffer.from(part ?? "", "base64url"));
    if (!iv || !tag || !encrypted || iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
      throw new SecretEncryptionError("Encrypted secret has invalid components");
    }
    try {
      const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
      decipher.setAAD(Buffer.from(associatedData, "utf8"));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
    } catch {
      throw new SecretEncryptionError("Encrypted secret failed authentication");
    }
  }

  needsRotation(version: number): boolean {
    return version !== this.#currentVersion;
  }

  rotate(secret: string, version: number, associatedData: string): EncryptionEnvelope {
    const plaintext = this.decrypt(secret, version, associatedData);
    return this.encrypt(plaintext, associatedData);
  }
}

export function generateEncryptionKeyBase64(): string {
  return randomBytes(32).toString("base64");
}

export function secretsEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, "utf8");
  const rightBuffer = Buffer.from(right, "utf8");
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}
