import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const ApiScopeSchema = ["search:read", "fetch:read", "providers:read"] as const;
export type ApiScope = (typeof ApiScopeSchema)[number];

export interface GeneratedToken {
  readonly token: string;
  readonly prefix: string;
  readonly hash: string;
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function constantTimeTokenMatch(left: string, right: string): boolean {
  const leftDigest = Buffer.from(hashToken(left), "hex");
  const rightDigest = Buffer.from(hashToken(right), "hex");
  return timingSafeEqual(leftDigest, rightDigest);
}

export function generateApiToken(): GeneratedToken {
  const random = randomBytes(32).toString("base64url");
  const prefix = `sh_${random.slice(0, 8)}`;
  const token = `${prefix}.${random}`;
  return { token, prefix, hash: hashToken(token) };
}

export function generateOpaqueToken(): GeneratedToken {
  const token = randomBytes(48).toString("base64url");
  return { token, prefix: token.slice(0, 8), hash: hashToken(token) };
}

export function readBearerToken(authorization: string | undefined): string | null {
  if (!authorization) return null;
  const match = /^Bearer\s+([A-Za-z0-9._~+/=-]+)$/i.exec(authorization.trim());
  return match?.[1] ?? null;
}
