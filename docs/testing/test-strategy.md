# Test Strategy

**Status:** Wave 01 baseline (v0.1) + Wave 01.1 hardening additions
**Owner:** QA & Integration Engineer

## 1. Goals

- Prove the Wave 01 acceptance criteria: build, kernel init/shutdown, module registration, workspace create/read, event dispatch, config validation, migrations, logging structure, CLI behavior.
- Make regressions deterministic and fast: the full suite runs in under ~1 second after a build, with no network, no external services and no timing dependencies.
- Keep contract tests aligned with `docs/architecture/contracts.md`.

## 2. Layers

| Layer | What it covers | Examples |
| --- | --- | --- |
| Contract / unit | Pure helpers and contracts: SemVer + compatibility, error model, event pattern matching, logger formatting/redaction, config store parsing/migrations, metrics | `packages/contracts/test/*`, `packages/infrastructure/test/*` |
| Component | One package's runtime behavior in isolation: lifecycle machine, event bus, config service, module registry, provider registry + capability detection, services | `packages/core/test/*` |
| Integration | Kernel + modules + events + config + services together; workspace against the real filesystem; SQLite against real temp files; migrations on a real database | `kernel.test.ts`, `workspace.test.ts`, `database-migrations.test.ts`, `cli.test.ts` |
| End-to-end (CLI) | `runCli` command flow with captured IO: version/help/doctor/init/status/migrate, error exit codes | `packages/cli/test/cli.test.ts` |
| Contract version gate | Provider contract-version rejection, checksum mismatch detection, manifest/config major gates | `provider-registry.test.ts`, `database-migrations.test.ts`, `config-store.test.ts`, `workspace.test.ts` |
| Security regression | Workspace path confinement against traversal, absolute paths, symlinks, junctions, dangling links, sibling prefixes, Windows path spellings | `packages/core/test/workspace-security.test.ts`, `tests/wave-01.1-workspace-environment.test.ts` |
| Contract invariants (root) | Provider/Agent/Session contract surfaces, registry/matrix consistency, error codes, event envelope/patterns, domain import acyclicity | `tests/wave-01.1-contracts.test.ts` (see `docs/testing/contract-test-spec.md`) |

Future layers (later waves): property-based tests for config/path handling, fault injection for shutdown ordering, cross-platform CI matrix (Windows + Linux + macOS), performance budget tests using `MetricsRegistry`.

## 3. Runner and commands

- Runner: Node's built-in `node:test` with `node:assert/strict`; TypeScript test files execute via Node 24 native type stripping (no test framework dependency).
- `npm test` runs `scripts/test.mjs`, which finds `packages/*/test/**/*.test.ts` plus `tests/**/*.test.ts` (root Foundation acceptance and Wave 01.1 contract/environment suites) and spawns `node --disable-warning=ExperimentalWarning --test --test-reporter=spec <files>`.
- `npm run build` must run before `npm test` (tests import packages through their built public entrypoints). `npm run verify` enforces this order.
- CI (`.github/workflows/ci.yml`) runs `npm ci && npm run verify` on Node 24.

## 4. Layout

```
packages/contracts/test/         version.test.ts, errors.test.ts, contracts.test.ts
packages/infrastructure/test/    logger.test.ts, config-store.test.ts,
                                 database-migrations.test.ts, diagnostics-metrics.test.ts
packages/core/test/              lifecycle.test.ts, event-bus.test.ts, config.test.ts,
                                 module-registry.test.ts, services.test.ts, kernel.test.ts,
                                 workspace.test.ts, workspace-security.test.ts, provider-registry.test.ts
packages/cli/test/               cli.test.ts
tests/                           foundation.test.ts (Wave 01 Foundation acceptance through published roots)
                                 wave-01.1-contracts.test.ts (contract invariants + import/declaration guards)
                                 wave-01.1-workspace-environment.test.ts (Windows path/link compatibility)
```

Rules: tests import only the package root (`@nexus/<pkg>`); one describe block per unit/behavior group; no test reaches into another package's `src`. Exception: root suites may read `packages/contracts/src/*.ts` as text for static contract guards (declaration/optionality snapshot and import-direction checks), documented in `docs/testing/contract-test-spec.md`.

## 5. Determinism rules

- Filesystem: every test creates its own directory with `mkdtemp(join(tmpdir(), "nexus-..."))` and removes it in `finally`; no writes into the repository.
- Databases: `:memory:` for behavior tests; file-backed databases only in dedicated temp-dir tests.
- Logger: silent logger (`createLogger({ level: "fatal", sinks: [() => undefined] })`) in kernel tests; memory sink to assert records.
- Config: pass explicit `env: {}` (or a test env object) so developer/CI environment variables never leak into snapshots.
- Events: handlers are invoked synchronously in registration order for sync handlers; async ordering is awaited by `emit`.
- No sleeps, no reliance on wall-clock values, no random seeds needed (only IDs/timestamps are checked by shape).

## 6. Coverage map (Wave 01 acceptance)

| Acceptance criterion | Tests |
| --- | --- |
| Packages build independently (project references) | `npm run build` (contracts -> infrastructure -> core -> cli) in `verify` |
| Core initializes and shuts down | `kernel.test.ts` (order, states, events, health, idempotent stop) |
| Module registration is testable | `module-registry.test.ts`, `kernel.test.ts` |
| Workspace create + read | `workspace.test.ts`, `cli.test.ts` |
| Event dispatch mechanism | `event-bus.test.ts`, event order in `kernel.test.ts` |
| Config loading + validation | `config.test.ts`, `config-store.test.ts` |
| Database init + migrations verifiable | `database-migrations.test.ts`, `cli.test.ts` (migrate) |
| Unified log output structure | `logger.test.ts` |
| Errors and diagnostics | `errors.test.ts`, `diagnostics-metrics.test.ts`, failure tests in `kernel.test.ts` |
| Provider abstraction + capability/version checks | `provider-registry.test.ts` |
| CI runs checks and tests | `.github/workflows/ci.yml` -> `npm run verify` |
| Full-stack foundation acceptance (kernel, workspace, events, config, migrations, logger, CLI, boundaries) through published package roots | `tests/foundation.test.ts` |
| Workspace path confinement (realpath): traversal, absolute paths, external/internal symlinks, nested chains, junctions, dangling links, sibling prefixes, Windows path spellings, linked files root | `packages/core/test/workspace-security.test.ts` (10 tests), `tests/wave-01.1-workspace-environment.test.ts` (5 tests) |
| Provider / Agent / Session contract invariants: CONTRACT_VERSION + registry/matrix, error codes/subclasses, event envelope/patterns, provider contract-version gate, stable surfaces, additive-only baseline, acyclic imports | `tests/wave-01.1-contracts.test.ts` (7 tests); specification and matrix in `docs/testing/contract-test-spec.md` |

## 7. Flake and failure policy

- A red test blocks merge; never skip or loosen assertions to pass.
- If a failure is environment-specific, record OS/Node version in the PR and fix the root cause (for example Windows path separators).
- Regression tests are added with each bug fix; the failing test must be committed alongside the fix.
- Coverage percentages are not gated in Wave 01; acceptance behavior and contract tests are.
