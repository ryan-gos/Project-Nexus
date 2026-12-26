# ADR-007: Explicit kernel and module lifecycle

- **Status:** Accepted
- **Date:** 2026-12-26
- **Overview IDs:** D5

## Context

Startup and shutdown order, failure handling and observability must be deterministic across
modules and tests.

## Decision

- Kernel states (`packages/core/src/lifecycle.ts` `LifecycleMachine`):
  `created -> initializing -> initialized -> starting -> running -> stopping -> stopped`, with
  `failed` reachable from `initializing`/`initialized`/`starting`/`running`/`stopping`; `stopped` is
  terminal; `stop()` is allowed from `created` (directly to `stopped`), `initialized`, `running` and
  `failed`.
- Module states: `registered -> initializing -> initialized -> starting -> active -> stopping ->
  stopped`, plus `failed` (can move to `stopping`/`stopped`).
- `ModuleRegistry.resolveOrder()` computes a deterministic topological order (ties by registration
  order) and rejects cycles; dependencies must already be registered.
- `NexusKernel.initialize()`/`start()` run modules in order, `stop()` runs `stop` (for initialized/
  active modules) and `dispose` in reverse order; module context is created once per module and
  carries `logger`, `config`, `events`, `services`, `diagnostics`, `metrics`.
- Failure semantics: init/start failure marks module and kernel `failed`, emits
  `nexus.core.module.failed` and `nexus.core.kernel.failed`, rejects with `ModuleError`. Stop
  failures are collected, diagnostics captured, and one aggregate `NexusError` (`NEXUS_LIFECYCLE`,
  `details.errors`) is thrown after the kernel reaches `stopped`.

## Consequences

- Modules register before `initialize()`; late registration throws `LifecycleError`.
- Tests create a fresh kernel per scenario; `stopped` cannot be restarted.
- Shutdown always attempts `dispose()`, so resources do not leak on partial startup.
