# Tasks

## 1. Correct current-state documentation

- [x] 1.1 Rewrite `docs/provider-status.md` around the 13 adapters in `apps/server/src/providers/registry.ts`, separating the six measured providers from the seven fixture-tested ones and linking `docs/provider-quality-evaluation.md` as the measured source. Verify with `rg -n "Jina|Kagi|TinyFish|Moonshot|SerpApi|Querit|Firecrawl|26 providers|21 providers" docs/provider-status.md` returning no removed-provider claims, and `rg -n "provider-status" README.md` still resolving to the file.
- [x] 1.2 Replace the "Prompts and resources" section in `docs/mcp.md` with an accurate statement that only the six tools and `SERVER_INSTRUCTIONS` are registered. Verify with `rg -n "quick_lookup|deep_research|searchhub://" docs/` returning no results.
- [x] 1.3 Update `AGENTS.md` repository layout to the current tree: `styles/app.css` + Tailwind CSS v4, `components/ui/`, `core/case-extractor.ts` and `markdown-headings.ts`, `security/fetch-diagnostics.ts` and `github-discussion.ts`, and the full `docs/` inventory including `docs/README.md` and `docs/archive/`. Add the `openspec/` planning directory and a short note that changes are planned through OpenSpec. Verify every path named in the layout exists with a shell `for path in ...; test -e` loop, and `rg -n "tokens.css|layout.css|Element Plus" AGENTS.md` returns no results.
- [x] 1.4 Replace the stale Moonshot/Moonshot CN and Zhipu/Z.ai credential-plan paragraph in `docs/provider-development.md` with a credential-boundary rule that matches the current catalog. Verify with `rg -n "Moonshot|Z\.ai|Coding Plan" docs/provider-development.md` returning no results, and keep the custom-endpoint paragraph unchanged.

## 2. Archive superseded planning documents and add an index

- [x] 2.1 Create `docs/archive/` and move `docs/development-plan.md` and `docs/reference-analysis.md` into it with `git mv`. Verify no current document links to the old paths (`rg -n "(development-plan|reference-analysis)" README.md AGENTS.md docs/*.md docs/archive/*.md` shows only archive-relative or historical references), and that `pnpm exec prettier --check docs/archive` passes after formatting.
- [x] 2.2 Add `docs/README.md` indexing the current documents (architecture, operations, MCP, provider development, provider status, provider quality evaluation, security) and the archived ones with one-line descriptions. Verify every relative link in `docs/README.md` resolves to an existing file.

## 3. Align toolchain pins and enforce documentation formatting

- [x] 3.1 Align pnpm on `12.28.0` in `mise.toml` and the `README.md` toolchain bullet so they match `package.json`'s `packageManager`. Verify with `rg -n "12\.18\.0" package.json mise.toml README.md pnpm-lock.yaml` returning no results.
- [x] 3.2 Remove the nonexistent `packages` and `tests` paths from the `format` and `format:check` scripts in `package.json`, keeping `apps docs integrations scripts .github` and root config files. Verify `pnpm format:check` executes the same file set as before for existing directories (`pnpm format:check` completes without a "no files matching" error).
- [x] 3.3 Add `pnpm-lock.yaml` to `.prettierignore`, then run Prettier across `apps docs integrations scripts .github` and the root config files. Verify `pnpm format:check` exits 0 and `git diff --stat` shows only formatting changes outside documentation and tooling files.
- [x] 3.4 Add a `pnpm format:check` step to `.github/workflows/ci.yml` before the typecheck step. Verify the workflow YAML parses with `pnpm exec prettier --check .github/workflows/ci.yml`, and confirm the step exists with `rg -n "format:check" .github/workflows/ci.yml`.

## 4. Integration verification

- [x] 4.1 Run `pnpm typecheck`, `pnpm test:unit`, and `pnpm --filter @searchhub/web build`; all three must pass with no code changes outside documentation and tooling files.
- [x] 4.2 Run `openspec validate tidy-project-docs --strict` and `openspec status --change tidy-project-docs`; validation must pass and every non-conditional artifact must be `done` or `skipped`.
- [x] 4.3 Check the final diff touches only documentation, tooling, CI, formatting, and `openspec/` paths. Files under `apps/server/src` and `apps/web/src` may change only through Prettier formatting; verify with `git diff -w --stat -- apps/server/src apps/web/src` and confirm no functional edits were introduced.

## Workflow follow-up

- Commit `openspec/` scaffolding together with this change so the planning root is tracked.
- Archive `tidy-project-docs` with `openspec archive` after review.
