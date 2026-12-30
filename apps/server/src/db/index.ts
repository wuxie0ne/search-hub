import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema.js";

export type AppDatabase = BetterSQLite3Database<typeof schema>;

const DDL = `
CREATE TABLE IF NOT EXISTS admin_users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS providers (
  code TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0,
  priority INTEGER NOT NULL DEFAULT 100,
  weight INTEGER NOT NULL DEFAULT 1,
  base_url TEXT,
  timeout_ms INTEGER NOT NULL DEFAULT 10000,
  max_retries INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS credentials (
  id TEXT PRIMARY KEY,
  provider_code TEXT NOT NULL REFERENCES providers(code) ON DELETE CASCADE,
  alias TEXT NOT NULL,
  encrypted_secret TEXT NOT NULL,
  operator_disabled INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  weight INTEGER NOT NULL DEFAULT 1,
  rpm_limit INTEGER,
  max_concurrency INTEGER NOT NULL DEFAULT 2,
  daily_quota INTEGER,
  monthly_quota INTEGER,
  total_requests INTEGER NOT NULL DEFAULT 0,
  total_success INTEGER NOT NULL DEFAULT 0,
  total_failures INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  last_success_at INTEGER,
  last_error_at INTEGER,
  last_error TEXT,
  cooldown_until INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(provider_code, alias)
);
CREATE INDEX IF NOT EXISTS credentials_provider_status_idx ON credentials(provider_code, status);

CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  encrypted_token TEXT NOT NULL,
  scopes TEXT NOT NULL,
  allowed_providers TEXT NOT NULL DEFAULT '[]',
  rpm_limit INTEGER,
  daily_limit INTEGER,
  monthly_limit INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1,
  expires_at INTEGER,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS search_logs (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  api_token_id TEXT,
  query TEXT,
  strategy TEXT NOT NULL,
  intent TEXT NOT NULL,
  status TEXT NOT NULL,
  providers_used TEXT NOT NULL,
  result_count INTEGER NOT NULL DEFAULT 0,
  cache_hit INTEGER NOT NULL DEFAULT 0,
  dedup_hit INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  attempts_json TEXT NOT NULL DEFAULT '[]',
  error_code TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS search_logs_request_idx ON search_logs(request_id);
CREATE INDEX IF NOT EXISTS search_logs_created_idx ON search_logs(created_at);

CREATE TABLE IF NOT EXISTS quota_windows (
  namespace TEXT NOT NULL,
  key TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  reset_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (namespace, key)
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

export function openDatabase(dbPath: string): { sqlite: Database.Database; db: AppDatabase } {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const sqlite = new Database(dbPath);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");
  sqlite.exec(DDL);
  sqlite
    .transaction(() => {
      const columns = sqlite.pragma("table_info(search_logs)") as { name: string }[];
      if (!columns.some((c) => c.name === "dedup_hit")) {
        sqlite.exec("ALTER TABLE search_logs ADD COLUMN dedup_hit INTEGER NOT NULL DEFAULT 0");
      }
    })
    .immediate();
  const keyColumns = sqlite.pragma("table_info(credentials)") as { name: string }[];
  if (!keyColumns.some((column) => column.name === "operator_disabled")) {
    sqlite.exec("ALTER TABLE credentials ADD COLUMN operator_disabled INTEGER NOT NULL DEFAULT 0");
  }
  const tokenColumns = sqlite.pragma("table_info(api_tokens)") as Array<{
    name: string;
    notnull: number;
  }>;
  const encryptedCol = tokenColumns.find((col) => col.name === "encrypted_token");
  if (!encryptedCol || encryptedCol.notnull !== 1) {
    sqlite.exec("DROP TABLE api_tokens");
    sqlite.exec(DDL);
  }
  const db = drizzle(sqlite, { schema });
  return { sqlite, db };
}

export * from "./schema.js";
