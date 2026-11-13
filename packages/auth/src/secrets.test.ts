import { describe, expect, it } from "vitest";

import { AesGcmSecretBox, SecretEncryptionError } from "./secrets.js";

describe("AesGcmSecretBox", () => {
  const v1 = Buffer.alloc(32, 1).toString("base64");
  const v2 = Buffer.alloc(32, 2).toString("base64");

  it("round trips without exposing plaintext", () => {
    const box = AesGcmSecretBox.fromBase64({ 1: v1 }, 1);
    const encrypted = box.encrypt("provider-secret", "credential:123");
    expect(encrypted.ciphertext).not.toContain("provider-secret");
    expect(box.decrypt(encrypted.ciphertext, encrypted.version, "credential:123")).toBe(
      "provider-secret"
    );
  });

  it("rejects tampering and wrong associated data", () => {
    const box = AesGcmSecretBox.fromBase64({ 1: v1 }, 1);
    const encrypted = box.encrypt("provider-secret", "credential:123");
    expect(() => box.decrypt(encrypted.ciphertext, 1, "credential:999")).toThrow(
      SecretEncryptionError
    );
    const tampered = `${encrypted.ciphertext[0] === "A" ? "B" : "A"}${encrypted.ciphertext.slice(1)}`;
    expect(() => box.decrypt(tampered, 1, "credential:123")).toThrow(SecretEncryptionError);
  });

  it("supports keyring rotation", () => {
    const oldBox = AesGcmSecretBox.fromBase64({ 1: v1 }, 1);
    const encrypted = oldBox.encrypt("provider-secret", "credential:123");
    const newBox = AesGcmSecretBox.fromBase64({ 1: v1, 2: v2 }, 2);
    const rotated = newBox.rotate(encrypted.ciphertext, encrypted.version, "credential:123");
    expect(rotated.version).toBe(2);
    expect(newBox.decrypt(rotated.ciphertext, rotated.version, "credential:123")).toBe(
      "provider-secret"
    );
  });
});
