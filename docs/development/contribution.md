# Contribution Guide

**Status:** Wave 01 baseline (v0.1)
**Owner:** Architect / Project Conductor

## 1. Ground rules

- Work inside the existing boundaries. New top-level systems/packages require an accepted architecture decision in `docs/architecture/` first.
- No runtime dependencies. Adding one requires explicit approval and a supply-chain note.
- Every change passes `npm run verify` locally before review.
- Update the relevant document in the same change: contracts -> `docs/architecture/contracts.md`, boundaries -> `module-boundaries.md`, compatibility -> `forward-compatibility.md`, test approach -> `docs/testing/`.
- Branches, commits, secrets policy and parallel worktrees: see `docs/development/git-workflow.md`.

## 2. Setup

```bash
git clone <repo> && cd project-nexus
npm install        # dev tooling only
npm run build      # emits packages/*/dist
npm test
npm run verify     # full local gate
```

Requirements: Node.js >= 24 (for `node:sqlite`, native type stripping, `node --test`), npm >= 10, git.

## 3. Change workflow

1. **Orient** — read `AGENTS.md`, the relevant boundary/contract docs, and the tests covering the area.
2. **Decide scope** — bug fix, additive feature (minor), or breaking change (major, needs architecture decision + deprecation plan).
3. **Write or adjust tests first** for behavior changes (red), then implement (green).
4. **Implement minimally** — keep changes inside the owning package, use existing extension points.
5. **Document** — update tables in `docs/` when contracts, events, errors, config keys, service keys, migrations or CLI commands change.
6. **Verify** — `npm run format && npm run verify`.
7. **Commit / PR** — Conventional Commits style (`feat(core): ...`, `fix(infra): ...`, `docs(arch): ...`, `test(cli): ...`); fill in the PR checklist below.

## 4. Recipes

### Add a runtime module

1. Create the module object implementing `NexusModule` (`descriptor` with dot-lowercase id, version, `dependencies`, `provides`).
2. Use only `ModuleContext` (`config`, `events`, `services`, `diagnostics`, `metrics`, `logger`).
3. Register it with `kernel.register(module)` before `initialize()`.
4. Add tests for init/start/stop, failure paths and emitted events.
5. If the module belongs to a new package, follow "Add a package" in `docs/architecture/module-boundaries.md`.

### Add a provider adapter

1. Define `ProviderFactory` in a new provider package (not in `core`), with `providerId` matching the id pattern.
2. Return a `ProviderAdapter` whose `descriptor.id` equals `providerId`, `contractVersion` equals the current `CONTRACT_VERSION`, and capabilities use valid SemVer.
3. Register it via `kernel.providers.register(factory)`; core never imports the provider package.
4. Test capability detection and contract-version rejection.

### Add a database migration

1. Add `packages/infrastructure/src/migrations/000N_snake_case.ts` with `defineMigration({ id, name, up, down? })`.
2. Add it to the exported migration list (`infrastructureMigrations`).
3. Never edit an applied migration; add a new id instead.
4. Add tests for apply, idempotency and rollback/failure behavior.

### Add a config key or section

1. Choose a lowercase dotted key or an object section; define a `ConfigSectionDefinition<T>` with a version and validator returning all issues.
2. Provide a default in code when absence is valid; otherwise `require()` / report a `ConfigError`.
3. Add tests for valid, invalid, default and precedence behavior.
4. Document the key in `docs/architecture/contracts.md` section 7.

### Add or change an event

1. Add the constant to `CoreEventTypes` (or the owning domain's event constants) with naming `nexus.<domain>.<entity>.<action>`.
2. Define the payload interface; optional fields only within a major version.
3. Document it in the events table in `docs/architecture/contracts.md`.
4. Test emission order/payload at the integration level.

### Change a contract

Follow section 10 of `docs/architecture/contracts.md` and the compatibility rules in `docs/architecture/forward-compatibility.md`. Breaking changes need: major bump, compatibility-matrix update, deprecation note, migration guide.

### Add a package (requires approval)

See section 6 of `docs/architecture/module-boundaries.md`.

## 5. PR checklist

- [ ] Change stays within package boundaries; `npm run lint` passes.
- [ ] No new runtime dependencies; `package.json` dependency changes justified.
- [ ] Tests added/updated; `npm test` passes from a clean build (`npm run clean && npm run build && npm test`).
- [ ] `npm run verify` passes.
- [ ] Docs updated for every contract, event, error code, config key, service key, migration or CLI change.
- [ ] Error paths use `NexusError` subclasses with `cause` and `details`.
- [ ] No secrets in code, logs, fixtures or docs.
- [ ] Compatibility impact stated (none / additive / breaking + deprecation plan).

## 6. Review ownership

| Area | Owner |
| --- | --- |
| `packages/contracts`, `docs/architecture` | Architect |
| `packages/core` | Core Engineer |
| `packages/infrastructure`, CI, scripts | Infrastructure Engineer |
| Tests, integration rules, release gate | QA & Integration |
| Scope changes, package additions | Project Conductor |
