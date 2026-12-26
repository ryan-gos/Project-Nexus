# Integration Rules

**Status:** Wave 01 baseline (v0.1)
**Owner:** QA & Integration Engineer

Rules for combining packages/modules and for declaring a change integrated.

## 1. Boundary rules

1. Integrate only through public package roots (`@nexus/<pkg>`) and public exports from `src/index.ts`.
2. Cross-module access goes through `ServiceRegistry` keys or the event bus, never by importing another module's internals.
3. Respect dependency direction `contracts <- infrastructure <- core <- cli`; `npm run lint` is authoritative.
4. Persistence modules depend on the `Database` interface; only `@nexus/infrastructure` may import `SqliteDatabase`.
5. Configuration is consumed as `ReadonlyConfig` or a validated section; env/files are read only by `ConfigService` / `ConfigStore`.
6. Errors crossing a boundary are `NexusError` subclasses (with `cause`); events cross boundaries as `NexusEvent` envelopes.

## 2. Lifecycle integration

- Register all modules before `kernel.initialize()`. Registration validates ids, versions, duplicate ids and dependency presence.
- Dependency order is topological with registration-order tie-breaking; start uses the same order; stop/dispose runs in reverse order.
- Module `init` creates resources, `start` exposes behavior, `stop` releases behavior, `dispose` releases remaining resources.
- Failure semantics:
  - init/start failure -> module `failed`, kernel `failed`, `ModuleFailed` + `KernelFailed` events, `ModuleError` rejected to the caller; previously initialized modules remain initialized until `stop()`.
  - stop failure -> remaining modules still stop; kernel ends `stopped`; one aggregate `NexusError` (`NEXUS_LIFECYCLE`) is thrown with `details.errors`.
- Event handler failures never fail `emit`; they are reported via diagnostics/logs/`onError` and remaining handlers continue.
- `stopped` is terminal for a kernel instance. Tests create a fresh kernel per lifecycle scenario.

## 3. Kernel integration checklist

- [ ] New core service registered in `ServiceContainer` under `nexus.core.<name>` and exposed on `NexusKernel` (if it is a core-owned singleton).
- [ ] Module descriptors declare `dependencies` and `provides` accurately.
- [ ] New events added to `CoreEventTypes` and documented in `docs/architecture/contracts.md`.
- [ ] New config section has a version + validator + default/required decision.
- [ ] Diagnostics capture failures with module id and phase; metrics observe duration where meaningful.
- [ ] `kernel.health()` stays truthful (`healthy` only when running and all modules active).

## 4. Persistence integration checklist

- [ ] Schema changes are new migrations with `000N_snake_case` ids, never edits of applied migrations.
- [ ] Migration `up` runs inside the `Database.transaction` provided by `Migrator`; no network or runtime module dependencies.
- [ ] `down` is provided for development rollback where feasible.
- [ ] Migration tests cover apply, idempotent re-run, rollback and failure atomicity.
- [ ] Config/files schema versions follow `docs/architecture/contracts.md` and reject incompatible majors.

## 5. Provider integration checklist

- [ ] Adapter lives outside `@nexus/core`; registered via `ProviderFactory` in `ProviderRegistry`.
- [ ] `descriptor.id === factory.providerId`; `contractVersion` passes `assertContractCompatible`.
- [ ] Capabilities use valid SemVer and stable dot-separated ids; optional capabilities marked `optional: true`.
- [ ] `CapabilitySet.supports()` gates use of optional capabilities; missing required capability raises `ProviderError`.
- [ ] `healthCheck()` returns `ProviderHealth` when the provider has external dependencies; `dispose()` releases resources.
- [ ] Contract-version rejection and capability tests exist.

## 6. Fixture and isolation rules

- Temp directories only (`mkdtemp(join(tmpdir(), ...))`) and cleanup in `finally`.
- `env: {}` (or explicit test env) when constructing `ConfigService`/kernels.
- Silent logger for lifecycle tests; memory sink when asserting log records.
- In-memory SQLite unless the test explicitly exercises file persistence.
- Events asserted by recording `event.type` (and payload where relevant); ordering assertions list the full expected sequence.

## 7. Definition of Done

A change is integrated only when:

1. `npm run clean && npm run build` succeeds from scratch.
2. `npm run verify` passes (format:check, lint, build, typecheck, tests).
3. New/changed behavior has tests at the appropriate layer; contract changes update contract tests and docs.
4. Docs updated for contracts, events, error codes, config keys, service keys, migrations, CLI commands or boundaries.
5. No new runtime dependencies; no boundary violations; no new top-level systems without an accepted architecture decision.
6. Compatibility impact stated (none / additive minor / breaking major with deprecation plan).
7. For CLI-visible changes: `npm run nexus -- doctor` and the affected command verified manually or by `cli.test.ts`.

## 8. Wave 01 integration smoke sequence

```bash
npm install
npm run verify            # includes tests/foundation.test.ts
node --test tests/foundation.test.ts
npm run nexus -- version
npm run nexus -- doctor
npm run nexus -- init ./tmp-workspace --name "Wave 01"
npm run nexus -- status ./tmp-workspace
npm run nexus -- migrate --db ./tmp-workspace/nexus.db
# clean up ./tmp-workspace afterwards
```
