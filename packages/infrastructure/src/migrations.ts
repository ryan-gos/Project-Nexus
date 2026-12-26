import { createHash } from "node:crypto";
import { MigrationError, toNexusError } from "@nexus/contracts";
import type { Database } from "./database.js";

export const MIGRATIONS_TABLE = "nexus_schema_migrations";

const MIGRATION_ID_PATTERN = /^\d{4}_[a-z0-9_]+$/;

export interface Migration {
  readonly id: string;
  readonly name: string;
  up(db: Database): void | Promise<void>;
  down?(db: Database): void | Promise<void>;
}

export interface AppliedMigration {
  id: string;
  name: string;
  checksum: string;
  appliedAt: string;
}

export interface MigrationPlan {
  applied: AppliedMigration[];
  skipped: string[];
}

export interface MigrationStatus {
  applied: AppliedMigration[];
  pending: string[];
}

export function defineMigration(migration: Migration): Migration {
  if (!MIGRATION_ID_PATTERN.test(migration.id)) {
    throw new MigrationError(`Invalid migration id "${migration.id}" (expected e.g. "0001_baseline")`);
  }
  if (migration.name.trim().length === 0) {
    throw new MigrationError(`Migration "${migration.id}" must have a name`);
  }
  return migration;
}

export function checksumMigration(migration: Migration): string {
  return createHash("sha256")
    .update(`${migration.id}\n${migration.name}\n${migration.up.toString()}`)
    .digest("hex");
}

export class Migrator {
  private readonly db: Database;
  private readonly migrations: readonly Migration[];

  constructor(db: Database, migrations: readonly Migration[]) {
    this.db = db;
    const seen = new Set<string>();
    for (const migration of migrations) {
      defineMigration(migration);
      if (seen.has(migration.id)) {
        throw new MigrationError(`Duplicate migration id: ${migration.id}`);
      }
      seen.add(migration.id);
    }
    this.migrations = [...migrations].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  async ensureTable(): Promise<void> {
    await this.db.exec(
      `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (` +
        "id TEXT PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)",
    );
  }

  async applied(): Promise<AppliedMigration[]> {
    await this.ensureTable();
    const rows = await this.db.query<{
      id: string;
      name: string;
      checksum: string;
      applied_at: string;
    }>(`SELECT id, name, checksum, applied_at FROM ${MIGRATIONS_TABLE} ORDER BY id ASC`);
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      checksum: row.checksum,
      appliedAt: row.applied_at,
    }));
  }

  async status(): Promise<MigrationStatus> {
    const applied = await this.applied();
    const appliedIds = new Set(applied.map((record) => record.id));
    this.verifyChecksums(applied);
    return {
      applied,
      pending: this.migrations.filter((migration) => !appliedIds.has(migration.id)).map((migration) => migration.id),
    };
  }

  async up(): Promise<MigrationPlan> {
    const applied = await this.applied();
    this.verifyChecksums(applied);
    const appliedIds = new Set(applied.map((record) => record.id));
    const newlyApplied: AppliedMigration[] = [];
    const skipped: string[] = [];

    for (const migration of this.migrations) {
      if (appliedIds.has(migration.id)) {
        skipped.push(migration.id);
        continue;
      }
      const record: AppliedMigration = {
        id: migration.id,
        name: migration.name,
        checksum: checksumMigration(migration),
        appliedAt: new Date().toISOString(),
      };
      try {
        await this.db.transaction(async (tx) => {
          await migration.up(tx);
          await tx.run(
            `INSERT INTO ${MIGRATIONS_TABLE} (id, name, checksum, applied_at) VALUES (?, ?, ?, ?)`,
            [record.id, record.name, record.checksum, record.appliedAt],
          );
        });
      } catch (error) {
        const normalized = toNexusError(error, "NEXUS_MIGRATION");
        throw new MigrationError(`Migration "${migration.id}" failed: ${normalized.message}`, {
          cause: error,
          details: { migrationId: migration.id },
        });
      }
      newlyApplied.push(record);
    }

    return { applied: newlyApplied, skipped };
  }

  async down(steps = 1): Promise<AppliedMigration[]> {
    if (!Number.isInteger(steps) || steps < 1) {
      throw new MigrationError("steps must be a positive integer");
    }
    const applied = await this.applied();
    this.verifyChecksums(applied);
    const byId = new Map(this.migrations.map((migration) => [migration.id, migration] as const));
    const reverted: AppliedMigration[] = [];

    const targets: { record: AppliedMigration; migration: Migration; down: NonNullable<Migration["down"]> }[] = [];
    for (const record of [...applied].reverse().slice(0, steps)) {
      const migration = byId.get(record.id);
      const down = migration?.down;
      if (migration === undefined || down === undefined) {
        throw new MigrationError(`Migration "${record.id}" does not support down()`, {
          details: { migrationId: record.id },
        });
      }
      targets.push({ record, migration, down });
    }

    for (const { record, migration, down } of targets) {
      try {
        await this.db.transaction(async (tx) => {
          await down(tx);
          await tx.run(`DELETE FROM ${MIGRATIONS_TABLE} WHERE id = ?`, [record.id]);
        });
      } catch (error) {
        const normalized = toNexusError(error, "NEXUS_MIGRATION");
        throw new MigrationError(`Rollback of "${migration.id}" failed: ${normalized.message}`, {
          cause: error,
          details: { migrationId: migration.id },
        });
      }
      reverted.push(record);
    }

    return reverted;
  }

  private verifyChecksums(applied: readonly AppliedMigration[]): void {
    const byId = new Map(this.migrations.map((migration) => [migration.id, migration] as const));
    for (const record of applied) {
      const migration = byId.get(record.id);
      if (migration === undefined) {
        throw new MigrationError(`Database has applied migration "${record.id}" that is unknown to this build`);
      }
      const checksum = checksumMigration(migration);
      if (checksum !== record.checksum) {
        throw new MigrationError(`Checksum mismatch for applied migration "${record.id}"`, {
          details: { expected: record.checksum, actual: checksum },
        });
      }
    }
  }
}
