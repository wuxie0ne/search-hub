# Provider development

Each provider has one adapter class and one catalog identity. Adding a provider does not require changes to the router, Key Pool, MCP tools, or admin page.

## Required steps

1. Add or update its single entry in `packages/providers/src/catalog.ts`.
2. Implement `ProviderAdapter` in `packages/providers/src/adapters/`.
3. Declare only capabilities and filters that the protocol actually implements.
4. Use `requestJson`; do not call `fetch` directly or add vendor HTTP details to the router.
5. Keep credential acquisition outside the adapter.
6. Add response fixtures and tests for request mapping, authentication location, pagination/filter handling, empty results, malformed JSON, 401, 403, 402, 429, timeout, and large/invalid URLs.
7. Register the adapter in `createProviderRegistry` as an explicit construction, not a monolithic switch.
8. Leave status at `simulated` after mocks pass. Promote to `live_verified` only after recording a real upstream test using a real credential or the documented keyless mode.

## Credential boundaries

Provider identities that use different sites or product plans remain distinct. In particular, Moonshot and Moonshot CN, Zhipu Standard and Coding Plan, and Z.ai Standard and Coding Plan cannot share credentials. A credential failure must not trigger anonymous retry after an authenticated attempt.

Custom endpoints are complete endpoint URLs. SearchHub does not append an implicit path. They must use HTTP or HTTPS on a default port, contain no userinfo/query/fragment, resolve exclusively to public addresses, and are requested through the DNS-pinned provider transport.

## Verification record

Keep sensitive live-verification evidence outside the Git repository. Record:

```text
Provider:
Date (UTC):
Credential alias: (use `N/A - keyless` for credential-free verification)
Endpoint mode: default | custom
Test query:
HTTP/result status:
Result count:
Latency:
Operator:
Promote status: yes | no
```

Store the record in the operator's protected runbook system. Never include the key or an unredacted response containing account data.
