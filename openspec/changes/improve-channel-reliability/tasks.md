## 1. Reliability
- [x] 1.1 Correct MCP session recovery and test HTTP behavior.
- [x] 1.2 Add retained channel statistics and admin API with regression tests.
- [x] 1.3 Implement bounded scheduled collection, outcome-based ranking and diagnostics.
- [x] 1.4 Integrate secure proxy transport into anonymous searches and test isolation.

## 2. Console and validation
- [x] 2.0 Support encrypted subscriptions and environment precedence.
- [x] 2.1 Add historical statistics and proxy management to the providers console.
- [x] 2.2 Document operation, quality observations, and limitations.
- [x] 2.3 Run strict validation, typechecks, tests and web build.

## 3. Automatic public collection
- [x] 3.1 Add built-in public lists and 12-hour scheduling with source diagnostics.
- [x] 3.2 Retain high-quality public nodes and restore state from SQLite.
- [x] 3.3 Integrate defaults and controls into the API and console, preserving custom feed isolation.
- [x] 3.4 Verify real collection, regression tests, builds and operator guidance.
- [x] 3.5 Gate public admission and retention on a successful HTTPS connectivity check.
- [x] 3.6 Coalesce concurrent public refreshes against the same database and stop checks on stdio disconnect.
- [x] 3.7 Preserve observations from multiple processes when retaining and ranking a shared public batch.

## 4. Source expansion and Web scheduling
- [x] 4.1 Verify supplemental lists with the production parser and HTTPS admission check.
- [x] 4.2 Add working sources and compatible per-source diagnostics without increasing probe limits.
- [x] 4.3 Persist, validate and reschedule the public interval through the admin API.
- [x] 4.4 Add an interval editor, next-run preview and source outcomes to the providers console.
- [x] 4.5 Document and verify compatibility, scheduling, browser behavior and builds.
