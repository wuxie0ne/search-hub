import { randomUUID } from "node:crypto";
import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex
} from "drizzle-orm/sqlite-core";

const primaryId = () =>
  text("id")
    .primaryKey()
    .$defaultFn(() => randomUUID());

const timestamps = {
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date())
};

export const providerDefinitions = sqliteTable(
  "provider_definitions",
  {
    id: primaryId(),
    code: text("code").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull(),
    protocol: text("protocol", { enum: ["rest", "mcp", "mixed"] }).notNull(),
    credentialMode: text("credential_mode", {
      enum: ["required", "optional", "anonymous_only"]
    }).notNull(),
    capabilities: text("capabilities", { mode: "json" }).$type<string[]>().notNull(),
    supportedFilters: text("supported_filters", { mode: "json" })
      .$type<Record<string, boolean>>()
      .notNull()
      .default({}),
    maxResults: integer("max_results").notNull(),
    implementationStatus: text("implementation_status", {
      enum: ["planned", "implemented", "simulated", "live_verified", "degraded", "deprecated"]
    })
      .notNull()
      .default("planned"),
    ...timestamps
  },
  (table) => [uniqueIndex("provider_definitions_code_uq").on(table.code)]
);

export const providerInstances = sqliteTable(
  "provider_instances",
  {
    id: primaryId(),
    providerCode: text("provider_code")
      .notNull()
      .references(() => providerDefinitions.code, { onDelete: "cascade", onUpdate: "cascade" }),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
    priority: integer("priority").notNull().default(100),
    weight: integer("weight").notNull().default(1),
    baseUrl: text("base_url"),
    mcpUrl: text("mcp_url"),
    protocolMode: text("protocol_mode"),
    settingsJson: text("settings_json", { mode: "json" })
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    timeoutMs: integer("timeout_ms").notNull().default(10_000),
    maxRetries: integer("max_retries").notNull().default(1),
    ...timestamps
  },
  (table) => [
    uniqueIndex("provider_instances_code_uq").on(table.providerCode),
    index("provider_instances_enabled_priority_idx").on(table.enabled, table.priority)
  ]
);

export const providerCredentials = sqliteTable(
  "provider_credentials",
  {
    id: primaryId(),
    providerInstanceId: text("provider_instance_id")
      .notNull()
      .references(() => providerInstances.id, { onDelete: "cascade" }),
    alias: text("alias").notNull(),
    credentialType: text("credential_type").notNull().default("api_key"),
    encryptedSecret: text("encrypted_secret").notNull(),
    encryptionVersion: integer("encryption_version").notNull().default(1),
    status: text("status", {
      enum: ["active", "testing", "cooldown", "exhausted", "invalid", "disabled"]
    })
      .notNull()
      .default("active"),
    weight: integer("weight").notNull().default(1),
    rpmLimit: integer("rpm_limit"),
    maxConcurrency: integer("max_concurrency").notNull().default(1),
    dailyQuota: integer("daily_quota"),
    monthlyQuota: integer("monthly_quota"),
    quotaUnit: text("quota_unit").notNull().default("requests"),
    quotaTimezone: text("quota_timezone").notNull().default("UTC"),
    estimatedCostPerRequest: real("estimated_cost_per_request"),
    totalRequests: integer("total_requests").notNull().default(0),
    totalSuccess: integer("total_success").notNull().default(0),
    totalFailures: integer("total_failures").notNull().default(0),
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
    lastSuccessAt: integer("last_success_at", { mode: "timestamp_ms" }),
    lastErrorAt: integer("last_error_at", { mode: "timestamp_ms" }),
    lastError: text("last_error"),
    cooldownUntil: integer("cooldown_until", { mode: "timestamp_ms" }),
    quotaResetAt: integer("quota_reset_at", { mode: "timestamp_ms" }),
    ...timestamps
  },
  (table) => [
    uniqueIndex("provider_credentials_alias_uq").on(table.providerInstanceId, table.alias),
    index("provider_credentials_status_idx").on(table.providerInstanceId, table.status)
  ]
);

export const adminUsers = sqliteTable(
  "admin_users",
  {
    id: primaryId(),
    username: text("username").notNull(),
    passwordHash: text("password_hash").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    failedAttempts: integer("failed_attempts").notNull().default(0),
    lockedUntil: integer("locked_until", { mode: "timestamp_ms" }),
    lastLoginAt: integer("last_login_at", { mode: "timestamp_ms" }),
    ...timestamps
  },
  (table) => [uniqueIndex("admin_users_username_uq").on(table.username)]
);

export const adminSessions = sqliteTable(
  "admin_sessions",
  {
    id: primaryId(),
    userId: text("user_id")
      .notNull()
      .references(() => adminUsers.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    csrfHash: text("csrf_hash").notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date())
  },
  (table) => [
    uniqueIndex("admin_sessions_token_uq").on(table.tokenHash),
    index("admin_sessions_expiry_idx").on(table.expiresAt)
  ]
);

export const apiTokens = sqliteTable(
  "api_tokens",
  {
    id: primaryId(),
    name: text("name").notNull(),
    tokenPrefix: text("token_prefix").notNull(),
    tokenHash: text("token_hash").notNull(),
    encryptedSecret: text("encrypted_secret"),
    encryptionVersion: integer("encryption_version"),
    scopes: text("scopes", { mode: "json" }).$type<string[]>().notNull().default([]),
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
    ...timestamps
  },
  (table) => [
    uniqueIndex("api_tokens_hash_uq").on(table.tokenHash),
    index("api_tokens_prefix_idx").on(table.tokenPrefix)
  ]
);

export const searchRequests = sqliteTable(
  "search_requests",
  {
    id: primaryId(),
    requestId: text("request_id").notNull(),
    apiTokenId: text("api_token_id").references(() => apiTokens.id, { onDelete: "set null" }),
    queryText: text("query_text"),
    queryHash: text("query_hash").notNull(),
    intent: text("intent").notNull(),
    strategy: text("strategy").notNull(),
    language: text("language"),
    region: text("region"),
    freshness: text("freshness"),
    status: text("status", { enum: ["success", "partial", "failure"] }).notNull(),
    resultCount: integer("result_count").notNull().default(0),
    deduplicatedCount: integer("deduplicated_count").notNull().default(0),
    validUrlCount: integer("valid_url_count").notNull().default(0),
    latencyMs: integer("latency_ms").notNull(),
    cacheHit: integer("cache_hit", { mode: "boolean" }).notNull().default(false),
    errorType: text("error_type"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date())
  },
  (table) => [
    uniqueIndex("search_requests_request_id_uq").on(table.requestId),
    index("search_requests_created_idx").on(table.createdAt),
    index("search_requests_token_created_idx").on(table.apiTokenId, table.createdAt)
  ]
);

export const providerAttempts = sqliteTable(
  "provider_attempts",
  {
    id: primaryId(),
    searchRequestId: text("search_request_id")
      .notNull()
      .references(() => searchRequests.id, { onDelete: "cascade" }),
    providerInstanceId: text("provider_instance_id").references(() => providerInstances.id, {
      onDelete: "set null"
    }),
    credentialId: text("credential_id").references(() => providerCredentials.id, {
      onDelete: "set null"
    }),
    status: text("status", { enum: ["success", "failure", "timeout", "empty"] }).notNull(),
    errorType: text("error_type"),
    httpStatus: integer("http_status"),
    latencyMs: integer("latency_ms").notNull(),
    resultCount: integer("result_count").notNull().default(0),
    validUrlCount: integer("valid_url_count").notNull().default(0),
    estimatedCost: real("estimated_cost"),
    quotaConsumed: real("quota_consumed"),
    fallbackReason: text("fallback_reason"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date())
  },
  (table) => [
    index("provider_attempts_request_idx").on(table.searchRequestId),
    index("provider_attempts_provider_created_idx").on(table.providerInstanceId, table.createdAt)
  ]
);

export const quotaSnapshots = sqliteTable(
  "quota_snapshots",
  {
    id: primaryId(),
    providerInstanceId: text("provider_instance_id").references(() => providerInstances.id, {
      onDelete: "cascade"
    }),
    credentialId: text("credential_id").references(() => providerCredentials.id, {
      onDelete: "cascade"
    }),
    remaining: real("remaining"),
    total: real("total"),
    unit: text("unit").notNull(),
    source: text("source", {
      enum: ["official_api", "local_estimate", "manual", "unknown"]
    }).notNull(),
    confidence: text("confidence", {
      enum: ["verified", "estimated", "unknown"]
    }).notNull(),
    resetAt: integer("reset_at", { mode: "timestamp_ms" }),
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date())
  },
  (table) => [
    index("quota_snapshots_credential_fetched_idx").on(table.credentialId, table.fetchedAt)
  ]
);

export const providerDailyStats = sqliteTable(
  "provider_daily_stats",
  {
    providerInstanceId: text("provider_instance_id")
      .notNull()
      .references(() => providerInstances.id, { onDelete: "cascade" }),
    statDate: text("stat_date").notNull(),
    requestCount: integer("request_count").notNull().default(0),
    successCount: integer("success_count").notNull().default(0),
    failureCount: integer("failure_count").notNull().default(0),
    emptyCount: integer("empty_count").notNull().default(0),
    avgLatencyMs: real("avg_latency_ms").notNull().default(0),
    p95LatencyMs: real("p95_latency_ms").notNull().default(0),
    totalResults: integer("total_results").notNull().default(0),
    validResults: integer("valid_results").notNull().default(0),
    estimatedCost: real("estimated_cost").notNull().default(0),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date())
  },
  (table) => [primaryKey({ columns: [table.providerInstanceId, table.statDate] })]
);

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value", { mode: "json" }).$type<unknown>().notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date())
});

export const auditLogs = sqliteTable(
  "audit_logs",
  {
    id: primaryId(),
    actorType: text("actor_type").notNull(),
    actorId: text("actor_id"),
    action: text("action").notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id"),
    metadata: text("metadata", { mode: "json" })
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    ipAddress: text("ip_address"),
    requestId: text("request_id"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date())
  },
  (table) => [
    index("audit_logs_created_idx").on(table.createdAt),
    index("audit_logs_resource_idx").on(table.resourceType, table.resourceId)
  ]
);
