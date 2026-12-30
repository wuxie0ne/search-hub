import { relaxBooleanQuery } from "../core/normalizer.js";
import {
  planRefinements,
  shouldRefine,
  MAX_REFINEMENT_QUERIES,
  REFINEMENT_DEADLINE_MS
} from "../core/refine.js";
import type { SearchRequest, SearchResult, AttemptRecord } from "../core/types.js";
import type { ProviderRoute, RouteRunOptions } from "./router.js";

interface RefinementContext {
  input: SearchRequest;
  signal: AbortSignal;
  enabled: boolean;
  spent?: number;
  qualityRoute?: ProviderRoute;
  relax: boolean;
  routes: readonly ProviderRoute[];
  attempts: readonly AttemptRecord[];
  hits: () => readonly SearchResult[];
  run: (route: ProviderRoute, options: RouteRunOptions) => Promise<SearchResult[]>;
}

/** Share one deadline and request cap between the existing operator fallback and automatic follow-ups. */
export async function refineSearch({
  input,
  signal,
  enabled,
  spent = 0,
  qualityRoute,
  relax,
  routes,
  attempts,
  hits,
  run
}: RefinementContext) {
  if (signal.aborted || !routes.length) return;
  const deadline = performance.now() + REFINEMENT_DEADLINE_MS;
  let count = spent;
  async function attempt(query: string, route: ProviderRoute, refinement: boolean) {
    const remaining = deadline - performance.now();
    if (signal.aborted || remaining <= 0 || query.length > 2000 || count >= MAX_REFINEMENT_QUERIES)
      return false;
    count++;
    const controller = new AbortController();
    const stop = () => controller.abort();
    const timer = setTimeout(stop, remaining);
    signal.addEventListener("abort", stop, { once: true });
    try {
      const cancelled = new Promise<boolean>((resolve) =>
        controller.signal.addEventListener("abort", () => resolve(false), { once: true })
      );
      return await Promise.race([
        cancelled,
        run(route, {
          overrideInput: { ...input, query },
          hedgeSignal: controller.signal,
          phase: refinement ? "refinement" : query === input.query ? "quality" : "relaxed",
          refinement,
          skipCircuit: refinement
        }).then(() => true)
      ]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  }
  // A quality probe using the original query consumes the same budget as rewrites.
  if (qualityRoute && !(await attempt(input.query, qualityRoute, false))) return;
  const relaxed = relax && !hits().length ? relaxBooleanQuery(input.query) : undefined;
  if (
    relaxed &&
    relaxed !== input.query &&
    routes[0] &&
    !attempts.some(
      (a) => a.provider === routes[0]?.metadata.id && a.status !== "empty" && a.status !== "success"
    ) &&
    !(await attempt(relaxed, routes[0], false))
  )
    return;
  if (!enabled || input.strategy !== "auto" || signal.aborted) return;
  const plan = planRefinements(input, hits());
  for (const query of plan.queries) {
    if (query === relaxed) continue;
    // Prefer unused providers. A healthy single-provider installation can retry a different query.
    const route =
      routes.find((r) => !attempts.some((a) => a.provider === r.metadata.id)) ??
      (routes.length === 1 && attempts.every((a) => a.status === "success" || a.status === "empty")
        ? routes[0]
        : undefined);
    if (!route || !(await attempt(query, route, true)) || !shouldRefine(input, hits())) break;
  }
}
