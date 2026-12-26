# ADR-032: Optimistic session revision (migration + store support)

- **Status:** Accepted
- **Date:** 2026-12-26
- **Wave:** 04 (G3 — Concurrency revision)
- **Relates to:** ADR-018 (SQLite session store), ADR-023 (SQLite concurrency hardening), ADR-015 (session runtime foundation), ADR-021 (session store kernel wiring)

## Context

Wave 02-D (ADR-023) added busy timeouts, busy retries and a read snapshot for `resume()`, but status
transitions (`archive`/`restore`/`delete`) remained last-write-wins: two clients that both read a
session at the same point could apply conflicting lifecycle transitions without either noticing.
Closing that gap requires a durable, monotonic per-session revision that mutating writes bump and
that callers can pass back as an `expectedRevision` check. The scope is additive and stays inside
`packages/infrastructure`: no new packages, no runtime dependencies, no version bumps, and no
changes to `packages/contracts` (so `SessionDescriptor` and `SessionStore` are unchanged).

## Decision

1. **Migration `0003_session_revisions`** (`packages/infrastructure/src/migrations/0003-session-revisions.ts`,
   exported as `sessionRevisionsMigration`, appended after `0002_sessions` in
   `infrastructureMigrations`; `0001`/`0002` objects unchanged):
   - Adds `revision INTEGER NOT NULL DEFAULT 1` to `nexus_sessions` only. A per-session counter is
     sufficient for lifecycle transitions; message and checkpoint writes also bump the same session
     revision (documented below), so no separate column is added to `nexus_session_messages` or
     `nexus_session_checkpoints`.
   - SQLite has no `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, so `up()` reads
     `PRAGMA table_info(nexus_sessions)` first and skips the `ALTER TABLE` when the column already
     exists. Re-running `up()` directly (outside the `Migrator` ledger) is therefore idempotent.
   - `down()` is an **intentional no-op**: dropping a column needs a full table rebuild on older
     SQLite builds and would put session data at risk. Rolling back `0003` removes only the ledger
     record; the additive column (default `1`) remains and is harmless if the migration is later
     re-applied, because `up()` sees it and does nothing. Existing rows keep their revision values.
2. **`SqliteSessionStore` additions** (`packages/infrastructure/src/session-store.ts`, additive
   members; no new exported names):
   - `revision(sessionId: string): Promise<number>` — reads the live session's current revision;
     missing/non-string sessions reject with `SessionError` category `not-found`, soft-deleted ones
     with category `deleted` (same rules as `archive`/`restore`).
   - `archive(id, options?: { expectedRevision?: number })` and
     `restore(id, options?: { expectedRevision?: number })` — unchanged behavior when
     `expectedRevision` is omitted.
   - `updateStatus(id, status: "active" | "archived" | "deleted", options?: { expectedRevision?: number }): Promise<{ revision: number; status: SessionStatus }>` —
     explicit status transition (same transition table and `SessionError` categories as
     `archive`/`restore`/`delete`), returning the new revision and status. `deleted` is terminal;
     a deleted session rejects with category `deleted`.
   - When `expectedRevision` is supplied it is validated as a positive integer (otherwise
     `SessionError` category `invalid-options`). If it does not equal the revision read inside the
     write transaction, the operation throws `ConflictError` (`NEXUS_CONFLICT`, existing contract
     class, no new error type) with `details` exactly
     `{ sessionId, expectedRevision, actualRevision }`. The conflict check runs after the
     live-session lookup and before transition validation; no state changes on conflict. The store's
     retry wrapper lets `ConflictError` pass through unwrapped (it only wraps non-domain failures
     into `SessionError` `persistence-failed`).
   - **Revision rules**: `create` stores revision `1`. Every mutating write bumps the session
     revision by 1 inside its existing transaction: `appendMessage`, `saveCheckpoint`,
     `archive`/`restore`/`updateStatus`, and `delete`. No-op writes (`delete` on a missing or
     already-deleted session, duplicate-checkpoint/conflict failures, invalid transitions) do not
     bump. A failed transition (conflict or invalid transition) bumps nothing.
3. **Tests** (`packages/infrastructure/test/session-revision.test.ts`): migration apply/idempotency/
   rollback, revision increments per write and per-session isolation, `revision()` error categories,
   cross-connection optimistic conflict + retry, `updateStatus`, last-write-wins when omitted,
   interleaved two-connection `appendMessage` uniqueness/revision bump, invalid `expectedRevision`, and preserved
   `SessionError` categories.

## Consequences

- `InMemorySessionStore` does not expose revisions, and `SessionStore` in `@nexus/contracts` is
  untouched; callers opt into optimistic checks by calling the SQLite store's extra members. Passing
  no `expectedRevision` preserves last-write-wins semantics and every existing behavior.
- Callers that construct `SqliteSessionStore` against a database migrated only to `0002_sessions`
  will fail with `persistence-failed` until `0003_session_revisions` is applied; the store's
  queries now select the `revision` column.
- Moving the revision out of the store or into the public `SessionDescriptor`/`SessionStore`
  contract is a contract change left for a future wave.
- Appending `0003_session_revisions` to `infrastructureMigrations` changes migration-list
  assertions in existing test suites (pinned lists); those tests must be updated to include the new
  migration in a follow-up owned by the conductor.
