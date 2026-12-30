## Why

Public X status pages may serve an empty shell. Agents need both post text and readable photos.

## What Changes

Resolve status URLs through public mirrors and support optional photo delivery through existing fetch interfaces.

## Capabilities

### New Capabilities

- `x-posts` retrieves public posts and attached photos.

## Impact

SearchService, REST and MCP fetch results gain optional fields. The status path is shared with external mirrors.
