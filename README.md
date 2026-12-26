# Project Nexus

Nexus is a modular, contract-first runtime for composing agents, providers and workspaces behind stable interfaces. Wave 01 delivers the foundation: architecture baselines, Nexus Core, Workspace, infrastructure primitives, CI and a test suite.

- **Version:** 0.1.0 (Wave 01 — Foundation + Core Bootstrap)
- **Runtime:** Node.js >= 24, ESM, zero runtime dependencies
- **Language:** TypeScript 5.9 (strict, erasable syntax only)

## Quickstart

```bash
npm install          # installs dev tooling only (typescript, @types/node)
npm run build        # tsc -b across packages (contracts -> infrastructure -> core -> cli)
npm test             # node:test suites (requires a prior build)
npm run verify       # format:check + lint + build + typecheck + test
npm run nexus -- version
npm run nexus -- doctor
```

Create a workspace and run migrations:

```bash
npm run nexus -- init ./my-workspace --name "My Workspace"
npm run nexus -- status ./my-workspace
npm run nexus -- migrate --db ./data/nexus.db
```

A fresh checkout needs nothing else: there are no native modules, no database server and no network access at runtime. SQLite is provided by the built-in `node:sqlite` module.

## Monorepo layout

| Path | Package | Responsibility |
| --- | --- | --- |
| `packages/contracts` | `@nexus/contracts` | Versioned contracts, shared types, error model, event pattern matching |
| `packages/infrastructure` | `@nexus/infrastructure` | Structured logging, config store, database abstraction + SQLite adapter, migrations, diagnostics, metrics |
| `packages/core` | `@nexus/core` | Kernel, lifecycle, module registry, event bus, config service, workspace, provider registry |
| `packages/cli` | `@nexus/cli` | Bootstrap CLI: `init`, `status`, `migrate`, `doctor`, `version` |
| `scripts` | — | Zero-dependency format check, lint rules, clean |
| `docs` | — | Architecture, development, infrastructure and testing documentation |

Dependency direction is one-way: `contracts <- infrastructure <- core <- cli`. `scripts/lint.mjs` enforces this.

## Documentation

- `docs/architecture/overview.md` — architecture baseline and runtime model
- `docs/architecture/module-boundaries.md` — package/module responsibilities and dependency rules
- `docs/architecture/contracts.md` — versioned contracts, events, error codes, config and manifest schemas
- `docs/architecture/forward-compatibility.md` — versioning, capability detection, compatibility matrix, migration and deprecation policy
- `docs/development/coding-standards.md` — coding, naming and error-handling standards
- `docs/development/contribution.md` — workflow and change checklists
- `docs/infrastructure/README.md` — logging, database, migrations, diagnostics, metrics, CI
- `docs/testing/test-strategy.md` — test layers, layout and policy
- `docs/testing/integration-rules.md` — integration rules and Definition of Done
- `docs/wave-01/acceptance.md` — Wave 01 deliverable traceability
- `AGENTS.md` — workspace rules for human and AI contributors

## Wave 01 scope

In scope: the four packages above, the runtime module lifecycle, workspace create/read/write, provider/agent/session adapter contracts, database migration framework, structured logging, configuration store, diagnostics, metrics, CI, and documentation.

Out of scope (later waves): concrete provider adapters (OpenAI, Anthropic, local models), agent implementations, session persistence, HTTP/IPC transport, UI, authentication, and observability exporters.

## License and AI-use policy

The source is released under the **MIT License** — see [`LICENSE`](./LICENSE).

An additional condition of use is imposed by the copyright holder: this software must not
be used by, with, through or as part of **Claude** or any Anthropic model or service, including
for analysis, generation, refactoring, training or embedding — see
[`AI-USAGE-POLICY.md`](./AI-USAGE-POLICY.md). Because of that additional condition the release
as a whole is not an OSI-approved open-source distribution; downstream users who need pure MIT
terms must request separate written permission.
