## ADDED Requirements

### Requirement: Efficient retrieval
The service SHALL bound upstream work, preserve token isolation and budget merged output after selection.

#### Scenario: Merged retrieval
- **WHEN** multiple successful queries contribute unique hits and room exists
- **THEN** each contributes before subsequent ranks and the final order can be read by search ID

### Requirement: Targeted documentation
Public reads SHALL support document discovery and selective reading under existing public HTTP restrictions.

#### Scenario: Section
- **WHEN** an agent selects a heading
- **THEN** its scope ends at the next heading of equal or higher level
