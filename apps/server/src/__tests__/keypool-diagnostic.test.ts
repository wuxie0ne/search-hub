import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { credentials, providers, openDatabase, type AppDatabase } from "../db/index.js";
import { credentialAad, KeyPoolService } from "../keypool/service.js";
import { SecretBox } from "../security/crypto.js";

const secretBox = new SecretBox(Buffer.alloc(32, 7).toString("base64"));

async function setup(): Promise<{ db: AppDatabase; pool: KeyPoolService }> {
  const { db } = openDatabase(":memory:");
  await db.insert(providers).values({ code: "tavily", enabled: true });
  return { db, pool: new KeyPoolService(db, secretBox) };
}

async function addCredential(
  db: AppDatabase,
  overrides: Partial<typeof credentials.$inferInsert> = {}
): Promise<string> {
  const id = randomUUID();
  await db.insert(credentials).values({
    id,
    providerCode: "tavily",
    alias: `k-${id.slice(0, 8)}`,
    encryptedSecret: secretBox.encrypt("sk-test", credentialAad("tavily", id)),
    status: "active",
    weight: 1,
    maxConcurrency: 2,
    ...overrides
  });
  return id;
}

async function statusOf(db: AppDatabase, id: string) {
  const row = await db.query.credentials.findFirst({ where: eq(credentials.id, id) });
  if (!row) throw new Error("missing credential");
  return row;
}

describe("KeyPoolService.acquireDiagnostic", () => {
  it("leases the requested credential instead of the weighted pool pick", async () => {
    const { db, pool } = await setup();
    const heavy = await addCredential(db, { alias: "heavy", weight: 10 });
    const light = await addCredential(db, { alias: "light", weight: 1 });

    // Round-robin `acquire` would land on the heavier credential first.
    const pooled = await pool.acquire("tavily");
    expect(pooled?.lease.credentialId).toBe(heavy);
    pooled!.release();

    const probe = await pool.acquireDiagnostic(light);
    expect(probe.ok).toBe(true);
    if (!probe.ok) return;
    expect(probe.lease.credentialId).toBe(light);
    expect(probe.lease.providerCode).toBe("tavily");
    expect(probe.secret).toBe("sk-test");

    // RPM and quota were charged through the shared coordinator.
    const usage = pool.coordinator.snapshot(light);
    expect(usage.inflight).toBe(1);
    expect(usage.rpmUsed).toBe(1);
    expect(usage.dailyUsed).toBe(1);
    expect(usage.monthlyUsed).toBe(1);

    probe.release();
    probe.release();
    expect(pool.coordinator.snapshot(light).inflight).toBe(0);
  });

  it("probes disabled and invalid credentials without changing their state", async () => {
    const { db, pool } = await setup();
    const disabledId = await addCredential(db, { status: "disabled", operatorDisabled: true });
    const invalidId = await addCredential(db, { status: "invalid" });

    for (const id of [disabledId, invalidId]) {
      const probe = await pool.acquireDiagnostic(id);
      expect(probe.ok).toBe(true);
      if (!probe.ok) continue;
      probe.release();
      const row = await statusOf(db, id);
      expect(row.status).toBe(id === disabledId ? "disabled" : "invalid");
    }
    expect((await statusOf(db, disabledId)).operatorDisabled).toBe(true);
    expect((await statusOf(db, invalidId)).status).toBe("invalid");
  });

  it("respects concurrency, RPM, daily and monthly limits", async () => {
    const { db, pool } = await setup();

    const busyId = await addCredential(db, { maxConcurrency: 1 });
    const first = await pool.acquireDiagnostic(busyId);
    expect(first.ok).toBe(true);
    const concurrent = await pool.acquireDiagnostic(busyId);
    expect(concurrent.ok).toBe(false);
    if (!concurrent.ok) expect(concurrent.reason).toBe("concurrency");
    if (first.ok) first.release();
    expect(pool.coordinator.snapshot(busyId).inflight).toBe(0);

    const rpmId = await addCredential(db, { rpmLimit: 1 });
    const rpmFirst = await pool.acquireDiagnostic(rpmId);
    if (rpmFirst.ok) rpmFirst.release();
    const rpmSecond = await pool.acquireDiagnostic(rpmId);
    expect(rpmSecond.ok).toBe(false);
    if (!rpmSecond.ok) expect(rpmSecond.reason).toBe("rpm_limit");

    const dailyId = await addCredential(db, { dailyQuota: 1 });
    const dailyFirst = await pool.acquireDiagnostic(dailyId);
    if (dailyFirst.ok) dailyFirst.release();
    const dailySecond = await pool.acquireDiagnostic(dailyId);
    expect(dailySecond.ok).toBe(false);
    if (!dailySecond.ok) expect(dailySecond.reason).toBe("daily_quota");

    const monthlyId = await addCredential(db, { monthlyQuota: 1 });
    const monthlyFirst = await pool.acquireDiagnostic(monthlyId);
    if (monthlyFirst.ok) monthlyFirst.release();
    const monthlySecond = await pool.acquireDiagnostic(monthlyId);
    expect(monthlySecond.ok).toBe(false);
    if (!monthlySecond.ok) expect(monthlySecond.reason).toBe("monthly_quota");
  });

  it("refuses active cooldown windows and exhausted credentials without leasing", async () => {
    const { db, pool } = await setup();
    const coolingId = await addCredential(db, {
      status: "cooldown",
      cooldownUntil: new Date(Date.now() + 60_000)
    });
    const cooling = await pool.acquireDiagnostic(coolingId);
    expect(cooling.ok).toBe(false);
    if (!cooling.ok) expect(cooling.reason).toBe("cooldown");
    expect(pool.coordinator.snapshot(coolingId).inflight).toBe(0);
    expect(pool.coordinator.snapshot(coolingId).rpmUsed).toBe(0);

    const exhaustedId = await addCredential(db, { status: "exhausted" });
    const exhausted = await pool.acquireDiagnostic(exhaustedId);
    expect(exhausted.ok).toBe(false);
    if (!exhausted.ok) expect(exhausted.reason).toBe("exhausted");
    expect((await statusOf(db, exhaustedId)).status).toBe("exhausted");
  });

  it("recovers expired cooldowns and reports unknown credentials", async () => {
    const { db, pool } = await setup();
    const expiredId = await addCredential(db, {
      status: "cooldown",
      cooldownUntil: new Date(Date.now() - 5_000)
    });
    const probe = await pool.acquireDiagnostic(expiredId);
    expect(probe.ok).toBe(true);
    if (probe.ok) probe.release();

    const missing = await pool.acquireDiagnostic(randomUUID());
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toBe("not_found");
  });
});

it("skips unreadable ciphertext without charging or changing a key", async () => {
  const { db, pool } = await setup();
  const bad = await addCredential(db, { encryptedSecret: "broken" });
  expect(await pool.acquireDiagnostic(bad)).toEqual({ ok: false, reason: "decrypt_failed" });
  expect((await pool.inspect("tavily")).availableCredentials).toBe(0);
  const good = await addCredential(db);
  const lease = await pool.acquire("tavily");
  expect(lease?.lease.credentialId).toBe(good);
  lease?.release();
  expect(pool.coordinator.snapshot(bad).rpmUsed).toBe(0);
  expect((await statusOf(db, bad)).status).toBe("active");
});
