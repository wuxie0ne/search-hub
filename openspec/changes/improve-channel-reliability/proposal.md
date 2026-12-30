## Why

Operators need to distinguish historic provider outcomes from configuration and circuit state. Anonymous search needs optional reliable egress. MCP clients need a signal to reinitialize expired sessions.

## What Changes

- Collect public proxy candidates from four verified lists at an administrator-configured interval (default 12 hours), retain proven nodes across refreshes and restarts and select them by measured anonymous provider outcomes.
- Show historical provider statistics and per-source admission diagnostics and the public collection schedule in the operations console.
- Distinguish unknown and absent MCP session IDs.

## Capabilities

### New Capabilities

- `channel-reliability` covers historical channel statistics, anonymous egress and session recovery.

### Modified Capabilities

None.

## Impact

Server provider transports, HTTP and stdio lifecycle, admin API, Vue providers view, configuration, documentation and tests. Public collection starts without a subscription. Existing explicit private feeds remain isolated. Administrators can disable collection.
