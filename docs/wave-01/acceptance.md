# Wave 01 Acceptance Traceability

**Version:** v0.1
**Stage:** Foundation + Core Bootstrap
**Owners:** Architect (A1), Core Engineer (A2), Infrastructure Engineer (A3), QA & Integration (A4)

## A1 — Architect

| Deliverable | Path | Acceptance evidence |
| --- | --- | --- |
| Architecture baseline | `docs/architecture/overview.md` | Baseline decisions D1-D9, layer diagram, runtime model, non-goals |
| Module directory plan + boundaries | `docs/architecture/module-boundaries.md` | Package table, allowed-import matrix, core vs infrastructure table, extension points; enforced by `scripts/lint.mjs` (`dependency-direction`, `import-boundary`, `import-extension`) |
| Contracts | `docs/architecture/contracts.md` | Contract registry, error codes, events, module/provider/agent/session/config/workspace structures, contract-test map |
| Forward compatibility | `docs/architecture/forward-compatibility.md` | Adapter layer, versioned contracts, capability detection, compatibility matrix, migration strategy, contract tests, deprecation policy |
| Coding standards | `docs/development/coding-standards.md` | Toolchain, naming, imports, errors, logging, config, async, tests, lint rules |
| Contribution guide | `docs/development/contribution.md` | Workflow, recipes, PR checklist, review ownership |
| Architecture Decision Records | `docs/architecture/adr/README.md` + `ADR-001`…`ADR-008` | Baseline decisions D1–D9 recorded as individual ADRs (Status/Date/Context/Decision/Consequences) |

Checks:

- No top-level system beyond `contracts`, `infrastructure`, `core`, `cli` (enforced by lint `unknown-package`).
- Responsibilities do not overlap: see core vs infrastructure table in `module-boundaries.md`.
- Dependency direction is one-way and lint-enforced: `contracts <- infrastructure <- core <- cli`.
- Every key interface has a version path: `ContractRegistry`, `CONTRACT_VERSION`, `ProviderDescriptor.contractVersion`, `NexusEvent.contractVersion`, config `schemaVersion`, workspace `schemaVersion`.

## A2 — Core Engineer

| Deliverable | Path | Acceptance evidence |
| --- | --- | --- |
| Nexus Core runtime | `packages/core/src/kernel.ts` | `kernel.test.ts`: initialize/start/stop ordering, event sequence, health, failure paths, aggregated stop errors |
| Workspace | `packages/core/src/workspace.ts` | `workspace.test.ts`: create/open, manifest, write/read/list/remove, path traversal rejection, corrupt/unsupported manifest |
| Module registry | `packages/core/src/module-registry.ts` | `module-registry.test.ts`: dependency order, duplicates, malformed ids, missing dependency |
| Lifecycle management | `packages/core/src/lifecycle.ts` | `lifecycle.test.ts`, `kernel.test.ts` state machine and guards |
| Event dispatch | `packages/core/src/event-bus.ts` | `event-bus.test.ts`: envelopes, order, patterns, once/off, error isolation |
| Config entry point | `packages/core/src/config.ts`, `core-config.ts` | `config.test.ts`: precedence defaults < store < env, require, typed section validation/cache |
| Error handling | `packages/contracts/src/errors.ts` + kernel wrapping | `errors.test.ts`, failure tests in `kernel.test.ts` |
| Provider interface (no vendor binding) | `packages/core/src/provider-registry.ts`, `packages/contracts/src/provider.ts` | `provider-registry.test.ts`: factory registration, context, capability detection, contract-version gate |
| Unit tests | `packages/core/test/*.test.ts` | 8 files, all green under `npm test` |

Checks:

- Packages build independently through project references: `npm run build`.
- Core initializes and shuts down cleanly and idempotently: verified in `kernel.test.ts`.
- Kernel does not import a database driver or vendor SDK (lint + code review).
- Infrastructure primitives are consumed, not re-implemented (logger, diagnostics, metrics, config store from `@nexus/infrastructure`).

## A3 — Infrastructure

| Deliverable | Path | Acceptance evidence |
| --- | --- | --- |
| Build system | `package.json`, `tsconfig.base.json`, `tsconfig.tests.json`, `packages/*/tsconfig.json` | `npm run build`; project references in order contracts -> infrastructure -> core -> cli |
| Data layer abstraction | `packages/infrastructure/src/database.ts` | `database-migrations.test.ts`: CRUD, transactions, close, file persistence, error wrapping |
| Migration framework | `packages/infrastructure/src/migrations.ts`, `migrations/0001-baseline.ts` | `database-migrations.test.ts` + `cli.test.ts`: apply, idempotency, rollback, checksum, status |
| Structured logging | `packages/infrastructure/src/logger.ts` | `logger.test.ts`: structured records, level filter, redaction, circular refs, error serialization, console sink |
| Config storage | `packages/infrastructure/src/config-store.ts` | `config-store.test.ts`: file round trip, env mapping, schema versions, config migrations |
| Diagnostics | `packages/infrastructure/src/diagnostics.ts` | `diagnostics-metrics.test.ts` |
| Metrics interface | `packages/infrastructure/src/metrics.ts` | `diagnostics-metrics.test.ts`; kernel duration metrics |
| CI workflow | `.github/workflows/ci.yml` | `npm ci` + `npm run verify` on Node 24 |
| Formatting, lint, tests automation | `scripts/format.mjs`, `scripts/lint.mjs`, `scripts/test.mjs`, `scripts/clean.mjs` | `npm run verify` |
| Infrastructure documentation | `docs/infrastructure/README.md` | Bootstrap checklist |

Checks:

- Fresh environment per docs: `npm install && npm run build && npm test && npm run verify`.
- Database initialization/migration verified by tests and `nexus migrate`.
- Logs use one JSON record structure (`LogRecord`).
- Infrastructure is reusable without the kernel (tested directly in `packages/infrastructure/test`).

## A4 — QA & Integration

| Deliverable | Path | Acceptance evidence |
| --- | --- | --- |
| Test system | `scripts/test.mjs`, `packages/*/test`, `tests/` | 124 tests, 28 suites, `npm test` |
| Foundation acceptance suite | `tests/foundation.test.ts`, `tests/acceptance-report.md` | 14 tests / 8 suites through published package roots: kernel lifecycle, events, workspace, config, sqlite migrations, logger, CLI child-process smoke, dependency boundaries |
| Test strategy | `docs/testing/test-strategy.md` | Layers, layout, determinism rules, coverage map, Foundation acceptance layer |
| Integration rules | `docs/testing/integration-rules.md` | Boundary/lifecycle/persistence/provider rules, Definition of Done, smoke sequence |
| Verification gate | `package.json` (`verify`), `.github/workflows/ci.yml` | format:check -> lint -> build -> typecheck -> test on every push/PR |
| CLI integration proof | `packages/cli/test/cli.test.ts` | version/help/doctor/init/status/migrate + error exit codes |

## Commands

```bash
npm run clean && npm install && npm run build && npm run verify
npm test              # 124 tests
npm run nexus -- doctor
```

## Known gaps / next waves

- Concrete provider, agent and session implementations (contracts only in Wave 01).
- Transport/server layer, UI, authentication.
- External observability exporters and cross-platform CI matrix.
- Deprecation execution (policy documented; no deprecated surface yet).
