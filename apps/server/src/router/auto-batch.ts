import type { ProviderRoute, RouteRunOptions } from "./router.js";

interface Batch {
  routes: readonly ProviderRoute[];
  limit: number;
  softMs: number;
  signal: AbortSignal;
  canExpand: () => boolean;
  satisfied: () => boolean;
  run: (route: ProviderRoute, options: RouteRunOptions) => Promise<unknown>;
}

/** A spare replaces a finished route. It never raises the initial concurrency cap. */
export async function runAutoBatch({
  routes,
  limit,
  softMs,
  signal,
  canExpand,
  satisfied,
  run
}: Batch) {
  const controller = new AbortController();
  const pending = new Set<Promise<void>>();
  function launch(route: ProviderRoute, phase: "primary" | "earlyFallback") {
    const task = run(route, { hedgeSignal: controller.signal, phase }).then(() => {
      pending.delete(task);
    });
    pending.add(task);
  }
  const batch = routes.slice(0, limit);
  for (const route of batch) launch(route, "primary");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const elapsed = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), softMs);
    });
    const timedOut = await Promise.race([Promise.all(pending).then(() => false), elapsed]);
    if (!timedOut || !pending.size) return false;
    if (satisfied()) {
      controller.abort();
      return false;
    }
    const spare = routes[limit];
    if (!spare || signal.aborted || pending.size >= batch.length || !canExpand()) {
      await Promise.all(pending);
      return false;
    }
    launch(spare, "earlyFallback");
    while (pending.size) {
      await Promise.race(pending);
      if (satisfied()) {
        controller.abort();
        break;
      }
    }
    return true;
  } finally {
    clearTimeout(timer);
  }
}
