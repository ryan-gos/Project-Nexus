# Wave 02-C C3 — Runtime Hardening (D-B3..D-B6)

**Status:** Implemented
**Owner:** C3 — Runtime Hardening Engineer
**Branch:** `agent/c3-runtime-hardening` (base `main` `02b5a74`)
**Date:** 2026-12-26
**Decision:** [ADR-020](../architecture/adr/ADR-020-runtime-hardening.md)

## Scope

Wave 02-B acceptance findings D-B3..D-B6, fixed additively without changing contract versions,
public API signatures, package dependencies or existing behavior. Regression tests live in
`packages/core/test/runtime-hardening.test.ts`.

## Defect -> fix -> test mapping

| Defect | Fix | Files | Tests |
| --- | --- | --- | --- |
| **D-B3** `ProviderRuntime` accepted `registry: null` (and other non-object/incomplete registries) and later threw a raw `TypeError`. | Constructor validates options and requires a registry object exposing `has`, `list`, `create` functions; otherwise throws `ProviderError` `details.category = "invalid-request"`. | `packages/core/src/provider-runtime.ts` (`isProviderRuntimeRegistry`, `ProviderRuntime` constructor) | `D-B3 ProviderRuntime registry validation`: rejects `undefined`, `null`, `{}`, primitives, arrays and incomplete registries; accepts a valid structural registry and dispatches errors as `ProviderError`. |
| **D-B4** `AgentRuntime.run` never disposed its per-run adapter. | The run owns the adapter created via `AgentRegistry.create`. A run handle wrapper disposes it exactly once, awaited in a `finally` before `result()` settles (success, failure, cancel before start, cancel during run, timeout). Dispose failures are logged via `logger?.warn` and do not mask the run result or original error. `AgentRegistry` still never disposes adapters it creates; `AgentRuntime` never disposes provider adapters. | `packages/core/src/agent-runtime.ts` (`RunOwnedAgentRunHandle`, `AgentRuntime.run`) | `D-B4 per-run agent adapter ownership and disposal`: create/dispose counters across all settlement paths, repeated/concurrent `result()`, dispose-throws warning (success + failure), adapter without `dispose`, provider adapter dispose stays 0 until `ProviderRuntime.disposeAll()`. |
| **D-B5** `AgentTaskInput.metadata` was dropped. | `run()` merges `{ ...task.metadata, ...options.context?.metadata }` (explicit context wins) into `AgentExecutionContext.metadata` / `AgentRunOptions.context.metadata`; `task.metadata` is also exposed additively as `AgentRequest.options.metadata` when present. `request.options.tools` is unchanged. | `packages/core/src/agent-runtime.ts` (`AgentRuntime.run`), `packages/contracts/src/agent.ts` (doc comment on `AgentTaskInput.metadata`) | `D-B5 AgentTaskInput.metadata propagation`: task metadata in context + request options, explicit context override preserves other keys, no-metadata shape unchanged. |
| **D-B6** No exported `AgentError` category union. | Added `AgentErrorCategories` (`["invalid-transition", "cancelled", "timeout", "agent-failed", "tool-denied"] as const`) and `AgentErrorCategory` type in `errors.ts`; re-exported through the existing `export * from "./errors.js"`. | `packages/contracts/src/errors.ts` | `D-B6 AgentErrorCategories union`: exact tuple/unique values, source scan of `agent-runtime.ts` literal categories, real runtime paths emit all five categories. |

## Ownership rules (summary)

1. `AgentRegistry` owns factories only; it never disposes adapters returned by a successful `create()`, and `unregister()` does not dispose existing adapters (only a rejected create disposes its adapter).
2. A run created by `AgentRuntime.run` owns its per-run adapter; the adapter is disposed exactly once and `result()` settles only after disposal has been attempted.
3. `ProviderRuntime` owns provider adapters (`createAdapter` / `disposeAdapter` / `disposeAll`).
4. `AgentRuntime` and agent adapters never create, own or dispose provider adapters.

## Metadata rules (summary)

- Context metadata = `{ ...task.metadata, ...options.context?.metadata }` (explicit context keys override task keys).
- Request options metadata = `task.metadata` (when provided); request options tools stay `{ tools }`.
- No metadata supplied => `context.metadata` is `undefined` and `request.options` is `{ tools }`.

## Public API additions

- `@nexus/contracts`: `AgentErrorCategories`, `AgentErrorCategory` (additive).
- No other public exports added; no signatures removed; no contract version bump; no new packages or runtime dependencies.

## Known follow-ups / root-test impact

- `docs/architecture/contracts.md` §6 (agent runtime service paragraph) and §3 (`AgentError` row) are
  owned by the Architect and were not edited here; suggested text: document run-end adapter
  disposal, metadata merge rules and `AgentErrorCategories`.
- The Wave 02-B boundary test pins the documented `AgentError` category set literal; the new
  `AgentErrorCategories` export lives in `errors.ts`, which that test does not enumerate, so no
  root-test assertion is weakened or edited.
