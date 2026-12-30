## Why
Retained searches show slow first batches delaying a fast fallback. Reused client IDs and incomplete cancellation records obscure the cause and cost.

## What Changes
Correlate searches across transports, trace and retained logs. Count adapter calls separately from completed outcomes. Add a bounded opt-in early fallback and compare it offline. Improve log lookup and benchmark reporting before changing defaults.

## Capabilities
### New Capabilities
- `search-diagnostics` covers traceable search execution and early fallback.

## Impact
Server routing, console settings and logs, evaluation scripts and operator guidance. Existing logs remain readable.
