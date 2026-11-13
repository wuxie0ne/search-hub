## Behavior

Describe the concrete trigger and before/after behavior.

## Boundaries and security

- Architectural modules changed:
- Secret/logging impact:
- Network or SSRF impact:
- Migration/deployment impact:

## Verification

- [ ] `pnpm -r typecheck`
- [ ] `TEST_REDIS_URL=redis://127.0.0.1:6379 pnpm test:unit`
- [ ] `pnpm --filter @searchhub/web build`
- [ ] Real provider evidence is linked separately when promoting `live_verified`

## Known limitations

List remaining work without marking simulated adapters or unverified Agent clients as live.
