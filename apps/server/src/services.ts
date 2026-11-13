import type { Logger } from "pino";

import type { Database } from "@searchhub/database";
import { settings } from "@searchhub/database";
import { KeyPoolService, MemoryKeyPoolCoordinator } from "@searchhub/keypool";
import { createProviderRegistry } from "@searchhub/providers";
import { MemoryRateLimiter, MemoryTtlCache } from "@searchhub/runtime";
import { MemoryCircuitCoordinator, MemorySearchCache, SearchRouter } from "@searchhub/router";

import type { AppConfig } from "./config.js";
import {
  buildProviderRoutes,
  createSecretBox,
  DatabaseCredentialRepository,
  ProviderRuntimeRepository,
  type RuntimeProvider
} from "./repositories.js";
import { SearchApplication } from "./search-application.js";

export interface ApplicationServices {
  readonly config: AppConfig;
  readonly database: Database;
  readonly rateLimiter: MemoryRateLimiter;
  readonly keyPoolCoordinator: MemoryKeyPoolCoordinator;
  readonly logger: Logger;
  readonly registry: ReturnType<typeof createProviderRegistry>;
  readonly credentialRepository: DatabaseCredentialRepository;
  readonly keyPool: KeyPoolService;
  readonly runtimeRepository: ProviderRuntimeRepository;
  readonly runtimes: readonly RuntimeProvider[];
  readonly router: SearchRouter;
  readonly searchApplication: SearchApplication;
  reloadProviderConfiguration(): Promise<void>;
  applySettings(): Promise<void>;
}

export async function createServices(
  config: AppConfig,
  database: Database,
  logger: Logger
): Promise<ApplicationServices> {
  const registry = createProviderRegistry();
  const credentialRepository = new DatabaseCredentialRepository(database, createSecretBox(config));
  const keyPoolCoordinator = new MemoryKeyPoolCoordinator();
  const keyPool = new KeyPoolService(credentialRepository, keyPoolCoordinator);
  const rateLimiter = new MemoryRateLimiter();
  const fetchCache = new MemoryTtlCache();
  const runtimeRepository = new ProviderRuntimeRepository(database);
  let runtimes = await runtimeRepository.list();
  const buildRoutes = () => buildProviderRoutes(runtimes, { registry, keyPool });
  const routes = await buildRoutes();
  const router = new SearchRouter({
    routes,
    circuit: new MemoryCircuitCoordinator(),
    ...(config.SEARCH_CACHE_ENABLED ? { cache: new MemorySearchCache() } : {}),
    autoMaxProviders: 2,
    parallelMaxProviders: 2,
    providerMaxAttempts: 1,
    searchTimeoutMs: config.SEARCH_TIMEOUT_MS
  });
  const searchApplication = new SearchApplication({
    router,
    database,
    fetchCache,
    config,
    runtimes
  });
  const reloadProviderConfiguration = async () => {
    runtimes = await runtimeRepository.list();
    router.updateRoutes(await buildRoutes());
    searchApplication.updateRuntimes(runtimes);
  };
  const applySettings = async () => {
    const rows = await database.select().from(settings);
    const routing = rows.find((row) => row.key === "routing")?.value as
      Record<string, unknown> | undefined;
    if (routing) {
      router.updatePolicy({
        ...(typeof routing.autoMaxProviders === "number"
          ? { autoMaxProviders: routing.autoMaxProviders }
          : {}),
        ...(typeof routing.parallelMaxProviders === "number"
          ? { parallelMaxProviders: routing.parallelMaxProviders }
          : {}),
        ...(typeof routing.searchTimeoutMs === "number"
          ? { searchTimeoutMs: routing.searchTimeoutMs }
          : {})
      });
    }
  };
  await applySettings();
  return {
    config,
    database,
    rateLimiter,
    keyPoolCoordinator,
    logger,
    registry,
    credentialRepository,
    keyPool,
    runtimeRepository,
    runtimes,
    router,
    searchApplication,
    reloadProviderConfiguration,
    applySettings
  };
}
