import { defineMigration } from "../migrations.js";
import type { Database } from "../database.js";

/**
 * Adds a per-session optimistic concurrency `revision` column (ADR-032).
 *
 * SQLite has no `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, so `up()` guards the ALTER with
 * `PRAGMA table_info(nexus_sessions)` in TypeScript. Re-running `up()` after the column exists
 * is a no-op, which keeps the migration safe when applied outside the `Migrator` ledger.
 */
export const sessionRevisionsMigration = defineMigration({
  id: "0003_session_revisions",
  name: "add session revision column",
  async up(db) {
    if (await hasRevisionColumn(db)) return;
    await db.exec("ALTER TABLE nexus_sessions ADD COLUMN revision INTEGER NOT NULL DEFAULT 1");
  },
  async down() {
    // Intentionally a no-op: SQLite cannot drop a column without rebuilding the table, and a
    // rebuild would lose the revision history / risk data on older SQLite builds. The additive
    // column (default 1) remains harmless if the migration ledger entry is removed (ADR-032).
  },
});

async function hasRevisionColumn(db: Database): Promise<boolean> {
  const columns = await db.query<{ name: string }>("PRAGMA table_info(nexus_sessions)");
  return columns.some((column) => column.name === "revision");
}
