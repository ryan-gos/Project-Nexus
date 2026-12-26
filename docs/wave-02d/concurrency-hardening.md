# Wave 02-D — D3 Concurrency & Durability Hardening

**Scope:** SQLite session persistence concurrency hardening (Wave 02-C residual risks).
**Files:** `packages/infrastructure/src/database.ts`, `packages/infrastructure/src/session-store.ts`,
new tests `packages/infrastructure/test/session-concurrency.test.ts`, new ADR-023.
**Decision record:** [ADR-023](../architecture/adr/ADR-023-sqlite-concurrency-hardening.md).

## What changed

| Area | Change |
| --- | --- |
| `SqliteDatabaseOptions` | Optional `busyTimeoutMs?: number` (non-negative integer, default 0 unchanged) applied with `PRAGMA busy_timeout = <ms>` on open; optional `foreignKeys?: boolean` (omitted = driver default unchanged) applied with `PRAGMA foreign_keys = ON|OFF`. Invalid values throw `ValidationError`. |
| `Database` interface | Optional `readTransaction?<T>(work)` for consistent multi-statement reads; `SqliteDatabase` implements it with `BEGIN DEFERRED` and shares the nested-transaction guard with `transaction`. Existing implementers stay valid. |
| `SqliteSessionStoreOptions` | Optional `busyTimeoutMs` (applied lazily via `PRAGMA busy_timeout` before the first operation), `retries` (default 0, unchanged semantics), `retryDelayMs` (default 10). Invalid values throw `ValidationError`. |
| Busy retry | Store operations retry the whole operation up to `retries` times when the failure is a SQLite busy/locked error found by walking the cause chain (`errcode` 5/6 or `SQLITE_BUSY`/`SQLITE_LOCKED`/"database is locked"); domain `SessionError`s and non-busy errors are never retried. Exhausted retries and the default (`retries: 0`) wrap as `SessionError` `persistence-failed` with `details.operation` and the `DatabaseError` `cause`, exactly as before. |
| `resume()` | Runs session/checkpoint/messages/next-sequence reads in one snapshot via `db.readTransaction ?? db.transaction` (uses `readTransaction` when present, falls back otherwise). Domain errors and categories are unchanged. |

## API additions (all additive, no new exported names)

- `SqliteDatabaseOptions.busyTimeoutMs?: number`, `SqliteDatabaseOptions.foreignKeys?: boolean`
- `Database.readTransaction?<T>(work: (tx: Database) => T | Promise<T>): Promise<T>` (optional member)
- `SqliteDatabase.readTransaction` implementation
- `SqliteSessionStoreOptions.busyTimeoutMs?: number`, `retries?: number`, `retryDelayMs?: number`
- Internal (not exported): `isSqliteBusyError`, `delay` in `session-store.ts`

No changes to `@nexus/contracts`, `@nexus/core`, `@nexus/cli`, `packages/infrastructure/src/index.ts`,
versions, or runtime dependencies.

## Rules summary

- **Busy timeout**: database-level `busyTimeoutMs` (default 0 = fail immediately) is applied at
  open; store-level `busyTimeoutMs` is applied once before the first store operation.
- **Retry**: defaults `retries = 0`, `retryDelayMs = 10`. Only SQLite busy/locked failures are
  retried; total attempts = `retries + 1`. Non-busy failures and `SessionError`s are not retried.
- **Snapshot**: `resume()` uses `readTransaction` (`BEGIN DEFERRED`) when available, else
  `transaction`; nested transactions on one connection instance are rejected (`DatabaseError`,
  surfacing as `persistence-failed` from the store).
- **Optimistic `revision`**: intentionally not implemented (schema/contract change); tracked as a
  follow-up in ADR-023.

## Tests added (`packages/infrastructure/test/session-concurrency.test.ts`)

1. PRAGMA defaults and `busyTimeoutMs`/`foreignKeys` application; invalid option validation.
2. `readTransaction` commit, rollback on error, usability afterwards, nested rejection
   (read-in-read, write-in-read, read-in-write), use after close.
3. WAL snapshot isolation: a concurrent connection commits during an open `readTransaction`;
   the snapshot still sees the old rows and a fresh read sees the new row.
4. Real lock contention with a worker thread holding `BEGIN IMMEDIATE`: `busyTimeoutMs`
   contender waits and succeeds.
5. Store option validation; lazy `PRAGMA busy_timeout` application.
6. Busy lock with default `retries: 0` maps to `persistence-failed` (unchanged) and succeeds
   after the lock is released.
7. Retry succeeds after the lock is released (retried more than once); exhausted retries perform
   exactly `retries + 1` attempts then surface `persistence-failed`; non-busy failures are not
   retried.
8. `resume()` uses `readTransaction` with all reads on the snapshot handle (spy counts), still
   rolls back and maps `not-found`; falls back to `transaction` when `readTransaction` is absent.

## Validation

- `npm run build`
- `node --disable-warning=ExperimentalWarning --test packages/infrastructure/test/*.test.ts`
- `npm run verify` (exit 0)
- `npm run format`

## Risks / gaps

- Existing Wave 02-C root suite `tests/wave-02c-boundaries.test.ts` snapshots exact export names
  for `database.ts` and `session-store.ts`; D3 intentionally added no exported names, but the
  root test still cannot know about new files/docs. It is left unedited per scope.
- ADR-018 and `contracts.md` §6 residual notes about `resume()` reads and busy timeout are not
  updated here (out of scope); ADR-023 records the current behavior.
- Snapshot isolation for `resume()` relies on SQLite's transaction semantics; in the default
  rollback journal a read snapshot briefly holds a SHARED lock and can make a concurrent writer
  busy (mitigated by busy timeout/retry options).
- Concurrent `resume()` calls on one `SqliteDatabase` instance reject the second as nested
  transaction (`persistence-failed`) because `readTransaction` shares the single-transaction
  guard; use one connection per concurrent reader.
- No optimistic `revision`/etag checks yet (last write wins for status transitions).
