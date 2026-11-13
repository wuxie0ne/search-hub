import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { count, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createDatabase,
  providerDefinitions,
  runSqlMigrations,
  type DatabaseHandle
} from "../packages/database/src/index.js";
import { syncCatalog } from "../apps/server/src/bootstrap.js";

describe("SQLite schema integration", () => {
  let directory = "";
  let databaseFile = "";
  let handle: DatabaseHandle;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "searchhub-database-"));
    databaseFile = join(directory, "searchhub.db");
    handle = createDatabase(databaseFile);
    await runSqlMigrations(handle, resolve("migrations"));
  });

  afterAll(async () => {
    await handle.close();
    await rm(directory, { recursive: true, force: true });
  });

  it("applies migrations idempotently and syncs the complete provider catalog", async () => {
    await runSqlMigrations(handle, resolve("migrations"));
    await syncCatalog(handle.db);
    await syncCatalog(handle.db);
    const [result] = await handle.db.select({ count: count() }).from(providerDefinitions);
    const bocha = await handle.db.query.providerDefinitions.findFirst({
      where: eq(providerDefinitions.code, "bocha")
    });
    expect(result?.count).toBe(26);
    expect(bocha?.capabilities).toContain("web_search");
    expect(bocha?.implementationStatus).toBe("simulated");
    const apiTokenColumns = handle.client.prepare("PRAGMA table_info(api_tokens)").all() as {
      name: string;
    }[];
    expect(apiTokenColumns.map((column) => column.name)).toEqual(
      expect.arrayContaining(["encrypted_secret", "encryption_version"])
    );
  });
  it("enables WAL mode, private file permissions, and foreign keys", async () => {
    expect(handle.client.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(handle.client.pragma("foreign_keys", { simple: true })).toBe(1);
    expect((await stat(databaseFile)).mode & 0o777).toBe(0o600);
    expect(() =>
      handle.client
        .prepare(
          `INSERT INTO provider_credentials
           (id, provider_instance_id, alias, encrypted_secret, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run("orphan", "missing-provider", "orphan", "ciphertext", Date.now(), Date.now())
    ).toThrow();
  });
});
