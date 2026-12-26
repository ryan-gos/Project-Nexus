# Wave 02-C C1 — Session persistence (SQLite SessionStore)

**Status:** Delivered
**Scope:** `packages/infrastructure` only (no `packages/core`, `packages/contracts`, scripts or CI changes)
**ADR:** [ADR-018](../architecture/adr/ADR-018-sqlite-session-store.md)

## Summary

- `0002_sessions` migration creates the durable session, message and checkpoint tables.
- `SqliteSessionStore` implements `SessionStore` (including optional `saveCheckpoint`,
  `listCheckpoints`, `resume`) plus `archive`/`restore`, matching `InMemorySessionStore` semantics
  over any `Database` implementation.
- `infrastructureMigrations` now exports `[0001_baseline, 0002_sessions]`, so `nexus migrate`
  applies both.

## Files

| File | Purpose |
| --- | --- |
| `packages/infrastructure/src/migrations/0002-sessions.ts` | `0002_sessions` migration (`up`/`down`), exported as `sessionsMigration` |
| `packages/infrastructure/src/migrations/0001-baseline.ts` | Appends `sessionsMigration` to `infrastructureMigrations` (0001 object unchanged) |
| `packages/infrastructure/src/session-store.ts` | `SqliteSessionStore`, `SqliteSessionStoreOptions` |
| `packages/infrastructure/src/index.ts` | Exports the migration and store |
| `packages/infrastructure/test/session-store.test.ts` | 19 tests covering migration, CRUD, ordering, checkpoints, resume, isolation, durability and failures |
| `docs/architecture/adr/ADR-018-sqlite-session-store.md` | Decision record |
| `docs/architecture/adr/README.md` | ADR-018 row |
| `docs/infrastructure/README.md` | Migrations (0002) and session persistence sections |

## Schema (`0002_sessions`)

```sql
CREATE TABLE nexus_sessions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,   -- insertion order for list(); never reused
  id TEXT NOT NULL UNIQUE,
  title TEXT,
  agent_id TEXT,
  provider_id TEXT,
  status TEXT NOT NULL,                    -- active | archived | deleted
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  metadata TEXT NOT NULL                   -- JSON object
);
CREATE INDEX idx_nexus_sessions_status_seq ON nexus_sessions (status, seq);

CREATE TABLE nexus_session_messages (
  session_id TEXT NOT NULL REFERENCES nexus_sessions(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,               -- per-session, starts at 1, monotonic
  id TEXT NOT NULL,
  role TEXT NOT NULL,                      -- system | user | assistant | tool
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  run_id TEXT,
  correlation_id TEXT,
  causation_id TEXT,
  event_id TEXT,
  metadata TEXT,                           -- JSON or NULL
  PRIMARY KEY (session_id, sequence)
);
CREATE INDEX idx_nexus_session_messages_session_id ON nexus_session_messages (session_id, id);

CREATE TABLE nexus_session_checkpoints (
  session_id TEXT NOT NULL REFERENCES nexus_sessions(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  state TEXT NOT NULL,                     -- JSON object
  metadata TEXT,                           -- JSON or NULL
  PRIMARY KEY (session_id, id)
);
CREATE INDEX idx_nexus_session_checkpoints_sequence ON nexus_session_checkpoints (session_id, sequence);
```

`down()` drops `nexus_session_checkpoints`, `nexus_session_messages` and `nexus_sessions` (in that
order) with `DROP TABLE IF EXISTS`.

## Behavior and error mapping

All errors are `SessionError` (`NEXUS_SESSION`):

| Situation | `details.category` |
| --- | --- |
| `create` with explicit empty/blank id, or non-JSON metadata | `invalid-session` |
| `create` with an existing id (including a soft-deleted session) | `conflict` |
| Missing session on `appendMessage`, `messages`, `saveCheckpoint`, `listCheckpoints`, `resume`, `archive`, `restore` | `not-found` |
| Soft-deleted session on those same methods | `deleted` |
| Invalid role/content or non-JSON message metadata in `appendMessage` | `invalid-message` |
| `archive` on archived, `restore` on active, or any disallowed transition | `invalid-transition` |
| Checkpoint not an object, empty/blank id, bad sequence, decreasing sequence, non-plain/invalid state, empty `createdAt` | `invalid-checkpoint` |
| Duplicate checkpoint id within a session | `conflict` |
| `resume` with explicit `checkpointId` not in the session | `not-found` |
| `resume` with invalid `fromSequence` | `invalid-options` |
| Any driver / SQL / closed-database / nested-transaction failure | `persistence-failed` + `details.operation`, original error as `cause` |

Semantics match `InMemorySessionStore`:

- `create`: UUID when no id; `status: "active"`; `createdAt === updatedAt`; metadata defaults to `{}`.
- `get`: any stored session including deleted; `undefined` when missing.
- `list`: non-deleted sessions (active and archived) in insertion order.
- `delete`: soft-delete, returns `true` only for a live session; deleted is terminal.
- `archive`/`restore`: `active <-> archived`, bumps `updatedAt`.
- `appendMessage`: per-session sequence `MAX(sequence) + 1` starting at 1, stores
  `runId`/`correlationId`/`causationId`/`eventId` and metadata, bumps session `updatedAt`.
- `messages`: ordered by `sequence` ascending.
- `saveCheckpoint`: per-session unique non-empty id, non-negative integer sequence that is
  non-decreasing per session, plain-object state, non-empty timestamp.
- `listCheckpoints`: ordered by `sequence` ascending, ties by insertion order.
- `resume`: checkpoint by id or latest (sequence, then last inserted); cursor is the checkpoint
  sequence unless `fromSequence` is given; returns messages with `sequence > cursor`, the session
  descriptor, the checkpoint when one was selected, and `nextSequence` (next append sequence).
- Deep-clone: metadata and checkpoint state are JSON round-tripped on write and read.
- Sessions are isolated: every statement filters by `session_id`; sequences and checkpoint ids are
  per session.

## Tests

`packages/infrastructure/test/session-store.test.ts` — 19 tests:

- `0002_sessions` migration: apply 0001+0002, tables/indexes/records, idempotent re-run, `down(1)`
  drops only session tables, re-apply, `down(2)` restores pending list, export shape.
- Sessions: UUID/active/timestamps, custom id, duplicate conflict, empty id, defensive copies, list
  insertion order, archive/restore/delete, deleted terminal.
- Messages: monotonic sequence, correlation fields, updatedAt bump, error categories, deep-clone.
- Checkpoints: state/metadata integrity, list ordering, validation, duplicates, non-decreasing
  sequence, per-session scoping.
- Resume: latest/by id/fromSequence/no checkpoints/tie-breaking/archived resumable/deleted rejected.
- Isolation: messages, sequences, checkpoints and resume per session.
- Durability and failures: close + reopen of a temp-file DB, two stores on the same file assign
  unique monotonic sequences, unmigrated/closed DB failures wrapped as
  `SessionError(persistence-failed)` with `DatabaseError` cause, contract type compatibility.

Commands (from the worktree):

```
npm run build
node --disable-warning=ExperimentalWarning --test packages/infrastructure/test/*.test.ts packages/cli/test/cli.test.ts
npm run verify
```

## Existing-test impact

Appending `0002_sessions` to `infrastructureMigrations` changed three existing assertions that
enumerated the migration list. They were updated (not weakened) to include the new migration:

- `packages/cli/test/cli.test.ts`: `applied`/`skipped` now list both migrations.
- `packages/infrastructure/test/database-migrations.test.ts`: `down()` → `down(2)`, expects both
  migrations reverted in reverse order and additionally asserts session tables are gone.
- `tests/foundation.test.ts`: pending/applied/skipped lists include `0002_sessions`; rollback uses
  `down(2)`.

## Risks and gaps

- `persistence-failed` is documented in `docs/architecture/contracts.md` §3 (SessionError row).
- `resume` reads are wrapped in a read-transaction snapshot and busy timeout/retry are available
  (ADR-023, Wave 02-D supersedes this Wave 02-C note); there is still no optimistic `revision` check.
- JSON round-trip clone differs from `structuredClone` for non-JSON values (`undefined` keys are
  dropped; `Date`/`Map`/`Set` are not preserved; circular references are rejected by the SQLite
  store while `InMemorySessionStore` accepts them — documented divergence, ADR-018 §Decision 5).
- No `NexusModule` registration yet; store is a library class over `Database`.
