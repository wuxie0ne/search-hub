import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { SearchService } from "../app/search-service.js";
import type { AppConfig } from "../config.js";
import { ProviderError } from "../core/types.js";
import { credentials, openDatabase, providers, type AppDatabase } from "../db/index.js";
import { KeyPoolCoordinator, type CredentialCandidate } from "../keypool/coordinator.js";
import { credentialAad, KeyPoolService } from "../keypool/service.js";
import { DuckDuckGoAdapter } from "../providers/adapters/duckduckgo.js";
import { TavilyAdapter } from "../providers/adapters/tavily.js";
import { ProviderRegistry } from "../providers/registry.js";
import { TtlCache } from "../router/cache.js";
import { CircuitBreaker } from "../router/circuit.js";
import { SearchRouter } from "../router/router.js";
import { SecretBox } from "../security/crypto.js";

const secretBox = new SecretBox(Buffer.alloc(32, 7).toString("base64"));

const config: AppConfig = {
  APP_ENV: "test",
  HTTP_HOST: "127.0.0.1",
  HTTP_PORT: 0,
  PUBLIC_ORIGIN: "http://localhost:8080",
  DATABASE_PATH: ":memory:",
  ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  SESSION_SECRET: "a".repeat(32),
  ADMIN_USERNAME: "admin",
  ADMIN_PASSWORD: "StrongPassword123!",
  MCP_ENABLED: false,
  MCP_PATH: "/mcp",
  TRUSTED_ORIGINS: "http://localhost:8080",
  trustedOrigins: ["http://localhost:8080"],
  SEARCH_TIMEOUT_MS: 10_000,
  PROVIDER_TIMEOUT_MS: 5_000,
  SEARCH_CACHE_ENABLED: false,
  SEARCH_LOG_QUERY_TEXT: false,
  SEARCH_LOG_RETENTION_DAYS: 7,
  LOG_LEVEL: "silent",
  WEB_ROOT: "/nonexistent"
};

async function setupDatabase(): Promise<AppDatabase> {
  const { db } = openDatabase(":memory:");
  await db.insert(providers).values([
    { code: "tavily", enabled: true },
    { code: "duckduckgo", enabled: true }
  ]);
  return db;
}

async function addCredential(
  db: AppDatabase,
  providerCode: string,
  overrides: Partial<typeof credentials.$inferInsert> = {}
): Promise<string> {
  const id = randomUUID();
  await db.insert(credentials).values({
    id,
    providerCode,
    alias: `${providerCode}-${id.slice(0, 8)}`,
    encryptedSecret: secretBox.encrypt("sk-test", credentialAad(providerCode, id)),
    status: "active",
    weight: 1,
    maxConcurrency: 2,
    ...overrides
  });
  return id;
}

async function readCredential(db: AppDatabase, id: string) {
  const row = await db.query.credentials.findFirst({ where: eq(credentials.id, id) });
  if (!row) throw new Error("missing credential");
  return row;
}

function rateLimited(retryAfterMs?: number): ProviderError {
  return new ProviderError({
    code: "rate_limited",
    message: "429 Too Many Requests",
    retryable: true,
    affectsCredential: true,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs })
  });
}

function candidate(overrides: Partial<CredentialCandidate> = {}): CredentialCandidate {
  return {
    id: "k1",
    providerCode: "tavily",
    alias: "k1",
    status: "active",
    weight: 1,
    rpmLimit: null,
    maxConcurrency: 4,
    dailyQuota: null,
    monthlyQuota: null,
    cooldownUntil: null,
    ...overrides
  };
}

describe("KeyPoolCoordinator inspection", () => {
  it("never consumes capacity when inspecting, and reports quota/concurrency reasons", () => {
    const pool = new KeyPoolCoordinator();
    const quotaCandidate = candidate({ id: "q1", maxConcurrency: 5, dailyQuota: 2 });
    // Two request slots consumed, both released afterwards.
    for (const leaseId of ["l1", "l2"]) {
      const lease = pool.acquire("tavily", [quotaCandidate], leaseId, 60_000, 1_000);
      expect(lease?.credentialId).toBe("q1");
      pool.release(lease!.leaseId);
    }

    const first = pool.inspect([quotaCandidate], 1_500)[0]!;
    expect(first.usage.dailyUsed).toBe(2);
    expect(first.available).toBe(false);
    expect(first.reason).toBe("daily_quota");
    expect(first.operatorStatus).toBe("enabled");
    expect(first.healthStatus).toBe("active");

    // Repeated inspection is read-only: counters are unchanged.
    const second = pool.inspect([quotaCandidate], 1_600)[0]!;
    const third = pool.inspect([quotaCandidate], 1_700)[0]!;
    expect(second.usage.dailyUsed).toBe(2);
    expect(third.usage).toEqual(second.usage);
    expect(pool.snapshot("q1", 1_800).dailyUsed).toBe(2);

    const concurrencyPool = new KeyPoolCoordinator();
    const busyCandidate = candidate({ id: "c1", maxConcurrency: 1 });
    const lease = concurrencyPool.acquire("tavily", [busyCandidate], "lease-c1", 60_000, 2_000);
    expect(lease).not.toBeNull();
    const busy = concurrencyPool.inspect([busyCandidate], 2_100)[0]!;
    expect(busy.reason).toBe("concurrency");
    expect(busy.usage.inflight).toBe(1);
    // Inspecting must not have taken another lease.
    concurrencyPool.release("lease-c1");
    expect(concurrencyPool.inspect([busyCandidate], 2_200)[0]!.available).toBe(true);
    expect(concurrencyPool.inspect([busyCandidate], 2_300)[0]!.usage.inflight).toBe(0);
  });

  it("treats expired cooldowns as available and separates operator from health states", () => {
    const pool = new KeyPoolCoordinator();
    const now = 10_000_000;
    const base = candidate({ rpmLimit: 10 });

    const [expired] = pool.inspect(
      [{ ...base, status: "cooldown", cooldownUntil: new Date(now - 1_000) }],
      now
    );
    expect(expired?.effectiveStatus).toBe("active");
    expect(expired?.healthStatus).toBe("active");
    expect(expired?.cooldownRemainingMs).toBe(0);
    expect(expired?.available).toBe(true);

    const [cooling] = pool.inspect(
      [{ ...base, status: "cooldown", cooldownUntil: new Date(now + 5_000) }],
      now
    );
    expect(cooling?.reason).toBe("cooldown");
    expect(cooling?.cooldownRemainingMs).toBe(5_000);
    expect(cooling?.available).toBe(false);

    const [disabled] = pool.inspect([{ ...base, status: "disabled" }], now);
    expect(disabled?.available).toBe(false);
    expect(disabled?.reason).toBe("disabled");
    expect(disabled?.operatorStatus).toBe("disabled");
    expect(disabled?.healthStatus).toBe("active");

    const [invalid] = pool.inspect([{ ...base, status: "invalid" }], now);
    expect(invalid?.reason).toBe("invalid");
    expect(invalid?.operatorStatus).toBe("enabled");

    // A disabled credential that still has a stale cooldown window remains unavailable.
    const [disabledCooling] = pool.inspect(
      [{ ...base, status: "disabled", cooldownUntil: new Date(now + 5_000) }],
      now
    );
    expect(disabledCooling?.reason).toBe("disabled");
    expect(disabledCooling?.available).toBe(false);
  });
});

describe("KeyPoolService credential state guards", () => {
  it("does not let a late success overwrite disabled, invalid or an active cooldown", async () => {
    const db = await setupDatabase();
    const pool = new KeyPoolService(db, secretBox);

    const disabledId = await addCredential(db, "tavily", { status: "disabled" });
    await pool.recordSuccess(disabledId);
    const disabled = await readCredential(db, disabledId);
    expect(disabled.status).toBe("disabled");
    expect(disabled.totalSuccess).toBe(1);
    expect(disabled.lastSuccessAt).not.toBeNull();

    const invalidId = await addCredential(db, "tavily", { status: "invalid" });
    await pool.recordSuccess(invalidId);
    expect((await readCredential(db, invalidId)).status).toBe("invalid");

    const cooldownUntil = new Date(Date.now() + 60_000);
    const coolingId = await addCredential(db, "tavily", {
      status: "cooldown",
      cooldownUntil
    });
    await pool.recordSuccess(coolingId);
    const cooling = await readCredential(db, coolingId);
    expect(cooling.status).toBe("cooldown");
    expect(cooling.cooldownUntil?.getTime()).toBe(cooldownUntil.getTime());
    expect(cooling.totalSuccess).toBe(1);

    // Exhausted is health-derived: a clean request proves quota is available again.
    const exhaustedId = await addCredential(db, "tavily", { status: "exhausted" });
    await pool.recordSuccess(exhaustedId);
    expect((await readCredential(db, exhaustedId)).status).toBe("exhausted");

    // Expired cooldown recovers on the next success and clears the window.
    const expiredId = await addCredential(db, "tavily", {
      status: "cooldown",
      cooldownUntil: new Date(Date.now() - 5_000)
    });
    await pool.recordSuccess(expiredId);
    const expired = await readCredential(db, expiredId);
    expect(expired.status).toBe("active");
    expect(expired.cooldownUntil).toBeNull();
  });

  it("does not let a late failure overwrite operator intent or a terminal invalid state", async () => {
    const db = await setupDatabase();
    const pool = new KeyPoolService(db, secretBox);

    const disabledId = await addCredential(db, "tavily", { status: "disabled" });
    const code = await pool.recordFailure(disabledId, rateLimited(30_000));
    expect(code).toBe("rate_limited");
    const disabled = await readCredential(db, disabledId);
    expect(disabled.status).toBe("disabled");
    expect(disabled.cooldownUntil).toBeNull();
    expect(disabled.totalFailures).toBe(1);
    expect(disabled.lastError).toContain("rate_limited");

    const invalidId = await addCredential(db, "tavily", { status: "invalid" });
    await pool.recordFailure(invalidId, rateLimited());
    expect((await readCredential(db, invalidId)).status).toBe("invalid");

    // Health transitions still apply to active credentials.
    const activeId = await addCredential(db, "tavily");
    await pool.recordFailure(activeId, rateLimited(45_000));
    const active = await readCredential(db, activeId);
    expect(active.status).toBe("cooldown");
    expect(active.cooldownUntil!.getTime()).toBeGreaterThan(Date.now() + 30_000);
  });

  it("inspects quota availability without consuming more usage", async () => {
    const db = await setupDatabase();
    const pool = new KeyPoolService(db, secretBox);
    const id = await addCredential(db, "tavily", { dailyQuota: 1, maxConcurrency: 3 });

    const acquired = await pool.acquire("tavily");
    expect(acquired?.lease.credentialId).toBe(id);
    acquired!.release();

    const first = await pool.inspect("tavily");
    expect(first.totalCredentials).toBe(1);
    expect(first.availableCredentials).toBe(0);
    expect(first.credentials[0]?.reason).toBe("daily_quota");
    expect(first.credentials[0]?.usage.dailyUsed).toBe(1);

    const second = await pool.inspect("tavily");
    expect(second.credentials[0]?.usage.dailyUsed).toBe(1);
    expect(second.credentials[0]?.available).toBe(false);
  });
});

describe("SearchService credential availability", () => {
  async function createService(db: AppDatabase) {
    const keyPool = new KeyPoolService(db, secretBox);
    const circuit = new CircuitBreaker();
    const registry = new ProviderRegistry([new TavilyAdapter(), new DuckDuckGoAdapter()]);
    const router = new SearchRouter([], { circuit });
    const service = new SearchService({
      router,
      db,
      fetchCache: new TtlCache(10),
      registry,
      circuit,
      config,
      keyPool
    });
    return { service, keyPool };
  }

  it("reports quota-exhausted providers as unusable and keyless optional providers as anonymous", async () => {
    const db = await setupDatabase();
    await addCredential(db, "tavily", { dailyQuota: 0 });
    const { service } = await createService(db);

    const status = await service.status();
    const tavily = status.find((item) => item.id === "tavily")!;
    expect(tavily.usable).toBe(false);
    expect(tavily.reason).toBe("no_active_credentials");

    expect(tavily.anonymous).toBe(false);

    const duckduckgo = status.find((item) => item.id === "duckduckgo")!;
    expect(duckduckgo.usable).toBe(true);
    expect(duckduckgo.anonymous).toBe(true);

    const capabilities = await service.capabilities();
    const ddg = capabilities.providers.find((item) => item.id === "duckduckgo")!;
    expect(ddg.anonymous).toBe(true);
  });

  it("skips expired cooldowns when computing availability", async () => {
    const db = await setupDatabase();
    await addCredential(db, "tavily", {
      status: "cooldown",
      cooldownUntil: new Date(Date.now() - 5_000)
    });
    const { service } = await createService(db);
    const tavily = (await service.status()).find((item) => item.id === "tavily")!;

    expect(tavily.usable).toBe(true);
  });
});
