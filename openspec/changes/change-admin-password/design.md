## Context
Admin sessions and password hashes live in SQLite.

## Goals / Non-Goals
Support authenticated rotation. Account recovery remains outside this change.

## Decisions
Use PUT /api/admin/v1/password with currentPassword and newPassword. Keep confirmation local. Rate-limit by account and reuse Argon2id. Check the stored hash again inside the write transaction to prevent competing changes or stale logins.

## Risks / Trade-offs
Revocation interrupts other devices. Warn before submission and keep routing settings in a separate form.
