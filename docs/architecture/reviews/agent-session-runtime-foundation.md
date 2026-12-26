# Agent & Session Runtime Foundation — Wave 02-A (A3)

**Status:** Implemented (additive contract foundation + minimal runnable skeletons)
**Owner:** A3 — Agent & Session Contract Foundation Engineer
**ADRs:** [ADR-014](../adr/ADR-014-agent-runtime-contract-foundation.md),
[ADR-015](../adr/ADR-015-session-runtime-contract-foundation.md)
**Contracts:** `agent` (`packages/contracts/src/agent.ts`), `session`
(`packages/contracts/src/session.ts`), errors in `packages/contracts/src/errors.ts`
**Runtime:** `packages/core/src/agent-runtime.ts`, `packages/core/src/session-runtime.ts`
**Baselines:** [ADR-010](../adr/ADR-010-agent-runtime-contract-baseline.md),
[ADR-011](../adr/ADR-011-session-manager-contract-baseline.md)

## 1. Scope of this change

- Additive-only contract members. No existing declaration was removed or renamed; every new
  interface field and `SessionStore` method is optional (the additive-only snapshot in
  `tests/wave-01.1-contracts.test.ts` stays green).
- New `AgentError` and `SessionError` subclasses over the already-reserved `NEXUS_AGENT` /
  `NEXUS_SESSION` codes; no new error codes.
- Minimal runnable skeletons in `@nexus/core`: one state machine and one in-memory store/resume
  reference. This is **not** a full orchestrator: no registry, no event emission, no tool execution,
  no persistence.
- `ContractRegistry` / `DefaultCompatibilityMatrix` and `contract.ts` / `version.ts` are
  untouched here (A1 owns version registry/gate).

## 2. Agent run lifecycle

```text
              result() + adapter start
   created ───────────────────────────► running ──► succeeded   (terminal)
      │                                   │   └──► failed        (terminal)
      │ cancel() before start            ├──────► cancelled     (terminal)
      ▼                                   │        ▲
   cancelled  (terminal)                  └─ cancel() / timeoutMs / external abort
```

| From | Allowed to |
| --- | --- |
| `created` | `running`, `cancelled` |
| `running` | `succeeded`, `failed`, `cancelled` |
| `succeeded` | *(terminal)* |
| `failed` | *(terminal)* |
| `cancelled` | *(terminal)* |

Semantics enforced by `AgentRunController` / `createAgentRun`:

| Situation | State result | `result()` rejection (`AgentError`, code `NEXUS_AGENT`) |
| --- | --- | --- |
| Adapter resolves a valid `AgentResponse` | `succeeded` | — resolves the response |
| `cancel(reason?)` before `result()` | `created -> cancelled` | `details.category: "cancelled"` (+ optional `reason`) |
| `cancel(reason?)` while running | `running -> cancelled`, signal aborted | `details.category: "cancelled"` (+ optional `reason`) |
| `timeoutMs` elapsed while running | `running -> cancelled`, signal aborted | `details.category: "timeout"` |
| External `AbortSignal` aborts | `running -> cancelled` (or `created -> cancelled`) | `details.category: "cancelled"` |
| Adapter throws or rejects | `running -> failed` | `details.category: "agent-failed"`, `cause` preserved |
| Adapter returns an invalid response | `running -> failed` | `details.category: "agent-failed"` |
| `cancel()` after a terminal state | unchanged | no-op |
| Invalid/unknown transition | throws `AgentError` | `details { from, to, category: "invalid-transition" }` |

```mermaid
stateDiagram-v2
  [*] --> created
  created --> running: result()
  created --> cancelled: cancel() before start
  running --> succeeded: adapter resolves valid response
  running --> failed: adapter throws / rejects / invalid response
  running --> cancelled: cancel() / timeoutMs / external abort
  succeeded --> [*]
  failed --> [*]
  cancelled --> [*]
```

## 3. Session lifecycle

```text
   active ◄──────► archived
     │               │
     └───────┬───────┘
             ▼
          deleted  (terminal)
```

| From | Allowed to |
| --- | --- |
| `active` | `archived`, `deleted` |
| `archived` | `active`, `deleted` |
| `deleted` | *(terminal)* |

`InMemorySessionStore` rules:

| Operation | Missing session | Deleted session |
| --- | --- | --- |
| `get` | returns `undefined` | returns descriptor with `status: "deleted"` |
| `list` | — | excluded (returns active + archived, insertion order) |
| `delete` | returns `false` | returns `false` (first delete returns `true`) |
| `appendMessage`, `messages`, `saveCheckpoint`, `listCheckpoints`, `resume` | `SessionError` category `not-found` | `SessionError` category `deleted` |
| `archive`, `restore` | `SessionError` category `not-found` | `SessionError` category `deleted` |

Other invariants:

- Message `sequence` is per-session, starts at 1 and increments by 1 per append; `messages()` is
  ordered by `sequence`.
- Checkpoint sequences must be non-negative integers and non-decreasing per session; checkpoint ids
  are unique per session; `state` must be a plain object.
- `resume(sessionId, { checkpointId?, fromSequence? })` returns the session, the checkpoint (by id
  or latest by sequence), messages with `sequence > cursor` and `nextSequence`.
- Invalid transitions throw `SessionError` with `details { from, to, category:
  "invalid-transition" }`.

```mermaid
stateDiagram-v2
  [*] --> active
  active --> archived: archive()
  archived --> active: restore()
  active --> deleted: delete()
  archived --> deleted: delete()
  deleted --> [*]
```

## 4. Isolation rules

- Every session operation is scoped by session id: messages, checkpoints, the next sequence counter
  and status of session A are never visible from session B.
- `resume(sessionId, { checkpointId })` only resolves checkpoints stored on that session; a
  checkpoint id belonging to another session yields `SessionError` category `not-found`.
- The same checkpoint id may exist independently in different sessions (ids are per-session).
- Deleting or archiving one session never changes another session's data or listing.
- The store deep-clones descriptors, messages and checkpoints on write and on read: mutating an
  input object after a call, or mutating a returned object, cannot change stored state.

## 5. Dependency rules

- `packages/contracts/src/session.ts` imports nothing.
- `packages/contracts/src/agent.ts` imports only `logger`, `provider` and `version` — all
  `import type` (the existing type-only edge to `provider` is kept).
- `packages/core/src/agent-runtime.ts` imports only `@nexus/contracts`. **The agent runtime does
  not manage provider lifecycle**: it imports no provider adapter/factory/registry/lifecycle code.
- `packages/core/src/session-runtime.ts` imports only `@nexus/contracts`. **Session does not depend
  on concrete agent or provider implementations**; cross-domain references (`agentId`,
  `providerId`, `runId`) stay primitive strings.
- No new packages, no runtime dependencies, no changes to `provider.ts`, `contract.ts`,
  `version.ts`, workspace, kernel, config or registry code.

## 6. Tests

| Area | File | Coverage |
| --- | --- | --- |
| Contract additions / import direction | `packages/contracts/test/runtime-contracts.test.ts` | `AgentError`/`SessionError` codes/serialization, new declarations, optional fields, baseline store/descriptor compatibility, `session.ts` import-free, `agent.ts` type-only imports |
| Agent run state machine + controller | `packages/core/test/agent-runtime.test.ts` | valid/invalid transitions, unknown states, success, cancel before/during/after terminal, timeout, external abort, adapter failure with cause, invalid response |
| Session lifecycle + store | `packages/core/test/session-runtime.test.ts` | transitions, create/get/list, defensive copies, archive/restore/delete, sequence assignment, correlation fields, checkpoint integrity and validation, resume variants, multi-session isolation, baseline compatibility |

Acceptance: `npm run verify` (format:check, lint, build, typecheck, test) passes in the A3 worktree.
