# ADR-035: Session↔agent bridge with tool policy filtering

- **Status:** Accepted
- **Date:** 2026-12-27
- **Wave:** 05 (H3 — Session↔Agent Integration)
- **Relates to:** ADR-015 (session runtime foundation), ADR-018 (SQLite session store), ADR-023 (SQLite concurrency hardening)

## Context

Wave 05 H3 needs to bridge a `SessionStore` and an `AgentAdapter` so an agent run can be scoped
to a session: resume history, use the last user message as the prompt, append the assistant
message, and save a checkpoint. Tool selection must be gated by a caller-supplied policy so the
CLI can restrict which tools an agent may invoke within a session.

The bridge lives in `packages/cli` (additive, no new packages, no runtime dependencies, no
contract changes). It depends on `@nexus/contracts` only: `SessionStore`, `AgentAdapter`,
`AgentRequest`, `AgentResponse`, `AgentRunOptions`, `SessionError`, `ErrorCodes`, `createId`.

## Decision

1. **`packages/cli/src/session/session-agent-bridge.ts`** — new module exporting:
   - `AgentToolSpec` (`id?`, `name`, `description?`, `parameters?`) — raw tool spec seen by the
     policy filter (distinct from `packages/contracts` `AgentToolSpec` which carries `permission`).
   - `AgentToolPolicy` (`when: "allow-all" | "deny-list" | "allow-list"` required; `tools?`,
     `allow?`, `deny?` string arrays). `undefined` policy = allow all. `deny` wins over `allow`.
   - `applyToolPolicy(tools, policy): AgentToolSpec[]` — exported filter function.
   - `runAgentInSession(input): Promise<RunAgentInSessionResult>` — session resolve/create,
     resume history, build `AgentRequest` from last user message, run agent, append assistant
     message, save checkpoint (`run-${messages.length}` deterministic id).

2. **`packages/cli/test/session-agent-bridge.test.ts`** — in-memory fake `SessionStore` +
   fake `AgentAdapter`; 16 test cases covering create-on-missing, not-found, append-before-
   checkpoint, deny/allow filtering, `historyCount` in context, deterministic checkpoint id,
   signal/timeout passthrough, error propagation, missing `saveCheckpoint`.

3. **Tool policy rules:**
   - `undefined` / `"allow-all"` → every tool passes.
   - `"deny-list"` → tools named in `policy.deny ?? policy.tools` are removed; others pass.
   - `"allow-list"` → only tools named in `policy.allow ?? policy.tools` pass.
   - `deny` wins over `allow` when both list the same tool.

4. **Error contract:** unknown `sessionId` throws `SessionError` with `code: NEXUS_SESSION`
   (`session.not-found`, category `not-found`). Store missing `saveCheckpoint` throws
   `SessionError` (`NEXUS_SESSION`, category `invalid-options`).

## Alternatives considered

- Put the bridge in `packages/core`: rejected — core must not import CLI-level policy
  concepts, and dependency direction (`contracts <- infrastructure <- core <- cli`) puts
  session↔agent orchestration in `cli`.
- Reuse `packages/contracts` `AgentToolPolicy.evaluate(spec)`: rejected — that interface is
  object-based (`evaluate` method); the bridge needs a plain function `applyToolPolicy` with
  declarative `when`/`allow`/`deny` fields, simpler for CLI configuration.

## Consequences

- Additive only: no version bumps, no new packages, no changes to `packages/contracts`.
- The bridge depends on `SessionStore.resume` and `SessionStore.saveCheckpoint` being present;
  it rejects with `SessionError` category `invalid-options` when a store lacks `saveCheckpoint`.
- Checkpoint id `run-${messages.length}` is deterministic but not unique across repeated runs
  on the same history length; callers needing unique ids should pass a custom checkpoint via
  the store directly.
