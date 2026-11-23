import { lt } from "drizzle-orm";
import type { Logger } from "pino";
import { adminSessions, searchLogs, type AppDatabase } from "../db/index.js";

export function startRetentionJob(
  db: AppDatabase,
  retentionDays: number,
  logger: Logger
): () => void {
  const run = async () => {
    const now = new Date();
    const logCutoff = new Date(now.getTime() - retentionDays * 86_400_000);
    try {
      await db.delete(adminSessions).where(lt(adminSessions.expiresAt, now));
      await db.delete(searchLogs).where(lt(searchLogs.createdAt, logCutoff));
    } catch (error) {
      logger.warn({ err: error }, "Retention cleanup failed");
    }
  };
  void run();
  const timer = setInterval(() => void run(), 6 * 60 * 60 * 1_000);
  timer.unref();
  return () => clearInterval(timer);
}
