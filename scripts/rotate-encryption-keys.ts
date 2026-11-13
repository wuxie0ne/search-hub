import { eq } from "drizzle-orm";
import {
  createDatabase,
  apiTokens,
  providerCredentials,
  runSqlMigrations
} from "../packages/database/src/index.js";
import { loadConfig, loadLocalEnvironment } from "../apps/server/src/config.js";
import {
  apiTokenSecretAad,
  createSecretBox,
  credentialSecretAad
} from "../apps/server/src/repositories.js";

loadLocalEnvironment();
const config = loadConfig();
const database = createDatabase(config.DATABASE_PATH);

try {
  await runSqlMigrations(database, config.MIGRATIONS_PATH);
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
    const aad = credentialSecretAad(row.providerInstanceId, row.id);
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
  const tokenRows = await database.db
    .select({
      id: apiTokens.id,
      ciphertext: apiTokens.encryptedSecret,
      version: apiTokens.encryptionVersion
    })
    .from(apiTokens);
  let rotatedTokens = 0;
  for (const row of tokenRows) {
    if (!row.ciphertext || !row.version || !secretBox.needsRotation(row.version)) continue;
    const aad = apiTokenSecretAad(row.id);
    const plaintext = secretBox.decrypt(row.ciphertext, row.version, aad);
    const encrypted = secretBox.encrypt(plaintext, aad);
    await database.db
      .update(apiTokens)
      .set({
        encryptedSecret: encrypted.ciphertext,
        encryptionVersion: encrypted.version,
        updatedAt: new Date()
      })
      .where(eq(apiTokens.id, row.id));
    rotatedTokens += 1;
  }
  console.log(
    JSON.stringify({
      scanned: rows.length,
      rotated,
      scannedTokens: tokenRows.length,
      rotatedTokens,
      currentVersion: secretBox.currentVersion
    })
  );
} finally {
  await database.close();
}
