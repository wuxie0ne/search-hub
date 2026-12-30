## Purpose
Give operators evidence to investigate slow searches and evaluate earlier fallback.

## ADDED Requirements
### Requirement: Traceable search execution
Each routed search SHALL have a server-assigned request ID shared with its log and search trace. The console SHALL support retained ID lookup and paged results.
#### Scenario: Repeated client IDs
- **WHEN** two searches use the same client ID
- **THEN** each can be located independently even with query text disabled

### Requirement: Bounded early fallback
Auto SHALL optionally start at most one eligible spare at the soft deadline when there are no results and a free batch slot.
#### Scenario: Slow first batch
- **WHEN** a spare meets the result requirement before a slow peer
- **THEN** cancel the peer and retain one timed attempt per route without penalizing cancelled work
