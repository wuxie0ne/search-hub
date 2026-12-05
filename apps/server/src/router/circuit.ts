export interface CircuitSnapshot {
  readonly state: "closed" | "open" | "half_open";
  readonly consecutiveFailures: number;
  readonly openedAt?: number;
}

export class CircuitBreaker {
  readonly #records = new Map<
    string,
    {
      state: "closed" | "open" | "half_open";
      consecutiveFailures: number;
      openedAt?: number;
      cooldownMs?: number;
    }
  >();
  readonly #failureThreshold: number;
  readonly #cooldownMs: number;

  constructor(failureThreshold = 3, cooldownMs = 30_000) {
    this.#failureThreshold = failureThreshold;
    this.#cooldownMs = cooldownMs;
  }

  allow(providerCode: string, now = Date.now()): boolean {
    const rec = this.#records.get(providerCode);
    if (!rec || rec.state === "closed") return true;
    if (rec.state === "open") {
      const cooldown = rec.cooldownMs ?? this.#cooldownMs;
      if (rec.openedAt !== undefined && now - rec.openedAt >= cooldown) {
        rec.state = "half_open";
        return true;
      }
      return false;
    }
    return true;
  }

  recordSuccess(providerCode: string): void {
    this.#records.set(providerCode, { state: "closed", consecutiveFailures: 0 });
  }

  trip(providerCode: string, cooldownMs = this.#cooldownMs, now = Date.now()): void {
    const rec = this.#records.get(providerCode);
    this.#records.set(providerCode, {
      state: "open",
      consecutiveFailures: Math.max(this.#failureThreshold, (rec?.consecutiveFailures ?? 0) + 1),
      openedAt: now,
      cooldownMs
    });
  }

  recordFailure(providerCode: string, now = Date.now()): void {
    const rec = this.#records.get(providerCode) ?? { state: "closed", consecutiveFailures: 0 };
    const failures = rec.consecutiveFailures + 1;
    if (rec.state === "half_open" || failures >= this.#failureThreshold) {
      this.#records.set(providerCode, {
        state: "open",
        consecutiveFailures: failures,
        openedAt: now
      });
    } else {
      this.#records.set(providerCode, { state: "closed", consecutiveFailures: failures });
    }
  }

  snapshot(providerCode: string): CircuitSnapshot {
    return this.#records.get(providerCode) ?? { state: "closed", consecutiveFailures: 0 };
  }
}
