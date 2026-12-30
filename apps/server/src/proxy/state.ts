import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { settings, type AppDatabase } from "../db/index.js";
import { parseFeed, PUBLIC_SOURCES, type SourceResult } from "./feed.js";
import { healthSchema, keepMs, mergeObservations, type NodeEntry } from "./health.js";
import { publicCollectionAllowed, readPublicInterval } from "./settings.js";

const key = "proxyPublicSnapshot";
const leaseKey = "proxyPublicCollection";
// 8s source timeout plus at most 25 waves of four 4s checks, with scheduling headroom.
const leaseMs = 180_000;
const timestamp = z.number().int().nonnegative();
const recordSchema = z.object({
  lastAttempt: timestamp,
  lastSuccess: timestamp.nullable(),
  failed: z.boolean(),
  checked: timestamp,
  sources: z
    .array(
      z.object({
        name: z.string(),
        count: timestamp,
        checked: timestamp.optional(),
        passed: timestamp.optional()
      })
    )
    .max(PUBLIC_SOURCES.length),
  paused: z.array(z.tuple([z.string(), timestamp])).max(32),
  nodes: z
    .array(
      z.object({
        id: z.string(),
        checkedAt: timestamp,
        checkMs: timestamp,
        lastListedAt: timestamp,
        retained: z.boolean(),
        stats: z.array(z.tuple([z.string(), healthSchema])).max(32)
      })
    )
    .max(100)
});

export interface PublicState {
  lastAttempt: number;
  lastSuccess: number | null;
  failed: boolean;
  checked: number;
  sources: SourceResult[];
  nodes: Map<string, NodeEntry>;
  paused: Map<string, number>;
}

export class PublicStateStore {
  readonly #owner = randomUUID();
  #held = false;
  #baseline = new Map<string, NodeEntry>();
  constructor(private readonly db: AppDatabase) {}

  intervalMs(current: number) {
    return readPublicInterval(this.db, current / 1000) * 1000;
  }

  // HTTP and stdio may start against the same SQLite database. Claim only the job,
  // never a database write transaction, for the duration of network operations.
  async begin(
    previous: number | null,
    signal: AbortSignal,
    working?: Pick<PublicState, "nodes" | "paused">
  ) {
    for (;;) {
      signal.throwIfAborted();
      if (!publicCollectionAllowed(this.db)) return "disabled" as const;
      const now = Date.now();
      const updatedAt = new Date(now);
      const valueJson = { owner: this.#owner };
      const claim = this.db
        .insert(settings)
        .values({ key: leaseKey, valueJson, updatedAt })
        .onConflictDoUpdate({
          target: settings.key,
          set: { valueJson, updatedAt },
          setWhere: sql`${settings.updatedAt} <= ${now - leaseMs} OR ${settings.updatedAt} > ${now}`
        })
        .run();
      if (claim.changes) {
        this.#held = true;
        const fresh = this.#read();
        if (fresh && fresh.lastAttempt > (previous ?? -1)) {
          this.#baseline = structuredClone(fresh.nodes);
          return fresh;
        }
        if (fresh && working) this.#merge(working, fresh);
        return;
      }
      await new Promise<void>((resolve) => {
        function done() {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        }
        const timer = setTimeout(done, 2000);
        timer.unref();
        signal.addEventListener("abort", done, { once: true });
      });
    }
  }

  release() {
    if (!this.#held) return;
    this.db
      .delete(settings)
      .where(
        and(
          eq(settings.key, leaseKey),
          sql`json_extract(${settings.valueJson}, '$.owner') = ${this.#owner}`
        )
      )
      .run();
    this.#held = false;
  }

  #merge(working: Pick<PublicState, "nodes" | "paused">, latest: PublicState) {
    mergeObservations(working.nodes, this.#baseline, latest.nodes);
    for (const [name, until] of latest.paused)
      working.paused.set(name, Math.max(until, working.paused.get(name) ?? 0));
    this.#baseline = latest.nodes;
  }

  load() {
    const current = this.#read();
    if (current) this.#baseline = structuredClone(current.nodes);
    return current;
  }

  #read(): PublicState | undefined {
    const row = this.db.select().from(settings).where(eq(settings.key, key)).get();
    const parsed = recordSchema.safeParse(row?.valueJson);
    if (!parsed.success) return;
    const { nodes, paused, sources, ...rest } = parsed.data;
    const now = Date.now();
    if (rest.lastAttempt > now || (rest.lastSuccess ?? 0) > now) return;
    const restored = new Map<string, NodeEntry>();
    for (const entry of nodes) {
      // Revalidate disk state before permitting an outbound connection.
      const endpoint = parseFeed(entry.id, 1, true).get(entry.id);
      if (
        !endpoint ||
        !rest.lastSuccess ||
        entry.checkedAt > now ||
        entry.checkedAt < entry.lastListedAt ||
        now - entry.lastListedAt >= keepMs ||
        entry.lastListedAt > rest.lastSuccess
      )
        continue;
      restored.set(entry.id, {
        endpoint,
        checkedAt: entry.checkedAt,
        checkMs: entry.checkMs,
        lastListedAt: entry.lastListedAt,
        retained: entry.retained,
        stats: new Map(entry.stats.map(([provider, s]) => [provider, { ...s, inflight: 0 }]))
      });
    }
    return {
      ...rest,
      nodes: restored,
      paused: new Map(paused),
      sources: sources.filter((s) => PUBLIC_SOURCES.some((src) => src.name === s.name))
    };
  }

  save(state: PublicState) {
    this.db.transaction(
      () => {
        const latest = this.#read();
        // A late score update cannot recreate a disabled pool or overwrite a newer batch.
        if (!this.#held && latest?.lastAttempt !== state.lastAttempt) return;
        if (
          this.#held &&
          (!publicCollectionAllowed(this.db) || (latest && latest.lastAttempt > state.lastAttempt))
        )
          return;
        if (latest) this.#merge(state, latest);
        this.#write(state);
        this.#baseline = structuredClone(state.nodes);
      },
      { behavior: "immediate" }
    );
  }

  #write(state: PublicState) {
    const valueJson = {
      ...state,
      paused: [...state.paused],
      nodes: [...state.nodes].map(([id, n]) => ({
        id,
        checkedAt: n.checkedAt,
        checkMs: n.checkMs,
        lastListedAt: n.lastListedAt,
        retained: n.retained,
        stats: [...n.stats].map(([provider, { inflight: _inflight, ...s }]) => [provider, s])
      }))
    };
    this.db
      .insert(settings)
      .values({ key, valueJson, updatedAt: new Date() })
      .onConflictDoUpdate({ target: settings.key, set: { valueJson, updatedAt: new Date() } })
      .run();
  }

  clear() {
    this.#baseline.clear();
    this.db.delete(settings).where(eq(settings.key, key)).run();
  }
}
