import { lt } from "drizzle-orm";
import type { Logger } from "pino";

import {
  adminSessions,
  providerDailyStats,
  searchRequests,
  type Database
} from "@searchhub/database";

import type { AppConfig } from "./config.js";

export interface RetentionWorker {
  readonly run: () => Promise<{ searchRequests: number; providerStats: number; sessions: number }>;
  readonly stop: () => void;
}

export function startRetentionWorker(
  database: Database,
  config: AppConfig,
  logger: Logger
): RetentionWorker {
  let timer: NodeJS.Timeout | undefined;
  const run = async () => {
    const now = Date.now();
    const detailCutoff = new Date(now - config.SEARCH_LOG_RETENTION_DAYS * 86_400_000);
    const statsCutoff = new Date(now - config.STATS_RETENTION_DAYS * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const deletedRequests = await database
      .delete(searchRequests)
      .where(lt(searchRequests.createdAt, detailCutoff))
      .returning({ id: searchRequests.id });
    const deletedStats = await database
      .delete(providerDailyStats)
      .where(lt(providerDailyStats.statDate, statsCutoff))
      .returning({ providerInstanceId: providerDailyStats.providerInstanceId });
    const deletedSessions = await database
      .delete(adminSessions)
      .where(lt(adminSessions.expiresAt, new Date(now)))
      .returning({ id: adminSessions.id });
    if (deletedRequests.length || deletedStats.length || deletedSessions.length) {
      logger.info(
        {
          searchRequests: deletedRequests.length,
          providerStats: deletedStats.length,
          sessions: deletedSessions.length
        },
        "retention cleanup completed"
      );
    }
    return {
      searchRequests: deletedRequests.length,
      providerStats: deletedStats.length,
      sessions: deletedSessions.length
    };
  };
  const start = () => {
    void run().catch((error) => logger.error(error, "retention cleanup failed"));
    timer = setInterval(
      () => void run().catch((error) => logger.error(error, "retention cleanup failed")),
      6 * 60 * 60 * 1_000
    );
    timer.unref();
  };
  start();
  return {
    run,
    stop: () => {
      if (timer) clearInterval(timer);
    }
  };
}
