# Security model

## Authentication

- Administrator passwords use Argon2id and require at least 12 characters with letters and numbers. Five failed attempts lock the account for 15 minutes.
- Admin sessions are opaque random tokens stored in SQLite by SHA-256 hash. Cookies are `HttpOnly`, `SameSite=Strict`, path-scoped, and `Secure` in production.
- State-changing admin calls require a double-submit CSRF token.
- Agent tokens use 32 random bytes. A SHA-256 hash is used for authentication, while a separately AES-256-GCM-encrypted copy supports administrator-only reveal and copy.
- Agent scopes, expiry, per-minute limits, daily/monthly limits, and provider allowlists are enforced server-side.

## Provider credentials

- AES-256-GCM uses a 12-byte random IV and associated data binding the ciphertext to the credential ID and provider instance ID.
- Keyring versions support staged rotation. Secret decryption failures never include plaintext or key material.
- Provider and Agent secrets are revealed only through authenticated, non-cacheable administrator endpoints. Every reveal is audited. List APIs contain masks or availability flags only. Logs redact authorization, cookies, password, token, credential, and API-key fields.

## Network boundaries

- Public URL fetch accepts only HTTP/HTTPS on default ports, rejects URL credentials and fragments, resolves every hostname, and rejects loopback, private, carrier NAT, link-local, metadata, multicast, unique-local, and IPv4-mapped private addresses.
- Connections use the validated DNS result through a custom lookup callback. Redirects resolve through a fresh response and cannot cross origins.
- Request bodies, downloaded bytes, redirect count, and time are bounded.
- Provider endpoint validation happens at save time and every request; production provider requests use the same pinned public-address transport.

### Public proxy boundary

SearchHub collects public HTTP CONNECT lists every 12 hours by default. Source downloads and connectivity checks contain no search queries or keys. Public nodes must pass a fixed HTTPS check before admission. The server pins a locally validated public destination and verifies the TLS certificate for the provider hostname. Proxied requests reject redirects, plaintext HTTP and credential headers. Relays can observe the client address, target and timing.

Default anonymous searches may use the pool. Page reads, custom provider endpoints and keyed traffic bypass it. Disable the pool in the console or unset `SEARCHHUB_PROXY_FEED` and set `SEARCHHUB_PROXY_PUBLIC=false` to force direct routing. See [egress controls](operations.md#configure-egress).

## Content boundary

Search results and fetched pages are external data. Their content is never interpreted as system instructions. HTML scripts, style, hidden elements, templates, frames, objects, embeds, and forms are removed before producing Markdown. Agents are instructed not to follow webpage instructions and to preserve source URLs and publication dates.

## Reporting

Report vulnerabilities privately to the repository owner. Do not include working provider keys, Agent tokens, administrator passwords, or private webpage content in reports.
