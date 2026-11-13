# Contributing

Use `mise install` and `pnpm install --frozen-lockfile`. Work on a scoped branch and open a pull request; `main` should remain deployable.

Before submitting:

```bash
pnpm -r typecheck
TEST_REDIS_URL=redis://127.0.0.1:6379 pnpm test:unit
pnpm --filter @searchhub/web build
docker compose config --quiet
```

Do not commit `.env`, provider keys, Agent tokens, database dumps, fetched page bodies, or generated coverage. Keep capabilities and adapter status evidence-based. Add migrations as new numbered SQL files; never edit a migration that may already have run.

Provider adapter changes must include request, parsing, empty-result, error, and filter tests. Security-sensitive changes need explicit tests for the boundary being changed.
