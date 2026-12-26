# Module Boundaries

**Status:** Wave 01 baseline (v0.1)
**Owner:** Architect
**Enforced by:** `scripts/lint.mjs` (dependency direction, relative-import extension, boundary escapes, external imports)

## 1. Package responsibilities

| Package | Owns | Must not |
| --- | --- | --- |
| `@nexus/contracts` | Shared types, error classes and codes, event pattern matching, semantic version helpers, capability/contract/provider/agent/session contracts, ID creation | Import any `@nexus/*` package or any Node built-in; perform I/O; hold policy or state |
| `@nexus/infrastructure` | Structured logger and sinks, `ConfigStore` (persistence, schema version, migrations, env parsing), `Database` interface, `SqliteDatabase`, `Migrator`, diagnostics collector, metrics registry | Know about the kernel, modules, workspaces, providers or CLI; import `@nexus/core`; make policy decisions |
| `@nexus/core` | Kernel, lifecycle, module registry and orchestration, event bus, `ConfigService` (merge + validation), `WorkspaceService`/`Workspace`, `ServiceContainer`, `ProviderRegistry`/`CapabilitySet` | Depend on a concrete database, vendor SDK, filesystem details of config storage, or CLI concerns; duplicate infrastructure primitives |
| `@nexus/cli` | Argument parsing, command dispatch, human/JSON output, exit codes | Contain business logic or state; be imported by any other package |

## 2. Dependency direction

```
@nexus/contracts  <-  @nexus/infrastructure  <-  @nexus/core  <-  @nexus/cli
```

Allowed `@nexus/*` imports per package:

| Package | May import |
| --- | --- |
| `contracts` | none |
| `infrastructure` | `@nexus/contracts` |
| `core` | `@nexus/contracts`, `@nexus/infrastructure` |
| `cli` | `@nexus/contracts`, `@nexus/infrastructure`, `@nexus/core` |

Additional rules:

- Import another package only through its package root (`@nexus/core`), never `@nexus/core/src/...` or `dist` paths.
- Relative imports must stay inside the same package and use the `.js` extension.
- No package may declare runtime dependencies. Node built-ins are the only allowed externals.
- Every imported `@nexus/*` package must be declared in the importing package's `package.json` (`dependencies` or `devDependencies`).
- `tsconfig.json` `references` must match the allowed imports.

Any change to this table is an architecture change and requires an update to this document and `scripts/lint.mjs` in the same change.

## 3. Core vs Infrastructure boundary

| Concern | Infrastructure provides | Core provides | Rule |
| --- | --- | --- | --- |
| Configuration | `ConfigStore` (versioned JSON persistence, migrations, `parseEnvConfig`) | `ConfigService` (merge precedence, `ReadonlyConfig`, typed section validation, caching) | Core never reads files or `process.env`; infrastructure never validates domain sections |
| Logging | `StructuredLogger`, console/memory sinks, redaction | Injects module-scoped child loggers | Core does not format log output or write to stdio |
| Database | `Database` interface, `SqliteDatabase`, `Migrator`, baseline migration | — | Core modules must not import `SqliteDatabase`; future persistence modules depend on the `Database` interface via a service |
| Events | — | `EventBus` | Infrastructure never emits or knows about `nexus.core.*` events |
| Diagnostics/metrics | `DiagnosticCollector`, `MetricsRegistry` | Emits core/module durations and failures | Interfaces live in `contracts`; concrete collectors live in infrastructure |
| Workspace | — | `WorkspaceService`, `Workspace` (filesystem-backed, path-confined) | Workspace storage is self-contained in Wave 01; it does not depend on the database |
| Providers | — | `ProviderRegistry`, `CapabilitySet` | Provider registry is provider-agnostic and never imports a vendor package |

## 4. Runtime module boundaries

- Module ids are dotted lowercase (`core.workspace`, `agent.runner`) matching `/^[a-z][a-z0-9]*(\.[a-z][a-z0-9-]*)*$/`.
- Dependencies are declared in `ModuleDescriptor.dependencies`; a module may only depend on already-registered modules. This makes dependency cycles impossible at registration time.
- Services a module registers should be declared in `ModuleDescriptor.provides` using the `nexus.<domain>.<name>` convention. Core service keys are reserved (`nexus.core.*`).
- Modules receive only `ModuleContext`. They must not reach into the kernel instance; cross-module calls go through the `ServiceRegistry` or the event bus.
- A module must clean up everything it started in `stop()`/`dispose()`. `dispose()` runs even when `stop()` or a previous phase failed.

## 5. Extension points (and their owners)

| Extension | Contract | Implemented by |
| --- | --- | --- |
| Runtime feature | `NexusModule` | Any package that registers a module with the kernel |
| Model provider | `ProviderFactory` / `ProviderAdapter` | Future provider packages (not in Wave 01) |
| Agent runtime | `AgentFactory` / `AgentAdapter` | Future agent packages |
| Session persistence | `SessionStore` | Future storage modules |
| Database driver | `Database` | `SqliteDatabase` in `@nexus/infrastructure`; others later |
| Log destination | `LogSink` | `createConsoleSink`, `createMemorySink`, later exporters |
| Config source | `ConfigStore` + env parsing | `@nexus/infrastructure` |
| Database schema change | `Migration` | `@nexus/infrastructure` migration modules |

## 6. Adding a package

A new workspace package is a new top-level system. It requires:

1. An accepted architecture decision in `docs/architecture/` describing responsibility, owner, dependencies and compatibility impact.
2. An entry in the allowed-import table in `scripts/lint.mjs` and in this document.
3. A `package.json` with zero runtime dependencies unless explicitly approved.
4. Tests under `packages/<name>/test` (auto-discovered by `scripts/test.mjs` as `*.test.ts`).

Wave 01 explicitly does not add: transport/server packages, UI packages, telemetry exporters, or vendor integration packages.
