# Project Nexus

Project Nexus is a contract-first, modular runtime for composing agents, providers, sessions and workspaces behind stable interfaces.

- **Current stage:** Wave 05 — provider, agent, session, SQLite and OmniRoute skill integration
- **Runtime:** Node.js >= 24
- **Language:** TypeScript 5.9, strict mode and erasable TypeScript
- **Dependencies:** zero runtime dependencies; Node.js built-ins and package contracts only
- **License:** MIT

## Implementation status

The table below describes delivered **slices**, not completion of the full target systems in `docs/specifications/`. See the evidence-backed [implementation roadmap](docs/planning/IMPLEMENTATION-ROADMAP.md) and [18-system matrix](docs/planning/SYSTEM-IMPLEMENTATION-MATRIX.md) for target-level status, missing capabilities and tests. A test file or a target specification alone is not proof of delivery.

| Area | Status | Summary |
| --- | --- | --- |
| Contracts and errors | Implemented | Versioned Provider, Agent and Session contracts; typed `NexusError` hierarchy |
| Kernel and modules | Implemented | Lifecycle, module registry, event bus, service container and composition |
| Provider runtime | Partial | Registry, model catalog, adapter lifecycle and chat/stream dispatch |
| Provider implementations | Partial | Echo, Fixture and OpenAI-compatible Vendor adapters exist; fallback, retry and circuit breaker are not complete |
| Agent runtime | Partial | Agent registry, runner, tool policy and session bridge |
| Orchestration | Partial | `AgentRunner`/CLI `run` supports one agent task; there is no full H2 orchestrator |
| Session management | Partial | In-memory and SQLite-backed session stores, checkpoints and resume |
| SQLite | Implemented | `node:sqlite` database abstraction, migrations, serialized connection operations and session persistence |
| OmniRoute skills | Partial | `ToolRegistry` and a 3.x OmniRoute skill adapter/CLI are implemented; this is not a complete OmniRoute Provider Adapter |
| CLI | Implemented | Workspace, session, skills and `run` commands |
| HTTP/IPC transports | Not completed | No application server or generic remote transport |
| Provider fallback/retry/circuit breaker | Not completed | These policies are not yet implemented as complete runtime behavior |
| H5 integration QA and full orchestration | Not completed | Reserved for later development |

## Monorepo packages

| Path | Package | Responsibility |
| --- | --- | --- |
| `packages/contracts` | `@nexus/contracts` | Public contracts, shared types, provider/agent/session models, event patterns and typed errors |
| `packages/infrastructure` | `@nexus/infrastructure` | Logging, configuration store, SQLite database, migrations, diagnostics and metrics |
| `packages/core` | `@nexus/core` | Kernel, lifecycle, module registry, event bus, providers, agents, sessions, cost budget and tool registry |
| `packages/cli` | `@nexus/cli` | Workspace/session/skills/run CLI commands, Echo/Fixture/Vendor providers and OmniRoute skill integration |

Dependency direction is one-way: `contracts <- infrastructure <- core <- cli`. Relative package imports must use public package roots.

## Quickstart

```bash
npm install
npm run verify
npm run nexus -- version
npm run nexus -- doctor
npm run nexus -- init ./my-workspace --name "My Workspace"
npm run nexus -- status ./my-workspace
npm run nexus -- migrate --db ./data/nexus.db
```

Create and manage persisted sessions:

```bash
npm run nexus -- session create --title "My session"
npm run nexus -- session list
npm run nexus -- session append <session-id> --role user --text "Hello"
npm run nexus -- session checkpoint <session-id> --state '{"status":"before-run"}'
npm run nexus -- session resume <session-id>
```

Run the Echo agent or discover OmniRoute skills:

```bash
npm run nexus -- run "Summarize the project" --json
npm run nexus -- skills discover --json
```

OmniRoute skill execution requires the configured allowlist and uses `NEXUS_OMNIROUTE_*` configuration. The CLI remains fail-closed for ungranted tools.

## Architecture notes

- New runtime features should be implemented as `NexusModule` registrations.
- External providers and agents use `ProviderFactory` and `AgentFactory` contracts.
- SQLite persistence implements the `Database`/`SessionStore` interfaces.
- Provider fallback, retry and circuit-breaker behavior should not be assumed until explicitly implemented and documented.

## Verification

```bash
npm run build
npm test
npm run verify
```

The repository CI matrix runs `npm run verify` on Ubuntu and Windows.

## Documentation

- `docs/architecture/overview.md` — architecture baseline
- `docs/architecture/adr/README.md` — Architecture Decision Records
- `docs/architecture/contracts.md` — versioned contracts
- `docs/wave-05/` — current provider, cost, session/agent and OmniRoute implementation notes
- `docs/development/coding-standards.md` — implementation rules
- `docs/testing/test-strategy.md` — test policy
- `AGENTS.md` — contributor and agent rules

## License

The source is released under the [MIT License](./LICENSE).
