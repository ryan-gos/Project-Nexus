# ADR-027: Product `run` Command and CLI Composition Root

- Status: Accepted
- Date: 2026-12-26
- Wave: Wave 03 (Platform -> product surface)
- Related: ADR-017, ADR-021, ADR-022, ADR-024, ADR-025, ADR-026

## Context

Wave 02 delivered the runtime pieces needed for an end-to-end agent run: the kernel and
provider composition (ADR-019/021), the AgentRuntime and AgentSessionBridge (ADR-022),
the ProviderRuntime router and reference echo provider (ADR-024), the CLI session
commands (ADR-025) and AgentRunner orchestration (ADR-026). Until Wave 03 there was no
single product entry point that composed these pieces, so a user could manage sessions
but could not actually run a task.

## Decision

### Additive scope

- Add `packages/cli/src/product.ts` as the CLI composition root and the implementation
  of the new commands.
- Extend `packages/cli/src/index.ts` only with command dispatch, flags and additive
  usage text. Keep `runCli`, `CliIo`, `defaultCliIo` and `USAGE` compatible and keep
  the existing public exports unchanged (`CliIo`, `defaultCliIo`, `USAGE`, `runCli`).
- No new top-level packages, no runtime dependencies, no version bumps.
- Do not modify core, contracts, infrastructure, `main.ts`, the echo provider, existing
  tests or existing docs.

### `nexus run "<task>"`

Flags:

- `--agent <id>` (default `echo.agent`)
- `--session <id>` (use an existing session; missing/deleted session exits 1)
- `--db <path>` (SQLite database path; default resolution is `--db`, else `NEXUS_DB`,
  else `./nexus.db`, read through `ConfigService`)
- `--model <route>` (`provider/model` or `provider/model@variant`, forwarded to
  `ProviderRuntime.resolveRoute()`)
- `--timeout <ms>` (non-negative integer passed to `AgentRunner.run`)
- `--json` (single JSON line on stdout)
- `--no-session` (disable session recording)

Session behaviour (documented contract):

- `--session <id>`: use the existing session; open/migrate the database resolved from
  `--db` / `NEXUS_DB` / `./nexus.db`. A missing or deleted session exits 1 with
  `error: NEXUS_SESSION ...`.
- `--db <path>` without `--session`/`--no-session`: create a new session (title is the
  task truncated to 60 characters) and record the run through `AgentSessionBridge`.
- `--no-session`, or no `--db`: run without session recording and do not open or
  create a database file. This keeps plain `nexus run "<task>"` side-effect free.
- `--no-session` combined with `--session` is rejected with `NEXUS_VALIDATION`.

Output formats:

- Default (non-JSON): `run: <runId>`, then the output text, then `session: <id>` only
  when a session was recorded. The migration summary
  `migrations: applied <n>, skipped <m>` is written to stderr only when a database was
  opened (work happened) and never in `--json` mode.
- `--json`: exactly one compact JSON object on stdout and no other stdout/stderr lines
  except fatal errors:
  `{ runId, agentId, sessionId?, status, output, finishReason, checkpointIds }`.

Exit codes and error text (consistent with ADR-025):

- Success: `0`.
- AgentRunner / AgentError / ProviderError / NotFoundError / SessionError failures: `1`
  with `error: <code> <message>` on stderr (for example `error: NEXUS_VALIDATION ...`,
  `error: NEXUS_PROVIDER ...`, `error: NEXUS_SESSION ...`).
- Invalid arguments (missing/empty task, bad `--timeout`, empty `--agent`, conflicting
  session flags): `1` with `error: NEXUS_VALIDATION ...`.
- Missing agent: `1` (`NotFoundError` from `AgentRegistry.create`).
- Unknown command / unknown session subcommand: `2` (unchanged existing convention).
- Unknown option on the new `run` / `session create` / `session delete` commands:
  `1` with `error: NEXUS_VALIDATION Unknown option: --<name>`. This is the documented
  choice: existing CLI commands ignore unknown flags, but the new product commands
  validate their flag set because a misspelled flag would silently change behaviour.
  Unknown commands remain `2`.

### Composition wiring (`product.ts`)

`createProductRunStack()` builds, in order:

1. `ConfigService` for `NEXUS_DB` (`db`) and `NEXUS_LOG_LEVEL` (`log_level`, default
   `"info"` valid log level), and a `createLogger` with a no-op sink so logging never
   pollutes stdout/stderr or `--json` output.
2. Optional `SqliteDatabase` + `Migrator(infrastructureMigrations).up()` +
   `SqliteSessionStore` when a database is needed.
3. `NexusKernel` with that logger/config; register `createEchoProviderFactory()` on
   `kernel.providers`.
4. `ProviderRuntime` over `kernel.providers` with `events: kernel.events` and
   `defaultProvider: "echo.echo-provider"`; `createAdapter("echo.echo-provider")` then
   `refreshModels("echo.echo-provider")`, then `resolveRoute(--model)`.
5. `AgentProviderPort` whose `invoke`/`stream` bind requests to the resolved route and
   delegate to `ProviderRuntime`.
6. `AgentRegistry` with the built-in deterministic factory `echo.agent` (name
   `"Echo Agent"`, version `"1.0.0"`, capability `chat.completion` `1.0.0`). Its
   adapter calls the provider port `invoke` with the task text as the user message and
   returns `{ output: response.content, finishReason }`.
7. `AgentRuntime` (registry, provider port, logger, `kernel.events`) and
   `AgentSessionBridge` (store, `kernel.events`) when a store exists, then
   `AgentRunner` with the bridge as optional `sessions`.
8. Cleanup disposes provider adapters and closes the database in `finally`.

The reference echo provider makes `nexus run` work end to end deterministically with
no network access.

### `nexus session create` / `nexus session delete`

- `nexus session create [--title t] [--db path] [--json]`: migrate, create, print the
  new session id (or the descriptor JSON with `--json`), close the database.
- `nexus session delete <id> [--db path]`: migrate, delete; print `deleted: <id>` and
  exit 0 when it existed; exit 1 with `error: NEXUS_SESSION ...` when missing or
  already deleted. Both commands close the database in `finally`.

### Tests

`packages/cli/test/product-command.test.ts` covers in-process `runCli` with temp
databases: run without/with session, `--json` purity, `--model` routing and invalid
routes, missing agent, empty task, missing `--session`, `session create`/`delete`,
persistence visible through `session show`, title truncation, and no database file
creation for `--no-session` without `--db`.

## Consequences

- `nexus run` becomes a usable product command over the existing Wave 02 stack.
- The new `packages/cli/src/product.ts` file and the new ADR row are expected to trip
  the exact-file-set boundary pins in `tests/wave-02d-boundaries.test.ts` and
  `tests/wave-02e-boundaries.test.ts` (which embed the 44-file baseline) and the ADR
  index row check in `docs/architecture/adr/README.md`. Those pins and the ADR index
  (out of scope for this change) must be updated by the conductor to include
  `packages/cli/src/product.ts` and ADR-027.
- `packages/cli/src/index.ts` adds only imports, dispatch cases and usage text; its
  public export set is unchanged.
