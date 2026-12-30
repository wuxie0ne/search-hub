## ADDED Requirements

### Requirement: Read public X posts

SearchHub SHALL return verified matching post text and ordered photo links when a mirror succeeds, and support bounded opt-in image retrieval.

#### Scenario: First mirror unavailable

- **WHEN** the first mirror fails and the second returns a matching post
- **THEN** the response includes the post and identifies the mirror

#### Scenario: Partial download

- **WHEN** one requested image cannot be downloaded
- **THEN** text, links and other successful images remain available
