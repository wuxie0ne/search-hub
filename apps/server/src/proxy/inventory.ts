import { collectFeed, parseFeed, PUBLIC_INTERVAL_MS, sourceReport } from "./feed.js";
import { keepMs, type NodeEntry } from "./health.js";
import { PublicBatch, checkPublicProxy } from "./admission.js";
import type { PublicState, PublicStateStore } from "./state.js";

export class ProxyInventory {
  protected nodes = new Map<string, NodeEntry>();
  protected readonly paused = new Map<string, number>();
  protected readonly selections = new Map<string, number>();
  #controller = new AbortController();
  #timer: NodeJS.Timeout | undefined;
  #flushTimer: NodeJS.Timeout | undefined;
  #refresh: Promise<void> | undefined;
  #lastAttempt: number | null = null;
  #lastSuccess: number | null = null;
  #failed = false;
  #writeFailed = false;
  #feed: string | undefined;
  protected intervalMs: number;
  #batch = new PublicBatch();
  #running = false;

  constructor(
    feed: string | undefined,
    intervalMs = PUBLIC_INTERVAL_MS,
    private readonly collect = collectFeed,
    private readonly check = checkPublicProxy,
    private readonly store?: PublicStateStore
  ) {
    this.#feed = feed;
    this.intervalMs = intervalMs;
    if (feed !== "public" || !store) return;
    const restored = store.load();
    if (restored) this.#restore(restored);
  }

  #restore(restored: PublicState) {
    this.#lastAttempt = restored.lastAttempt;
    this.#lastSuccess = restored.lastSuccess;
    this.#failed = restored.failed;
    this.nodes = restored.nodes;
    this.#batch = new PublicBatch(restored.sources, restored.checked, this.nodes.size);
    for (const [key, until] of restored.paused)
      this.paused.set(key, Math.max(until, this.paused.get(key) ?? 0));
  }

  get enabled() {
    return Boolean(this.#feed);
  }
  get mode() {
    return this.#feed === "public" ? "public" : this.#feed ? "custom" : "off";
  }
  get refreshFailed() {
    return this.#failed;
  }

  configure(feed: string | undefined, intervalMs = PUBLIC_INTERVAL_MS) {
    if (this.#feed === feed && this.intervalMs === intervalMs) return;
    const replaced = this.#feed !== feed;
    if (!replaced && feed === "public") {
      this.intervalMs = intervalMs;
      this.#schedule();
      return;
    }
    this.stop();
    this.#controller = new AbortController();
    this.#refresh = undefined;
    if (replaced) {
      if (this.mode === "public") this.store?.clear();
      this.nodes.clear();
      this.selections.clear();
      this.#lastAttempt = null;
      this.#lastSuccess = null;
      this.#failed = false;
      this.#writeFailed = false;
      this.#batch = new PublicBatch();
    }
    this.#feed = feed;
    this.intervalMs = intervalMs;
    this.start();
  }

  start() {
    if (!this.enabled || this.#running || this.#controller.signal.aborted) return;
    this.#running = true;
    this.#schedule();
  }

  #schedule() {
    clearTimeout(this.#timer);
    if (!this.#running || this.#refresh) return;
    const delay = this.#lastAttempt === null ? 0 : this.#lastAttempt + this.intervalMs - Date.now();
    if (delay <= 0) {
      void this.refresh();
      return;
    }
    // A local stdio client can have an older timer after an HTTP admin edit.
    const shared = this.mode === "public" ? this.store : undefined;
    this.#timer = setTimeout(
      () => {
        if (shared) {
          try {
            this.intervalMs = shared.intervalMs(this.intervalMs);
          } catch {
            this.#writeFailed = true;
          }
        }
        this.#schedule();
      },
      shared ? Math.min(delay, 60_000) : delay
    );
    this.#timer.unref();
  }

  stop() {
    this.#running = false;
    clearTimeout(this.#timer);
    if (this.#flushTimer) this.#save();
    this.#controller.abort();
    this.#release();
  }

  #release() {
    try {
      this.store?.release();
    } catch {
      this.#writeFailed = true;
    }
  }

  protected changed() {
    if (
      !this.store ||
      this.mode !== "public" ||
      this.#controller.signal.aborted ||
      this.#flushTimer
    )
      return;
    this.#flushTimer = setTimeout(() => this.#save(), 1000);
    this.#flushTimer.unref();
  }

  #save() {
    clearTimeout(this.#flushTimer);
    this.#flushTimer = undefined;
    if (!this.store || this.mode !== "public" || this.#lastAttempt === null || this.#refresh)
      return;
    try {
      this.store.save({
        nodes: this.nodes,
        paused: this.paused,
        sources: this.#batch.sources,
        lastAttempt: this.#lastAttempt,
        lastSuccess: this.#lastSuccess,
        failed: this.#failed,
        checked: this.#batch.checked
      });
      this.#writeFailed = false;
    } catch {
      // A storage error must not turn a successful search into an upstream failure.
      this.#writeFailed = true;
    }
  }

  refresh(): Promise<void> {
    if (this.#refresh) return this.#refresh;
    if (!this.#feed || this.#controller.signal.aborted) return Promise.resolve();
    if (this.#flushTimer) this.#save();
    const previous = this.#lastAttempt;
    this.#lastAttempt = Date.now();
    const signal = this.#controller.signal;
    this.#refresh = this.#load(this.#feed, signal, previous).finally(() => {
      if (signal.aborted) return;
      this.#refresh = undefined;
      this.#save();
      this.#release();
      this.#schedule();
    });
    return this.#refresh;
  }

  async #load(feed: string, signal: AbortSignal, previous: number | null) {
    try {
      if (feed === "public") {
        this.#batch = new PublicBatch();
        if (this.store) {
          const shared = await this.store.begin(previous, signal, {
            nodes: this.nodes,
            paused: this.paused
          });
          signal.throwIfAborted();
          if (shared === "disabled") {
            this.configure(undefined);
            return;
          }
          if (shared) {
            this.#restore(shared);
            return;
          }
          this.#lastAttempt = Date.now();
        }
        const batch = await this.#batch.verify(this.nodes, signal, this.collect, this.check);
        signal.throwIfAborted();
        this.nodes = batch.nodes;
        if (!batch.success) throw new Error("No fresh verified proxies");
      } else {
        const parsed = parseFeed(await this.collect(feed, signal));
        signal.throwIfAborted();
        if (!parsed.size) throw new Error("Empty proxy feed");
        this.nodes = new Map(
          [...parsed].map(([id, endpoint]) => [
            id,
            this.nodes.get(id) ?? {
              endpoint,
              stats: new Map(),
              lastListedAt: Date.now(),
              retained: false
            }
          ])
        );
      }
      this.#lastSuccess = Date.now();
      this.#failed = false;
    } catch {
      // Never expose subscription tokens or low-level network errors.
      if (!signal.aborted) this.#failed = true;
    }
  }

  protected expired(now: number) {
    const maxAge = this.mode === "public" ? keepMs : this.intervalMs * 3;
    return this.#lastSuccess === null || now - this.#lastSuccess >= maxAge;
  }

  protected diagnostics(now: number) {
    return {
      enabled: this.enabled,
      mode: this.mode,
      intervalSeconds: this.intervalMs / 1000,
      refreshing: Boolean(this.#refresh),
      lastAttemptAt: this.#lastAttempt,
      lastSuccessAt: this.#lastSuccess,
      refreshFailed: this.#failed,
      nextRefreshAt:
        this.enabled && this.#lastAttempt !== null ? this.#lastAttempt + this.intervalMs : null,
      expired: this.expired(now),
      sources: this.mode === "public" ? sourceReport(this.#batch.sources) : [],
      storageFailed: this.#writeFailed,
      checkTotal: this.#batch.total,
      checked: this.#batch.checked,
      passed: this.#batch.passed
    };
  }
}
