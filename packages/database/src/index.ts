import BetterSqlite3 from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import * as schema from "./schema.js";

export type Database = BetterSQLite3Database<typeof schema>;

export interface DatabaseHandle {
  readonly db: Database;
  readonly client: BetterSqlite3.Database;
  ping(): Promise<void>;
  close(): Promise<void>;
}

export function createDatabase(databasePath: string): DatabaseHandle {
  if (databasePath !== ":memory:") {
    const directory = dirname(databasePath);
    if (directory && directory !== ".") mkdirSync(directory, { recursive: true });
  }
  const client = new BetterSqlite3(databasePath);
  client.pragma("foreign_keys = ON");
  client.pragma("busy_timeout = 5000");
  client.pragma("synchronous = NORMAL");
  client.pragma("journal_mode = WAL");
  client.pragma("temp_store = MEMORY");
  secureDatabaseFiles(databasePath);
  const db = drizzle(client, { schema });
  return {
    db,
    client,
    ping: async () => {
      client.prepare("SELECT 1 AS ok").get();
    },
    close: async () => {
      client.close();
    }
  };
}

export async function runSqlMigrations(
  handle: DatabaseHandle,
  migrationsFolder: string
): Promise<void> {
  handle.client.exec(`
    CREATE TABLE IF NOT EXISTS searchhub_schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )
  `);

  const files = (await readdir(migrationsFolder))
    .filter((file) => file.endsWith(".sql"))
    .sort((left, right) => left.localeCompare(right));
  const applied = new Set(
    (
      handle.client.prepare("SELECT name FROM searchhub_schema_migrations").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name)
  );
  const recordMigration = handle.client.prepare(
    "INSERT INTO searchhub_schema_migrations(name, applied_at) VALUES (?, ?)"
  );

  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = await readFile(join(migrationsFolder, file), "utf8");
    const migrateOne = handle.client.transaction(() => {
      handle.client.exec(sql);
      recordMigration.run(file, Date.now());
    });
    try {
      migrateOne();
    } catch (error) {
      throw new Error(`SQLite migration failed: ${file}`, { cause: error });
    }
  }
  secureDatabaseFiles(handle.client.name);
}

function secureDatabaseFiles(databasePath: string): void {
  if (databasePath === ":memory:" || databasePath === "") return;
  for (const path of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) {
    if (existsSync(path)) chmodSync(path, 0o600);
  }
}

export * from "./schema.js";
