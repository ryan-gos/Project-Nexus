# Session↔agent bridge (Wave 05 H3)

## Purpose

Bridge a `SessionStore` and an `AgentAdapter` so an agent run executes within a session:
resume history, use the last user message as the prompt, run the agent, append the assistant
message, and save a checkpoint. Tool selection is gated by a caller-supplied policy.

## Files

- `packages/cli/src/session/session-agent-bridge.ts` — implementation
- `packages/cli/test/session-agent-bridge.test.ts` — tests (fake store + fake agent)
- `docs/architecture/adr/ADR-035-session-agent-bridge.md` — architecture decision

## API

### `applyToolPolicy(tools, policy?): AgentToolSpec[]`

Filters `tools` through `policy`. Rules:

| `when` | Behavior |
|--------|----------|
| `undefined` / `"allow-all"` | Every tool passes |
| `"deny-list"` | Remove tools in `policy.deny ?? policy.tools` |
| `"allow-list"` | Keep only tools in `policy.allow ?? policy.tools` |

`deny` wins over `allow`: a tool in both lists is removed.

### `runAgentInSession(input): Promise<RunAgentInSessionResult>`

Input: `{ store, agent, sessionId?, title?, policy?, createIfMissing?, tools?, signal?, timeoutMs? }`

1. `sessionId` given → `store.get`; `undefined` ⇒ `SessionError` `NEXUS_SESSION` `not-found`.
   Not given and `createIfMissing !== false` → `store.create({ title })`.
2. `store.resume(sessionId)` → messages (`resumeResult.messages ?? []`).
3. Build `AgentRequest{ input: last user msg content, sessionId,
   options: { tools: applyToolPolicy(tools, policy) } }`.
4. Run agent with `AgentRunOptions{ signal, timeoutMs,
   context: { runId, agentId, sessionId, signal, metadata: { historyCount } } }`.
5. Append assistant message (`role: "assistant"`, `content: response.output`).
6. Save checkpoint `{ id: "run-${messages.length}", sessionId, sequence, createdAt,
   state: { lastFinishReason } }`.

Returns `{ sessionId, response, appended, checkpoint }`.

## Test counts

`packages/cli/test/session-agent-bridge.test.ts` — 16 test cases:
- `applyToolPolicy`: 7 (undefined/allow-all, deny-list, deny-list via tools, allow-list, allow-list via tools, deny-wins ×2)
- `runAgentInSession`: 9 (create-on-missing, no-create, not-found, existing-session, append-before-checkpoint, deterministic checkpoint id, filtered tools, historyCount in context, last-user-message prompt, empty prompt, signal/timeout passthrough, error propagation, return shape, metadata passthrough, missing saveCheckpoint)

## Commands

```
npm run build
node --disable-warning=ExperimentalWarning --test packages/cli/test/session-agent-bridge.test.ts
npm run verify
npm run format
git commit -m "feat(session): agent-in-session bridge with tool policy filtering (Wave 05 H3)"
```
