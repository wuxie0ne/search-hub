## Why

Small self-hosted deployments need useful evidence per request, predictable concurrency and fewer repeated reads.

## What Changes

- Merge batch hits fairly and reuse their snapshots. Count explicit diagnostic calls.
- Limit work and coalesce concurrent searches, improve selection and diagnostics.
- Discover documentation and extract sections, tables and code through existing reading tools.
- Offer smaller MCP tool sets for clients.

## Capabilities

### New Capabilities
- `retrieval`: targeted agent retrieval with bounded resource use.

## Impact

Server, web, client templates and tests. No database migrations, billing or pricing features.
