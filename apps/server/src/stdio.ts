import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import pino from "pino";

import { createDatabase, runSqlMigrations } from "@searchhub/database";
import { createMcpServer } from "@searchhub/mcp";
import { Redis } from "ioredis";

import { initializeAdmin, syncCatalog } from "./bootstrap.js";
import { loadConfig, loadLocalEnvironment } from "./config.js";
import { createServices } from "./services.js";

loadLocalEnvironment();
const config = loadConfig();
const logger = pino({ level: config.LOG_LEVEL }, pino.destination(2));
const database = createDatabase(config.DATABASE_PATH);
const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 2 });

try {
  await runSqlMigrations(database, config.MIGRATIONS_PATH);
  await syncCatalog(database.db);
  await initializeAdmin(database.db, config);
  const services = await createServices(config, database.db, redis, logger);
  const server = createMcpServer(services.searchApplication);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info("SearchHub MCP stdio server connected");
  const close = async () => {
    await server.close();
    await redis.quit();
    await database.close();
  };
  process.once("SIGTERM", () => void close().finally(() => process.exit(0)));
  process.once("SIGINT", () => void close().finally(() => process.exit(0)));
} catch (error) {
  logger.fatal(error, "SearchHub MCP stdio startup failed");
  await redis.quit().catch(() => undefined);
  await database.close().catch(() => undefined);
  process.exit(1);
}
