import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const workspaceRoot = fileURLToPath(new URL("../../../", import.meta.url));

export function loadLocalEnvironment(): void {
  try {
    process.loadEnvFile(resolve(workspaceRoot, ".env"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

const booleanFromEnvironment = z
  .enum(["true", "false", "1", "0"])
  .transform((value) => value === "true" || value === "1");

const ConfigSchema = z.object({
  APP_ENV: z.enum(["development", "test", "production"]).default("development"),
  HTTP_HOST: z.string().default("0.0.0.0"),
  HTTP_PORT: z.coerce.number().int().min(1).max(65_535).default(8080),
  PUBLIC_ORIGIN: z.url().default("http://localhost:8080"),
  DATABASE_PATH: z.string().trim().min(1),
  REDIS_URL: z.url(),
  ENCRYPTION_KEY: z.string().min(1),
  ENCRYPTION_KEY_VERSION: z.coerce.number().int().positive().default(1),
  ENCRYPTION_KEYRING: z.string().optional(),
  SESSION_SECRET: z.string().min(32),
  ADMIN_USERNAME: z.string().min(1).max(128).optional(),
  ADMIN_PASSWORD: z.string().min(12).max(256).optional(),
  MCP_ENABLED: booleanFromEnvironment.default(true),
  MCP_PATH: z.string().startsWith("/").default("/mcp"),
  TRUSTED_ORIGINS: z.string().default("http://localhost:5173,http://localhost:8080"),
  SEARCH_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
  PROVIDER_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(10_000),
  SEARCH_CACHE_ENABLED: booleanFromEnvironment.default(true),
  SEARCH_LOG_QUERY_TEXT: booleanFromEnvironment.default(true),
  SEARCH_LOG_RETENTION_DAYS: z.coerce.number().int().min(1).max(3_650).default(7),
  STATS_RETENTION_DAYS: z.coerce.number().int().min(7).max(3_650).default(90),
  METRICS_ENABLED: booleanFromEnvironment.default(false),
  METRICS_TOKEN: z.string().min(16).optional(),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  MIGRATIONS_PATH: z.string().default(resolve(workspaceRoot, "migrations")),
  WEB_ROOT: z.string().default(resolve(workspaceRoot, "apps/web/dist")),
  ADMIN_INITIALIZED: booleanFromEnvironment.default(false)
});

export type AppConfig = z.infer<typeof ConfigSchema> & {
  readonly trustedOrigins: readonly string[];
};

export function loadConfig(environment: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = ConfigSchema.parse(environment);
  const keyBytes = Buffer.from(parsed.ENCRYPTION_KEY, "base64");
  if (keyBytes.length !== 32) {
    throw new Error("ENCRYPTION_KEY must be a base64-encoded 32-byte key");
  }
  if (parsed.ENCRYPTION_KEYRING) {
    let ring: unknown;
    try {
      ring = JSON.parse(parsed.ENCRYPTION_KEYRING);
    } catch {
      throw new Error("ENCRYPTION_KEYRING must be a JSON object of version to base64 key");
    }
    if (!ring || typeof ring !== "object" || Array.isArray(ring)) {
      throw new Error("ENCRYPTION_KEYRING must be a JSON object of version to base64 key");
    }
    for (const [version, encoded] of Object.entries(ring)) {
      if (
        !/^\d+$/.test(version) ||
        typeof encoded !== "string" ||
        Buffer.from(encoded, "base64").length !== 32
      ) {
        throw new Error(`Invalid ENCRYPTION_KEYRING entry for version ${version}`);
      }
    }
  }
  return {
    ...parsed,
    DATABASE_PATH:
      parsed.DATABASE_PATH === ":memory:"
        ? parsed.DATABASE_PATH
        : resolve(workspaceRoot, parsed.DATABASE_PATH),
    trustedOrigins: parsed.TRUSTED_ORIGINS.split(",")
      .map((origin) => origin.trim())
      .filter(Boolean)
  };
}
