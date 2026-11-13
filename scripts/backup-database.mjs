import Database from "better-sqlite3";
import { chmod, mkdir, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const destinationArgument = process.argv[2];
if (!destinationArgument) {
  console.error("Usage: node scripts/backup-database.mjs <destination.db>");
  process.exit(2);
}

const sourcePath = resolve(process.env.DATABASE_PATH ?? "./data/searchhub.db");
const destinationPath = resolve(destinationArgument);
const temporaryPath = `${destinationPath}.tmp-${process.pid}`;
await mkdir(dirname(destinationPath), { recursive: true });

const source = new Database(sourcePath, { readonly: true });
try {
  source.pragma("busy_timeout = 5000");
  await source.backup(temporaryPath);
} finally {
  source.close();
}

const verification = new Database(temporaryPath, { readonly: true });
try {
  const result = verification.pragma("integrity_check", { simple: true });
  if (result !== "ok") throw new Error(`SQLite backup integrity check failed: ${result}`);
} finally {
  verification.close();
}

await rm(destinationPath, { force: true });
await rm(`${temporaryPath}-wal`, { force: true });
await rm(`${temporaryPath}-shm`, { force: true });
await rename(temporaryPath, destinationPath);
await chmod(destinationPath, 0o600);
console.log(destinationPath);
