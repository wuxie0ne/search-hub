## Why

Administrators currently need database access to rotate a password after setup.

## What Changes

Add a password form in Settings and require the current password before updating credentials and revoking sessions.

## Capabilities

### New Capabilities

- `admin-password` enables signed-in administrators to change their own password.

## Impact

Vue Settings and Hono admin authentication share the existing SQLite schema and password policy.
