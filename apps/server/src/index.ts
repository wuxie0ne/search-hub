import { serve } from "@hono/node-server";
import { createContainer } from "./app/container.js";
import { startRetentionJob } from "./app/retention.js";
import { loadConfig, loadLocalEnvironment } from "./config.js";
import { createApp } from "./http/app.js";
import { createLogger } from "./logger.js";

async function main() {
  loadLocalEnvironment();
  const config = loadConfig();
  const logger = createLogger(config.LOG_LEVEL, "stdout");
  const container = await createContainer(config, logger);
  const stopRetention = startRetentionJob(container.db, config.SEARCH_LOG_RETENTION_DAYS, logger);
  const { app, mcpManager } = createApp(container);

  const server = serve(
    {
      fetch: app.fetch,
      hostname: config.HTTP_HOST,
      port: config.HTTP_PORT
    },
    (info) => {
      logger.info(
        { host: info.address, port: info.port, mcpPath: config.MCP_PATH },
        "SearchHub server listening"
      );
    }
  );

  const shutdown = async () => {
    stopRetention();
    container.proxyPool.stop();
    await mcpManager.closeAll();
    await Promise.race([
      new Promise<void>((resolve) => server.close(() => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 5_000))
    ]);
    container.sqlite.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
