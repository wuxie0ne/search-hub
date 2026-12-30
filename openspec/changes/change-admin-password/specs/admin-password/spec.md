## Purpose

Allow administrators to rotate their own credentials from the console after initial setup.

## ADDED Requirements

### Requirement: Administrator password change
Settings SHALL require the current password and matching new password entries. The server SHALL authenticate the session, verify the current password and enforce the existing policy on a different new password.

#### Scenario: Successful change
- **WHEN** an administrator submits valid credentials
- **THEN** the server updates the hash and revokes all sessions for that administrator atomically, and the console returns to login

#### Scenario: Invalid input
- **WHEN** the current password is incorrect or the new password is weak or unchanged
- **THEN** the request fails without changing credentials or sessions
