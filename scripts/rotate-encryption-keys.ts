import { eq } from "drizzle-orm";
import { Redis } from "ioredis";

import {
  createDatabase,
  providerCredentials,
  runSqlMigrations
} from "../packages/database/src/index.js";
import { loadConfig, loadLocalEnvironment } from "../apps/server/src/config.js";
import { createSecretBox } from "../apps/server/src/repositories.js";

loadLocalEnvironment();
const config = loadConfig();
const database = createDatabase(config.DATABASE_PATH);
const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 1 });

try {
  await runSqlMigrations(database, config.MIGRATIONS_PATH);
  await redis.ping();
  const secretBox = createSecretBox(config);
  const rows = await database.db
    .select({
      id: providerCredentials.id,
      providerInstanceId: providerCredentials.providerInstanceId,
      ciphertext: providerCredentials.encryptedSecret,
      version: providerCredentials.encryptionVersion
    })
    .from(providerCredentials);
  let rotated = 0;
  for (const row of rows) {
    if (!secretBox.needsRotation(row.version)) continue;
    const aad = `credential:${row.providerInstanceId}:${row.id}`;
    const plaintext = secretBox.decrypt(row.ciphertext, row.version, aad);
    const encrypted = secretBox.encrypt(plaintext, aad);
    await database.db
      .update(providerCredentials)
      .set({
        encryptedSecret: encrypted.ciphertext,
        encryptionVersion: encrypted.version,
        updatedAt: new Date()
      })
      .where(eq(providerCredentials.id, row.id));
    rotated += 1;
  }
  console.log(
    JSON.stringify({ scanned: rows.length, rotated, currentVersion: secretBox.currentVersion })
  );
} finally {
  await redis.quit().catch(() => undefined);
  await database.close();
}
