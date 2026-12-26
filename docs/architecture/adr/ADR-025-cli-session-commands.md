# ADR-025: CLI session commands and doctor session-store check

- **Status:** Accepted
- **Date:** 2026-12-26
- **Wave:** 02-E (Platform Core → product surface)
- **Relates to:** ADR-015 (session runtime foundation), ADR-018 (SQLite session store),
  ADR-021 (session store kernel wiring), ADR-023 (SQLite concurrency hardening)

## Context

Waves 02-C and 02-D delivered durable session persistence (`SqliteSessionStore` over
`SqliteDatabase`, migration `0002_sessions`, `infrastructureMigrations`) inside
`@nexus/infrastructure`, but the CLI only exposed `init`, `status`, `migrate`, `doctor`,
`version` and `help`. Operators and agents had no command-line surface to inspect or drive
persisted sessions, and `nexus doctor` did not verify the session store.

## Decision

1. **Additive `nexus session` command group** in `packages/cli/src/index.ts`, reusing the
   existing `parseArgs`/`CliIo` structure:
   `list`, `show`, `append`, `checkpoint`, `resume`, `archive`, `restore`, plus `help`.
   No existing command, output field or exit code changes, and the CLI index export list is
   unchanged (`runSessionCommand` is internal and reached through the already-exported
   `runCli(argv, io)`, so tests capture output in-process without spawning processes). Keeping the
   export list unchanged avoids touching the Wave 02-C/02-D boundary snapshots, which are outside
   this scope.
2. **Database location**: `--db path`, else `NEXUS_DB`, else `./nexus.db`. `NEXUS_DB` is read
   through `ConfigService` from `@nexus/core` (prefix `NEXUS_` -> flat key `db`), so the CLI
   respects hard rule 9 and the lint rule forbidding direct `process.env` reads outside the
   config layer. An injected `defaultDbPath` dependency exists for tests.
3. **Migrations on every session invocation**: open `SqliteDatabase`, run
   `Migrator.up()` with `infrastructureMigrations` before the operation, close the database in a
   `finally` block. When not in `--json` mode and `applied + skipped > 0`, emit
   `migrations: applied N, skipped M` once to stderr; `--json` mode emits no stderr noise so
   stdout stays pure JSON.
4. **Error convention**: session commands catch `NexusError` (normalizing unknown errors with
   `toNexusError`) and print `error: <code> <message>` to stderr with exit code 1 and no stack
   trace. CLI input validation raises `ValidationError` (`NEXUS_VALIDATION`); store failures
   surface their `SessionError` code (`NEXUS_SESSION`). Unknown session subcommands exit 2,
   matching the top-level unknown-command convention. Existing top-level commands keep their
   previous `<ErrorName>: <message>` catch behavior.
5. **Doctor session-store row**: `nexus doctor` gains one additive check row named
   `session-store` in the existing `{ ok, node, checks }` JSON shape.
   - If the resolved database file does not exist, report an **informational ok** row
     (`no database at <path>`). Doctor must not create or mutate files.
   - If it exists, open it read-only in effect (no migration run) and verify, via direct
     `sqlite_master` and `nexus_schema_migrations` queries (not `Migrator.status()`, which
     creates the migrations table), that the three session tables exist and every
     `infrastructureMigrations` id is applied. Missing tables/migrations or an unreadable/corrupt
     database produce `ok: false` with a detail message, overall `ok: false` and exit code 1.
   - An optional `--db` flag on `doctor` (additive) selects the database for deterministic tests;
     its default follows the same `NEXUS_DB` / `./nexus.db` resolution.
6. **Scope constraints honored**: no new packages, no runtime dependencies, no contract/version
   changes, no edits to `packages/core`, `packages/contracts`,
   `packages/infrastructure/src` or `packages/cli/src/main.ts`. Exports are additive.

## Consequences

- Persisted sessions, messages, checkpoints and resume windows are inspectable and drivable from
  the CLI; the doctor surface reports session-store health without side effects.
- Each non-JSON session call prints a migration summary line on stderr once per invocation; this is
  low-noise and suppressed entirely in `--json` mode.
- There is no `session create` or `session delete` command in this scope; sessions must be
  created through `SessionStore.create` (for example by runtime composition). A future
  `session create` would be purely additive.
- `doctor` checks structure (tables + applied migration ids), not checksums or message content.
- `docs/architecture/adr/README.md` and the Wave 02-E acceptance report are outside E2's edit scope
  and still need rows for this ADR and deliverable (conductor follow-up).
- If `runSessionCommand` should become a public export, the Wave 02-C/02-D boundary snapshot
  expected-addition lists for `packages/cli/src/index.ts` must be updated in the same change
  (conductor follow-up; those root tests are outside E2's edit scope).
