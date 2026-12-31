# AGENTS.md — Project Nexus

Workspace rules for every contributor (human or automated).

## Commands

| Task | Command |
| --- | --- |
| Install dev tooling | `npm install` |
| Build (emit `dist/`) | `npm run build` |
| Run all tests | `npm test` (requires build) |
| Full gate | `npm run verify` |
| Lint boundaries/rules | `npm run lint` |
| Format check / write | `npm run format:check` / `npm run format` |
| CLI | `npm run nexus -- <command>` |

## Hard rules

1. Dependency direction: `contracts <- infrastructure <- core <- cli`. Never import a downstream package or a peer package sideways.
2. Only import other packages through their public root (`@nexus/<pkg>`), never deep paths into `src/` or `dist/`.
3. All packages must remain free of runtime dependencies (Node built-ins only).
4. Use named exports only. No default exports.
5. Relative imports inside a package must end with `.js` (NodeNext ESM).
6. Source files must remain erasable TypeScript (no `enum`, `namespace`, parameter properties).
7. Errors derive from `NexusError` subclasses in `@nexus/contracts`; never throw raw strings; always preserve `cause`.
8. Use the injected `Logger`; never `console.*` in package source.
9. Read configuration through `ReadonlyConfig` / validated sections; never read `process.env` outside `ConfigService`/`parseEnvConfig`.
10. Do not add new top-level systems, packages, or runtime dependencies without an accepted architecture decision in `docs/architecture/` and an approved scope change.
11. Every behavior change ships with tests; `npm run verify` must pass.
12. `TODO`/`FIXME` comments must name an owner: `TODO(owner): ...`.
13. Every development or review task checks documentation impact. Update only affected specifications, contracts, architecture, tests, and implementation/Wave records, with code, test, CI or other verifiable evidence. After merge and integration verification, reconcile the implementation matrix and Wave status against the merge SHA. Record unresolved code/spec conflicts and mark incomplete documentation sync explicitly; never report a target spec or a passing test as a shipped feature.

## Where things live

- Shared types, error codes, event patterns: `packages/contracts/src`
- Logging/config store/database/migrations/diagnostics/metrics: `packages/infrastructure/src`
- Kernel, lifecycle, module registry, event bus, workspace, providers: `packages/core/src`
- CLI: `packages/cli/src`
- Architecture decisions and rules: `docs/architecture/`
- Testing rules: `docs/testing/`

## Extension points

- New runtime feature: implement a `NexusModule` and register it with `NexusKernel.register()`.
- New external provider: implement a `ProviderFactory`; never edit core to integrate a vendor.
- New agent type: implement an `AgentFactory` / `AgentAdapter` contract.
- New persistence: implement `SessionStore` or the `Database` interface.
- New migration: `defineMigration({ id: "000N_snake_case", ... })` in `@nexus/infrastructure`.
