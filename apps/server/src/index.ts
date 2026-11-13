import { serve } from "@hono/node-server";
import { Redis } from "ioredis";

import { createDatabase, runSqlMigrations } from "@searchhub/database";

import { createApp } from "./app.js";
import { loadConfig, loadLocalEnvironment } from "./config.js";
import { createLogger } from "./logger.js";
import { initializeAdmin, syncCatalog } from "./bootstrap.js";
import { createServices } from "./services.js";
import { startRetentionWorker } from "./retention.js";

loadLocalEnvironment();
const config = loadConfig();
const logger = createLogger(config);
const database = createDatabase(config.DATABASE_PATH);
const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 2, lazyConnect: false });

try {
  await runSqlMigrations(database, config.MIGRATIONS_PATH);
  await syncCatalog(database.db);
  await initializeAdmin(database.db, config);
  const services = await createServices(config, database.db, redis, logger);
  const app = createApp({ config, database, redis, logger, services });
  const retention = startRetentionWorker(database.db, config, logger);
  const server = serve({ fetch: app.fetch, hostname: config.HTTP_HOST, port: config.HTTP_PORT });
  logger.info({ host: config.HTTP_HOST, port: config.HTTP_PORT }, "SearchHub listening");

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "shutting down");
    retention.stop();
    server.close();
    await redis.quit();
    await database.close();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
} catch (error) {
  logger.fatal(error, "failed to start SearchHub");
  await redis.quit().catch(() => undefined);
  await database.close().catch(() => undefined);
  process.exit(1);
}
