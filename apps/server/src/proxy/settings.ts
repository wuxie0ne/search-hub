import { eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { settings, type AppDatabase } from "../db/index.js";
import type { SecretBox } from "../security/crypto.js";
import { PUBLIC_INTERVAL_MS, validFeedUrl } from "./feed.js";

const key = "proxySubscription";
const disabledKey = "proxyPublicDisabled";
const scheduleKey = "proxyPublicSchedule";
// One 100-node batch can run longer than a minute. Allow room for the 3-minute lease.
export const publicInterval = z.number().int().min(300).max(86_400).multipleOf(60);

export function readPublicInterval(db: AppDatabase, fallback = PUBLIC_INTERVAL_MS / 1000) {
  const row = db.select().from(settings).where(eq(settings.key, scheduleKey)).get();
  if (!row) return fallback;
  const result = publicInterval.safeParse(row?.valueJson.intervalSeconds);
  return result.success ? result.data : fallback;
}

export function publicCollectionAllowed(db: AppDatabase) {
  return !db
    .select({ key: settings.key })
    .from(settings)
    .where(inArray(settings.key, [key, disabledKey]))
    .get();
}
const interval = z.number().int().min(60).max(86_400);
export const subscriptionSchema = z
  .object({
    feed: z.string().trim().max(4096).refine(validFeedUrl).optional(),
    intervalSeconds: interval
  })
  .strict();

export function readSubscription(db: AppDatabase, box: SecretBox) {
  const row = db.select().from(settings).where(eq(settings.key, key)).get()?.valueJson;
  if (!row) {
    const disabled = db.select().from(settings).where(eq(settings.key, disabledKey)).get()
      ?.valueJson.disabled;
    return {
      feed: disabled === true ? undefined : "public",
      intervalSeconds: readPublicInterval(db)
    };
  }
  const feed = box.decrypt(String(row.encryptedFeed), key);
  return subscriptionSchema.parse({ feed, intervalSeconds: row.intervalSeconds });
}

export function writeSubscription(
  db: AppDatabase,
  box: SecretBox,
  feed: string | undefined,
  intervalSeconds: number
) {
  if (!feed || feed === "public") {
    db.transaction((tx) => {
      tx.delete(settings).where(eq(settings.key, key)).run();
      if (feed === "public") {
        tx.delete(settings).where(eq(settings.key, disabledKey)).run();
        const valueJson = { intervalSeconds: publicInterval.parse(intervalSeconds) };
        tx.insert(settings)
          .values({ key: scheduleKey, valueJson })
          .onConflictDoUpdate({ target: settings.key, set: { valueJson, updatedAt: new Date() } })
          .run();
      } else
        tx.insert(settings)
          .values({ key: disabledKey, valueJson: { disabled: true } })
          .onConflictDoNothing()
          .run();
    });
    return;
  }
  const valueJson = { encryptedFeed: box.encrypt(feed, key), intervalSeconds };
  db.insert(settings)
    .values({ key, valueJson, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: settings.key,
      set: { valueJson, updatedAt: new Date() }
    })
    .run();
}
