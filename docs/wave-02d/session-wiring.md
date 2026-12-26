# Wave 02-D D1 — Session store wiring into kernel composition

Decision record: [ADR-021](../architecture/adr/ADR-021-session-store-kernel-wiring.md).
Scope: `packages/core/src/session-composition.ts` (new),
`packages/core/src/composition.ts` (signature widened only),
`packages/core/src/index.ts`, `packages/core/test/session-composition.test.ts` (new),
`docs/architecture/adr/ADR-021-session-store-kernel-wiring.md` (new), this document.
`packages/core/src/kernel.ts`, `provider-runtime.ts`, `agent-runtime.ts`,
`session-runtime.ts` and `packages/infrastructure/src` are unchanged.

## Public API additions (additive)

| Symbol | Where | Notes |
| --- | --- | --- |
| `SESSION_STORE_SERVICE_KEY = "nexus.core.sessions"` | `session-composition.ts` | Service key the module publishes (reserved `nexus.core.*` key) |
| `SESSION_STORE_MODULE_ID = "nexus.core.sessions"` | `session-composition.ts` | Module descriptor id (`version: "1.0.0"`, `provides: [SESSION_STORE_SERVICE_KEY]`) |
| `SessionStoreModuleOptions` | `session-composition.ts` | `database?`, `sessionStore?`, `now?`, `migrate?` |
| `createSessionStoreModule(options)` | `session-composition.ts` | Builds a `NexusModule` wrapping `SqliteSessionStore` (from `database` + optional `now`) or an explicit `sessionStore` |
| `CompositionOptions extends KernelOptions` | `session-composition.ts` | Adds `sessionStore?`, `database?`, `migrateSessions?`, `sessions?` |
| `createKernelComposition(options?: CompositionOptions)` | `composition.ts` | Same symbol/signature widened; registers the session module when session inputs are present |
| `registerSessionComposition(kernel, options)` | `session-composition.ts` | Applies the default-off wiring decision to a constructed kernel |
| `getSessionStore(kernel): SessionStore \| undefined` | `session-composition.ts` | Returns the service published under `nexus.core.sessions` |

`composition.ts` keeps exactly its two existing exports (`createKernelComposition`,
`getProviderRuntime`), so the Wave 02-C additive-only export guard in
`tests/wave-02c-boundaries.test.ts` still sees the same export set; all new helpers live in
`session-composition.ts` and are re-exported from `@nexus/core`.

## Wiring rules (default-off)

```
createKernelComposition(options)
  kernel = new NexusKernel({ ...kernelOptions, providerRuntime: providerRuntime ?? true })
  registerSessionComposition(kernel, { sessionStore, database, migrateSessions, sessions })
    sessions === false                         -> nothing registered
    sessions === true  and no store/database   -> ValidationError (NEXUS_VALIDATION)
    migrateSessions === true and no database   -> ValidationError (NEXUS_VALIDATION)
    no store and no database                   -> nothing registered (default unchanged)
    sessionStore or database present           -> kernel.register(createSessionStoreModule({
                                                    sessionStore, database,
                                                    migrate: database !== undefined && migrateSessions !== false,
                                                  }))
```

- `database` given: `migrateSessions` defaults to `true` (module `init` runs
  `Migrator(database, infrastructureMigrations).up()`). `migrateSessions: false` leaves
  migration to the caller.
- `sessionStore` given without `database`: `migrate` is always `false`.
- `createSessionStoreModule({ migrate: true })` without `database` throws `ValidationError`;
  so does an options object with neither `database` nor `sessionStore`.

## Ownership and migration rules

- The module, the kernel and the composition **never open, close or dispose the `Database`**.
  The caller owns `SqliteDatabase` lifecycle and calls `close()`.
- `createSessionStoreModule` **does not migrate by default** (`migrate: false`): the caller
  is assumed to have applied `infrastructureMigrations`. Without the `0002_sessions` tables,
  store calls reject with `SessionError` (`NEXUS_SESSION`, category `persistence-failed`).
- With `migrate: true` (or `database` + default `migrateSessions`), `init` runs the existing
  `Migrator`: each migration is applied inside `db.transaction` (`BEGIN IMMEDIATE`, rollback
  on failure), checksums are verified first, and the applied/skipped ids are logged as
  `session store migrations applied` (`fields: { moduleId, applied, skipped }`).
- Service publication: `init` registers the store under `nexus.core.sessions` only when the
  key is free; if a caller pre-registered a service under that key, the existing service is
  kept and a `debug` log is emitted (same behavior as `createProviderRuntimeModule`).

## Lifecycle sequence

```
createKernelComposition({ database })
  module "nexus.core.sessions" registered (no service yet; getSessionStore -> undefined)

initialize()
  module init (dependency order; modules depending on "nexus.core.sessions" see the store)
    if migrate: Migrator.up() -> logs applied/skipped
    if key free: services.register("nexus.core.sessions", store)
  failure in Migrator.up(): module -> failed, service not registered,
    initialize() rejects ModuleError (NEXUS_MODULE, cause MigrationError NEXUS_MIGRATION),
    kernel -> failed

start()    module has no start hook; health stays healthy
stop()     modules stop/dispose (reverse order), then ProviderRuntime.disposeAll()
           database stays open and the service stays published; store remains usable
           kernel.stop() from "failed" still reaches "stopped"

caller: db.close() when done (data persists for a file-backed database)
```

## Test map (`packages/core/test/session-composition.test.ts`)

| Test | Verifies |
| --- | --- |
| declares the nexus.core.sessions descriptor and publishes the store from init | descriptor id/version/provides, service identity, create + appendMessage + saveCheckpoint + resume, `Migrator.status()` shows `0001_baseline`/`0002_sessions`, init logs applied migrations |
| requires a database or explicit store and rejects migrate without a database | `ValidationError` (`NEXUS_VALIDATION`) option validation |
| does not touch the database when migrate is not requested and assumes the caller migrated | no implicit migration; store `persistence-failed` until caller runs `Migrator`; same store instance then works |
| keeps an existing service under nexus.core.sessions instead of overwriting it | duplicate service key keeps sentinel |
| leaves the default composition unchanged (default-off session wiring) | no module/service before or after lifecycle |
| registers the session module for a database, migrates by default and exposes getSessionStore across the lifecycle | composition registration, default migrations, service identity across init/start/stop, db not closed by kernel, provider runtime untouched |
| honours migrateSessions: false, explicit sessionStore and sessions: false | opt-outs, explicit store without db, invalid `sessions: true`/`migrateSessions: true` |
| rejects a duplicate module registration under nexus.core.sessions | `ConflictError` (`NEXUS_CONFLICT`) |
| keeps module/adapter ordering and lets dependent modules resolve the store during init | dependency order, store available in dependent `init`, stop/dispose then adapter dispose |
| persists sessions across kernel stop and a database reopen without kernel corruption | temp-file DB, data + checkpoint survive `stop()`, `close()`, reopen |
| surfaces migration failures as a typed NexusError and ends the kernel failed, then stoppable | checksum mismatch -> `ModuleError` cause `MigrationError`, module/kernel `failed`, no service, `stop()` -> `stopped` |

## Verification commands

```
npm run build
node --disable-warning=ExperimentalWarning --test packages/core/test/*.test.ts tests/wave-02c-*.test.ts
npm run verify
npm run format
```
