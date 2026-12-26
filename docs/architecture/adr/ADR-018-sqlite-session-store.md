# ADR-018: SQLite session store

- **Status:** Accepted
- **Date:** 2026-12-26
- **Wave:** 02-C (Platform Core)
- **Relates to:** ADR-011 (SessionStore contract), ADR-015 (session runtime foundation), ADR-003 (SQLite behind `Database`)

## Context

ADR-015 shipped `InMemorySessionStore` as the reference implementation of the augmented
`SessionStore` contract (lifecycle, per-session message sequence, checkpoints, resume), but
sessions, messages and checkpoints were lost on restart. The Wave 02-C scope is durable session
persistence over the existing `Database`/`Migrator` abstractions with no new packages and zero
runtime dependencies.

## Decision

1. **Migration `0002_sessions`** (`packages/infrastructure/src/migrations/0002-sessions.ts`,
   appended after `0001_baseline` in `infrastructureMigrations`, `down()` drops the tables):
   - `nexus_sessions(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, title TEXT,
     agent_id TEXT, provider_id TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL, metadata TEXT NOT NULL)`.
     `seq` is an AUTOINCREMENT rowid alias so `list()` returns deterministic insertion order
     (like `InMemorySessionStore`) and ids are never reordered or reused after deletion.
   - `nexus_session_messages(session_id TEXT NOT NULL, sequence INTEGER NOT NULL, id TEXT NOT NULL,
     role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL, run_id TEXT,
     correlation_id TEXT, causation_id TEXT, event_id TEXT, metadata TEXT,
     PRIMARY KEY (session_id, sequence))`.
     The composite primary key is the per-session sequence allocator and the ordering index.
   - `nexus_session_checkpoints(session_id TEXT NOT NULL, id TEXT NOT NULL, sequence INTEGER NOT
     NULL, created_at TEXT NOT NULL, state TEXT NOT NULL, metadata TEXT,
     PRIMARY KEY (session_id, id))`.
     Resume selects the latest checkpoint by `sequence`, breaking ties by insert order using the
     implicit `rowid` (matching the reference store's "last saved wins" behavior).
   - Indexes: `idx_nexus_sessions_status_seq(status, seq)`,
     `idx_nexus_session_messages_session_id(session_id, id)`,
     `idx_nexus_session_checkpoints_sequence(session_id, sequence)`.
   - `metadata` and `state` are JSON text; optional fields are `NULL` when absent. Child tables
     declare `REFERENCES nexus_sessions(id) ON DELETE CASCADE` to document ownership, but the
     store never relies on foreign-key enforcement (SQLite `foreign_keys` is off unless a
     connection enables it); session existence is validated explicitly inside every transaction.
2. **`SqliteSessionStore`** (`packages/infrastructure/src/session-store.ts`, exported from
   `@nexus/infrastructure`) implements `SessionStore` including the optional
   `listCheckpoints`/`saveCheckpoint`/`resume` methods plus `archive(id)`/`restore(id)`.
   It takes a `Database` (never `SqliteDatabase`) and an optional `now` clock, and mirrors
   `InMemorySessionStore` semantics, except for the JSON-clone differences listed under item 5:
   - `create` generates a UUID when no id is given, rejects an explicit empty/blank id
     (`invalid-session`), starts `active`, and rejects duplicate ids including soft-deleted ones
     (`conflict`).
   - `get` returns any stored descriptor including deleted; `list` returns non-deleted sessions in
     insertion order; `delete` soft-deletes and returns `true` only for a live session;
     `archive`/`restore` allow only `active <-> archived` (`invalid-transition` otherwise) and
     reject deleted sessions with `deleted`.
   - `appendMessage` validates the session first (`not-found`/`deleted`), then role and content
     (`invalid-message`), allocates `MAX(sequence) + 1` per session (starting at 1), stores the
     correlation fields and metadata, and bumps the session `updatedAt`.
   - `messages` / `listCheckpoints` return rows ordered by sequence (checkpoint ties by insert
     order) and reject missing/deleted sessions.
   - `saveCheckpoint` validates the session, non-empty unique per-session id (`conflict`),
     non-negative integer sequence that is non-decreasing per session (`invalid-checkpoint` with
     `latestSequence`), plain-object `state` and non-empty `createdAt`.
   - `resume` selects the checkpoint by id or the latest by sequence, uses `fromSequence` when
     given (overriding the checkpoint cursor), validates it as a non-negative integer
     (`invalid-options`), returns messages with `sequence > cursor`, the `nextSequence` the next
     append will receive, and the selected checkpoint when present.
3. **Transaction boundaries.** Every multi-statement write runs inside `db.transaction`
   (`BEGIN IMMEDIATE`): `create` (duplicate check + insert), `appendMessage` (existence check,
   sequence allocation, insert, `updatedAt` bump), `saveCheckpoint` (existence check, duplicate
   check, monotonicity check, insert), `delete`, `archive` and `restore`. Sequence allocation
   and validation are therefore atomic with the insert for a database writer, and a failed write
   leaves no partial state. Reads (`get`, `list`, `messages`, `listCheckpoints`, `resume`) use
   plain queries without an explicit transaction.
4. **Error mapping.** All failures are `SessionError` (`NEXUS_SESSION`). Domain validation uses the
   ADR-015 categories (`invalid-session`, `not-found`, `deleted`, `conflict`,
   `invalid-transition`, `invalid-message`, `invalid-checkpoint`, `invalid-options`). Any
   non-`SessionError` failure (including wrapped `DatabaseError` driver failures and nested
   transaction rejections) is wrapped as `SessionError` with `details.category:
   "persistence-failed"`, `details.operation` naming the store method, and the original error as
   `cause`; raw SQLite errors never escape the store. `persistence-failed` is listed in
   `docs/architecture/contracts.md` §3.
5. **Deep-clone semantics.** Stored JSON (`metadata`, `state`) is serialized on write and parsed
   on every read, so caller mutation of inputs or returned values cannot affect stored state.
   Unlike `structuredClone`, JSON round-tripping drops `undefined` object properties, cannot
   represent `Date`/`Map`/`Set`, and rejects circular references. `InMemorySessionStore` uses
   `structuredClone` and therefore accepts circular metadata, while `SqliteSessionStore` rejects
   circular metadata/state with the owning category (`invalid-session`, `invalid-message` or
   `invalid-checkpoint`) and `cause`. This is a deliberate, documented divergence; Wave 02-C does
   not change either runtime behaviour (a later parity decision may add explicit validation to the
   in-memory store or a cycle-tolerant encoder).
6. **Isolation.** Every query is scoped by `session_id` (or `id` for sessions); message sequences
   and checkpoint ids are per session, and the same checkpoint id may exist independently in two
   sessions.

## Consequences

- Sessions, messages, checkpoints and resume state survive process restarts and can be shared by
  several `SqliteDatabase` connections to the same file (write transactions serialize on
  `BEGIN IMMEDIATE`; sequence allocation stays unique per session).
- No contract change: the store implements existing `SessionStore` (including optional methods) in
  `@nexus/infrastructure`; `@nexus/contracts` and `@nexus/core` are untouched and the in-memory
  reference store remains the semantic baseline.
- Consistency notes (TOCTOU):
  - `resume` issues several reads (session, checkpoint, messages, next sequence) outside a
    transaction; under concurrent writers another connection could commit between them. Callers
    needing a single-writer snapshot must serialize externally or a future revision can wrap the
    read sequence in a transaction.
  - `SqliteDatabase` rejects nested/concurrent transactions on one connection instance, so two
    concurrent transactional store calls on the same `Database` instance surface as
    `persistence-failed` rather than corrupting sequences; separate connections serialize at the
    SQLite lock level (no busy timeout/retry is configured by `SqliteDatabase`).
  - There is no optimistic concurrency (`revision`/etag) yet; last write wins for status changes.
- The store is not yet registered as a `NexusModule`; composition belongs to a later Wave (the
  review's "SQLite session store as a NexusModule" follow-up).

## Follow-ups

- Register `SqliteSessionStore` behind a `NexusModule`/service key when session lifecycle wiring
  lands (requires a service-contract decision).
- Busy-timeout/retry policy and the read-transaction snapshot for `resume()` are delivered by
  ADR-023 (Wave 02-D); optimistic `revision` checks remain a future follow-up.
