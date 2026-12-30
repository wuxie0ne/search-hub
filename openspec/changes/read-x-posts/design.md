## Context

X HTML can lack both text and photo metadata.

## Goals / Non-Goals

Read individual public posts. Exclude authenticated sessions, video and OCR.

## Decisions

Try structured mirrors before generic HTML. Validate post identity and reconstruct CDN URLs. Keep image bytes outside page caching and text serialization in MCP.

## Risks / Trade-offs

Mirrors see public paths and may drift. Limit downloads and preserve text on partial failure. Reconsider mirrors if public HTML reliably includes full posts and photos.
