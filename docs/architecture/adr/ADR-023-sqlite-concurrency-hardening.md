# ADR-023: SQLite concurrency hardening (busy timeout, busy retry, read-transaction snapshot)

- **Status:** Accepted (rejection of concurrent transactions on one instance superseded by ADR-038)
- **Date:** 2026-12-26
- **Wave:** 02-D (Platform Core)
- **Relates to:** ADR-018 (SQLite session store), ADR-015 (session runtime foundation), ADR-003 (SQLite behind `Database`)

## Context

Wave 02-C (`SqliteSessionStore` / ADR-018) left three concurrency-related residual risks:

1. `SqliteDatabase` configured no busy timeout, so a second connection hitting a held write lock
   failed immediately with raw `SQLITE_BUSY` (wrapped as `DatabaseError`, then `persistence-failed`).
2. `SqliteSessionStore` had no retry policy for transient busy/locked errors.
3. `resume()` issued several separate reads (session, checkpoint, messages, next sequence) with
   no transaction, so a concurrent writer could commit between them (TOCTOU).

Wave 02-D hardens these additively: existing constructor signatures, defaults, error mapping and
`packages/contracts`/`packages/core` stay unchanged, and no new packages, runtime dependencies or
exported names are added.

## Decision

1. **`SqliteDatabaseOptions` additions** (`packages/infrastructure/src/database.ts`, additive
   optional fields):
   - `busyTimeoutMs?: number` — validated as a non-negative finite integer
     (`ValidationError`, `details.option: "busyTimeoutMs"`; thrown before the file is opened) and
     applied on open via `PRAGMA busy_timeout = <ms>`. Default when omitted is unchanged
     (`0`: fail immediately with `SQLITE_BUSY`); no PRAGMA is executed.
   - `foreignKeys?: boolean` — validated as boolean (`ValidationError`); when set applies
     `PRAGMA foreign_keys = ON` (true) or `OFF` (false) on open. Omitted leaves the driver default
     unchanged (`node:sqlite` enables foreign keys by default).
   - A PRAGMA failure during configuration closes the handle and throws `DatabaseError`
     (`details.operation: "open"`, original error as `cause`).
2. **Optional `Database.readTransaction?`** (`packages/infrastructure/src/database.ts`):
   - Declared as an **optional** method on the `Database` interface, so existing implementers and
     test doubles stay valid (adding a required method would be a breaking contract change).
   - `SqliteDatabase` implements it as `BEGIN DEFERRED` ... `COMMIT`/`ROLLBACK`, used for
     consistent multi-statement reads. It shares the existing `inTransaction` flag with
     `transaction`: nested `readTransaction`/`transaction` calls on one connection instance are
     rejected with `DatabaseError` ("Nested transactions are not supported by SqliteDatabase"), and
     a failed body rolls back and rethrows (non-`Error` values are wrapped in `DatabaseError`).
     Begin/commit driver failures are wrapped as `DatabaseError` (`details.operation`
     `"begin"`/`"commit"`), matching `transaction`.
   - `transaction` (write transactions) remains `BEGIN IMMEDIATE` and unchanged.
3. **`SqliteSessionStoreOptions` additions** (`packages/infrastructure/src/session-store.ts`,
   additive optional fields; interval options validated in the constructor with
   `ValidationError` and `details.option`):
   - `busyTimeoutMs?: number` — non-negative integer; applied lazily via
     `PRAGMA busy_timeout = <ms>` before the first store operation (once per store instance,
     skipped afterwards). Omitted means the store does not touch the connection setting.
   - `retries?: number` — non-negative integer, default `0` (unchanged Wave 02-C semantics: no
     retry, first busy failure surfaces as `persistence-failed`).
   - `retryDelayMs?: number` — non-negative finite number, default `10`; only used when a retry
     actually happens.
4. **Busy retry policy** (store `guard`): all stock operations (reads and writes) run through a
   retry loop. A failure is retried only when it is **not** a `SessionError` and the internal
   helper `isSqliteBusyError(error)` (not exported) finds a SQLite busy/locked condition in the
   cause chain: `errcode` 5 (`SQLITE_BUSY`) or 6 (`SQLITE_LOCKED`), or `code`/`errstr`/`message`
   matching `SQLITE_BUSY`, `SQLITE_LOCKED` or `database [table ]is locked`. The whole operation
   is retried (transactions roll back on failure), up to `retries` additional attempts with
   `await new Promise(setTimeout, retryDelayMs)` between attempts. Domain `SessionError`s and
   non-busy database failures are never retried. When retries are exhausted (or `retries` is 0),
   the error is wrapped exactly as before: `SessionError` with `details.category:
   "persistence-failed"`, `details.operation`, and the original `DatabaseError` as `cause`.
   Default options therefore behave identically to Wave 02-C.
5. **`resume()` atomic snapshot**: `resume` wraps its read sequence (session existence/status,
   checkpoint selection, messages after cursor, next sequence) in one transaction via
   `db.readTransaction ?? db.transaction`: it uses `readTransaction` when the `Database`
   implements it (`SqliteDatabase` does; `BEGIN DEFERRED`) and falls back to `transaction`
   otherwise. All four reads run against the transaction handle passed to the callback, so they
   observe one snapshot; a domain error (for example `not-found` for a missing explicit
   checkpoint) still rolls back cleanly and maps to the same categories as before.
6. **Optimistic `revision` checks — deliberately not implemented in Wave 02-D.** Adding a
   `revision` column would change schema (`0003`), the `SessionDescriptor` contract and
   `InMemorySessionStore` parity, and is not additive within this scope. Last-write-wins for
   status transitions remains; see Follow-ups.

## Consequences

- Callers that opt in can wait for a contended writer (`busyTimeoutMs`) and retry transient
  locks (`retries`/`retryDelayMs`); default behavior and error mapping are unchanged
  (`SQLITE_BUSY` still maps to `persistence-failed` with `cause`).
- `resume()` is now snapshot-consistent on `SqliteDatabase` (single `BEGIN DEFERRED` read
  transaction). Because `readTransaction` shares the per-connection `inTransaction` guard, two
  *simultaneous* `resume()` calls on the same `SqliteDatabase` instance now reject the second as
  `persistence-failed` (nested transaction), just like concurrent transactional writes already
  did; separate connections are unaffected. Callers wanting concurrent reads on one instance
  should use separate connections (one per store) or serialize calls.
- On the default rollback journal, an active read transaction holds a SHARED lock briefly; a
  writer may see `SQLITE_BUSY` during that window, which is what the retry/busy-timeout options
  address. In WAL mode readers do not block writers and the snapshot is pinned.
- ADR-018 and `docs/architecture/contracts.md` §6 still carry the Wave 02-C residual notes
  ("resume issues several reads outside a transaction", "no busy timeout/retry is configured by
  `SqliteDatabase`"). The first is superseded by this ADR; the second remains true for the
  default options. Updating those documents is out of D3's edit scope (follow-up).
- No public export names were added to `database.ts`/`session-store.ts`/`index.ts`; only
  optional interface members/fields changed, so the Wave 02-C export snapshot stays valid.

## Follow-ups

- Optional optimistic concurrency: `revision` column + `SessionDescriptor.revision` + conflict
  mapping (schema migration `0003`, contract change, in-memory parity).
- Update ADR-018 and `contracts.md` §6 residual-risk wording to reference ADR-023.
- Consider exposing a documented default busy timeout/retry profile when composition wiring
  (`NexusModule` for `SqliteSessionStore`) lands.

## Addendum (Wave 02-D integration)

The "Consequences" bullet stating that ADR-018 and `docs/architecture/contracts.md` §6 "still carry the
Wave 02-C residual notes" described the state at the time D3 committed. During conductor integration the
§6 session-persistence paragraph was updated to document `Database.readTransaction` snapshot reads,
`busyTimeoutMs`, `retries`/`retryDelayMs` and to point at ADR-023, and ADR-018's follow-up list was
updated accordingly. The decision above is unchanged; only that consequence note is superseded.
