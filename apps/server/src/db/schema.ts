import { randomUUID } from "node:crypto";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex
} from "drizzle-orm/sqlite-core";

const idCol = () =>
  text("id")
    .primaryKey()
    .$defaultFn(() => randomUUID());

const ts = () =>
  integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date());

export const adminUsers = sqliteTable(
  "admin_users",
  {
    id: idCol(),
    username: text("username").notNull(),
    passwordHash: text("password_hash").notNull(),
    createdAt: ts(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date())
  },
  (t) => [uniqueIndex("admin_users_username_uq").on(t.username)]
);

export const adminSessions = sqliteTable(
  "admin_sessions",
  {
    id: idCol(),
    userId: text("user_id")
      .notNull()
      .references(() => adminUsers.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: ts()
  },
  (t) => [uniqueIndex("admin_sessions_token_uq").on(t.tokenHash)]
);

export const providers = sqliteTable("providers", {
  code: text("code").primaryKey(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
  priority: integer("priority").notNull().default(100),
  weight: integer("weight").notNull().default(1),
  baseUrl: text("base_url"),
  timeoutMs: integer("timeout_ms").notNull().default(10_000),
  maxRetries: integer("max_retries").notNull().default(1),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date())
});

export const credentials = sqliteTable(
  "credentials",
  {
    id: idCol(),
    providerCode: text("provider_code")
      .notNull()
      .references(() => providers.code, { onDelete: "cascade" }),
    alias: text("alias").notNull(),
    encryptedSecret: text("encrypted_secret").notNull(),
    operatorDisabled: integer("operator_disabled", { mode: "boolean" }).notNull().default(false),
    status: text("status", {
      enum: ["active", "cooldown", "exhausted", "invalid", "disabled"]
    })
      .notNull()
      .default("active"),
    weight: integer("weight").notNull().default(1),
    rpmLimit: integer("rpm_limit"),
    maxConcurrency: integer("max_concurrency").notNull().default(2),
    dailyQuota: integer("daily_quota"),
    monthlyQuota: integer("monthly_quota"),
    totalRequests: integer("total_requests").notNull().default(0),
    totalSuccess: integer("total_success").notNull().default(0),
    totalFailures: integer("total_failures").notNull().default(0),
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
    lastSuccessAt: integer("last_success_at", { mode: "timestamp_ms" }),
    lastErrorAt: integer("last_error_at", { mode: "timestamp_ms" }),
    lastError: text("last_error"),
    cooldownUntil: integer("cooldown_until", { mode: "timestamp_ms" }),
    createdAt: ts(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date())
  },
  (t) => [
    uniqueIndex("credentials_provider_alias_uq").on(t.providerCode, t.alias),
    index("credentials_provider_status_idx").on(t.providerCode, t.status)
  ]
);

export const apiTokens = sqliteTable(
  "api_tokens",
  {
    id: idCol(),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull(),
    tokenPrefix: text("token_prefix").notNull(),
    encryptedToken: text("encrypted_token").notNull(),
    scopes: text("scopes", { mode: "json" }).$type<string[]>().notNull(),
    allowedProviders: text("allowed_providers", { mode: "json" })
      .$type<string[]>()
      .notNull()
      .default([]),
    rpmLimit: integer("rpm_limit"),
    dailyLimit: integer("daily_limit"),
    monthlyLimit: integer("monthly_limit"),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
    createdAt: ts()
  },
  (t) => [uniqueIndex("api_tokens_hash_uq").on(t.tokenHash)]
);

export const searchLogs = sqliteTable(
  "search_logs",
  {
    id: idCol(),
    requestId: text("request_id").notNull(),
    apiTokenId: text("api_token_id"),
    query: text("query"),
    strategy: text("strategy").notNull(),
    intent: text("intent").notNull(),
    status: text("status", { enum: ["success", "partial", "empty", "error"] }).notNull(),
    providersUsed: text("providers_used", { mode: "json" }).$type<string[]>().notNull(),
    resultCount: integer("result_count").notNull().default(0),
    dedupHit: integer("dedup_hit", { mode: "boolean" }).notNull().default(false),
    cacheHit: integer("cache_hit", { mode: "boolean" }).notNull().default(false),
    latencyMs: integer("latency_ms").notNull().default(0),
    attemptsJson: text("attempts_json", { mode: "json" }).$type<unknown[]>().notNull().default([]),
    errorCode: text("error_code"),
    createdAt: ts()
  },
  (t) => [
    index("search_logs_created_idx").on(t.createdAt),
    index("search_logs_request_idx").on(t.requestId)
  ]
);

export const quotaWindows = sqliteTable(
  "quota_windows",
  {
    namespace: text("namespace").notNull(),
    key: text("key").notNull(),
    count: integer("count").notNull().default(0),
    resetAt: integer("reset_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date())
  },
  (t) => [primaryKey({ columns: [t.namespace, t.key] })]
);

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  valueJson: text("value_json", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date())
});
