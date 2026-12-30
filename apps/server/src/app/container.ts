import type Database from "better-sqlite3";
import { count, eq, notInArray } from "drizzle-orm";
import type { Logger } from "pino";
import type { AppConfig } from "../config.js";
import {
  adminUsers,
  credentials,
  openDatabase,
  providers,
  settings,
  type AppDatabase
} from "../db/index.js";
import { KeyPoolService } from "../keypool/service.js";
import { PublicStateStore } from "../proxy/state.js";
import { PUBLIC_INTERVAL_MS } from "../proxy/feed.js";
import { readSubscription } from "../proxy/settings.js";
import { ProxyPool } from "../proxy/pool.js";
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
  readonly proxyPool: ProxyPool;
  readonly registry: ProviderRegistry;
  readonly keyPool: KeyPoolService;
  readonly circuit: CircuitBreaker;
  readonly router: SearchRouter;
  readonly rateLimiter: RateLimiter;
  readonly searchService: SearchService;
  reloadProviders(): Promise<void>;
  applySettings(): Promise<void>;
}

const DEFAULT_PROVIDER_TUNING: Record<
  string,
  { enabled?: boolean; priority: number; weight: number }
> = {
  keenable: { priority: 90, weight: 2 },
  parallel: { priority: 95, weight: 2 },
  exa: { priority: 100, weight: 2 },
  tavily: { priority: 100, weight: 1 },
  linkup: { priority: 100, weight: 2 },
  serper: { priority: 105, weight: 2 },
  brave: { priority: 105, weight: 2 },
  bocha: { priority: 105, weight: 2 },
  zhipu: { priority: 110, weight: 1 },
  metaso: { priority: 115, weight: 1 },
  searxng: { priority: 115, weight: 1 },
  anysearch: { priority: 120, weight: 1 },
  duckduckgo: { enabled: true, priority: 900, weight: 1 }
};

async function syncProviders(db: AppDatabase, registry: ProviderRegistry): Promise<void> {
  const catalog = registry.catalog();
  for (const meta of catalog) {
    const tuning = DEFAULT_PROVIDER_TUNING[meta.id] ?? { priority: 100, weight: 1 };
    await db
      .insert(providers)
      .values({
        code: meta.id,
        enabled: tuning.enabled ?? false,
        priority: tuning.priority,
        weight: tuning.weight,
        timeoutMs: 10_000
      })
      .onConflictDoNothing({ target: providers.code });
  }

  const validCodes = catalog.map((m) => m.id);
  if (validCodes.length > 0) {
    const credRows = await db.select({ providerCode: credentials.providerCode }).from(credentials);
    const protectedCodes = new Set([...validCodes, ...credRows.map((c) => c.providerCode)]);
    await db.delete(providers).where(notInArray(providers.code, [...protectedCodes]));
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
  const searchCache = config.SEARCH_CACHE_ENABLED
    ? new TtlCache({ maxEntries: 1000, maxBytes: 16 * 1024 * 1024 })
    : undefined;
  const fetchCache = new TtlCache({ maxEntries: 500, maxBytes: 24 * 1024 * 1024 });
  const rateLimiter = new RateLimiter(db);

  const subscription = config.SEARCHHUB_PROXY_FEED
    ? {
        feed: config.SEARCHHUB_PROXY_FEED,
        intervalSeconds: config.SEARCHHUB_PROXY_REFRESH_SECONDS ?? PUBLIC_INTERVAL_MS / 1000
      }
    : config.SEARCHHUB_PROXY_PUBLIC === false
      ? { feed: undefined, intervalSeconds: PUBLIC_INTERVAL_MS / 1000 }
      : readSubscription(db, secretBox);
  const proxyPool = new ProxyPool(
    subscription.feed,
    subscription.intervalSeconds * 1000,
    undefined,
    undefined,
    new PublicStateStore(db)
  );
  const routes = await buildRoutesFromDb(db, registry, keyPool, proxyPool);
  const storedRouting =
    (await db.query.settings.findFirst({ where: eq(settings.key, "routing") }))?.valueJson ?? {};
  const router = new SearchRouter(routes, {
    searchConcurrency: config.SEARCH_CONCURRENCY ?? 6,
    circuit,
    ...(searchCache ? { cache: searchCache } : {}),
    searchTimeoutMs: config.SEARCH_TIMEOUT_MS,
    autoRefine: storedRouting.autoRefine !== false
  });

  const searchService = new SearchService({
    proxyPool,
    router,
    db,
    fetchCache,
    keyPool,
    registry,
    circuit,
    config,
    logger
  });

  const reloadProviders = async () => {
    router.updateRoutes(await buildRoutesFromDb(db, registry, keyPool, proxyPool));
  };

  const applySettings = async () => {
    const row = await db.query.settings.findFirst({ where: eq(settings.key, "routing") });
    if (row?.valueJson) {
      const v = row.valueJson;
      router.updatePolicy({
        qualityRouting: v.qualityRouting === true,
        earlyFallback: v.earlyFallback === true,
        autoRefine: v.autoRefine !== false,
        ...(typeof v.autoMaxProviders === "number" ? { autoMaxProviders: v.autoMaxProviders } : {}),
        ...(typeof v.parallelMaxProviders === "number"
          ? { parallelMaxProviders: v.parallelMaxProviders }
          : {}),
        ...(typeof v.searchTimeoutMs === "number" ? { searchTimeoutMs: v.searchTimeoutMs } : {})
      });
    }
  };

  await applySettings();
  proxyPool.start();

  return {
    config,
    logger,
    sqlite,
    db,
    secretBox,
    proxyPool,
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
