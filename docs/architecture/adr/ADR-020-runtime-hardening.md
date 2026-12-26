# ADR-020: Runtime hardening (registry validation, adapter ownership, metadata, error categories)

- **Status:** Accepted
- **Date:** 2026-12-26
- **Wave:** 02-C (Platform Core, C3 — Runtime Hardening)
- **Contract:** `agent` / `errors` additive only (`agent@1.1.0` unchanged; new `AgentErrorCategories` / `AgentErrorCategory` export)
- **Related:** [ADR-005](./ADR-005-unified-nexus-error.md), [ADR-006](./ADR-006-adapter-abstractions.md), [ADR-013](./ADR-013-provider-runtime-contract-foundation.md), [ADR-014](./ADR-014-agent-runtime-contract-foundation.md), [ADR-016](./ADR-016-provider-runtime-service.md), [ADR-017](./ADR-017-agent-runtime-provider-port.md), `docs/wave-02b/acceptance-report.md` (D-B3..D-B6)

## Context

The Wave 02-B acceptance report left four follow-ups for the runtime owners:

- **D-B3** `ProviderRuntime` accepted a `null` registry and later threw a raw `TypeError`
  from `createAdapter` instead of `ProviderError` category `invalid-request`.
- **D-B4** `AgentRuntime.run` created a per-run adapter through `AgentRegistry.create` and never
  disposed it when the run settled; ownership was unspecified in ADR-017.
- **D-B5** `AgentTaskInput.metadata` was accepted by `AgentRuntime.run` but not propagated to
  `AgentExecutionContext.metadata` or the adapter-visible request.
- **D-B6** `AgentError` categories existed only in prose; there was no exported union constant
  alongside `ProviderErrorCategories`.

## Decision

1. **Registry validation (D-B3).** The `ProviderRuntime` constructor validates its options and
   requires a registry object exposing `has`, `list` and `create` functions. Missing, `null`,
   non-object or incomplete registries throw `ProviderError` with
   `details.category = "invalid-request"` at construction time, so no later call can fail with a raw
   `TypeError`. A structural registry still satisfies the contract (no new import edge).
2. **Adapter ownership and run-end disposal (D-B4).**
   - `AgentRegistry` owns factories only. It never disposes adapters created from them on
     `create()` success or `unregister()`; it disposes only an adapter rejected during
     `create()` validation.
   - `AgentRuntime.run` creates a per-run adapter and **the run owns that adapter**. The returned
     handle disposes the adapter exactly once when the run settles (success, adapter failure,
     cancel before start, cancel during run, timeout). `handle.result()` settles only after
     `adapter.dispose()` has been attempted (awaited in a `finally` path).
   - Disposal failures are logged with `logger?.warn` and never mask the run result: a successful
     run still resolves with its response, and a failed/cancelled/timed-out run still rejects with
     its original `AgentError`. Repeated or concurrent `result()` calls share one promise and one
     disposal attempt; double settlement is a no-op.
   - `ProviderRuntime` owns provider adapters (`createAdapter` / `disposeAdapter` /
     `disposeAll`). `AgentRuntime` and agents **never** create, own or dispose provider adapters;
     they only receive the structural `AgentProviderPort`.
3. **Metadata propagation (D-B5).** `AgentRuntime.run` merges
   `{ ...task.metadata, ...options.context?.metadata }` so explicit context metadata overrides
   task metadata. When either source is present the merged object is placed on
   `AgentExecutionContext.metadata` (and therefore on `AgentRunOptions.context.metadata`).
   When `AgentTaskInput.metadata` is present it is also exposed additively on
   `AgentRequest.options.metadata`; `AgentRequest.options.tools` keeps its existing shape.
   With neither source, `context.metadata` stays `undefined` and `request.options` remains
   `{ tools }`.
4. **Agent error category union (D-B6).** `packages/contracts/src/errors.ts` exports
   `AgentErrorCategories = ["invalid-transition", "cancelled", "timeout", "agent-failed", "tool-denied"] as const`
   and `type AgentErrorCategory = (typeof AgentErrorCategories)[number]` (additive, re-exported
   through the existing `export * from "./errors.js"`). The values match every category thrown by
   `AgentError` in core and the prose in `docs/architecture/contracts.md` §3/§6.

## Consequences

- Constructor misuse fails fast with a structured `ProviderError`, not a `TypeError`.
- Long-lived runtimes no longer leak per-run adapter resources; ownership rules are explicit:
  run owns agent adapter, `ProviderRuntime` owns provider adapters, registry owns factories.
- Adapters can observe task metadata through both request options and execution context; explicit
  runtime context metadata remains authoritative.
- Consumers can exhaustively switch on `AgentErrorCategory` the same way they do for provider
  errors; no error code, contract version or existing export changed.
- Disposal of a per-run adapter happens on `result()` settlement; a caller that never calls
  `result()` never starts or settles the run (unchanged controller semantics).
