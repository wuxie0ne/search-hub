# Reference analysis

The three reference repositories were inspected to compare operational patterns. SearchHub does not embed or import their source.

| Project             | Useful pattern                                                                            | SearchHub decision                                                                                                                                                                                |
| ------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One Search          | High-density admin operations, credential/token management, normalized search history     | Reproduced the operational domains with original Vue components and a separate Admin API; reimplemented Key Pool coordination with an explicit single-process runtime boundary.                   |
| Search Rotation MCP | Keyless distinctions, quota awareness, cooldown, provider status, multiple search engines | Kept evidence-based status and fallback behavior; preserved rotation, limits, leases, and circuit semantics while keeping transient coordination inside the single supported application process. |
| Magpie WebSearch    | Broad catalog, vendor parameter mapping, endpoint overrides, multiple credential sites    | Kept vendor mapping inside isolated adapters; removed plugin-host assumptions; added strict credential-site separation, SSRF-safe transport, and adapter capability contracts.                    |

## License findings

- `CncCbz/one-search`: Apache License 2.0.
- `robin-bially/search-rotation-mcp`: MIT License, copyright 2026 Robin Bially.
- `guotree/magpie-websearch`: MIT License, copyright 2026 guotree.

No reference-project source files or assets are copied into SearchHub. If future work copies or modifies code, it must retain the applicable license and copyright notice and add the copied file to `THIRD_PARTY_NOTICES.md` before merge.
