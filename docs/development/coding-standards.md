# Coding Standards

**Status:** Wave 01 baseline (v0.1)
**Owner:** Architect
**Enforced by:** `npm run lint`, `npm run format:check`, `npm run typecheck`, code review

## 1. Toolchain and compiler settings

- TypeScript 5.9, Node.js >= 24, ESM (`"type": "module"`), zero runtime dependencies.
- Base config (`tsconfig.base.json`): `strict`, `noImplicitOverride`, `noFallthroughCasesInSwitch`, `verbatimModuleSyntax`, `erasableSyntaxOnly`, `isolatedModules`, `module`/`moduleResolution` = `NodeNext`, declarations + source maps enabled for packages.
- `erasableSyntaxOnly` means: no `enum`, no `namespace`, no constructor parameter properties (`constructor(private x: T)`), no `import =`. Use `as const` objects and union types instead. Declare class fields explicitly.
- Type-only imports/exports must use `import type` / `export type`. `any` is forbidden (lint); use `unknown` and narrow.

## 2. Formatting

- UTF-8, LF line endings, single trailing newline, no trailing whitespace, 2-space indentation (`.editorconfig`).
- Double quotes, semicolons, trailing commas in multiline lists, ~120 character soft limit.
- No more than one consecutive blank line (enforced by `npm run format`).
- Run `npm run format` before committing; `npm run format:check` is part of `verify`.

## 3. File and symbol naming

| Kind | Convention | Example |
| --- | --- | --- |
| Source file | kebab-case `.ts` | `module-registry.ts`, `event-bus.ts` |
| Test file | `<subject>.test.ts` under `packages/<pkg>/test` | `kernel.test.ts` |
| Type / interface / class | PascalCase | `NexusKernel`, `ProviderAdapter` |
| Function / variable / property | camelCase | `resolveOrder`, `moduleStates` |
| Constant value | UPPER_SNAKE_CASE | `CONTRACT_VERSION`, `CORE_CONFIG_KEY` |
| Constant object / enum-like | PascalCase object with `as const` | `ErrorCodes`, `CoreEventTypes`, `ModuleStates` |
| Private class field | camelCase, no underscore prefix | `private readonly sinks` |
| Module id | lowercase dotted | `core.workspace`, `demo.module` |
| Event type | `nexus.<domain>.<entity>.<action>` | `nexus.core.module.started` |
| Error code | `NEXUS_<CATEGORY>` | `NEXUS_CONFIG` |
| Service key | `nexus.<domain>.<name>` | `nexus.core.workspaces` |
| Config key | lowercase dotted | `core.logLevel` |

## 4. Imports and exports

- Named exports only; `export default` is forbidden in package source.
- Import other packages only through their root (`@nexus/core`), never deep paths.
- Relative imports must include the `.js` extension (NodeNext ESM output) and stay inside the package.
- Respect the dependency direction in `docs/architecture/module-boundaries.md`.
- Import the most specific symbol (`import { type Logger, toNexusError } from "@nexus/contracts"`); avoid namespace imports unless genuinely needed.
- Each package exposes its public API through `src/index.ts`; keep internal helpers unexported.

## 5. Error handling

- Throw `NexusError` subclasses from `@nexus/contracts` only. Stable codes come from `ErrorCodes`; never invent ad-hoc string codes inline.
- Preserve the original failure as `cause`; attach structured `details`; set `moduleId` when the error belongs to a module.
- Normalize foreign values at boundaries with `toNexusError(value, fallbackCode)`. Never `throw "string"` and never swallow an error silently.
- Catch-and-rethrow must add context (phase, module id, migration id) rather than replace the original message.
- Errors crossing a boundary are serialized with `toJSON()` (`SerializedNexusError`) in logs, diagnostics and event payloads.
- Isolation boundaries: event handlers are isolated by `EventBus`; module failures are wrapped by the kernel and recorded in diagnostics; stop failures are aggregated into one `NexusError` after all modules attempted shutdown.

## 6. Logging

- Accept the injected `Logger` (`@nexus/contracts`). Do not call `console.*` in package source.
- Use the structured form: `logger.info("concrete event", { key: value })`. Messages describe what happened, not how to read them.
- Use `logger.child({ moduleId }, moduleId)` for module-scoped bindings; never mutate parent bindings.
- Never log secrets, credentials, tokens or full request bodies. The structured logger redacts known sensitive keys, but do not rely on redaction as the only safeguard.
- Log errors as `{ error }` (an `Error` or `NexusError`) so they are serialized with code and cause.

## 7. Configuration

- Read through `ReadonlyConfig` or a validated `ConfigSectionDefinition<T>`; never read `process.env` outside `ConfigService` / `parseEnvConfig`.
- Define a section version for every config object; validate and return a normalized value; report every issue with a dotted `path`.
- New keys are additive. Renaming/removing a key requires a config schema migration (`ConfigMigration`) and a version bump.

## 8. Async and lifecycle

- Await promises; do not leave floating promises except event emissions whose failure is isolated by design (`void events.emit(...)`).
- Long-running work should accept `AbortSignal` (`AgentRunOptions.signal`) where the contract allows it.
- Modules clean up in `stop()`/`dispose()`; release timers, file handles and subscriptions created in `init()`/`start()`.
- Do not start background work in constructors. Constructors set up state; lifecycle methods perform effectful work.

## 9. Tests

- Use `node:test` (`describe`, `it`) and `node:assert/strict`.
- Test names state behavior ("rejects invalid transitions with LifecycleError"), not implementation steps.
- Tests are isolated: temporary directories via `mkdtemp(tmpdir())` and cleanup in `finally`; in-memory SQLite or temp files; `env: {}` for config; silent logger (`level: "fatal", sinks: [() => undefined]`).
- No network, no sleeps, no reliance on wall-clock precision, no shared mutable state between tests.
- Test through public package entrypoints (`@nexus/<pkg>`), not relative `src` paths.
- Every bug fix adds a regression test; every contract change updates the contract tests listed in `docs/architecture/contracts.md`.

## 10. Lint rules (`scripts/lint.mjs`)

| Rule | Meaning |
| --- | --- |
| `dependency-direction` | `@nexus/*` import violates the allowed matrix |
| `import-boundary` | relative import escapes its package |
| `import-extension` | relative import lacks `.js` or uses `.ts` |
| `undeclared-dependency` | imported `@nexus/*` package missing from `package.json` dependencies |
| `external-dependency` | non-Node, non-workspace package imported in source |
| `self-import` | package imports itself by name instead of relative paths |
| `no-console` | `console.*` used in package source |
| `no-explicit-any` | explicit `any` |
| `no-ts-ignore` | `@ts-ignore` / `@ts-nocheck` |
| `no-default-export` | default export in package source |
| `todo-owner` | `TODO`/`FIXME` without `TODO(owner)` |
| `unknown-package` | package directory has no entry in the dependency matrix |
| `runtime-dependency` | package declares a runtime `dependencies` entry |
| `no-process-env` | `process.env` read outside `ConfigService`/`parseEnvConfig` |
| `no-throw-raw-string` | throwing a raw string instead of an error |
| `nexus-error` | `new Error(...)` thrown or returned from package source instead of a `NexusError` subclass |
