# ADR-003: SQLite through `node:sqlite` behind the `Database` abstraction

- **Status:** Accepted
- **Date:** 2026-12-26
- **Overview IDs:** D8

## Context

Persistence must work with no external database server, be verifiable in tests, and allow a
different driver later without touching modules.

## Decision

- Define the `Database` interface (`dialect`, `exec`, `query`, `run`, `transaction`, `close`) in
  `packages/infrastructure/src/database.ts`.
- Ship `SqliteDatabase` as the Wave 01 driver using built-in `node:sqlite` (`DatabaseSync`),
  `BEGIN IMMEDIATE`/`COMMIT`/`ROLLBACK`, nested transactions rejected, booleans bound as `1`/`0`,
  driver errors wrapped as `DatabaseError` with `operation`/`sql` details.
- Migrations (`packages/infrastructure/src/migrations.ts`): `defineMigration` ids
  `000N_snake_case`, `Migrator` applies pending migrations transactionally with
  `nexus_schema_migrations` and SHA-256 checksums (`id`, `name`, `up.toString()`); `0001_baseline`
  creates `nexus_settings`.
- Modules depend on `Database`, never on `SqliteDatabase`.

## Consequences

- Core modules must not import `SqliteDatabase`; dialect-specific SQL belongs in migrations or
  repositories.
- New drivers implement `Database` and register behind a service; no core change required.
- Editing an applied migration is detected via checksum mismatch (`MigrationError`).
