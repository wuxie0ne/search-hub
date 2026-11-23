import type Database from "better-sqlite3";
import { count, eq } from "drizzle-orm";
import type { Logger } from "pino";
import type { AppConfig } from "../config.js";
import { adminUsers, openDatabase, providers, settings, type AppDatabase } from "../db/index.js";
import { KeyPoolService } from "../keypool/service.js";
import { ProviderRegistry } from "../providers/registry.js";
import { TtlCache } from "../router/cache.js";
import { CircuitBreaker } from "../router/circuit.js";
import { SearchRouter } from "../router/router.js";
import { hashPassword, SecretBox, validateAdminPassword } from "../security/crypto.js";
import { RateLimiter } from "./rate-limiter.js";
import { buildRoutesFromDb, SearchService } from "./search-service.js";

export interface AppContainer {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly sqlite: Database.Database;
  readonly db: AppDatabase;
  readonly secretBox: SecretBox;
  readonly registry: ProviderRegistry;
  readonly keyPool: KeyPoolService;
  readonly circuit: CircuitBreaker;
  readonly router: SearchRouter;
  readonly rateLimiter: RateLimiter;
  readonly searchService: SearchService;
  reloadProviders(): Promise<void>;
  applySettings(): Promise<void>;
}

async function syncProviders(db: AppDatabase, registry: ProviderRegistry): Promise<void> {
  for (const meta of registry.catalog()) {
    const isDefaultFallback = meta.id === "duckduckgo";
    await db
      .insert(providers)
      .values({
        code: meta.id,
        enabled: isDefaultFallback,
        priority: isDefaultFallback ? 900 : 100,
        weight: 1,
        timeoutMs: 10_000
      })
      .onConflictDoNothing({ target: providers.code });
  }
}

async function ensureAdminUser(db: AppDatabase, config: AppConfig): Promise<void> {
  const [row] = await db.select({ count: count() }).from(adminUsers);
  if ((row?.count ?? 0) > 0) return;
  if (!config.ADMIN_USERNAME || !config.ADMIN_PASSWORD) {
    throw new Error("No admin user exists; set ADMIN_USERNAME and ADMIN_PASSWORD");
  }
  const issues = validateAdminPassword(config.ADMIN_PASSWORD);
  if (issues.length > 0) {
    throw new Error(`Invalid ADMIN_PASSWORD: ${issues.join("; ")}`);
  }
  await db
    .insert(adminUsers)
    .values({
      username: config.ADMIN_USERNAME.trim().toLowerCase(),
      passwordHash: await hashPassword(config.ADMIN_PASSWORD)
    })
    .onConflictDoNothing({ target: adminUsers.username });
}

export async function createContainer(config: AppConfig, logger: Logger): Promise<AppContainer> {
  const { sqlite, db } = openDatabase(config.DATABASE_PATH);
  const secretBox = new SecretBox(config.ENCRYPTION_KEY);
  const registry = new ProviderRegistry();
  await syncProviders(db, registry);
  await ensureAdminUser(db, config);

  const keyPool = new KeyPoolService(db, secretBox);
  const circuit = new CircuitBreaker();
  const searchCache = config.SEARCH_CACHE_ENABLED ? new TtlCache(1_000) : undefined;
  const fetchCache = new TtlCache(500);
  const rateLimiter = new RateLimiter();

  const routes = await buildRoutesFromDb(db, registry, keyPool);
  const router = new SearchRouter(routes, {
    circuit,
    ...(searchCache ? { cache: searchCache } : {}),
    searchTimeoutMs: config.SEARCH_TIMEOUT_MS
  });

  const searchService = new SearchService({
    router,
    db,
    fetchCache,
    registry,
    circuit,
    config
  });

  const reloadProviders = async () => {
    router.updateRoutes(await buildRoutesFromDb(db, registry, keyPool));
  };

  const applySettings = async () => {
    const row = await db.query.settings.findFirst({ where: eq(settings.key, "routing") });
    if (row?.valueJson) {
      const v = row.valueJson;
      router.updatePolicy({
        ...(typeof v.autoMaxProviders === "number" ? { autoMaxProviders: v.autoMaxProviders } : {}),
        ...(typeof v.parallelMaxProviders === "number"
          ? { parallelMaxProviders: v.parallelMaxProviders }
          : {}),
        ...(typeof v.searchTimeoutMs === "number" ? { searchTimeoutMs: v.searchTimeoutMs } : {})
      });
    }
  };

  await applySettings();

  return {
    config,
    logger,
    sqlite,
    db,
    secretBox,
    registry,
    keyPool,
    circuit,
    router,
    rateLimiter,
    searchService,
    reloadProviders,
    applySettings
  };
}
