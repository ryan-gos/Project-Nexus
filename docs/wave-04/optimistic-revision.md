# Wave 04 G3 — Optimistic session revision

**Scope:** `packages/infrastructure` only (additive; no new packages, no runtime dependencies, no
version bumps, no `packages/contracts` changes).
**ADR:** [ADR-032](../architecture/adr/ADR-032-optimistic-session-revision.md)

## Summary

- New migration `0003_session_revisions` adds `revision INTEGER NOT NULL DEFAULT 1` to
  `nexus_sessions`, appended after `0001`/`0002` in `infrastructureMigrations`.
- `SqliteSessionStore` maintains the per-session revision on every mutating write and exposes
  optimistic concurrency via `revision()`, `archive(id, { expectedRevision })`,
  `restore(id, { expectedRevision })` and `updateStatus(id, status, { expectedRevision })`.

## Files

| File | Purpose |
| --- | --- |
| `packages/infrastructure/src/migrations/0003-session-revisions.ts` | `0003_session_revisions` migration (`sessionRevisionsMigration`) |
| `packages/infrastructure/src/migrations/0001-baseline.ts` | Appends `sessionRevisionsMigration` to `infrastructureMigrations` (0001/0002 objects unchanged) |
| `packages/infrastructure/src/index.ts` | Exports the new migration file |
| `packages/infrastructure/src/session-store.ts` | `revision()`, `updateStatus()`, `expectedRevision` options, revision maintenance |
| `packages/infrastructure/test/session-revision.test.ts` | 12 tests covering migration, revision rules, optimistic conflicts and error categories |
| `docs/architecture/adr/ADR-032-optimistic-session-revision.md` | Decision record |
| `docs/wave-04/optimistic-revision.md` | This report |

## API additions (additive; no new exported names)

- `SqliteSessionStore.revision(sessionId: string): Promise<number>`
- `SqliteSessionStore.archive(sessionId: string, options?: { expectedRevision?: number }): Promise<SessionDescriptor>`
- `SqliteSessionStore.restore(sessionId: string, options?: { expectedRevision?: number }): Promise<SessionDescriptor>`
- `SqliteSessionStore.updateStatus(sessionId: string, status: SessionStatus, options?: { expectedRevision?: number }): Promise<{ revision: number; status: SessionStatus }>`
- `sessionRevisionsMigration` exported from `@nexus/infrastructure`.

## Revision rules

- `create` -> revision `1`.
- Each successful mutating write bumps the session revision by `1` in the same transaction:
  `appendMessage`, `saveCheckpoint`, `archive`, `restore`, `updateStatus`, `delete`.
- No-op/failed writes (second `delete`, conflicts, invalid transitions, validation failures) do not
  bump.
- With `expectedRevision` given: non-positive-integer -> `SessionError` `invalid-options`;
  mismatch -> `ConflictError` (`NEXUS_CONFLICT`) with `details { sessionId, expectedRevision, actualRevision }`;
  match -> transition applied and revision incremented. Without `expectedRevision`: unchanged
  last-write-wins behavior.
- `revision()` follows the store's live-session rules: missing -> `not-found`, deleted -> `deleted`.

## Migration up/down behavior

- `up()`: guards with `PRAGMA table_info(nexus_sessions)` (SQLite has no
  `ADD COLUMN IF NOT EXISTS`); when `revision` is absent runs
  `ALTER TABLE nexus_sessions ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`. Re-running `up()`
  is a no-op.
- `down()`: intentional no-op (no column drop without a table rebuild); the ledger record is
  removed by the `Migrator`, the column and its values remain, and re-applying `0003` succeeds
  because the PRAGMA guard sees the existing column.
- Only `nexus_sessions` gains `revision`; message/checkpoint writes bump the same session revision.

## Tests

`packages/infrastructure/test/session-revision.test.ts` — 12 tests:

1. Migration applies after 0001/0002, column shape, idempotent re-run.
2. Direct `up()` twice is idempotent.
3. `down()` no-op removes only the ledger record, preserves data; re-apply succeeds.
4. Revision starts at 1 and increments on append/checkpoint/archive/restore/delete (second delete no bump).
5. Revisions isolated per session.
6. `revision()` missing/non-string -> `not-found`, deleted -> `deleted`.
7. Two connections: stale `archive` -> `ConflictError` details, state unchanged, re-read/retry succeeds.
8. `updateStatus` returns `{ revision, status }`, checks `expectedRevision`, deleted terminal.
9. Omitted `expectedRevision` -> last-write-wins.
10. Interleaved `appendMessage` from two stores on one file -> unique sequences and revision +2.
11. Invalid `expectedRevision` -> `SessionError` `invalid-options`, state unchanged.
12. Other `SessionError` categories preserved (`invalid-session`, `conflict`, `invalid-message`,
    `not-found`, `invalid-transition`, `invalid-checkpoint`, `invalid-options`, `deleted`).

Commands (from the worktree):

```
npm run build
node --disable-warning=ExperimentalWarning --test packages/infrastructure/test/*.test.ts
npm run verify
npm run format
```

## Existing-test impact (report only; do not edit outside scope)

Pinned migration lists must be updated to include `0003_session_revisions`:
`packages/infrastructure/test/database-migrations.test.ts`, `packages/cli/test/cli.test.ts`,
`tests/foundation.test.ts`, plus existing session suites that enumerate `infrastructureMigrations`
(`packages/infrastructure/test/session-store.test.ts`,
`tests/wave-02c-session-persistence.test.ts`, `tests/wave-02d-session-wiring.test.ts`, etc.) and
boundary snapshots that pin `packages/infrastructure/src` file/export/re-export lists
(`tests/wave-02d-boundaries.test.ts`, `tests/wave-02e-boundaries.test.ts`,
`tests/wave-03-boundaries.test.ts`).

## Risks and gaps

- `InMemorySessionStore` has no revision; parity relies on `expectedRevision` being optional.
- Revision is not part of `SessionDescriptor`/`SessionStore` (contracts untouched); consumers must
  use the SQLite-specific members.
- Databases migrated only to `0002` must apply `0003` before using this store build.
- `down()` leaves the additive column behind (documented, intentional).
