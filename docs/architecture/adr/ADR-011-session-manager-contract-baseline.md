# ADR-011: Session manager contract baseline

- **Status:** Accepted
- **Date:** 2026-12-26
- **Wave:** 01.1 (Stabilization & Hardening)
- **Contract:** `session` (1.0.0 baseline; additive 1.1.0 proposals for Wave 02)

## Context

Wave 01 defined a minimal append-only conversation store: `SessionDescriptor`, `SessionMessage`,
`CreateSessionInput`, `AppendMessageInput` and `SessionStore` (`packages/contracts/src/session.ts`),
with no concrete store. There is no session lifecycle/status, no message-event correlation, no
checkpoints, no resume or cursor pagination, no ordering/idempotency guarantee, no multi-session
isolation, no `SessionError` (only the reserved `NEXUS_SESSION` code) and no contract-version gate.
A `Database` interface already exists in `@nexus/infrastructure` for future SQLite stores.

## Decision

1. **Adopt the Wave 01 session contract as the baseline** and keep it unchanged: `SessionRole`,
   `SessionDescriptor`, `SessionMessage`, `CreateSessionInput`, `AppendMessageInput`,
   `SessionStore`.
2. **Extend additively (minor bump `session@1.1.0`) in Wave 02** with proposed shapes:
   - Lifecycle/identity: optional `SessionDescriptor.{workspaceId, status, contractVersion, revision}`;
     `SessionStatus` = `active | archived | deleted`.
   - Ordering/correlation: optional `SessionMessage.{sequence, correlationId, causationId, runId,
     toolCallId, toolName, parts, idempotencyKey}` with a monotonic per-session `sequence`.
   - Checkpoints/resume: `SessionCheckpoint`, `SessionResumable` (`messagesAfter`, `resume`),
     `SessionCheckpointStore` (`checkpoint`, `latestCheckpoint`, `restore`), `SessionListFilter`,
     `MessagePage`, `ResumeView`.
   - Errors: add `SessionError` (code `NEXUS_SESSION`, additive subclass) with `details.category`.
   - Isolation: workspace-scoped operations; cross-workspace access returns `NotFoundError`;
     optimistic concurrency via `revision`.
3. **New store methods are optional or live in separate capability interfaces**, never required on
   `SessionStore` in a minor release (adding required interface methods breaks implementers).
4. **Reserve `nexus.session.*`** for runtime session events (created/updated/message appended/
   checkpoint created/resumed/deleted).
5. **Direction constraint:** `session` imports only shared primitives and never `provider` or
   `agent`; `agentId`/`providerId` stay primitive identifiers so persistence layers do not import
   domain types.

## Consequences

- Existing `SessionStore` implementers keep compiling; new capabilities are optional or separate
  interfaces. Promoting a proposed method to required is a major bump (2.0.0) with the deprecation
  overlap window.
- Durable stores (in-memory for tests, SQLite later) implement these contracts behind the `Database`
  interface (`@nexus/infrastructure`) as a `NexusModule`; core never imports `SqliteDatabase`.
- Checkpoints give agent runs a deterministic resume point across cancellation/failure without
  coupling agent and session contracts.
- Review detail and gap evidence: `docs/architecture/reviews/session-contract-review.md`.
