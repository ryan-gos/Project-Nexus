# ADR-008: Versioned configuration snapshot and precedence

- **Status:** Accepted
- **Date:** 2026-12-26
- **Overview IDs:** D9

## Context

Configuration comes from defaults, a persisted file and environment variables, and must be
validated identically by core and modules without leaking `process.env` reads.

## Decision

- `ConfigStore` (`packages/infrastructure/src/config-store.ts`): JSON
  `{ "schemaVersion": "1.0.0", "values": { "<flat dotted key>": <value> } }`,
  `CONFIG_SCHEMA_VERSION = "1.0.0"`; same-major migration chains via `ConfigMigration`
  (`from`/`to`/`migrate`) applied in order with advancement checks; major mismatch or missing
  migration -> `ConfigError`. `parseEnvConfig(env, "NEXUS_")` maps
  `<PREFIX><SEGMENT>[__<SEGMENT>...]` lowercased with `__` -> `.` and parses scalars/JSON.
- `ConfigService` (`packages/core/src/config.ts`): flat snapshot with precedence
  defaults < store < env (`NEXUS_*`), tracks `sources`, `loadedAt`, `schemaVersion`; `set()` stays
  in memory and invalidates cached section validation.
- Typed sections: `ConfigSectionDefinition<T>` (`key`, `version`, `validate`) returns all issues
  with dotted paths; `section()` caches by key and refuses re-validation under a different version
  (`ConfigError`). Core section `core` (`CORE_CONFIG_VERSION = "1.0.0"`): `{ name, logLevel }`.
- `process.env` is read only in `ConfigService` and `parseEnvConfig`; lint enforces
  `no-process-env`.

## Consequences

- New keys are additive (minor); renames/removals require a `ConfigMigration` and version bump.
- Consumers use `ReadonlyConfig` or a validated section; core never reads files or env directly.
- Invalid sections fail fast with all issues in `details.issues`.
