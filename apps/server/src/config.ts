import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validFeedUrl } from "./proxy/feed.js";
import { z } from "zod";

const workspaceRoot = fileURLToPath(new URL("../../../", import.meta.url));

export function loadLocalEnvironment(): void {
  try {
    process.loadEnvFile(resolve(workspaceRoot, ".env"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

const boolEnv = z
  .enum(["true", "false", "1", "0"])
  .transform((value) => value === "true" || value === "1");

const ConfigSchema = z.object({
  APP_ENV: z.enum(["development", "test", "production"]).default("development"),
  HTTP_HOST: z.string().default("0.0.0.0"),
  HTTP_PORT: z.coerce.number().int().min(1).max(65_535).default(8080),
  PUBLIC_ORIGIN: z.url().default("http://localhost:8080"),
  DATABASE_PATH: z.string().trim().min(1),
  ENCRYPTION_KEY: z.string().min(1),
  SESSION_SECRET: z.string().min(32),
  ADMIN_USERNAME: z.string().min(1).max(128).optional(),
  ADMIN_PASSWORD: z.string().min(12).max(256).optional(),
  MCP_TOOL_PROFILE: z.enum(["minimal", "standard", "full"]).optional(),
  SEARCHHUB_PROXY_PUBLIC: boolEnv.optional(),
  SEARCHHUB_PROXY_FEED: z
    .string()
    .trim()
    .refine(validFeedUrl, "Expected a public HTTPS proxy subscription")
    .optional(),
  SEARCHHUB_PROXY_REFRESH_SECONDS: z.coerce.number().int().min(60).max(86400).optional(),
  SEARCH_CONCURRENCY: z.coerce.number().int().min(1).max(32).optional(),
  FETCH_CONCURRENCY: z.coerce.number().int().min(1).max(16).optional(),
  MCP_ENABLED: boolEnv.default(true),
  MCP_PATH: z.string().startsWith("/").default("/mcp"),
  TRUSTED_ORIGINS: z.string().default("http://localhost:5173,http://localhost:8080"),
  SEARCH_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
  SEARCHHUB_EXTRACT_ENDPOINT: z.url().startsWith("https://").optional(),
  SEARCHHUB_RENDER_ENDPOINT: z.url().startsWith("https://").optional(),
  PROVIDER_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(10_000),
  SEARCH_CACHE_ENABLED: boolEnv.default(true),
  SEARCH_LOG_QUERY_TEXT: boolEnv.default(true),
  SEARCH_LOG_RETENTION_DAYS: z.coerce.number().int().min(1).max(3_650).default(7),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  WEB_ROOT: z.string().default(resolve(workspaceRoot, "apps/web/dist"))
});

export type AppConfig = z.infer<typeof ConfigSchema> & {
  readonly trustedOrigins: readonly string[];
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = ConfigSchema.parse(env);
  if (Buffer.from(parsed.ENCRYPTION_KEY, "base64").length !== 32) {
    throw new Error("ENCRYPTION_KEY must be a base64-encoded 32-byte key");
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
