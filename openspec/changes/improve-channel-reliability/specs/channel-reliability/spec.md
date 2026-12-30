## ADDED Requirements

### Requirement: Anonymous egress
The gateway SHALL periodically collect bounded, validated public proxy addresses from built-in HTTPS lists or an explicitly configured private feed and rank them by actual anonymous search results, failures and latency per provider. It SHALL preserve TLS verification, public address checks, cancellation and rate-limit backoff.

#### Scenario: An endpoint fails
- **WHEN** a selected proxy fails during a search
- **THEN** the pool cools it down and uses eligible endpoints for future searches without replaying the failed request

#### Scenario: Credentials or page reads
- **WHEN** an adapter receives an API key or an agent reads a URL
- **THEN** the proxy pool is bypassed

### Requirement: Historical provider statistics
The admin console SHALL show provider outcomes and latency for a selected historical window from retained search logs without exposing queries or credentials.

#### Scenario: Partial search
- **WHEN** a non-cached search logs a success, a timeout and a skipped attempt on different providers
- **THEN** only the success and timeout contribute to their respective providers' outcome rates

#### Scenario: No evidence
- **WHEN** a provider has no completed attempts
- **THEN** its rates are unavailable

### Requirement: HTTP session recovery
The MCP endpoint SHALL distinguish absent and expired sessions while preserving token ownership.

#### Scenario: A terminated session is reused
- **WHEN** an authenticated client supplies an unknown session ID
- **THEN** the server returns HTTP 404 and the client can initialize a new session without an ID

### Requirement: Private proxy configuration
The console SHALL let administrators save or remove an encrypted subscription when the operator has not pinned an environment feed. Diagnostics SHALL omit the feed URL.

#### Scenario: Administrator removes a feed
- **WHEN** the administrator removes the stored subscription
- **THEN** collection stops and subsequent searches use direct routing

### Requirement: Public collection and quality retention
Without an explicit override the service SHALL collect public proxy candidates on a configurable schedule defaulting to 12 hours without an operator subscription. Public candidates SHALL be deduplicated and capped. A private subscription SHALL never be supplemented with public nodes.

#### Scenario: Previous quality survives a changed list
- **WHEN** a recently successful high-scoring endpoint disappears from the public lists
- **THEN** it is retained ahead of untested candidates for a bounded period with its per-provider health

#### Scenario: Service restarts
- **WHEN** the process restarts before the next scheduled refresh
- **THEN** it restores the public candidates, observed health and due time from SQLite

#### Scenario: Sources fail
- **WHEN** one source fails
- **THEN** the other source can supply candidates and the console shows which failed

#### Scenario: Administrator disables public routing
- **WHEN** an administrator disables public routing
- **THEN** collection stops and direct routing persists across restart

### Requirement: Admission checks
The service SHALL verify every new or retained public proxy using a bounded HTTPS connectivity check through the actual tunnel before admitting it. Probes SHALL contain no search data, remain separate from provider statistics and never fall back to direct requests.

#### Scenario: An endpoint fails verification
- **WHEN** the connection, TLS check, response code or fixed response body is invalid
- **THEN** the endpoint is excluded even if previously successful

#### Scenario: Concurrent gateways
- **WHEN** HTTP and stdio processes sharing one database start a scheduled public collection together
- **THEN** only one process contacts the sources and tests candidates, and the other reuses the completed batch

#### Scenario: Multiple observers of a public batch
- **WHEN** two local processes observe search outcomes on the same provider and endpoint
- **THEN** the next collector uses combined persisted outcomes to evaluate retention without persisting in-flight counts

### Requirement: Public collection settings
Administrators SHALL be able to configure the public collection interval in the console without supplying a subscription. Changing the interval SHALL preserve the active batch, observations and verified nodes. Saved intervals SHALL survive restarts and disable/enable cycles. The next collection SHALL be timed from the last start.

#### Scenario: A schedule changes
- **WHEN** an administrator saves a shorter interval that is already due
- **THEN** one public collection starts, or an active collection finishes and uses the new interval

#### Scenario: A longer interval is selected
- **WHEN** a valid 24-hour interval replaces the default
- **THEN** the old 12-hour timer no longer runs and verified endpoints stay eligible for the configured period subject to the existing retention and cooldown rules

#### Scenario: Multiple feeds contribute the same address
- **WHEN** the same verified endpoint occurs in several public lists
- **THEN** it is checked once and attributed to one source in the console

#### Scenario: A second gateway has an older timer
- **WHEN** an administrator changes an existing public schedule shared by HTTP and stdio
- **THEN** the other public collector reads the new interval and reschedules its timer without a second network batch
