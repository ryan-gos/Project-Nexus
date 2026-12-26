# Architecture Overview

**Status:** Wave 01 baseline (v0.1)
**Owner:** Architect
**Audience:** all contributors to Project Nexus

## 1. Purpose

Nexus is a modular runtime that lets agents, model providers and workspaces be composed behind stable, versioned interfaces. Wave 01 freezes the baseline below; later waves extend it through the documented extension points instead of altering the dependency structure.

## 2. Baseline decisions

| ID | Decision | Rationale |
| --- | --- | --- |
| D1 | TypeScript 5.9 on Node.js >= 24, ESM, strict mode, erasable syntax only | Native type stripping runs the `node:test` suites directly from `.ts`; the CLI runs from emitted `dist/`; only `tsc -b` emits `dist/`. |
| D2 | Zero runtime dependencies | Deterministic builds and audits; Node built-ins cover everything needed in Wave 01 (fs, crypto, test, sqlite). |
| D3 | Contracts-first monorepo: `contracts <- infrastructure <- core <- cli` | One-way dependencies make boundaries testable and enforceable by lint. |
| D4 | Everything crossing a boundary is versioned | Providers, config files, workspace manifests and events carry a semantic version. |
| D5 | Explicit lifecycle for the kernel and for modules | Startup/shutdown order and failure semantics are deterministic and observable. |
| D6 | Errors are typed data (`NexusError` with stable `code`) | Diagnostics, logs and CLI exit handling share one error model. |
| D7 | Adapters for volatile integrations (providers, agents, sessions, database, log sinks, config stores) | Core never imports a vendor SDK; vendors plug in through factories/adapters. |
| D8 | SQLite through `node:sqlite` behind the `Database` interface | Verifiable migrations without external services; swap the driver later without touching modules. |
| D9 | Configuration is a flat dotted-key snapshot with schema version | Simple precedence (defaults < store < env), easy validation and migration. |

Each baseline decision is recorded as an ADR: see `docs/architecture/adr/README.md` (ADR-001…ADR-008).

## 3. Package layers

```
┌──────────────────────────────────────────────────────────────┐
│ @nexus/cli        commands: init | status | migrate | doctor │
├──────────────────────────────────────────────────────────────┤
│ @nexus/core       kernel · lifecycle · modules · event bus    │
│                   config service · workspace · providers      │
├──────────────────────────────────────────────────────────────┤
│ @nexus/infrastructure  logger · config store · database ·     │
│                        migrations · diagnostics · metrics     │
├──────────────────────────────────────────────────────────────┤
│ @nexus/contracts  types · error model · event patterns ·      │
│                   version + compatibility rules               │
└──────────────────────────────────────────────────────────────┘
```

Imports only point upward in this diagram (cli -> core -> infrastructure -> contracts).

## 4. Runtime model

### 4.1 Kernel

`NexusKernel` (`packages/core/src/kernel.ts`) owns one instance of every core service and exposes them as properties and as services in the kernel `ServiceContainer`:

| Service key | Instance |
| --- | --- |
| `nexus.core.kernel` | the kernel itself |
| `nexus.core.config` | `ConfigService` |
| `nexus.core.events` | `EventBus` |
| `nexus.core.diagnostics` | `DiagnosticCollector` |
| `nexus.core.metrics` | `MetricsRegistry` |
| `nexus.core.modules` | `ModuleRegistry` |
| `nexus.core.workspaces` | `WorkspaceService` |
| `nexus.core.providers` | `ProviderRegistry` |

Lifecycle state machine (`packages/core/src/lifecycle.ts`):

```
created -> initializing -> initialized -> starting -> running -> stopping -> stopped
                |              |            |           |          |
                +--------------+------------+-----------+-----------> failed -> stopping -> stopped
```

- `initialize()` creates each module context once, then calls `init(context)` in dependency order (topological, ties broken by registration order). Modules registered after initialization starts are rejected.
- `start()` calls `start(context)` in dependency order and requires an `initialized` kernel.
- `stop()` calls `stop(context)` then `dispose()` in reverse dependency order. Modules in `registered` or `failed` skip `stop(context)` but still have `dispose()` called. Stop errors are collected; remaining modules still stop; the kernel ends in `stopped` and then throws one aggregate `NexusError` (`NEXUS_LIFECYCLE`) with serialized errors in `details.errors`.
- `stop()` before initialization (`created`) goes straight to `stopped` and emits `nexus.core.kernel.stopped` without touching modules. `stop()` is allowed from `initialized`, `running` and `failed`; while a module fails during shutdown the kernel is in `stopping` and the affected module becomes `failed` (the kernel still reaches `stopped` afterwards).
- A failure during init/start marks the failing module `failed`, marks the kernel `failed`, emits `nexus.core.module.failed` and `nexus.core.kernel.failed`, and rejects with a `ModuleError`. `stop()` remains allowed and cleans up already-initialized modules.
- `stopped` is terminal for a kernel instance; create a new kernel to restart.

### 4.2 Modules

A runtime module is any object implementing `NexusModule` from `@nexus/contracts`:

```ts
export interface NexusModule {
  readonly descriptor: ModuleDescriptor; // id, version, dependencies, provides, contractVersion
  init?(context: ModuleContext): void | Promise<void>;
  start?(context: ModuleContext): void | Promise<void>;
  stop?(context: ModuleContext): void | Promise<void>;
  dispose?(): void | Promise<void>;
}
```

`ModuleContext` carries `moduleId`, a child `logger`, the read-only `config`, the `events` publisher, the `services` registry, `diagnostics` and `metrics`. Core features are expected to be delivered as modules in later waves; Wave 01 ships the registry, lifecycle and a verified test module.

### 4.3 Events

`EventBus` delivers `NexusEvent` envelopes (`id`, `type`, `source`, `timestamp`, `contractVersion`, `payload`, optional `correlationId`/`causationId`) to subscribers in registration order, awaiting async handlers. Patterns: exact, `*` for one segment, `**` for the remaining segments. A throwing handler is isolated: the error is normalized to `NEXUS_EVENT`, logged, recorded in diagnostics, passed to `EventBusOptions.onError`, and remaining handlers still run. Emitting never rejects because of a handler failure.

### 4.4 Configuration

`ConfigService` computes one flat snapshot: `defaults` then `ConfigStore` values then `NEXUS_*` environment values (later sources override earlier ones). Consumers either read keys directly or validate typed sections through `ConfigSectionDefinition<T>`; validated sections are cached and re-validated after `set()`.

### 4.5 Workspace

A workspace is a directory containing `nexus.workspace.json` (versioned manifest) and a `files/` subtree. `WorkspaceService` creates/opens workspaces; `Workspace` reads/writes/lists/removes files. Any path that resolves outside `files/` is rejected with `WorkspaceError`. Manifest schema majors other than 1 are rejected.

### 4.6 Providers, agents and sessions

Wave 01 defines the adapter contracts only:

- `ProviderFactory.create(config, context) -> ProviderAdapter`, described by `ProviderDescriptor` (`id`, `version`, `contractVersion`, `capabilities`, optional `deprecated`). `ProviderRegistry` validates ids, rejects duplicates, validates adapter descriptors and their capability lists, and checks the provider's `contractVersion` against the current contract.
- `CapabilitySet` implements capability detection: `supports(id, minVersion)` and `require(id, minVersion)`.
- `AgentFactory`/`AgentAdapter`, `AgentRequest`/`AgentResponse`, `AgentDescriptor` model agent execution.
- `SessionDescriptor`, `SessionMessage`, `SessionStore` model conversation persistence; no concrete store ships in Wave 01.

## 5. Wave 01 deliverable map

| Area | Location |
| --- | --- |
| Contracts and error model | `packages/contracts` |
| Core runtime | `packages/core` |
| Workspace | `packages/core/src/workspace.ts` |
| Infrastructure primitives | `packages/infrastructure` |
| CLI bootstrap | `packages/cli` |
| Build, lint, format, clean | `package.json`, `tsconfig*.json`, `scripts/` |
| CI | `.github/workflows/ci.yml` |
| Documentation | `docs/` |

## 6. Non-goals for Wave 01

- No vendor-specific provider, agent or transport implementations.
- No HTTP/IPC server, UI, authentication or authorization.
- No external observability exporters; metrics and diagnostics stay in-process behind interfaces.
- No top-level module outside this baseline without an architecture decision recorded in this directory.
