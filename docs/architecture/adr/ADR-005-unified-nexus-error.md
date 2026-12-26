# ADR-005: Unified `NexusError` error model

- **Status:** Accepted
- **Date:** 2026-12-26
- **Overview IDs:** D6

## Context

Logs, diagnostics, events and the CLI must share one serializable error shape with stable codes so
failures can be handled and searched uniformly.

## Decision

- `NexusError` (`packages/contracts/src/errors.ts`) carries stable `code` from `ErrorCodes`
  (`NEXUS_*`), optional `details`, `moduleId`, `retryable`, and standard `cause`.
- Concrete subclasses: `ValidationError`, `NotFoundError`, `ConflictError`, `LifecycleError`,
  `ConfigError`, `ModuleError`, `ProviderError`, `WorkspaceError`, `DatabaseError`,
  `MigrationError`, `ContractError`, `DependencyError`. `NEXUS_AGENT`, `NEXUS_SESSION`,
  `NEXUS_EVENT`, `NEXUS_UNKNOWN` are reserved/base codes.
- `toNexusError(value, fallbackCode)` normalizes foreign throws; `toJSON()` produces
  `SerializedNexusError` (with cause chain) used by logs, diagnostics and event payloads.
- Lint forbids raw-string throws and `new Error(...)` in package source (`no-throw-raw-string`,
  `nexus-error`). `EventBus` isolates handler failures; the kernel wraps module failures in
  `ModuleError` and aggregates stop errors into one `NEXUS_LIFECYCLE` error.

## Consequences

- Adding an error code is a minor change; changing a code's meaning is major.
- Cross-boundary errors are always serializable data; `cause` is preserved end to end.
- Agent/session adapters use the reserved codes until dedicated subclasses are added.
