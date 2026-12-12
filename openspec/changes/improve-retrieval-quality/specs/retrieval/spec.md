## ADDED Requirements

### Requirement: Assess evidence
The gateway SHALL identify unusable pages and report quality indicators without recording raw queries in its new metrics.

#### Scenario: Login wall
- **WHEN** an HTML page requires login to see its content
- **THEN** the read returns actionable diagnostics

### Requirement: Focused retrieval
The gateway SHALL support relevant excerpts and limit automatic follow-up searches to two within the original access and time constraints.

#### Scenario: Agent requests passages
- **WHEN** a fetch includes a query
- **THEN** the response prioritizes matching passages within the character budget

### Requirement: Reusable documentation
The gateway SHALL favor requested versions and respect content freshness during reuse.

#### Scenario: Version discovery
- **WHEN** a documentation index has comparable pages for multiple versions
- **THEN** the matching version ranks before unrelated versions
