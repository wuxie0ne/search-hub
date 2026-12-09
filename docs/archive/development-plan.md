# SearchHub Development Plan

This plan turns the product specification into independently testable deliveries. Each phase has a hard quality gate: the next phase may add code before an earlier phase is complete, but a phase is not marked complete until its gate passes.

## Engineering workflow

- `mise` pins the Node.js and pnpm toolchain. Run `mise install`, then `pnpm install --frozen-lockfile`.
- Work is organized in small GitHub branches and pull requests. Each pull request covers one architectural boundary and includes tests, documentation, and its migration or deployment impact.
- SQLite is embedded in the application and tests use temporary databases. RPM, leases, circuits, rate limits, and caches use an in-process runtime coordinator; the supported topology is one application instance.
- Adapter status is evidence based: `implemented` means code and mock tests pass, `simulated` means fixtures validate the contract, and `live_verified` requires a recorded real upstream verification using a real credential or the provider's documented keyless access mode. A health check alone never promotes an adapter to live verified.
- No secret, full API key, generated Agent token, or production response body is committed. Tests and examples use obvious fake values.

## Delivery phases

| Phase | Deliverable                                                                     | Quality gate                                                                        | Initial status                                                     |
| ----- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 0     | Monorepo, toolchain, configuration, Compose, database baseline, health checks   | Clean typecheck, tests, build, and Compose health checks pass                       | Complete                                                           |
| 1     | Provider contract, registry, 26-entry catalog, normalizer, errors, all adapters | Mock fixtures pass for all 26 catalog entries                                       | Complete; fixture gate passed                                      |
| 2     | Encrypted credentials and process-local Key Pool                                | Shared-instance RPM/concurrency, TTL lease, quota, and state tests pass             | Complete for single-process deployment                             |
| 3     | Auto/Fallback/Parallel/Single router, circuit breaker, cache, RRF               | Failure, empty, filter, timeout, and dedup tests pass                               | Complete                                                           |
| 4     | Admin API and Vue operations console                                            | Provider, credential, token, search, monitoring, and audit workflows use API calls  | Complete                                                           |
| 5     | MCP tools, prompts, resources, and Agent instructions                           | Official SDK tests pass for HTTP and stdio                                          | Complete at SDK level; external clients need operator verification |
| 6     | All 26 target providers                                                         | Every catalog entry has an adapter and fixture test                                 | 5 providers live verified; 21 simulated                            |
| 7     | Production operations                                                           | Backups, retention, metrics, security audit, multi-architecture image, and runbooks | In progress                                                        |

## Architecture sequence

1. Stabilize `@searchhub/provider-contract`: metadata, capabilities, request/response shapes, errors, and adapter interfaces.
2. Implement pure normalization/ranking and deterministic adapter tests before adding network orchestration.
3. Put credential acquisition behind `CredentialStore` and `KeyPoolCoordinator`; adapters receive only an opaque secret in `ProviderContext`.
4. Route through `SearchApplication`. REST and MCP call the same application service and record the same request/attempt model.
5. Expose admin operations only through authenticated admin APIs. The frontend has no database or provider access.
6. Add Agent interfaces only after search semantics and authorization are stable.

## Parallel work boundaries

- Provider work owns `packages/providers` and its fixtures.
- Key Pool work owns `packages/keypool`, `packages/runtime`, and credential cryptography.
- Search semantics own `packages/normalizer`, `packages/ranking`, `packages/router`, `packages/quota`, and `packages/metrics`.
- Operations UI owns `apps/web` and consumes documented admin REST contracts.
- Backend integration owns `apps/server`, `packages/database`, `packages/auth`, and `packages/mcp` after shared contracts exist.

Shared contracts are changed through their owning package and require a typecheck of every dependent package. This avoids a provider-specific shape leaking into routing or MCP.

## GitHub management

- `main` is protected by CI and remains deployable.
- Work branches use `feat/<scope>`, `fix/<scope>`, or `docs/<scope>`.
- Pull requests state the behavior change, security impact, test commands, and known limitations.
- Migrations are forward-only and reviewed with their rollback/restore procedure.
- Provider verification records identify the provider, date, credential alias or keyless mode, endpoint, test query, and status.

## Current completion checks

The unchecked items in the specification remain the authoritative backlog. A checkbox is changed only after its listed behavior is verifiable in the repository. In particular, real provider connectivity and Agent client connectivity cannot be inferred from mock tests and require credentials supplied by the operator.
