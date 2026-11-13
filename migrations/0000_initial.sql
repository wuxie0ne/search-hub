CREATE TABLE provider_definitions (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  protocol TEXT NOT NULL CHECK (protocol IN ('rest', 'mcp', 'mixed')),
  credential_mode TEXT NOT NULL CHECK (credential_mode IN ('required', 'optional', 'anonymous_only')),
  capabilities TEXT NOT NULL,
  supported_filters TEXT NOT NULL DEFAULT '{}',
  max_results INTEGER NOT NULL,
  implementation_status TEXT NOT NULL DEFAULT 'planned'
    CHECK (implementation_status IN ('planned', 'implemented', 'simulated', 'live_verified', 'degraded', 'deprecated')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX provider_definitions_code_uq ON provider_definitions(code);

CREATE TABLE provider_instances (
  id TEXT PRIMARY KEY,
  provider_code TEXT NOT NULL REFERENCES provider_definitions(code) ON DELETE CASCADE ON UPDATE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  priority INTEGER NOT NULL DEFAULT 100,
  weight INTEGER NOT NULL DEFAULT 1,
  base_url TEXT,
  mcp_url TEXT,
  protocol_mode TEXT,
  settings_json TEXT NOT NULL DEFAULT '{}',
  timeout_ms INTEGER NOT NULL DEFAULT 10000,
  max_retries INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX provider_instances_code_uq ON provider_instances(provider_code);
CREATE INDEX provider_instances_enabled_priority_idx ON provider_instances(enabled, priority);

CREATE TABLE provider_credentials (
  id TEXT PRIMARY KEY,
  provider_instance_id TEXT NOT NULL REFERENCES provider_instances(id) ON DELETE CASCADE,
  alias TEXT NOT NULL,
  credential_type TEXT NOT NULL DEFAULT 'api_key',
  encrypted_secret TEXT NOT NULL,
  encryption_version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'testing', 'cooldown', 'exhausted', 'invalid', 'disabled')),
  weight INTEGER NOT NULL DEFAULT 1,
  rpm_limit INTEGER,
  max_concurrency INTEGER NOT NULL DEFAULT 1,
  daily_quota INTEGER,
  monthly_quota INTEGER,
  quota_unit TEXT NOT NULL DEFAULT 'requests',
  quota_timezone TEXT NOT NULL DEFAULT 'UTC',
  estimated_cost_per_request REAL,
  total_requests INTEGER NOT NULL DEFAULT 0,
  total_success INTEGER NOT NULL DEFAULT 0,
  total_failures INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  last_success_at INTEGER,
  last_error_at INTEGER,
  last_error TEXT,
  cooldown_until INTEGER,
  quota_reset_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX provider_credentials_alias_uq ON provider_credentials(provider_instance_id, alias);
CREATE INDEX provider_credentials_status_idx ON provider_credentials(provider_instance_id, status);

CREATE TABLE admin_users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER,
  last_login_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX admin_users_username_uq ON admin_users(username);

CREATE TABLE admin_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  csrf_hash TEXT NOT NULL,
  ip_address TEXT,
  user_agent TEXT,
  expires_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX admin_sessions_token_uq ON admin_sessions(token_hash);
CREATE INDEX admin_sessions_expiry_idx ON admin_sessions(expires_at);

CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_prefix TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '[]',
  allowed_providers TEXT NOT NULL DEFAULT '[]',
  rpm_limit INTEGER,
  daily_limit INTEGER,
  monthly_limit INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  expires_at INTEGER,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX api_tokens_hash_uq ON api_tokens(token_hash);
CREATE INDEX api_tokens_prefix_idx ON api_tokens(token_prefix);

CREATE TABLE search_requests (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  api_token_id TEXT REFERENCES api_tokens(id) ON DELETE SET NULL,
  query_text TEXT,
  query_hash TEXT NOT NULL,
  intent TEXT NOT NULL,
  strategy TEXT NOT NULL,
  language TEXT,
  region TEXT,
  freshness TEXT,
  status TEXT NOT NULL CHECK (status IN ('success', 'partial', 'failure')),
  result_count INTEGER NOT NULL DEFAULT 0,
  deduplicated_count INTEGER NOT NULL DEFAULT 0,
  valid_url_count INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL,
  cache_hit INTEGER NOT NULL DEFAULT 0 CHECK (cache_hit IN (0, 1)),
  error_type TEXT,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX search_requests_request_id_uq ON search_requests(request_id);
CREATE INDEX search_requests_created_idx ON search_requests(created_at);
CREATE INDEX search_requests_token_created_idx ON search_requests(api_token_id, created_at);

CREATE TABLE provider_attempts (
  id TEXT PRIMARY KEY,
  search_request_id TEXT NOT NULL REFERENCES search_requests(id) ON DELETE CASCADE,
  provider_instance_id TEXT REFERENCES provider_instances(id) ON DELETE SET NULL,
  credential_id TEXT REFERENCES provider_credentials(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (status IN ('success', 'failure', 'timeout', 'empty')),
  error_type TEXT,
  http_status INTEGER,
  latency_ms INTEGER NOT NULL,
  result_count INTEGER NOT NULL DEFAULT 0,
  valid_url_count INTEGER NOT NULL DEFAULT 0,
  estimated_cost REAL,
  quota_consumed REAL,
  fallback_reason TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX provider_attempts_request_idx ON provider_attempts(search_request_id);
CREATE INDEX provider_attempts_provider_created_idx ON provider_attempts(provider_instance_id, created_at);

CREATE TABLE quota_snapshots (
  id TEXT PRIMARY KEY,
  provider_instance_id TEXT REFERENCES provider_instances(id) ON DELETE CASCADE,
  credential_id TEXT REFERENCES provider_credentials(id) ON DELETE CASCADE,
  remaining REAL,
  total REAL,
  unit TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('official_api', 'local_estimate', 'manual', 'unknown')),
  confidence TEXT NOT NULL CHECK (confidence IN ('verified', 'estimated', 'unknown')),
  reset_at INTEGER,
  fetched_at INTEGER NOT NULL
);
CREATE INDEX quota_snapshots_credential_fetched_idx ON quota_snapshots(credential_id, fetched_at);

CREATE TABLE provider_daily_stats (
  provider_instance_id TEXT NOT NULL REFERENCES provider_instances(id) ON DELETE CASCADE,
  stat_date TEXT NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  success_count INTEGER NOT NULL DEFAULT 0,
  failure_count INTEGER NOT NULL DEFAULT 0,
  empty_count INTEGER NOT NULL DEFAULT 0,
  avg_latency_ms REAL NOT NULL DEFAULT 0,
  p95_latency_ms REAL NOT NULL DEFAULT 0,
  total_results INTEGER NOT NULL DEFAULT 0,
  valid_results INTEGER NOT NULL DEFAULT 0,
  estimated_cost REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider_instance_id, stat_date)
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY,
  actor_type TEXT NOT NULL,
  actor_id TEXT,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  ip_address TEXT,
  request_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX audit_logs_created_idx ON audit_logs(created_at);
CREATE INDEX audit_logs_resource_idx ON audit_logs(resource_type, resource_id);
