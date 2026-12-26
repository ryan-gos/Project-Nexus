# Session Manager Contract Review

**Status:** Wave 01.1 review (proposals are Wave 02, not accepted yet)
**Owner:** A3 — Architecture Contract Engineer
**Contract:** `session` (currently 1.0.0 — see `packages/contracts/src/contract.ts:32`)
**Related:** [ADR-011](../adr/ADR-011-session-manager-contract-baseline.md), [ADR-006](../adr/ADR-006-adapter-abstractions.md), [dependency-graph.md](./dependency-graph.md)

> Everything marked **Proposed (Wave 02)** is a sketch only. No runtime code changes are made in Wave 01.1. All proposals below are additive and versioned.

## 1. Current state (what exists today)

| Symbol | Location | Notes |
| --- | --- | --- |
| `SessionRole` / `SessionRoles` | `packages/contracts/src/session.ts:1-3` | `system \| user \| assistant \| tool` |
| `SessionDescriptor` | `packages/contracts/src/session.ts:5` | `id`, `title?`, `agentId?`, `providerId?`, `createdAt`, `updatedAt`, `metadata` — **no `contractVersion`, no status, no workspace/owner** |
| `SessionMessage` | `packages/contracts/src/session.ts:15` | `id`, `sessionId`, `role`, `content: string`, `createdAt`, `metadata?` |
| `CreateSessionInput` | `packages/contracts/src/session.ts:24` | `id?`, `title?`, `agentId?`, `providerId?`, `metadata?` |
| `AppendMessageInput` | `packages/contracts/src/session.ts:32` | `role`, `content`, `metadata?` |
| `SessionStore` | `packages/contracts/src/session.ts:42` | `create`, `get`, `list`, `appendMessage`, `messages`, `delete` |
| `NEXUS_SESSION` code | `packages/contracts/src/errors.ts:11` | reserved code; **no `SessionError` subclass** |
| Session events | — | none exist |
| Persistence primitive | `packages/infrastructure/src/database.ts:19` | `Database` interface available to future stores |
| Session imports | — | `session.ts` imports nothing (zero coupling) |

**Summary:** Wave 01 defines a minimal append-only conversation store contract. There is no session lifecycle, no event/message correlation, no checkpoints, no resume/cursor, no multi-session isolation, and no sequencing or concurrency contract. No concrete store ships in Wave 01.

## 2. Gaps

### G-S1 — No session lifecycle or status
`SessionDescriptor` (`session.ts:5`) has only timestamps. There is no `status` (`active | archived | deleted`), no close/archive operation, and `delete` (`session.ts:48`) is a bare hard-delete returning `boolean`, with no soft-delete or retention semantics.

### G-S2 — No message/event correlation
`SessionMessage` (`session.ts:15`) has no `correlationId`, `causationId`, `runId`, `eventId`, or `parentId`. A message cannot be tied to the agent run or the `NexusEvent` that produced it, even though the event envelope already carries `correlationId`/`causationId` (`events.ts:4`). Session events themselves do not exist.

### G-S3 — No state persistence contract beyond messages
There is no `SessionState` / `SessionCheckpoint` type. Anything beyond the message list (agent scratch state, tool state, turn counters) has nowhere typed to live. `SessionDescriptor.metadata` (`session.ts:12`) is an untyped bag, not a versioned state contract.

### G-S4 — No checkpoints
No `checkpoint()` / `restore()` on `SessionStore`, no snapshot id, no sequence marker, and no way to recover a consistent prefix of a conversation after a crash or cancellation.

### G-S5 — No resume mechanism
`messages(sessionId)` (`session.ts:47`) returns the entire message list with no cursor, offset, limit, or "after sequence N" parameter. There is no `resume(sessionId)` that returns a bounded context window or the last checkpoint needed to continue a run.

### G-S6 — No multi-session isolation
`SessionStore` has no tenant/workspace/owner scope: no `workspaceId` on `SessionDescriptor`, no scoped `list(filter)` (it takes no arguments at `:45`), and no isolation guarantee between sessions. Concurrent writers to one session have no conflict detection (no version/etag/sequence check).

### G-S7 — No ordering/sequencing guarantee
Message order is implicit via `createdAt` (`session.ts:19`) which is not monotonic across concurrent appends. There is no per-session monotonic `sequence` number, and the store (not the caller) assigns `id` (`AppendMessageInput` at `:32` has no `id`), so callers cannot supply idempotency keys.

### G-S8 — Message content is string-only; tool role is untyped
`content: string` (`session.ts:19`) cannot carry structured tool calls/results, and the `tool` role (`session.ts:1`) has no `toolCallId` or `name` field to associate a tool result with its call.

### G-S9 — No dedicated error type and no contract-version gate
`NEXUS_SESSION` is reserved (`errors.ts:11`) but there is no `SessionError`. `SessionStore` has no factory/adapter boundary and no `contractVersion`, so there is no compatibility gate at store creation (unlike providers via `ProviderDescriptor.contractVersion` and `ProviderRegistry.create`).

## 3. Proposed contract shapes (Wave 02 — additive, `session@1.1.0`)

Sketches only. New fields are **optional** and new types are additive so existing `SessionStore` implementers and callers keep compiling. Adding **required** interface methods would be a major change — see §4.

```ts
// Proposed (Wave 02) — packages/contracts/src/session.ts (additive)

export type SessionId = string;
export type CheckpointId = string;

export const SessionStatuses = ["active", "archived", "deleted"] as const;
export type SessionStatus = (typeof SessionStatuses)[number];

/** Optional additive fields on SessionDescriptor. */
export interface SessionDescriptorExtensions {
  /** Owning workspace for isolation; absent = unscoped/global. */
  workspaceId?: string;
  status?: SessionStatus;
  /** Contract version the descriptor was written under (for store gates). */
  contractVersion?: SemVer;
  /** Optimistic-concurrency token incremented on each mutation. */
  revision?: number;
}

/** Optional additive fields on SessionMessage. */
export interface SessionMessageExtensions {
  /** Monotonic per-session sequence; primary ordering key. */
  sequence?: number;
  /** Links to the event/run that produced this message. */
  correlationId?: string;
  causationId?: string;
  runId?: string;
  /** Tool association for role === "tool". */
  toolCallId?: string;
  toolName?: string;
  /** Structured content parts (multimodal / tool calls). */
  parts?: readonly SessionContentPart[];
  /** Idempotency key so retries do not duplicate a message. */
  idempotencyKey?: string;
}

export interface SessionContentPart {
  type: "text" | "image" | "file" | "tool-call" | "tool-result";
  text?: string;
  uri?: string;
  mimeType?: string;
  toolCallId?: string;
  metadata?: Record<string, unknown>;
}

/** Opaque resumable snapshot of session state at a known sequence. */
export interface SessionCheckpoint {
  id: CheckpointId;
  sessionId: SessionId;
  /** Sequence of the last message included in the snapshot. */
  upToSequence: number;
  createdAt: string;
  /** Versioned, store-opaque state (agent scratch state, tool state, turn counts). */
  state: Record<string, unknown>;
  label?: string;
  metadata?: Record<string, unknown>;
}

export interface SessionListFilter {
  workspaceId?: string;
  agentId?: string;
  providerId?: string;
  status?: SessionStatus;
  limit?: number;
  offset?: number;
}

export interface MessagePage {
  messages: readonly SessionMessage[];
  /** Sequence to pass as `afterSequence` for the next page; absent when exhausted. */
  nextSequence?: number;
}

export interface ResumeView {
  descriptor: SessionDescriptor;
  messages: readonly SessionMessage[];
  /** Nearest checkpoint at or before the returned window, if any. */
  checkpoint?: SessionCheckpoint;
  /** Sequence the caller should continue after. */
  lastSequence: number;
}

/**
 * Optional capability interfaces. A store advertises support by implementing
 * them; callers feature-detect. This keeps SessionStore itself non-breaking.
 */
export interface SessionResumable {
  messagesAfter(sessionId: SessionId, afterSequence: number, limit?: number): Promise<MessagePage>;
  resume(sessionId: SessionId, options?: { maxMessages?: number }): Promise<ResumeView>;
}

export interface SessionCheckpointStore {
  checkpoint(sessionId: SessionId, input: { label?: string; state: Record<string, unknown> }): Promise<SessionCheckpoint>;
  latestCheckpoint(sessionId: SessionId): Promise<SessionCheckpoint | undefined>;
  restore(sessionId: SessionId, checkpointId: CheckpointId): Promise<SessionDescriptor>;
}

/** Optional methods added directly to SessionStore (all optional → non-breaking). */
export interface SessionStoreExtensions {
  listFiltered?(filter?: SessionListFilter): Promise<SessionDescriptor[]>;
  updateStatus?(sessionId: SessionId, status: SessionStatus): Promise<SessionDescriptor>;
  /** Optimistic concurrency: reject if current revision !== expectedRevision. */
  appendMessageIfRevision?(
    sessionId: SessionId,
    input: AppendMessageInput,
    expectedRevision: number,
  ): Promise<SessionMessage>;
}
```

**Error model (proposal):** add `SessionError extends NexusError` with code `NEXUS_SESSION` and optional `details.category` (`not-found | conflict | revision-mismatch | corrupt-state | checkpoint-failed | store-unavailable | internal`) plus `retryable`. Additive over the reserved code (`errors.ts:11`).

**New events (proposal, additive):** `nexus.session.created`, `nexus.session.updated`, `nexus.session.message.appended`, `nexus.session.checkpoint.created`, `nexus.session.resumed`, `nexus.session.deleted` under the `nexus.session.` namespace, with `{ sessionId, workspaceId?, agentId?, sequence?, revision?, correlationId?, error? }`.

**Isolation (proposal):** every store operation that takes a session id must scope to the caller's workspace when `workspaceId` is set; cross-workspace access returns `NotFoundError` (not `ConflictError`) so existence is not leaked. `resume()` never crosses session boundaries.

## 4. Compatibility and evolution notes

- **Interface method additions are breaking for implementers.** In TypeScript, adding a *required* method to `SessionStore` breaks every `implements SessionStore`. Therefore:
  - Optional new methods on `SessionStore` (`?`) and separate capability interfaces (`SessionResumable`, `SessionCheckpointStore`) are **minor** (1.0.0 → 1.1.0).
  - Promoting any optional method to **required** is a **major** bump (2.0.0) with the deprecation overlap window in `forward-compatibility.md` §7.
- **Field additions** to `SessionDescriptor`/`SessionMessage` are optional and therefore minor; update `ContractRegistry` (`contract.ts:32`), `DefaultCompatibilityMatrix` (`contract.ts:117`), `contracts.md` and `forward-compatibility.md`.
- **Store contract gate (proposal):** add an optional `SessionDescriptor.contractVersion` and check it at store creation (mirroring `ProviderRegistry.create`) using the **domain** version `ContractRegistry.session`, not global `CONTRACT_VERSION` (`version.ts:2`).
- **Dependency:** `session` imports only shared primitives (`version`, `errors`, `events`); it must **not** import `provider` or `agent` (references to `agentId`/`providerId` stay primitive strings). This keeps Agent → Session a one-way edge at most.
- **Durability:** a SQLite store implements `SessionStore` over the `Database` interface (`database.ts:19`) in a later package/module — core must not import `SqliteDatabase` (module-boundaries rule). Checkpoints and message appends should be atomic (`Database.transaction`).

## 5. Wave 02 follow-ups (not implemented here)

1. Add `SessionError` (NEXUS_SESSION) and session event types/payloads.
2. Add optional fields: `SessionDescriptor.{workspaceId,status,contractVersion,revision}`, `SessionMessage.{sequence,correlationId,causationId,runId,toolCallId,toolName,parts,idempotencyKey}`.
3. Add `SessionCheckpoint`, `SessionResumable`, `SessionCheckpointStore`, `SessionListFilter`, `MessagePage`, `ResumeView`.
4. Ship an in-memory `SessionStore` (tests) and a SQLite-backed store as a `NexusModule` that consumes the `Database` service.
5. Add contract tests: monotonic `sequence`, cursor pagination, checkpoint/restore round trip, workspace isolation (cross-workspace `NotFoundError`), revision-conflict behaviour.
