import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RateLimiter } from "../app/rate-limiter.js";
import { openDatabase, type AppDatabase } from "../db/index.js";
import { KeyPoolCoordinator, type CredentialCandidate } from "../keypool/coordinator.js";

const DAY_MS = 86_400_000;
const MONTH_WINDOW_MS = 30 * DAY_MS;
const T0 = Date.UTC(2025, 0, 15, 10, 0, 0);

const tempDirs: string[] = [];

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "searchhub-quota-"));
  tempDirs.push(dir);
  return join(dir, "searchhub.db");
}

interface OpenHandle {
  sqlite: ReturnType<typeof openDatabase>["sqlite"];
  db: AppDatabase;
}

function open(path: string): OpenHandle {
  return openDatabase(path);
}

function reopen(handle: OpenHandle, path: string): OpenHandle {
  handle.sqlite.close();
  return open(path);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function candidate(overrides: Partial<CredentialCandidate> = {}): CredentialCandidate {
  return {
    id: "cred-1",
    providerCode: "tavily",
    alias: "cred-1",
    status: "active",
    weight: 1,
    rpmLimit: null,
    maxConcurrency: 1,
    dailyQuota: null,
    monthlyQuota: null,
    cooldownUntil: null,
    ...overrides
  };
}

describe("RateLimiter quota persistence", () => {
  it("resumes token daily/monthly counters with the original reset window after restart", () => {
    const path = tempDbPath();
    const first = open(path);
    const limiter1 = new RateLimiter(first.db);

    const daily1 = limiter1.consume("token-daily", "tok-1", 5, DAY_MS, T0, 3);
    expect(daily1).toMatchObject({ allowed: true, remaining: 2, resetAt: T0 + DAY_MS });
    const monthly1 = limiter1.consume("token-monthly", "tok-1", 10, MONTH_WINDOW_MS, T0, 4);
    expect(monthly1).toMatchObject({ allowed: true, remaining: 6, resetAt: T0 + MONTH_WINDOW_MS });

    // RPM (and other short windows) must stay process-local.
    limiter1.consume("token-rpm", "tok-1", 5, 60_000, T0, 4);

    const second = reopen(first, path);
    const limiter2 = new RateLimiter(second.db);

    // Original windows survive: 3 already used today, 4 this month.
    expect(limiter2.canConsume("token-daily", "tok-1", 5, DAY_MS, T0 + 1_000)).toMatchObject({
      allowed: true,
      remaining: 1,
      resetAt: T0 + DAY_MS
    });
    const daily2 = limiter2.consume("token-daily", "tok-1", 5, DAY_MS, T0 + 1_000, 2);
    expect(daily2).toMatchObject({ allowed: true, remaining: 0, resetAt: T0 + DAY_MS });
    const daily3 = limiter2.consume("token-daily", "tok-1", 5, DAY_MS, T0 + 2_000, 1);
    expect(daily3).toMatchObject({ allowed: false, remaining: 0, resetAt: T0 + DAY_MS });

    const monthly2 = limiter2.consume("token-monthly", "tok-1", 10, MONTH_WINDOW_MS, T0 + 2_000, 6);
    expect(monthly2).toMatchObject({ allowed: true, remaining: 0, resetAt: T0 + MONTH_WINDOW_MS });

    // Short-window counters restarted with the process, not persisted.
    const rpmAfterRestart = limiter2.consume("token-rpm", "tok-1", 5, 60_000, T0 + 3_000, 4);
    expect(rpmAfterRestart).toMatchObject({ allowed: true, remaining: 1 });

    const namespaces = second.sqlite
      .prepare("SELECT DISTINCT namespace FROM quota_windows ORDER BY namespace")
      .all()
      .map((row) => (row as { namespace: string }).namespace);
    expect(namespaces).toEqual(["token-daily", "token-monthly"]);
    second.sqlite.close();
  });

  it("starts a fresh window once the persisted reset time has passed", () => {
    const path = tempDbPath();
    const first = open(path);
    const limiter1 = new RateLimiter(first.db);
    limiter1.consume("token-daily", "tok-2", 2, DAY_MS, T0, 2);
    expect(limiter1.consume("token-daily", "tok-2", 2, DAY_MS, T0 + 1).allowed).toBe(false);

    const second = reopen(first, path);
    const limiter2 = new RateLimiter(second.db);
    const nextDay = limiter2.consume("token-daily", "tok-2", 2, DAY_MS, T0 + DAY_MS, 2);
    expect(nextDay).toMatchObject({ allowed: true, remaining: 0, resetAt: T0 + 2 * DAY_MS });
    second.sqlite.close();
  });
});

describe("KeyPoolCoordinator quota persistence", () => {
  it("keeps credential daily/monthly usage and windows across restarts", () => {
    const path = tempDbPath();
    const first = open(path);
    const coord1 = new KeyPoolCoordinator(undefined, first.db);
    const creds = [candidate({ dailyQuota: 2, monthlyQuota: 3 })];

    expect(coord1.acquire("tavily", creds, "l1", 60_000, T0)?.credentialId).toBe("cred-1");
    coord1.release("l1");
    expect(coord1.snapshot("cred-1", T0)).toMatchObject({ dailyUsed: 1, monthlyUsed: 1 });

    const second = reopen(first, path);
    const coord2 = new KeyPoolCoordinator(undefined, second.db);
    expect(coord2.snapshot("cred-1", T0 + 1_000)).toMatchObject({
      dailyUsed: 1,
      monthlyUsed: 1
    });

    // Second use of the day is allowed, third is blocked by the daily quota.
    expect(coord2.acquire("tavily", creds, "l2", 60_000, T0 + 2_000)?.credentialId).toBe("cred-1");
    coord2.release("l2");
    expect(coord2.acquire("tavily", creds, "l3", 60_000, T0 + 3_000)).toBeNull();

    // Next UTC day starts a new daily window, monthly usage keeps counting.
    const nextDay = T0 + DAY_MS;
    expect(coord2.acquire("tavily", creds, "l4", 60_000, nextDay)?.credentialId).toBe("cred-1");
    coord2.release("l4");
    expect(coord2.snapshot("cred-1", nextDay)).toMatchObject({ dailyUsed: 1, monthlyUsed: 3 });

    const third = reopen(second, path);
    const coord3 = new KeyPoolCoordinator(undefined, third.db);
    expect(coord3.snapshot("cred-1", nextDay + 1_000)).toMatchObject({
      dailyUsed: 1,
      monthlyUsed: 3
    });
    // Monthly quota exhausted for the rest of January.
    expect(coord3.acquire("tavily", creds, "l5", 60_000, nextDay + 2 * 1_000)).toBeNull();

    // A new UTC month resets both persisted windows.
    const nextMonth = Date.UTC(2025, 1, 1, 0, 0, 0);
    expect(coord3.snapshot("cred-1", nextMonth)).toMatchObject({ dailyUsed: 0, monthlyUsed: 0 });
    expect(coord3.acquire("tavily", creds, "l6", 60_000, nextMonth)?.credentialId).toBe("cred-1");
    coord3.release("l6");
    third.sqlite.close();
  });

  it("preserves legacy in-memory behaviour without a database", () => {
    const pool = new KeyPoolCoordinator();
    const creds = [candidate({ dailyQuota: 1, monthlyQuota: 1 })];
    expect(pool.acquire("tavily", creds, "m1", 60_000, T0)?.credentialId).toBe("cred-1");
    pool.release("m1");
    expect(pool.acquire("tavily", creds, "m2", 60_000, T0 + 1)).toBeNull();
    expect(pool.snapshot("cred-1", T0 + 1)).toMatchObject({ dailyUsed: 1, monthlyUsed: 1 });
  });
});
