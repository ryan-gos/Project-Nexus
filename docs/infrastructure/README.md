# Infrastructure

**Status:** Wave 01 baseline (v0.1)
**Owner:** Infrastructure Engineer

Wave 01 infrastructure is zero-dependency and lives in `@nexus/infrastructure` (with build tooling in the repo root). Every primitive is reusable by modules without going through the kernel.

## 1. Build and automation

| Tool | File | Purpose |
| --- | --- | --- |
| npm workspaces | root `package.json` | Links `packages/*`; dev dependencies only (`typescript`, `@types/node`) |
| TypeScript project references | `tsconfig.base.json`, `packages/*/tsconfig.json` | `npm run build` = `tsc -b contracts infrastructure core cli`; emits `dist/` + `.d.ts` |
| Test typecheck | `tsconfig.tests.json` | `npm run typecheck` checks `packages/*/test/**/*.ts` against built declarations |
| Test runner | `scripts/test.mjs` | Collects `packages/*/test/**/*.test.ts` and runs `node --test` (native type stripping) |
| Lint | `scripts/lint.mjs` | Boundary, dependency and coding rule checks over `packages/*/src` |
| Format | `scripts/format.mjs` | `--check` (default) or `--write`; LF, trailing whitespace, blank lines, final newline |
| Clean | `scripts/clean.mjs` | Removes every `packages/*/dist` |
| CI | `.github/workflows/ci.yml` | `npm ci` then `npm run verify` on Node 24 (push to `main`, every PR, `workflow_dispatch`) |

`npm run verify` = `format:check` -> `lint` -> `build` -> `typecheck` -> `test`.

### Fresh environment bootstrap

1. Install Node.js >= 24 (includes `node:sqlite` and native TypeScript type stripping).
2. `npm install` (no network at runtime; install only fetches TypeScript and Node type definitions).
3. `npm run build`.
4. `npm test` (full suite; see `docs/testing/test-strategy.md`).
5. `npm run nexus -- doctor` -> `{ "ok": true, ... }`.
6. Optional smoke: `npm run nexus -- migrate --db ./tmp/nexus.db` -> applies `0001_baseline`.

## 2. Structured logging (`src/logger.ts`)

```ts
const logger = createLogger({ level: "info", module: "my.module", bindings: { runId } });
logger.child({ requestId }, "my.request").info("request handled", { status: 200, durationMs: 12 });
```

- Record shape (`LogRecord`): `timestamp` (ISO), `level`, `message`, optional `module`, `bindings`, `fields`, `error` (`SerializedNexusError`).
- Levels: `trace` < `debug` < `info` < `warn` < `error` < `fatal`; records below `logger.level` are dropped.
- Sinks: `createConsoleSink()` (JSON line per record; `warn`/`error`/`fatal` go to stderr, others to stdout) is the default; `createMemorySink(limit?)` keeps records for tests/diagnostics; any `(record) => void` can be passed via `sinks`.
- Redaction: keys matching sensitive names (`password`, `*secret`, `*token`, `*apikey`, `authorization`, `cookie`, `*credential`) are replaced with `[REDACTED]` recursively; circular references become `[Circular]`; `Error` values are serialized with `code`, `cause` chain and stack.
- `child(bindings, module?)` merges bindings without mutating the parent.

## 3. Configuration store (`src/config-store.ts`)

- File format: `{ "schemaVersion": "1.0.0", "values": { "<flat dotted key>": <value> } }`.
- `ConfigStore` API: `get`, `set` (chainable), `delete`, `has`, `keys`, `toObject`, `toJSON`, `save(path)`, `fromFile(path, options)`, `fromObject(raw, options)`.
- Missing file -> empty store (created on next `save`). Invalid JSON, missing `schemaVersion`/`values`, or a major mismatch -> `ConfigError`.
- Same-major schema migrations: pass `migrations: ConfigMigration[]` (`from`, `to`, `migrate(values)`); they are applied in order until the target version; missing or non-advancing migrations -> `ConfigError`.
- `parseEnvConfig(env, prefix = "NEXUS_")`: `<PREFIX>` + lowercased path with `__` as separator; JSON-ish values are parsed (booleans, `null`, numbers, objects, arrays), everything else stays a string.
- `CONFIG_SCHEMA_VERSION = "1.0.0"`. Persistence belongs here; merging precedence and typed section validation belong to `ConfigService` in `@nexus/core`.

## 4. Database abstraction (`src/database.ts`)

```ts
export interface Database {
  readonly dialect: string;
  exec(sql: string): Promise<void>;
  query<T>(sql: string, params?: SqlParams): Promise<T[]>;
  run(sql: string, params?: SqlParams): Promise<{ changes: number; lastInsertRowid?: number }>;
  transaction<T>(work: (tx: Database) => T | Promise<T>): Promise<T>;
  close(): Promise<void>;
}
```

- `SqliteDatabase({ location })` uses built-in `node:sqlite` (`DatabaseSync`); `location` defaults to `:memory:`; parent directories are created for file paths. Booleans are bound as `1`/`0`; rows are returned as plain objects.
- Transactions use `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK`; nested transactions throw `DatabaseError`; failures rethrow the original error after rollback.
- All driver failures are wrapped as `DatabaseError` (`NEXUS_DATABASE`) with `operation` and `sql` in `details`.
- Modules must depend on the `Database` interface, not on `SqliteDatabase`.

## 5. Migrations (`src/migrations.ts`)

- `defineMigration({ id, name, up, down? })`; id format `000N_snake_case`; unique ids.
- `Migrator(db, migrations)` sorts by id and verifies SHA-256 checksums (id + name + `up.toString()`) of applied migrations against the registry; edited or unknown applied migrations throw `MigrationError`.
- Table: `nexus_schema_migrations(id TEXT PK, name TEXT, checksum TEXT, applied_at TEXT)`.
- `up()` applies pending migrations each inside a transaction together with the insert; failure rolls back the migration and does not record it; re-running is idempotent (`skipped` lists already applied ids).
- `down(steps = 1)` reverts the most recent `steps` applied migrations in reverse order; if any target lacks `down()` it throws `MigrationError` before reverting any.
- `status()` returns `{ applied, pending }`.
- Wave 01 baseline: `0001_baseline` creates `nexus_settings(key TEXT PK, value TEXT, updated_at TEXT)`; `infrastructureMigrations` is the exported list used by the CLI.

## 6. Diagnostics (`src/diagnostics.ts`)

- `DiagnosticCollector({ limit = 500, logger? })` implements `DiagnosticSink`.
- `record(entry)` adds `id` (`diag_<uuid>`) + ISO `timestamp`, keeps a bounded ring buffer, and emits a debug log line.
- `capture(error, { moduleId?, code?, severity?, context? })` normalizes any thrown value with `toNexusError`, records `error.toJSON()` and returns the stored `DiagnosticRecord`.
- Query: `list()`, `recent(limit)`, `count(severity?)`, `clear()`. Severity: `debug | info | warning | error | critical`.

## 7. Metrics (`src/metrics.ts`)

- `MetricsRegistry` implements `MetricsRecorder`: `increment(name, value = 1, labels?)`, `gauge`, `observe` (histogram: count/sum/min/max/average), `time(name, fn, labels?)`, `timeAsync`, `snapshot()`, `reset()`.
- Series are keyed by name + sorted labels; non-finite values throw `ValidationError`.
- Kernel records `nexus.kernel.{init,start,stop}.duration` and `nexus.module.{init,start}.duration` (label `module`).
- In-process only in Wave 01; swap the recorder for an exporter in later waves.

## 8. Diagnostics and reliability hooks for later waves

- Correlation: `NexusEvent.correlationId` / `causationId`; log bindings carry `runId`/`requestId`/`moduleId`.
- Health: `kernel.health()` returns state + per-module state; provider adapters may implement `healthCheck()`.
- Change feeds: `nexus.core.**` events cover kernel/module/provider/workspace transitions; failures are mirrored into diagnostics and logs.
- Extension seams: `Database`, `LogSink`, `MetricsRecorder`, `DiagnosticSink`, `ConfigMigration`, `Migration`.
