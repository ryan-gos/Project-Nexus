import { defineMigration } from "../migrations.js";
import { sessionsMigration } from "./0002-sessions.js";
import { sessionRevisionsMigration } from "./0003-session-revisions.js";

export const baselineMigration = defineMigration({
  id: "0001_baseline",
  name: "create nexus_settings table",
  async up(db) {
    await db.exec(
      "CREATE TABLE IF NOT EXISTS nexus_settings (" +
        "key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)",
    );
  },
  async down(db) {
    await db.exec("DROP TABLE IF EXISTS nexus_settings");
  },
});

export const infrastructureMigrations = [baselineMigration, sessionsMigration, sessionRevisionsMigration];
