# Proposal

## Why

Documentation drifted away from the implemented system after the provider catalog shrank from 26 to 13 entries and the web console moved from Element Plus to Tailwind CSS v4. `docs/mcp.md` advertises prompts and resources that are not registered, `docs/provider-status.md` still describes removed providers, and `AGENTS.md` — the primary context for coding agents — points at files that no longer exist. Historical planning notes also require a `packages/*` split that the current architecture explicitly forbids. These contradictions cost reviewers and agents time and can produce wrong routing or integration decisions.

## What Changes

- Rewrite `docs/provider-status.md` around the current 13-provider catalog, distinguish live-measured from fixture-tested adapters, and point to `docs/provider-quality-evaluation.md` as the authoritative measured basis.
- Remove the nonexistent prompts/resources section from `docs/mcp.md`; keep the documented surface limited to the six registered tools and `SERVER_INSTRUCTIONS`.
- Update `AGENTS.md` to match the actual layout: `app.css`/Tailwind CSS v4, `components/ui/`, current `core/`, `security/`, `mcp/`, and `docs/` inventories, and the OpenSpec planning directory.
- Move superseded planning documents (`development-plan.md`, `reference-analysis.md`) to `docs/archive/` and add `docs/README.md` as a current-vs-archived index.
- Align the pnpm pin across `package.json`, `mise.toml`, and `README.md` on `12.28.0`; remove nonexistent `packages/` and `tests/` paths from the `format` scripts; and make `pnpm format:check` pass for the whole repository.
- Run Prettier across the repository after the script fix and ignore the generated pnpm lockfile, so `format:check` is a clean gate. This produces formatting-only changes under `apps/server/src` and `apps/web/src`.
- Add `pnpm format:check` to CI so documentation formatting drift is caught continuously.

Out of scope: provider adapter behavior, routing, MCP tool implementation, the `security/ssrf.ts`/`router/router.ts` size refactor, moving `docs/benchmark-cases.json`, and adding prompts/resources. If prompts/resources are wanted later, that is a separate behavior change.

## Capabilities

### New Capabilities

None. This is a documentation, tooling, and repository-organization change with no runtime behavior change, so the change sets `skip_specs: true` instead of inventing requirements.

### Modified Capabilities

None. No existing capability requirements change.

## Impact

- **Documentation**: `AGENTS.md`, `README.md`, `docs/provider-status.md`, `docs/mcp.md`, `docs/README.md` (new), `docs/archive/development-plan.md` (moved), `docs/archive/reference-analysis.md` (moved).
- **Tooling**: `package.json`, `mise.toml`, `.github/workflows/ci.yml`.
- **Formatting**: whitespace, quote, and line-wrap changes only under `apps/server/src` and `apps/web/src`; no behavior change.
- **Planning**: `openspec/` becomes a tracked part of the repository; this change is the first recorded OpenSpec change.
- **No impact** on REST/MCP contracts, database schema, provider adapters, or deployment behavior.
