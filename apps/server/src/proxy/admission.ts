import { requestPublicHttp } from "../security/public-http.js";
import { collectPublic, type collectFeed, type ProxyEndpoint, type SourceResult } from "./feed.js";
import { keepMs, mergePublicNodes, type NodeEntry } from "./health.js";

export async function checkPublicProxy(proxy: ProxyEndpoint, signal: AbortSignal) {
  const result = await requestPublicHttp({
    url: "https://detectportal.firefox.com/success.txt",
    method: "GET",
    proxy,
    signal,
    timeoutMs: 4000,
    maxBytes: 64,
    redirectLimit: 0,
    headers: { Accept: "text/plain", "Accept-Encoding": "identity" },
    strictContentEncoding: true
  });
  return result.status === 200 && result.body.toString("utf8").trim() === "success";
}

// A probe must use the real CONNECT path and must not count as a provider request.
export async function admitCandidates(
  candidates: Map<string, NodeEntry>,
  signal: AbortSignal,
  check: typeof checkPublicProxy,
  onChecked: (id: string, ok: boolean) => void
) {
  const pending = candidates.entries();
  const accepted = new Map<string, NodeEntry>();
  async function worker() {
    for (const [id, node] of pending) {
      signal.throwIfAborted();
      const start = performance.now();
      let ok = false;
      try {
        ok = await check(node.endpoint, signal);
      } catch {
        /* An unreachable candidate is expected. */
      }
      signal.throwIfAborted();
      if (ok)
        accepted.set(id, {
          ...node,
          checkedAt: Date.now(),
          checkMs: Math.round(performance.now() - start)
        });
      onChecked(id, ok);
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, candidates.size) }, worker));
  return accepted;
}

// Hold one batch's counters together. An aborted batch cannot mutate its successor.
export class PublicBatch {
  total: number;
  constructor(
    public sources: SourceResult[] = [],
    public checked = 0,
    public passed = 0
  ) {
    this.total = checked;
  }

  async verify(
    previous: Map<string, NodeEntry>,
    signal: AbortSignal,
    collect: typeof collectFeed,
    check: typeof checkPublicProxy
  ) {
    const { candidates, sources, recordCheck } = await collectPublic(signal, collect);
    signal.throwIfAborted();
    this.sources = sources;
    const now = Date.now();
    // A source outage must not extend listing age or skip rechecking the previous batch.
    const pending = candidates.size
      ? mergePublicNodes(previous, candidates, now)
      : new Map([...previous].filter(([, node]) => now - node.lastListedAt < keepMs));
    this.total = pending.size;
    const nodes = await admitCandidates(pending, signal, check, (id, ok) => {
      recordCheck(id, ok);
      this.checked++;
      if (ok) this.passed++;
      else previous.delete(id);
    });
    return { nodes, success: Boolean(candidates.size && nodes.size) };
  }
}
