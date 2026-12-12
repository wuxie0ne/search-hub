## ADDED Requirements

### Requirement: Bounded follow-ups
Optional evidence calls SHALL share a budget once the numerical target has been met.

#### Scenario: Both policies enabled
- **WHEN** the initial search succeeds but evidence is weak
- **THEN** the router makes at most two additional calls in 1800 ms

### Requirement: Relevant excerpts
Focused reads SHALL prioritize matching text even in a long paragraph.

#### Scenario: Match near the end
- **WHEN** the matching words occur beyond the response budget
- **THEN** the excerpt includes those words and its offset identifies the returned text
