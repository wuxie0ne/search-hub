/**
 * Bounded, abort-aware FIFO concurrency limiter.
 *
 * Used by the search router (and by fetch paths) to bound the number of
 * *actual* upstream calls in flight. Queueing is deliberately dumb and cheap:
 * a caller either takes a free slot synchronously, waits in FIFO order, or is
 * rejected with `BusyError` once the bounded queue is full.
 */
export class BusyError extends Error {
  readonly code = "busy";
  constructor(message = "Concurrency limit reached") {
    super(message);
    this.name = "BusyError";
  }
}

export function isBusyError(error: unknown): error is BusyError {
  return error instanceof BusyError || (error as { code?: unknown } | null)?.code === "busy";
}

interface Waiter {
  /** Grants the slot (already counted as active by the drain loop). */
  readonly grant: () => void;
}

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const error = new Error(
    "The operation was aborted",
    reason === undefined ? undefined : { cause: reason }
  );
  error.name = "AbortError";
  return error;
}

function normalizeLimit(value: number, min: number): number {
  if (!Number.isFinite(value)) return value > 0 ? Number.MAX_SAFE_INTEGER : min;
  return Math.max(min, Math.floor(value));
}

export class WorkLimit {
  readonly #maxActive: number;
  readonly #maxQueued: number;
  readonly #queue: Waiter[] = [];
  #active = 0;

  constructor(maxActive: number, maxQueued = 32) {
    this.#maxActive = normalizeLimit(maxActive, 1);
    this.#maxQueued = normalizeLimit(maxQueued, 0);
  }

  /** Number of work items currently holding a slot. */
  get active(): number {
    return this.#active;
  }

  /** Number of callers waiting for a slot. */
  get queued(): number {
    return this.#queue.length;
  }

  get maxActive(): number {
    return this.#maxActive;
  }

  get maxQueued(): number {
    return this.#maxQueued;
  }

  /**
   * Runs `work` under the concurrency limit.
   *
   * When a slot is free the work function is invoked synchronously (no extra
   * scheduling hop), so timing-sensitive callers are unaffected. Callers that
   * must wait are served strictly FIFO, and an aborted waiter is removed from
   * the queue without consuming the slot it was waiting for.
   */
  async run<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    if (signal.aborted) throw toAbortError(signal.reason);

    if (this.#active < this.#maxActive) {
      this.#active += 1;
      try {
        return await work();
      } finally {
        this.#release();
      }
    }

    if (this.#queue.length >= this.#maxQueued) {
      throw new BusyError(
        `Concurrency limit reached (${this.#active} active, ${this.#queue.length} queued)`
      );
    }

    await this.#enqueue(signal);
    try {
      // The caller may have aborted in the same tick the slot was granted.
      if (signal.aborted) throw toAbortError(signal.reason);
      return await work();
    } finally {
      this.#release();
    }
  }

  #enqueue(signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const index = this.#queue.indexOf(waiter);
        if (index >= 0) this.#queue.splice(index, 1);
        reject(toAbortError(signal.reason));
      };
      const waiter: Waiter = {
        grant: () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.#queue.push(waiter);
    });
  }

  #release(): void {
    this.#active = Math.max(0, this.#active - 1);
    this.#drain();
  }

  #drain(): void {
    while (this.#queue.length > 0 && this.#active < this.#maxActive) {
      const waiter = this.#queue.shift();
      if (!waiter) break;
      this.#active += 1;
      waiter.grant();
    }
  }
}
