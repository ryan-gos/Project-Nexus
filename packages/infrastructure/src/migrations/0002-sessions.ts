import { defineMigration } from "../migrations.js";

/**
 * Creates the durable session tables used by `SqliteSessionStore`.
 *
 * - `nexus_sessions.seq` is an AUTOINCREMENT rowid alias: it preserves deterministic
 *   insertion order for `list()` and is never reused.
 * - `nexus_session_messages` is keyed by `(session_id, sequence)`; the sequence is
 *   assigned per session starting at 1 and is the message ordering key.
 * - `nexus_session_checkpoints` is keyed by `(session_id, id)`; resume selects by
 *   `sequence` (ties are broken by insert order via the implicit `rowid`).
 * - JSON payloads (`metadata`, `state`) are stored as TEXT and round-tripped on read/write.
 */
export const sessionsMigration = defineMigration({
  id: "0002_sessions",
  name: "create session tables",
  async up(db) {
    await db.exec(
      "CREATE TABLE IF NOT EXISTS nexus_sessions (" +
        "seq INTEGER PRIMARY KEY AUTOINCREMENT, " +
        "id TEXT NOT NULL UNIQUE, " +
        "title TEXT, " +
        "agent_id TEXT, " +
        "provider_id TEXT, " +
        "status TEXT NOT NULL, " +
        "created_at TEXT NOT NULL, " +
        "updated_at TEXT NOT NULL, " +
        "metadata TEXT NOT NULL)",
    );
    await db.exec(
      "CREATE INDEX IF NOT EXISTS idx_nexus_sessions_status_seq ON nexus_sessions (status, seq)",
    );
    await db.exec(
      "CREATE TABLE IF NOT EXISTS nexus_session_messages (" +
        "session_id TEXT NOT NULL REFERENCES nexus_sessions(id) ON DELETE CASCADE, " +
        "sequence INTEGER NOT NULL, " +
        "id TEXT NOT NULL, " +
        "role TEXT NOT NULL, " +
        "content TEXT NOT NULL, " +
        "created_at TEXT NOT NULL, " +
        "run_id TEXT, " +
        "correlation_id TEXT, " +
        "causation_id TEXT, " +
        "event_id TEXT, " +
        "metadata TEXT, " +
        "PRIMARY KEY (session_id, sequence))",
    );
    await db.exec(
      "CREATE INDEX IF NOT EXISTS idx_nexus_session_messages_session_id " +
        "ON nexus_session_messages (session_id, id)",
    );
    await db.exec(
      "CREATE TABLE IF NOT EXISTS nexus_session_checkpoints (" +
        "session_id TEXT NOT NULL REFERENCES nexus_sessions(id) ON DELETE CASCADE, " +
        "id TEXT NOT NULL, " +
        "sequence INTEGER NOT NULL, " +
        "created_at TEXT NOT NULL, " +
        "state TEXT NOT NULL, " +
        "metadata TEXT, " +
        "PRIMARY KEY (session_id, id))",
    );
    await db.exec(
      "CREATE INDEX IF NOT EXISTS idx_nexus_session_checkpoints_sequence " +
        "ON nexus_session_checkpoints (session_id, sequence)",
    );
  },
  async down(db) {
    await db.exec("DROP TABLE IF EXISTS nexus_session_checkpoints");
    await db.exec("DROP TABLE IF EXISTS nexus_session_messages");
    await db.exec("DROP TABLE IF EXISTS nexus_sessions");
  },
});
