# Wave 02-E E2 — CLI session surface

**Status:** Delivered
**Scope:** `packages/cli` only (`src/index.ts`, new `test/session-commands.test.ts`) plus this
document and ADR-025; no new packages, runtime dependencies, contract changes or version bumps.
**ADR:** [ADR-025](../architecture/adr/ADR-025-cli-session-commands.md)

## Summary

The existing CLI now exposes the SQLite session persistence delivered in Waves 02-C/02-D through
seven additive `nexus session <subcommand>` commands and an additive `session-store` row in
`nexus doctor`. Every pre-existing command (`version`, `help`, `init`, `status`, `migrate`,
`doctor`) keeps its previous output and exit codes.

## Command surface

| Command | Behavior | Exit codes |
| --- | --- | --- |
| `nexus session list [--db path] [--json]` | Lists non-deleted sessions (active + archived) in insertion order with `id`, `status`, `title`, `updatedAt` and message count. `--json` prints an array of `{ id, status, title, updatedAt, messageCount }`. | 0; 1 on error |
| `nexus session show <id> [--db path] [--json]` | Prints the descriptor, messages ordered by `sequence` and a checkpoint summary (`id`, `sequence`, `createdAt`). Missing session -> `NEXUS_SESSION` not-found. A soft-deleted session shows its descriptor with empty messages/checkpoints. | 0; 1 on error |
| `nexus session append <id> --role user\|assistant\|system\|tool --text "..." [--run-id r] [--db path]` | Appends a message and prints the assigned sequence number (plain integer). | 0; 1 on error |
| `nexus session checkpoint <id> --state '<json>' [--id cp-id] [--sequence n] [--db path]` | Saves a checkpoint and prints `checkpoint: <id> sequence: <n>`. `--state` must be a JSON object; `--id` defaults to a generated UUID; `--sequence` defaults to the latest message sequence (0 when empty). | 0; 1 on error |
| `nexus session resume <id> [--checkpoint id] [--from-sequence n] [--db path] [--json]` | Non-JSON prints `session`, `messages` (count), `nextSequence` and `checkpoint` id (or `none`). `--json` prints the full `ResumeResult`. | 0; 1 on error |
| `nexus session archive <id> [--db path]` | Moves `active -> archived` and prints `status: archived`. | 0; 1 on error |
| `nexus session restore <id> [--db path]` | Moves `archived -> active` and prints `status: active`. | 0; 1 on error |
| `nexus session help` | Prints session usage. | 0 |
| unknown session subcommand | Error + usage on stderr (matches the top-level unknown-command convention). | 2 |

There is intentionally no `session create` command in this scope (sessions are created through
`SessionStore.create`); see Follow-ups.

### Shared behaviors

- **Database location**: `--db path`, else the `NEXUS_DB` environment variable, else
  `./nexus.db`. Paths are resolved against the current working directory. `NEXUS_DB` is read
  through `ConfigService` (`@nexus/core`, prefix `NEXUS_`, flat key `db`) so CLI source follows
  hard rule 9 and never reads `process.env` directly.
- **Migrations**: each session invocation opens `SqliteDatabase`, runs `Migrator.up()` with
  `infrastructureMigrations` before the operation and closes the database in `finally`. When not
  in `--json` mode and `applied + skipped > 0` it prints exactly once to **stderr**:
  `migrations: applied N, skipped M`. In `--json` mode nothing is printed to stderr so stdout
  stays pure JSON.
- **Output streams**: command results go to stdout (`CliIo.out`), migrations/errors to stderr
  (`CliIo.err`).
- **Errors**: session commands catch `NexusError` (normalizing unknown failures with
  `toNexusError`) and print `error: <code> <message>` on stderr with exit code 1 and no stack
  trace. Invalid CLI input (missing session id, missing/invalid `--role`, missing `--text`, missing
  `--state`, malformed JSON, non-object state, non-integer `--sequence`/`--from-sequence`) raises
  `ValidationError` (`NEXUS_VALIDATION`). Store failures (unknown session, invalid transition,
  checkpoint regression, invalid role reaching the store, persistence failure) surface with their
  `SessionError` code `NEXUS_SESSION`. Existing top-level commands keep their previous
  `<ErrorName>: <message>` catch format.
- **No prompts, no network.** `SqliteSessionStore` is constructed with default options.

### Doctor extension

`nexus doctor [--db path]` keeps the existing `node>=24`, `contract` and `platform` rows and
adds a `session-store` check row, additively, to the same JSON shape:

- **Database file absent** -> `{ name: "session-store", ok: true, detail: "no database at <path>" }`.
  Decision: an absent database is informational, not a failure, so a fresh checkout still passes
  `nexus doctor` and the CLI never creates a database file during doctor. The file is checked
  with `stat` before any open.
- **Database present and healthy** -> `ok: true` with
  `detail: "database: <path> (3 tables, N migrations)"`, after verifying the three session tables
  and `nexus_schema_migrations` exist and every `infrastructureMigrations` id is recorded.
- **Database present but unmigrated/partial** -> `ok: false` with `missing tables: ...` or
  `pending migrations: ...`; overall `ok` becomes `false` and doctor exits 1.
- **Database present but corrupted/unreadable** -> `ok: false` with
  `cannot read database: <message>`; doctor exits 1.

Doctor uses direct `sqlite_master`/`nexus_schema_migrations` queries rather than
`Migrator.status()` because `Migrator.ensureTable()` creates the migrations table, and doctor must
not mutate the database file. `--db` on `doctor` is an additive testing convenience; the default
location is the same `--db` / `NEXUS_DB` / `./nexus.db` resolution.

## Exports

`packages/cli/src/index.ts` keeps exactly its baseline public exports
(`CliIo`, `defaultCliIo`, `USAGE`, `runCli`) and adds none. The session entry point
(`runSessionCommand`) and its helpers are module-internal and are reached through the existing
exported `runCli(argv, io)`, which already supports in-process `CliIo` capture without spawning
processes. This is deliberate: `tests/wave-02c-boundaries.test.ts` and
`tests/wave-02d-boundaries.test.ts` pin the CLI index export list, and those root tests are outside
this scope; adding an export would require updating both snapshots.

## Tests

`packages/cli/test/session-commands.test.ts` (13 tests) uses temp directories with
`mkdtemp`/`rm` cleanup and in-process `CliIo` capture:

- list/show/append/checkpoint/resume/archive/restore happy paths (sequences, statuses, JSON shapes,
  exit codes, migration reporting)
- invalid input: missing session id, unknown session, bad role, bad JSON state, non-object state,
  bad sequence, checkpoint sequence regression, invalid transitions (exit 1, clear message, no
  stack trace); unknown subcommand exit 2
- `--json` purity for list/show/resume (stderr empty, stdout parses as JSON)
- `NEXUS_DB` environment default (via `ConfigService`)
- doctor: no database (must not create a file), migrated database (ok row), unmigrated database
  (failed row), corrupted database (failed row)

Existing `packages/cli/test/cli.test.ts` is unchanged and still green.

## Validation

```
npm run build
node --disable-warning=ExperimentalWarning --test packages/cli/test/*.test.ts
npm run verify
npm run format
```

## Risks and gaps

- No `session create` (or `delete`) command in this scope; sessions for manual use must be seeded
  through `SqliteSessionStore.create`.
- Session commands run migrations on every invocation; the `migrations: applied 0, skipped 2` line
  is emitted on stderr for every non-JSON call on an already-migrated database. It is suppressed in
  `--json` mode only.
- Doctor verifies table presence and applied migration ids, not migration checksums or row
  integrity.
- `runSessionCommand` is not a public export because the Wave 02-C/02-D boundary tests pin the CLI
  index exports; if a named export is wanted, update `WAVE_02C_EXPECTED_ADDITIONS` /
  `WAVE_02D_EXPECTED_ADDITIONS` for `packages/cli/src/index.ts` in those root tests (conductor
  follow-up).
- `docs/architecture/adr/README.md` now lists ADR-024/ADR-025/ADR-026, and the Wave 02-E
  acceptance report is `docs/wave-02e/acceptance-report.md` (written by the conductor).
