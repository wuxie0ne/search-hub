## Behavior

Describe the concrete trigger and before/after behavior.

## Boundaries and security

- Architectural modules changed:
- Secret/logging impact:
- Network or SSRF impact:
- Migration/deployment impact:

## Verification

- [ ] `pnpm -r typecheck`
- [ ] `pnpm test:unit`
- [ ] `pnpm --filter @searchhub/web build`
- [ ] Real provider evidence is linked separately when promoting `live_verified`

## Known limitations

List remaining work without marking simulated adapters or unverified Agent clients as live.
