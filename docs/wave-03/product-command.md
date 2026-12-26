# Wave 03 F1: Product `run` Command

Wave 03 turns the Wave 02 runtime pieces into a usable CLI product command.

## Commands

### `nexus run "<task>" [options]`

Options:

| Flag | Meaning |
| --- | --- |
| `--agent <id>` | Agent id (default `echo.agent`) |
| `--session <id>` | Use an existing session (missing/deleted -> exit 1) |
| `--db <path>` | SQLite database (default `NEXUS_DB` or `./nexus.db` when a session is requested) |
| `--model <route>` | Provider route `provider/model[@variant]`, resolved by `ProviderRuntime.resolveRoute` |
| `--timeout <ms>` | Non-negative integer run timeout |
| `--json` | Print exactly one compact JSON object |
| `--no-session` | Do not record a session or touch a database |

Session rules:

- `--session <id>`: open/migrate the database and require the session to exist.
- `--db <path>` (with no `--session` / `--no-session`): migrate and create a new
  session whose title is the task truncated to 60 characters, then record the run.
- `--no-session` or no `--db`: no session recording and no database file is created.
- `--no-session` with `--session` is rejected (`NEXUS_VALIDATION`).

Output (default):

```
run: <runId>
<output text>
session: <sessionId>        # only when a session was recorded
```

Migrations summary, written to stderr only when a database was opened and never in
`--json` mode:

```
migrations: applied <applied>, skipped <skipped>
```

Output (`--json`, single compact line):

```json
{"runId":"run-...","agentId":"echo.agent","sessionId":"...","status":"succeeded","output":"...","finishReason":"stop","checkpointIds":["ckpt-...","ckpt-..."]}
```

`sessionId` is omitted when no session was recorded.

Exit codes:

| Situation | Code | stderr |
| --- | --- | --- |
| Success | 0 | migration summary only (non-JSON, DB opened) |
| Invalid args (missing/empty task, bad timeout, empty agent, conflicting session flags, unknown option) | 1 | `error: NEXUS_VALIDATION ...` |
| Missing/deleted session | 1 | `error: NEXUS_SESSION ...` |
| Missing agent | 1 | `error: NEXUS_NOT_FOUND ...` (from `AgentRegistry.create`) |
| Invalid model route / provider failure | 1 | `error: NEXUS_PROVIDER ...` |
| Agent failure | 1 | `error: NEXUS_AGENT ...` |
| Unknown command / session subcommand | 2 | existing usage text |

Choice for unknown options: existing commands ignore unknown flags, but the new
`run` / `session create` / `session delete` commands validate their allowed flag set
and return `1` with `error: NEXUS_VALIDATION Unknown option: --<name>`; unknown
commands/subcommands keep returning `2`.

### `nexus session create [--title t] [--db path] [--json]`

Migrates the database, creates a session and prints its id (plain) or the descriptor
(`--json`), then closes the database.

### `nexus session delete <id> [--db path]`

Migrates, deletes the session, prints `deleted: <id>` and exits 0 when it existed;
exits 1 with `error: NEXUS_SESSION ...` when missing or already deleted. Closes the
database in `finally`.

## Composition wiring (`packages/cli/src/product.ts`)

Exported surface: `ProductCliIo`, `runProductRunCommand`, `runSessionCreateCommand`,
`runSessionDeleteCommand`. Internal helpers: `openSessionStore`, `createEchoAgentFactory`,
`createProductRunStack`.

- `ConfigService` supplies `NEXUS_DB` (`db`) and `NEXUS_LOG_LEVEL` (`log_level`,
  default `"info"`); `createLogger` uses a no-op sink so logs never break JSON purity.
- `SqliteDatabase` + `Migrator(infrastructureMigrations)` + `SqliteSessionStore` are
  only opened when a session is needed.
- `NexusKernel` registers `createEchoProviderFactory()`; `ProviderRuntime` is created
  with `events: kernel.events` and `defaultProvider: "echo.echo-provider"`; the
  adapter is created, models refreshed, and the route resolved before the agent factory
  is registered.
- The provider port delegates `invoke`/`stream` to `ProviderRuntime` with the resolved
  route bound to every request.
- Built-in factory `echo.agent` (`"Echo Agent"`, version `1.0.0`, capability
  `chat.completion` `1.0.0`) calls the provider port `invoke` with the task text and
  returns `{ output: response.content, finishReason }`.
- `AgentRegistry` -> `AgentRuntime` (provider port, logger, events) ->
  `AgentSessionBridge` (store, events, only when a database is open) -> `AgentRunner`.
- Cleanup disposes provider adapters and closes the database.

## Validation

```
npm run build
node --disable-warning=ExperimentalWarning --test packages/cli/test/*.test.ts
npm run verify
npm run format
```

Boundary pins were approved during integration: the exact `packages/*/src` file sets in
`tests/wave-02d-boundaries.test.ts` and `tests/wave-02e-boundaries.test.ts` now expect 47
files (including `packages/cli/src/product.ts`), the core index re-export list includes
`stream-framing` and `observability-bridge`, and `docs/architecture/adr/README.md` lists
ADR-027. `npm run verify` is green.

## Tests

`packages/cli/test/product-command.test.ts` (10 tests) exercises `runCli` in-process
with temp directories: run without and with a session, `--json` purity and fields,
`--model` routing and invalid routes, missing agent, empty task, invalid timeout,
missing `--session`, existing `--session`, unknown option, session create/delete (plain + JSON +
delete missing), persistence through `session show`, 60-character title truncation, and
the absence of a database file for `--no-session` without `--db`.
