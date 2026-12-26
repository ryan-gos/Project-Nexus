# ADR-015: Session runtime contract foundation

- **Status:** Accepted
- **Date:** 2026-12-26
- **Wave:** 02-A (Contract Infrastructure & Runtime Foundation)
- **Contract:** `session` (additive extensions; 1.0.0 baseline members unchanged)

## Context

ADR-011 adopted the Wave 01 append-only `SessionStore` contract and proposed additive Wave 02
shapes, but nothing runnable existed: `SessionDescriptor` had no lifecycle status, messages had no
ordering or correlation fields, there were no checkpoints or resume mechanism, no `SessionError`
over the reserved `NEXUS_SESSION` code, and no reference store to pin down isolation and ordering
semantics.

## Decision

1. **Add `SessionError`** (`packages/contracts/src/errors.ts`) extending `NexusError` with code
   `ErrorCodes.SESSION` (`NEXUS_SESSION`, already reserved). Failures are classified through
   `details.category`; no new error codes are introduced.
2. **Add additive session contract members** (`packages/contracts/src/session.ts`), keeping every
   Wave 01 member intact and `session.ts` import-free:
   - `SessionStatuses` / `SessionStatus` = `active | archived | deleted`; optional
     `SessionDescriptor.status?: SessionStatus` (absent is treated as `active`).
   - Optional `SessionMessage` fields: `sequence?`, `runId?`, `correlationId?`,
     `causationId?`, `eventId?`; matching optional correlation fields on `AppendMessageInput` so
     callers can supply them.
   - `SessionCheckpoint` (`id`, `sessionId`, `sequence`, `createdAt`, `state`, optional
     `metadata`), `ResumeOptions` (`checkpointId?`, `fromSequence?`) and `ResumeResult`
     (`session`, optional `checkpoint`, `messages`, `nextSequence`).
   - Optional `SessionStore` methods only: `listCheckpoints?`, `saveCheckpoint?`, `resume?`.
     The six Wave 01 methods stay required and unchanged.
   - Reserved event names `SessionEventTypes` = `nexus.session.created | archived |
     message.appended | checkpoint.saved | resumed` (not emitted yet).
3. **Ship a minimal runnable skeleton** in `packages/core/src/session-runtime.ts`, exported from
   `@nexus/core`:
   - `SessionStateTransitions`, `isSessionStatus`, `assertSessionTransition(from, to)`,
     `SessionStateMachine`. Allowed edges: `active <-> archived`, `active|archived -> deleted`;
     `deleted` is terminal. Invalid or unknown states throw `SessionError` with
     `details { from, to, category: "invalid-transition" }`.
   - `InMemorySessionStore` implementing `SessionStore` plus checkpoints and resume:
     - `create` generates a UUID when no id is supplied, starts `active`, and rejects duplicate ids
       (`conflict`).
     - `list` returns non-deleted sessions (active and archived) in insertion order; `get`
       returns a descriptor for any stored session including deleted ones.
     - `delete` soft-deletes (status `deleted`) and returns `true` only for a live session.
     - `archive` / `restore` transition between `active` and `archived`.
     - `appendMessage` assigns a per-session monotonic sequence starting at 1, stores correlation
       fields and bumps `updatedAt`; `messages` returns messages ordered by sequence.
     - `appendMessage`, `messages`, `saveCheckpoint`, `listCheckpoints` and `resume` reject
       missing sessions (`not-found`) and deleted sessions (`deleted`) with `SessionError`.
     - `saveCheckpoint` requires an existing live session, a non-empty id, a plain-object state, a
       non-negative integer sequence that is non-decreasing per session, and unique per-session
       checkpoint ids.
     - `resume` returns the session, the selected checkpoint (by id or the latest by sequence), the
       messages with `sequence > cursor` (cursor = checkpoint sequence unless `fromSequence` is
       given) and `nextSequence` (the sequence the next append will receive).
     - Stored descriptors, messages and checkpoints are deep-cloned on write and read, so caller
       mutation cannot corrupt store state. Messages, checkpoints and sequences are isolated per
       session.
4. **Dependency rule:** `session.ts` imports nothing; `session-runtime.ts` imports only
   `@nexus/contracts`. Session never depends on concrete agent or provider implementations, and
   `agentId` / `providerId` / `runId` stay primitive identifiers.
5. **Versioning:** all additions are additive optional members or new exports. Bumping the domain
   version in `ContractRegistry` / `DefaultCompatibilityMatrix` and any contract-version gate is
   tracked separately (A1) and is intentionally not part of this change.

## Consequences

- Existing `SessionStore` implementers keep compiling; a descriptor without `status` or a message
  without `sequence` remains valid.
- The in-memory store is a reference implementation for ordering, isolation, checkpoints and resume;
  a durable SQLite store can later implement the same contract over `Database` as a `NexusModule`.
- Workspace scoping, optimistic concurrency (`revision`) and event emission remain future work.
- Review detail and gap evidence: `docs/architecture/reviews/session-contract-review.md`,
  `docs/architecture/reviews/agent-session-runtime-foundation.md`.
