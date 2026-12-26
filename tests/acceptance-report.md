# Foundation Acceptance Report (A4 — QA & Integration)

**Date:** 2026-12-26
**Scope:** Wave 01 Foundation + Core Bootstrap acceptance (Project Nexus)
**Environment:** Windows (win32), Node v24.19.0, ESM, zero runtime deps
**Runner:** built-in `node:test` via Node 24 native TypeScript type stripping

> Integration note: the root acceptance suite is now also collected by `scripts/test.mjs`
> (`tests/**/*.test.ts`), so `npm run verify` runs it together with the package suites, and
> `docs/testing/test-strategy.md` + `docs/testing/integration-rules.md` document this layer.
> Final integrated gate (after all agents finished): `npm run verify` -> `VERIFY_EXIT=0`,
> `tests 124 / suites 28 / pass 124 / fail 0`.

## 1. Test layers

| Layer | Coverage | Where |
| --- | --- | --- |
| Contract / unit | SemVer/compatibility, error model, event patterns, config store parsing/migrations, logger redaction/formatting, diagnostics/metrics | `packages/contracts/test/*`, `packages/infrastructure/test/*` |
| Component | Lifecycle machine, event bus, config service, module registry, provider registry/capability detection, services | `packages/core/test/*` |
| Integration | Kernel + modules + events + config + services; workspace on real temp dir; SQLite on temp files; migrations apply/rollback/checksum | `kernel.test.ts`, `workspace.test.ts`, `database-migrations.test.ts`, `cli.test.ts` |
| End-to-end (CLI, in-process) | `runCli` version/help/doctor/init/status/migrate + exit codes | `packages/cli/test/cli.test.ts` |
| Contract version gate | Provider contract-version rejection, checksum mismatch, manifest/config major gates | `provider-registry.test.ts`, `database-migrations.test.ts`, `config-store.test.ts`, `workspace.test.ts` |
| **Foundation acceptance (root)** | **NEW** — end-to-end through published package roots (`@nexus/*` -> `dist/`): kernel create/init/start/stop, dependency-ordered module registration, workspace on a real temp dir, event dispatch/isolation, config read/validate, SQLite migrations apply + rollback on a temp file, structured logger record shape (memory + console sinks), CLI smoke via child process (`packages/cli/dist/main.js version|doctor`), and a dependency-boundary scan of `packages/*/src` | `tests/foundation.test.ts` (14 tests, 8 suites) |

## 2. Quality gate

`npm run verify` = `format:check` -> `lint` -> `build` -> `typecheck` -> `test`; CI runs `npm ci && npm run verify` on Node 24.
Per A4 constraints (other agents editing packages concurrently), A4 **did not run** `npm run build`, `npm run format`, or `npm run verify`. A4 ran only `node --test tests/foundation.test.ts` and `npm test`.

Additional gate for foundation/cross-package changes: `node --test tests/foundation.test.ts` (collected by `scripts/test.mjs` / `npm test`; imports `@nexus/*` through `dist/` and spawns the built CLI, so it requires a build).

## 3. Acceptance evidence

### 3.1 Foundation acceptance suite

Command (run twice to check determinism):

```bash
node --disable-warning=ExperimentalWarning --test --test-reporter=spec tests/foundation.test.ts
node --disable-warning=ExperimentalWarning --test tests/foundation.test.ts
```

Observed (run 1, spec reporter):

```
tests 14
suites 8
pass 14
fail 0
cancelled 0
skipped 0
todo 0
duration_ms 494.744
```

Observed (run 2): `tests 14, suites 8, pass 14, fail 0, duration_ms 601.8164`. No flakes, no sleeps, no network.

Coverage in `tests/foundation.test.ts`:

- Kernel lifecycle: `created -> initializing -> initialized -> starting -> running -> stopping -> stopped`; services `nexus.core.*` present; idempotent second `stop()`; invalid `initialize()` after stop rejects `LifecycleError`; invalid core config rejects `ConfigError`.
- Module registration order: `demo.base` -> `demo.feature` / `demo.sibling` (dependency order with registration tie-break), reverse stop/dispose order.
- Workspace: create/read/write/list/remove/reopen/updateManifest on a real `mkdtemp` directory, manifest JSON on disk, path-traversal rejection (`WorkspaceError`), temp dir removed in `finally`.
- Event bus: envelope shape (`id`, `type`, `source`, `timestamp`, `contractVersion`, `payload`, `correlationId`), registration-order delivery, async handler awaited, throwing handler isolated + recorded in diagnostics, `once`, `off`, `ModuleRegistered` on `kernel.register`.
- Config: defaults < store < env precedence for flat keys, `NEXUS_*` env parsing, `require` missing key -> `ConfigError`, `section(coreConfigDefinition)` validation/caching error paths, kernel name from core section.
- SQLite + migrations: temp-file DB (parent dirs created), `0001_baseline` apply, idempotent re-run, insert/select, `down()` rollback + table removal, failing migration rolled back atomically and not recorded.
- Logger: record key shape (`timestamp`, `level`, `message`, `module`, `bindings`, `fields`, optional `error`), secret redaction, serialized `NexusError` (`code`/`details`), JSON round-trip, console sink JSON lines with warn/error on stderr.
- CLI smoke: `packages/cli/dist/main.js version` -> exit 0, stdout `nexus 0.1.0 (contract 1.0.0)`, empty stderr; `doctor` -> exit 0, `ok: true`, `node>=24` check passes.
- Dependency boundaries: scans all `packages/*/src/**/*.ts` imports; enforces `contracts <- infrastructure <- core <- cli`, public-root-only `@nexus/*` imports, no self-imports, no undeclared `@nexus/*` dependencies, no runtime (non-Node/non-`@nexus`) dependencies, relative imports ending in `.js` and confined to their package, no Node built-ins in `@nexus/contracts`, exactly four Wave 01 packages. Result: 0 violations.

### 3.2 Full package suite

Command:

```bash
npm test
```

Observed:

```
test: running 16 file(s)
...
tests 102
suites 20
pass 102
fail 0
cancelled 0
skipped 0
todo 0
duration_ms 725.8658
```

Baseline stated at A4 start was 86 tests / 20 suites; during this run other agents added package tests concurrently, so the observed total is 102 tests / 20 suites (all green).

### 3.3 Dist/source sync check (read-only)

```bash
# compare packages/*/src/*.ts mtime vs packages/*/dist/*.js mtime
```

At the end of A4's run the following were **stale in `dist/`** (source edited concurrently at 13:21, dist built 13:09–13:12):

- `packages/core/src/kernel.ts` (13:21:43) > `packages/core/dist/kernel.js` (13:12:57)
- `packages/core/src/module-registry.ts` (13:21:35) > `packages/core/dist/module-registry.js` (13:09:24)
- `packages/core/src/provider-registry.ts` (13:21:35) > `packages/core/dist/provider-registry.js` (13:12:57)
- `packages/core/src/workspace.ts` (13:21:43) > `packages/core/dist/workspace.js` (13:12:57)

All `@nexus/*` package entrypoints resolve to `dist/index.js` (`packages/*/package.json` `exports["."]`), so A4's evidence reflects the ~13:12 build of `@nexus/core`, not the later source edits. **A rebuild and re-run is required once concurrent edits settle.**

## 4. Defects found in `packages/*` (reported, not fixed)

### D1 — ConfigStore flat dotted keys do not override/validate ConfigService sections (Medium, open)

- Files: `packages/core/src/config.ts:39` (`this.values = { ...defaults, ...storeValues, ...envValues }`), `packages/core/src/core-config.ts:8` (`CORE_CONFIG_KEY = "core"`), `packages/infrastructure/src/config-store.ts:8-9` (flat `values`).
- Contract expected: `docs/architecture/contracts.md:95-96` — "Flat dotted keys (`core.name`, `feature.limit`) in `ConfigSnapshot.values`" and "Precedence: defaults < `ConfigStore` < environment".
- Repro (observed against `dist` at 13:12; `config.ts`/`config-store.ts` unchanged since):

```ts
import { ConfigService, coreConfigDefinition, NexusKernel } from "@nexus/core";
import { ConfigStore, createLogger } from "@nexus/infrastructure";
const store = new ConfigStore({ values: { "core.name": "from-store", "core.logLevel": "debug" } });
const config = new ConfigService({ defaults: { core: { name: "default", logLevel: "info" } }, store, env: {} });
config.get("core.name");              // "from-store"
config.section(coreConfigDefinition); // { name: "default", logLevel: "info" }  <-- store ignored
new NexusKernel({ logger: createLogger({ level: "fatal", sinks: [() => undefined] }), configOptions: { store, env: {} } }).name;
// "nexus" (expected "from-store" from store precedence)
```

- Impact: users writing flat config keys (`core.name`, `core.logLevel`) in the versioned config file cannot override/validate the `core` section; defaults/env win for sections while `get("core.name")` returns the store value. Precedence is inconsistent between flat reads and section reads.

### D2 — Malformed provider capabilities threw raw TypeError instead of NexusError (Medium; fixed in src, stale in dist)

- Dist evidence (probe against `@nexus/core` `dist` built 13:12:57):
  - adapter descriptor missing `capabilities` -> `TypeError: capabilities is not iterable`
  - `capabilities: [null]` -> `TypeError: Cannot read properties of null (reading 'id')`
- Expected: `ProviderError`/`ValidationError` (NexusError subclass) per AGENTS rule 7 and ProviderRegistry docs ("validates adapter descriptors and their capability lists").
- Current source status: `packages/core/src/provider-registry.ts:28`, `:33` add `Array.isArray` and object-guard validation; `:196` calls `new CapabilitySet(descriptor.capabilities)`. These guards are **not yet in `packages/core/dist/provider-registry.js`** (stale). Rebuild + re-run required to confirm.

### D3 — `parseSemVer` throws raw `RangeError` rather than a NexusError subclass (Low, open)

- File: `packages/contracts/src/version.ts:21` — `throw new RangeError(...)`.
- Conflicts with AGENTS hard rule 7 ("Errors derive from `NexusError` subclasses in `@nexus/contracts`; never throw raw strings; always preserve `cause`"). Existing contract test `packages/contracts/test/version.test.ts:14` asserts `RangeError`, so intent is ambiguous; reconcile rule/doc/test together.

### D4 — Rejected provider adapter was not disposed (Low; fixed in src, stale in dist)

- Dist evidence: `packages/core/dist/provider-registry.js:111` calls `validateAdapter` with no cleanup on rejection.
- Current source: `packages/core/src/provider-registry.ts:158-161` wraps validation + contract check and calls `disposeRejectedAdapter` (`:200`). Not yet in `dist` (stale).

## 5. Blockers / environment notes

1. **Stale `dist/` for `@nexus/core`** (see 3.3): acceptance evidence was produced against dist built at ~13:12 while 4 core source files were edited at 13:21. Because A4 may not run `npm run build`, a fresh `npm run build && npm test && node --test tests/foundation.test.ts` is required to validate the latest source (including D2/D4 fixes).
2. **`docs/testing/` writes denied** by the tool sandbox ("Permission denied: edit"), so the suite additions were not written into `docs/testing/test-strategy.md` / `integration-rules.md`; this report is at `tests/acceptance-report.md` and lists the intended doc additions in section 6.
3. **Concurrent package edits**: package test count moved from 86 to 102 during this run; re-run the gate after all agents finish.

## 6. Intended doc additions (blocked by sandbox)

- `docs/testing/test-strategy.md`: add "Foundation acceptance (root)" layer row pointing at `tests/foundation.test.ts`; add runner note `node --test tests/foundation.test.ts` (not collected by `scripts/test.mjs`; requires build); add `tests/` to layout; add coverage-map row "Full-stack foundation acceptance through published roots".
- `docs/testing/integration-rules.md`: add `node --test tests/foundation.test.ts` to the Wave 01 smoke sequence and mention it in Definition of Done for foundation/cross-package changes.

## 7. Coverage gaps not filled

- No property-based/fuzz tests for config/env/path handling.
- No cross-platform CI matrix (Windows only executed here).
- No performance budget tests (MetricsRegistry exists but no thresholds).
- No fault-injection tests for stop/dispose ordering beyond existing kernel tests.
- No automated dist-vs-src freshness check in the suite (stale `dist/` silently passes because all tests import `dist/`); rely on `verify` build-before-test order and note in review.
- CLI child-process smoke covers `version` and `doctor` only; `init/status/migrate` are covered in-process by `packages/cli/test/cli.test.ts`, not via a spawned binary.

## 8. Files owned by A4

- Deleted: `tests/_probe.mjs`, `tests/_probe2.mjs`.
- Created: `tests/foundation.test.ts` (14 tests, 8 suites), `tests/acceptance-report.md` (this file).
- No production source, scripts, or `package.json` were modified.
