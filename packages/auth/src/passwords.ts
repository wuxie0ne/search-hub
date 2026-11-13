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
