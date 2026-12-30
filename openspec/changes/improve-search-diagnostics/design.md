## Decisions
Retain HTTP correlation headers separately from generated search IDs. Preserve JSON-RPC IDs. Add optional timing, phase and call counts inside attempts JSON. Infer older counts conservatively. Count adapter entry, not provider billing or transport retries. Keep cancellations outside channel health. Use server-side filters and stable ordering.

## Risks
Extra calls can consume quota. Default early fallback off, reuse one vacancy, debit the shared follow-up budget, and test late completions. Use deterministic offline workloads before paid trials.

## Verification

- The virtual-time slow case returned in 1.9 s with early fallback and 10.5 s by default, each with three adapter calls. A primary hit at 1.5 s cost three calls with the switch enabled and two without.
- A local in-memory run aggregated 100,000 synthetic rows in about 217 ms. With latencies cycling from 0 to 9,999 ms, P95 was 9,499 ms. A concurrent insert stayed outside the report. This single run does not estimate production search latency.
- The console smoke test used disposable SQLite data, verified settings persistence, pagination, exact ID search, keyboard access, the execution timeline, cache diagnostics and HTTP MCP disabled.
- Extended probes validate input and scoring offline. Live provider quality, billing and latency require a separate paired run and manual review.
