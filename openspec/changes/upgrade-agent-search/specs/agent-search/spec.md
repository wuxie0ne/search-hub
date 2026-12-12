## ADDED Requirements

### Requirement: Reliable retrieval
The gateway SHALL preserve administrative disables and long-window counters, isolate executions, and bound requested batch snippets.

#### Scenario: Late completion
- **WHEN** an operator disables a credential during a search
- **THEN** its completion leaves the credential disabled

### Requirement: Selective reading
The gateway SHALL scope result snapshots to their caller, support targeted text and PDF reading and retain public network restrictions.

#### Scenario: Result selection
- **WHEN** another token requests a stored search
- **THEN** the service returns no stored content

### Requirement: Evidence for routing
The gateway SHALL expose comparable provider metrics and evaluate relevance on repeatable cases.

#### Scenario: Offline evaluation
- **WHEN** an operator scores fixture results
- **THEN** the report includes ranked relevance measurements
