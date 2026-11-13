import { count, eq } from "drizzle-orm";

import { hashPassword, validateAdminPassword } from "@searchhub/auth";
import {
  adminUsers,
  providerDefinitions,
  providerInstances,
  type Database
} from "@searchhub/database";
import { PROVIDER_CATALOG } from "@searchhub/providers";

import type { AppConfig } from "./config.js";

export async function syncCatalog(database: Database): Promise<void> {
  for (const provider of PROVIDER_CATALOG) {
    await database
      .insert(providerDefinitions)
      .values({
        code: provider.id,
        name: provider.name,
        description: provider.description,
        protocol: provider.protocol,
        credentialMode: provider.credentialMode,
        capabilities: [...provider.capabilities],
        supportedFilters: { ...provider.supportedFilters },
        maxResults: provider.maxResults,
        implementationStatus: provider.implementationStatus
      })
      .onConflictDoUpdate({
        target: providerDefinitions.code,
        set: {
          name: provider.name,
          description: provider.description,
          protocol: provider.protocol,
          credentialMode: provider.credentialMode,
          capabilities: [...provider.capabilities],
          supportedFilters: { ...provider.supportedFilters },
          maxResults: provider.maxResults,
          implementationStatus: provider.implementationStatus,
          updatedAt: new Date()
        }
      });
    await database
      .insert(providerInstances)
      .values({
        providerCode: provider.id,
        enabled: false,
        priority: 100,
        weight: 1,
        timeoutMs: 10_000
      })
      .onConflictDoNothing({ target: providerInstances.providerCode });
  }
}

export async function initializeAdmin(database: Database, config: AppConfig): Promise<void> {
  const [result] = await database.select({ count: count() }).from(adminUsers);
  if ((result?.count ?? 0) > 0) return;
  if (!config.ADMIN_USERNAME || !config.ADMIN_PASSWORD) {
    throw new Error(
      "No admin user exists. Set ADMIN_USERNAME and a strong ADMIN_PASSWORD for first startup"
    );
  }
  const failures = validateAdminPassword(config.ADMIN_PASSWORD);
  if (failures.length > 0) throw new Error(`ADMIN_PASSWORD is invalid: ${failures.join("; ")}`);
  const username = config.ADMIN_USERNAME.trim().toLowerCase();
  const passwordHash = await hashPassword(config.ADMIN_PASSWORD);
  await database
    .insert(adminUsers)
    .values({ username, passwordHash })
    .onConflictDoNothing({ target: adminUsers.username });
}

export async function findAdmin(database: Database, username: string) {
  return database.query.adminUsers.findFirst({
    where: eq(adminUsers.username, username.trim().toLowerCase())
  });
}
