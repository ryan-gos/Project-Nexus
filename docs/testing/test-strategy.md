# Test Strategy

**Status:** Wave 01 baseline (v0.1) + Wave 01.1 hardening additions + Wave 02-A (Contract Infrastructure & Runtime Foundation) + Wave 02-B (Provider Runtime + Agent Runtime Provider Port) verification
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
| Wave 02-A domain/runtime contracts (root) | Domain contract registry/gate (1.0.0+1.1.0 accepted; exact rejection reasons), provider runtime validation/invoke/stream/timeout/abort, agent run state machine/cancel/timeout/failure, session state machine/in-memory store/checkpoints/resume/isolation | `tests/wave-02a-contracts.test.ts` (30 tests) |
| Wave 02-A boundary guards (root) | Additive-only API vs Wave 01.1 baseline, dependency direction + acyclicity, error/event consistency, CI/typecheck coverage of root suites | `tests/wave-02a-boundaries.test.ts` (12 tests) |
| Wave 02-B provider runtime (root) | `ProviderRuntime` model catalog, adapter lifecycle, `chat.completion` capability / unlisted-model dispatch gates, timeout/cancel/failure mapping, observability hooks, kernel module wrapper, real `ProviderRegistry` composition | `tests/wave-02b-provider-runtime.test.ts` (21 tests) |
| Wave 02-B agent runtime (root) | `AgentRegistry`, tool policy, `AgentRuntime` context/provider port, cancel/timeout/failure categories, composition with a real `ProviderRuntime` without provider disposal | `tests/wave-02b-agent-runtime.test.ts` (26 tests) |
| Wave 02-B boundary guards (root) | Additive-only API vs Wave 02-A baseline (commit `1a691de`), no reverse dependency / cycles, error + event consistency, CI/typecheck coverage of root suites | `tests/wave-02b-boundaries.test.ts` (11 tests) |

Future layers (later waves): property-based tests for config/path handling, fault injection for shutdown ordering, cross-platform CI matrix (Windows + Linux + macOS), performance budget tests using `MetricsRegistry`.

## 3. Runner and commands

- Runner: Node's built-in `node:test` with `node:assert/strict`; TypeScript test files execute via Node 24 native type stripping (no test framework dependency).
- `npm test` runs `scripts/test.mjs`, which finds `packages/*/test/**/*.test.ts` plus `tests/**/*.test.ts` (root Foundation acceptance, Wave 01.1 contract/environment and Wave 02-A/Wave 02-B contract, runtime and boundary suites) and spawns `node --disable-warning=ExperimentalWarning --test --test-reporter=spec <files>`.
- `tsconfig.tests.json` includes `packages/*/test/**/*.ts` and `tests/**/*.ts`, so `npm run typecheck` (part of `verify`) typechecks the root suites too.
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
                                 wave-02a-contracts.test.ts (Wave 02-A A1/A2/A3 independent contract + runtime tests)
                                 wave-02a-boundaries.test.ts (Wave 02-A additive API, dependency/cycle, error/event, CI/typecheck guards)
                                 wave-02b-provider-runtime.test.ts (Wave 02-B B1 ProviderRuntime independent contract/runtime tests)
                                 wave-02b-agent-runtime.test.ts (Wave 02-B B2 AgentRegistry/tool policy/AgentRuntime independent tests)
                                 wave-02b-boundaries.test.ts (Wave 02-B additive API vs Wave 02-A baseline, dependency/cycle, error/event, CI/typecheck guards)
```

Rules: tests import only the package root (`@nexus/<pkg>`); one describe block per unit/behavior group; no test reaches into another package's `src`. Exception: root suites may read `packages/contracts/src/*.ts` as text for static contract guards (declaration/optionality snapshot and import-direction checks), documented in `docs/testing/contract-test-spec.md`.

## 5. Determinism rules

- Filesystem: every test creates its own directory with `mkdtemp(join(tmpdir(), "nexus-..."))` and removes it in `finally`; no writes into the repository.
- Databases: `:memory:` for behavior tests; file-backed databases only in dedicated temp-dir tests.
- Logger: silent logger (`createLogger({ level: "fatal", sinks: [() => undefined] })`) in kernel tests; memory sink to assert records.
- Config: pass explicit `env: {}` (or a test env object) so developer/CI environment variables never leak into snapshots.
- Events: handlers are invoked synchronously in registration order for sync handlers; async ordering is awaited by `emit`.
- No sleeps, no reliance on wall-clock values, no random seeds needed (only IDs/timestamps are checked by shape).

## 6. Coverage map (Wave 01 acceptance + Wave 02-A verification)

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
| Wave 02-A contract foundation (A1/A2/A3): domain contract registry/gate, provider runtime, agent run runtime, session in-memory store/checkpoints/resume, additive-only API snapshot vs Wave 01.1 baseline, full import-graph acyclicity, error/event consistency, root test typecheck/CI coverage | `tests/wave-02a-contracts.test.ts` (30 tests), `tests/wave-02a-boundaries.test.ts` (12 tests), plus package suites `packages/contracts/test/{domain-contracts,runtime-contracts,provider-contracts}.test.ts`, `packages/core/test/{provider-version-gate,provider-runtime,agent-runtime,session-runtime}.test.ts` |
| Wave 02-B provider runtime + agent runtime provider port (B1/B2): model catalog, adapter lifecycle, capability/unlisted-model dispatch gates, timeout/cancel/failure mapping, observability hooks, kernel module wrapper, `AgentRegistry`/tool policy/contract gate, `AgentRuntime` context + provider port, composition with `ProviderRuntime` (agent never disposes provider), additive-only API vs Wave 02-A baseline, no reverse dependency/cycles, error/event consistency, root test typecheck/CI coverage | `tests/wave-02b-provider-runtime.test.ts` (21 tests), `tests/wave-02b-agent-runtime.test.ts` (26 tests), `tests/wave-02b-boundaries.test.ts` (11 tests), plus package suites `packages/core/test/{provider-runtime-service,agent-runtime-service}.test.ts` |

## 7. Flake and failure policy

- A red test blocks merge; never skip or loosen assertions to pass.
- If a failure is environment-specific, record OS/Node version in the PR and fix the root cause (for example Windows path separators).
- Regression tests are added with each bug fix; the failing test must be committed alongside the fix.
- Coverage percentages are not gated in Wave 01; acceptance behavior and contract tests are.
