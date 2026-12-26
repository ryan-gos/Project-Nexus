# ADR-021: Session store kernel wiring under `nexus.core.sessions`

- **Status:** Accepted
- **Date:** 2026-12-26
- **Wave:** 02-D (Platform Core, D1)
- **Contract:** none (no contract shape, event or version change)
- **Related:** [ADR-015](./ADR-015-session-runtime-contract-foundation.md), [ADR-018](./ADR-018-sqlite-session-store.md), [ADR-019](./ADR-019-kernel-provider-runtime-composition.md)

## Context

ADR-018 shipped `SqliteSessionStore` as a durable implementation of the `SessionStore`
contract over the `Database` abstraction, but left it unregistered: consumers had to
construct the store, migrate the database and publish the store themselves. Wave 02-D
formalizes session persistence in the kernel composition without changing the default
behavior of `NexusKernel`, `createKernelComposition()` or any existing contract.

## Decision

1. **Reserved service key `nexus.core.sessions`.** The session store is published under the
   service key `SESSION_STORE_SERVICE_KEY = "nexus.core.sessions"`. The module descriptor id
   is `SESSION_STORE_MODULE_ID = "nexus.core.sessions"` (version `1.0.0`,
   `provides: ["nexus.core.sessions"]`). The key joins the reserved `nexus.core.*` keys
   listed in `docs/architecture/contracts.md` §5.
2. **Module wrapper, not a kernel-owned instance.** `createSessionStoreModule(options)`
   (`packages/core/src/session-composition.ts`) returns a `NexusModule` that composes a
   `SqliteSessionStore` from `options.database` (optionally with an `options.now` clock) or
   wraps an explicit `options.sessionStore`. `init(context)` registers the store under
   `SESSION_STORE_SERVICE_KEY` unless the key is already taken, in which case the existing
   service is kept (same pattern as `createProviderRuntimeModule`). The module has no
   `start`/`stop`/`dispose` hooks and does not close or otherwise own the database.
3. **Composition does not own the `Database`.** Neither `NexusKernel` nor
   `createKernelComposition()` opens, closes or disposes the `Database`; the caller keeps
   ownership of the connection lifecycle (`SqliteDatabase.close()`). `kernel.stop()` leaves
   the database open and only stops the module, so the published store stays readable until
   the caller closes the database, and data persists across `close()`/`reopen` of a
   file-backed database.
4. **Migration responsibility.** Implicit migration never happens. `createSessionStoreModule`
   defaults `migrate` to `false`: the caller is expected to have applied
   `infrastructureMigrations` (via `Migrator`) before using the store; without the
   `0002_sessions` tables the store fails with `SessionError` (`NEXUS_SESSION`, category
   `persistence-failed`). Passing `migrate: true` (module option; requires `database`) runs
   `new Migrator(database, infrastructureMigrations).up()` inside `init`, logs the applied and
   skipped migration ids (`session store migrations applied`), and relies on the existing
   `Migrator` per-migration transaction (`BEGIN IMMEDIATE`, rollback on failure, checksum
   verification). `createKernelComposition()` defaults `migrateSessions` to `true` when a
   `database` is supplied and to `false` for an explicit `sessionStore`; `migrateSessions:
   false` restores caller-managed migration.
5. **Default-off session wiring.** `createKernelComposition(options?)` accepts the additive
   options `sessionStore?: SessionStore`, `database?: Database`, `migrateSessions?: boolean`
   and `sessions?: boolean`. The session module is registered only when `sessions !== false`
   and `sessionStore` or `database` is provided; with no session inputs the composition
   (modules, services, events, provider runtime) is byte-for-byte unchanged.
   `sessions: true` without a store or database and `migrateSessions: true` without a database
   are rejected with `ValidationError` (`NEXUS_VALIDATION`). Duplicate registration of the
   module id fails with `ConflictError` (`NEXUS_CONFLICT`) from `ModuleRegistry`.
   `getSessionStore(kernel)` returns the published service or `undefined` before `init`.
6. **Lifecycle and failure semantics.** The module initializes in normal dependency order, so
   modules that declare `dependencies: ["nexus.core.sessions"]` can resolve the store from
   `context.services` in their own `init`; `kernel.stop()` keeps the existing reverse-order
   module stop/dispose followed by `ProviderRuntime.disposeAll()` ordering. A migration
   failure thrown from `init` (e.g. `MigrationError`, `NEXUS_MIGRATION`, on a checksum
   mismatch) is handled by the existing kernel module-failure path: the module state becomes
   `failed`, the service is not registered, `initialize()` rejects with `ModuleError`
   (`NEXUS_MODULE`) preserving the `MigrationError` as `cause`, and the kernel transitions to
   `failed`; `stop()` from `failed` still reaches `stopped`.
7. **Additive only.** No existing export, signature or default changes: `composition.ts`
   keeps its two exports (`createKernelComposition`, `getProviderRuntime`), with the
   `createKernelComposition` parameter widened to `CompositionOptions` (a superset of
   `KernelOptions`). New symbols are exported from `packages/core/src/session-composition.ts`
   and re-exported by `@nexus/core`. No packages, runtime dependencies, events or contract
   versions change.

## Consequences

- Consumers can persist sessions through the kernel by passing a `Database` (or explicit
  store) to `createKernelComposition()` and resolving `nexus.core.sessions`, or by registering
  `createSessionStoreModule()` directly on any kernel.
- The database stays caller-owned, so connection pooling, migration orchestration and
  shutdown remain explicit and testable; the kernel never closes a caller's connection.
- Default kernels and all Wave 01–02-C tests are unaffected; the service key is only
  published when session wiring is opted in.
- A future wave can add a kernel-owned default store or session event emission (using the
  reserved `SessionEventTypes`) without breaking this module shape.
