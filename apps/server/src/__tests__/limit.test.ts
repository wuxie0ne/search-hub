import { describe, expect, it } from "vitest";
import { BusyError, WorkLimit, isBusyError } from "../app/limit.js";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 1));
const signal = () => new AbortController().signal;

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i += 1) await tick();
  if (!condition()) throw new Error("condition not met in time");
}

describe("WorkLimit", () => {
  it("starts work synchronously when a slot is free", async () => {
    const limit = new WorkLimit(2);
    let started = false;
    const pending = limit.run(signal(), async () => {
      started = true;
      return "value";
    });
    // No scheduling hop before the upstream call starts.
    expect(started).toBe(true);
    expect(limit.active).toBe(1);
    await expect(pending).resolves.toBe("value");
    expect(limit.active).toBe(0);
  });

  it("serves queued work strictly FIFO and never exceeds maxActive", async () => {
    const limit = new WorkLimit(2);
    const order: number[] = [];
    const releases: Array<() => void> = [];
    const jobs = [0, 1, 2, 3, 4].map((i) =>
      limit.run(signal(), async () => {
        order.push(i);
        await new Promise<void>((resolve) => releases.push(resolve));
        return i;
      })
    );

    expect(limit.active).toBe(2);
    expect(limit.queued).toBe(3);

    for (let i = 0; i < 5; i += 1) {
      await waitFor(() => releases.length > 0);
      expect(limit.active).toBeLessThanOrEqual(2);
      releases.shift()?.();
      await tick();
    }

    await expect(Promise.all(jobs)).resolves.toEqual([0, 1, 2, 3, 4]);
    expect(order).toEqual([0, 1, 2, 3, 4]);
    expect(limit.active).toBe(0);
    expect(limit.queued).toBe(0);
  });

  it("rejects with BusyError once the bounded queue is full", async () => {
    const limit = new WorkLimit(1, 1);
    const gate = deferred<number>();
    const running = limit.run(signal(), () => gate.promise);
    const queued = limit.run(signal(), async () => 2);

    expect(limit.queued).toBe(1);
    const rejection = await limit.run(signal(), async () => 3).catch((error: unknown) => error);
    expect(rejection).toBeInstanceOf(BusyError);
    expect(isBusyError(rejection)).toBe(true);

    gate.resolve(1);
    await expect(running).resolves.toBe(1);
    await expect(queued).resolves.toBe(2);
  });

  it("rejects a full queue by default after 32 waiters", async () => {
    const limit = new WorkLimit(1);
    const gate = deferred<void>();
    const running = limit.run(signal(), () => gate.promise);
    const waiters = Array.from({ length: 32 }, () => limit.run(signal(), async () => "ok"));

    expect(limit.queued).toBe(32);
    await expect(limit.run(signal(), async () => "overflow")).rejects.toBeInstanceOf(BusyError);

    gate.resolve();
    await running;
    await expect(Promise.all(waiters)).resolves.toHaveLength(32);
    await tick();
    expect(limit.active).toBe(0);
    expect(limit.queued).toBe(0);
  });

  it("removes aborted waiters without consuming a slot", async () => {
    const limit = new WorkLimit(1, 2);
    const gate = deferred<void>();
    const first = limit.run(signal(), () => gate.promise);
    const controller = new AbortController();
    const queued = limit.run(controller.signal, async () => "never");
    const third = limit.run(signal(), async () => "third");

    expect(limit.queued).toBe(2);
    controller.abort();
    await expect(queued).rejects.toMatchObject({ name: "AbortError" });
    expect(limit.queued).toBe(1);
    expect(limit.active).toBe(1);

    gate.resolve();
    await expect(first).resolves.toBeUndefined();
    await expect(third).resolves.toBe("third");
    expect(limit.active).toBe(0);
  });

  it("rejects already aborted callers without running work", async () => {
    const limit = new WorkLimit(1);
    const controller = new AbortController();
    controller.abort();
    let ran = false;
    await expect(
      limit.run(controller.signal, async () => {
        ran = true;
        return "never";
      })
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(ran).toBe(false);
    expect(limit.active).toBe(0);
  });

  it("propagates work failures and still frees the slot", async () => {
    const limit = new WorkLimit(1);
    const failure = new Error("boom");
    await expect(
      limit.run(signal(), async () => {
        throw failure;
      })
    ).rejects.toBe(failure);
    expect(limit.active).toBe(0);
    await expect(limit.run(signal(), async () => "next")).resolves.toBe("next");
  });
});
