import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  ConflictError,
  ErrorCodes,
  SessionError,
  type SessionCheckpoint,
} from "@nexus/contracts";
import {
  Migrator,
  SqliteDatabase,
  SqliteSessionStore,
  infrastructureMigrations,
  sessionRevisionsMigration,
} from "@nexus/infrastructure";

function isSessionErrorWith(category: string): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert.ok(error instanceof SessionError, "expected SessionError, got " + String(error));
    assert.equal(error.name, "SessionError");
    assert.equal(error.code, ErrorCodes.SESSION);
    assert.equal(error.details?.category, category);
    return true;
  };
}

function isRevisionConflict(
  sessionId: string,
  expectedRevision: number,
  actualRevision: number,
): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert.ok(error instanceof ConflictError, "expected ConflictError, got " + String(error));
    assert.equal(error.name, "ConflictError");
    assert.equal(error.code, ErrorCodes.CONFLICT);
    assert.deepEqual(error.details, { sessionId, expectedRevision, actualRevision });
    return true;
  };
}

function steppingClock(): () => string {
  let tick = 0;
  return () => {
    tick += 1;
    return new Date(Date.UTC(2026, 0, 1, 0, 0, 0, tick)).toISOString();
  };
}

function checkpointOf(
  sessionId: string,
  id: string,
  sequence: number,
  state: Record<string, unknown> = { turn: sequence },
): SessionCheckpoint {
  return {
    id,
    sessionId,
    sequence,
    createdAt: "2026-12-26T00:00:00.000Z",
    state,
  };
}

async function freshStore(): Promise<{ database: SqliteDatabase; store: SqliteSessionStore }> {
  const database = new SqliteDatabase();
  await new Migrator(database, infrastructureMigrations).up();
  return { database, store: new SqliteSessionStore(database, { now: steppingClock() }) };
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "nexus-session-revision-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function revisionColumns(database: SqliteDatabase): Promise<{ name: string; type: string; notnull: number; dflt_value: string | null }[]> {
  const columns = await database.query<{ name: string; type: string; notnull: number; dflt_value: string | null }>(
    "PRAGMA table_info(nexus_sessions)",
  );
  return columns.filter((column) => column.name === "revision");
}

describe("0003_session_revisions migration", () => {
  it("applies after 0001/0002 and adds revision INTEGER NOT NULL DEFAULT 1", async () => {
    const database = new SqliteDatabase();
    try {
      const migrator = new Migrator(database, infrastructureMigrations);
      assert.deepEqual((await migrator.status()).pending, [
        "0001_baseline",
        "0002_sessions",
        "0003_session_revisions",
      ]);

      const first = await migrator.up();
      assert.deepEqual(
        first.applied.map((record) => record.id),
        ["0001_baseline", "0002_sessions", "0003_session_revisions"],
      );

      const columns = await revisionColumns(database);
      assert.equal(columns.length, 1);
      assert.equal(columns[0]?.name, "revision");
      assert.equal(columns[0]?.type, "INTEGER");
      assert.equal(Number(columns[0]?.notnull), 1);
      assert.equal(String(columns[0]?.dflt_value), "1");

      const second = await migrator.up();
      assert.deepEqual(second.applied, []);
      assert.deepEqual(second.skipped, ["0001_baseline", "0002_sessions", "0003_session_revisions"]);
    } finally {
      await database.close();
    }
  });

  it("is idempotent when up() runs directly more than once", async () => {
    const database = new SqliteDatabase();
    try {
      await new Migrator(database, [infrastructureMigrations[0]!, infrastructureMigrations[1]!]).up();
      await sessionRevisionsMigration.up(database);
      await sessionRevisionsMigration.up(database);
      assert.equal((await revisionColumns(database)).length, 1);
    } finally {
      await database.close();
    }
  });

  it("down() is a documented no-op that removes only the ledger record; re-apply preserves data", async () => {
    const database = new SqliteDatabase();
    try {
      const migrator = new Migrator(database, infrastructureMigrations);
      await migrator.up();
      const store = new SqliteSessionStore(database, { now: steppingClock() });
      await store.create({ id: "s1" });
      await store.appendMessage("s1", { role: "user", content: "one" });
      assert.equal(await store.revision("s1"), 2);

      const reverted = await migrator.down();
      assert.deepEqual(reverted.map((record) => record.id), ["0003_session_revisions"]);
      assert.deepEqual((await migrator.status()).pending, ["0003_session_revisions"]);
      // SQLite cannot drop the column without a rebuild, so down() leaves it (and its values) in place.
      assert.equal((await revisionColumns(database)).length, 1);
      const raw = await database.query<{ revision: number }>(
        "SELECT revision FROM nexus_sessions WHERE id = ?",
        ["s1"],
      );
      assert.equal(Number(raw[0]?.revision), 2);

      const reapplied = await migrator.up();
      assert.deepEqual(reapplied.applied.map((record) => record.id), ["0003_session_revisions"]);
      assert.equal((await revisionColumns(database)).length, 1);
      assert.equal(await store.revision("s1"), 2);
      assert.equal((await store.messages("s1")).length, 1);
    } finally {
      await database.close();
    }
  });
});

describe("SqliteSessionStore — revision maintenance", () => {
  it("starts at 1 and increments on every mutating write", async () => {
    const { database, store } = await freshStore();
    try {
      await store.create({ id: "s1" });
      assert.equal(await store.revision("s1"), 1);

      await store.appendMessage("s1", { role: "user", content: "one" });
      assert.equal(await store.revision("s1"), 2);

      await store.saveCheckpoint(checkpointOf("s1", "cp-1", 1));
      assert.equal(await store.revision("s1"), 3);

      await store.archive("s1");
      assert.equal(await store.revision("s1"), 4);

      await store.restore("s1");
      assert.equal(await store.revision("s1"), 5);

      assert.equal(await store.delete("s1"), true);
      const raw = await database.query<{ revision: number; status: string }>(
        "SELECT revision, status FROM nexus_sessions WHERE id = ?",
        ["s1"],
      );
      assert.equal(Number(raw[0]?.revision), 6);
      assert.equal(raw[0]?.status, "deleted");

      // A second delete is a no-op (returns false) and does not bump the revision.
      assert.equal(await store.delete("s1"), false);
      const again = await database.query<{ revision: number }>(
        "SELECT revision FROM nexus_sessions WHERE id = ?",
        ["s1"],
      );
      assert.equal(Number(again[0]?.revision), 6);
    } finally {
      await database.close();
    }
  });

  it("keeps revisions isolated per session", async () => {
    const { database, store } = await freshStore();
    try {
      await store.create({ id: "a" });
      await store.create({ id: "b" });
      await store.appendMessage("a", { role: "user", content: "a-1" });
      await store.appendMessage("a", { role: "user", content: "a-2" });
      await store.appendMessage("b", { role: "user", content: "b-1" });
      assert.equal(await store.revision("a"), 3);
      assert.equal(await store.revision("b"), 2);
    } finally {
      await database.close();
    }
  });

  it("revision() rejects missing, non-string and deleted sessions with the expected categories", async () => {
    const { database, store } = await freshStore();
    try {
      await assert.rejects(store.revision("missing"), isSessionErrorWith("not-found"));
      await assert.rejects(store.revision(123 as unknown as string), isSessionErrorWith("not-found"));

      await store.create({ id: "s1" });
      await store.delete("s1");
      await assert.rejects(store.revision("s1"), isSessionErrorWith("deleted"));
    } finally {
      await database.close();
    }
  });
});

describe("SqliteSessionStore — optimistic concurrency", () => {
  it("rejects a stale expectedRevision with ConflictError details across two store instances", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "revisions.db");
      const dbA = new SqliteDatabase({ location: file, busyTimeoutMs: 1000 });
      const dbB = new SqliteDatabase({ location: file, busyTimeoutMs: 1000 });
      try {
        await new Migrator(dbA, infrastructureMigrations).up();
        const storeA = new SqliteSessionStore(dbA, { now: steppingClock() });
        const storeB = new SqliteSessionStore(dbB, { now: steppingClock() });
        await storeA.create({ id: "s1" });

        const revA = await storeA.revision("s1");
        const revB = await storeB.revision("s1");
        assert.equal(revA, 1);
        assert.equal(revB, 1);

        const archived = await storeA.archive("s1", { expectedRevision: revA });
        assert.equal(archived.status, "archived");
        assert.equal(await storeA.revision("s1"), 2);

        await assert.rejects(storeB.archive("s1", { expectedRevision: revB }), isRevisionConflict("s1", 1, 2));
        // The conflict did not change the stored state.
        assert.equal((await storeB.get("s1"))?.status, "archived");
        assert.equal(await storeB.revision("s1"), 2);

        // Re-read and retry with the fresh revision succeeds.
        const fresh = await storeB.revision("s1");
        const restored = await storeB.restore("s1", { expectedRevision: fresh });
        assert.equal(restored.status, "active");
        assert.equal(await storeB.revision("s1"), 3);
      } finally {
        await dbA.close();
        await dbB.close();
      }
    });
  });

  it("updateStatus returns { revision, status } and checks expectedRevision", async () => {
    const { database, store } = await freshStore();
    try {
      await store.create({ id: "s1" });
      const archived = await store.updateStatus("s1", "archived", { expectedRevision: 1 });
      assert.deepEqual(archived, { revision: 2, status: "archived" });

      await assert.rejects(
        store.updateStatus("s1", "active", { expectedRevision: 1 }),
        isRevisionConflict("s1", 1, 2),
      );
      const restored = await store.updateStatus("s1", "active", { expectedRevision: 2 });
      assert.deepEqual(restored, { revision: 3, status: "active" });

      const deleted = await store.updateStatus("s1", "deleted", { expectedRevision: 3 });
      assert.deepEqual(deleted, { revision: 4, status: "deleted" });
      assert.equal((await store.get("s1"))?.status, "deleted");

      // deleted is terminal and rejects further status updates.
      await assert.rejects(store.updateStatus("s1", "active", { expectedRevision: 4 }), isSessionErrorWith("deleted"));
    } finally {
      await database.close();
    }
  });

  it("last write wins when expectedRevision is omitted (unchanged behavior)", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "last-write.db");
      const dbA = new SqliteDatabase({ location: file, busyTimeoutMs: 1000 });
      const dbB = new SqliteDatabase({ location: file, busyTimeoutMs: 1000 });
      try {
        await new Migrator(dbA, infrastructureMigrations).up();
        const storeA = new SqliteSessionStore(dbA, { now: steppingClock() });
        const storeB = new SqliteSessionStore(dbB, { now: steppingClock() });
        await storeA.create({ id: "s1" });

        await storeA.archive("s1");
        assert.equal(await storeB.revision("s1"), 2);
        const restored = await storeB.restore("s1");
        assert.equal(restored.status, "active");
        assert.equal(await storeB.revision("s1"), 3);
      } finally {
        await dbA.close();
        await dbB.close();
      }
    });
  });

  it("interleaved appendMessage from two store instances yields unique sequences and bumps revision twice", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "append.db");
      const dbA = new SqliteDatabase({ location: file, busyTimeoutMs: 1000 });
      const dbB = new SqliteDatabase({ location: file, busyTimeoutMs: 1000 });
      try {
        await new Migrator(dbA, infrastructureMigrations).up();
        const storeA = new SqliteSessionStore(dbA, { now: steppingClock() });
        const storeB = new SqliteSessionStore(dbB, { now: steppingClock() });
        await storeA.create({ id: "s1" });

        // Two connections on the same file each perform a write transaction; SQLite serializes
        // them (BEGIN IMMEDIATE) so the per-session sequences stay unique and every write bumps
        // the session revision.
        const first = await storeA.appendMessage("s1", { role: "user", content: "a" });
        const second = await storeB.appendMessage("s1", { role: "assistant", content: "b" });
        assert.deepEqual([first.sequence, second.sequence], [1, 2]);
        const messages = await storeA.messages("s1");
        assert.deepEqual(messages.map((message) => message.sequence), [1, 2]);
        assert.equal(new Set(messages.map((message) => message.id)).size, 2);
        assert.equal(await storeA.revision("s1"), 3);
      } finally {
        await dbA.close();
        await dbB.close();
      }
    });
  });

  it("rejects invalid expectedRevision values with SessionError invalid-options", async () => {
    const { database, store } = await freshStore();
    try {
      await store.create({ id: "s1" });
      for (const bad of [0, -1, 1.5, Number.NaN]) {
        await assert.rejects(
          store.archive("s1", { expectedRevision: bad }),
          isSessionErrorWith("invalid-options"),
        );
      }
      await assert.rejects(
        store.updateStatus("s1", "archived", { expectedRevision: 0 }),
        isSessionErrorWith("invalid-options"),
      );
      // Invalid option did not change state.
      assert.equal((await store.get("s1"))?.status, "active");
      assert.equal(await store.revision("s1"), 1);
    } finally {
      await database.close();
    }
  });

  it("preserves other SessionError categories alongside ConflictError", async () => {
    const { database, store } = await freshStore();
    try {
      await assert.rejects(store.create({ id: "  " }), isSessionErrorWith("invalid-session"));
      await store.create({ id: "s1" });
      await assert.rejects(store.create({ id: "s1" }), isSessionErrorWith("conflict"));
      await assert.rejects(
        store.appendMessage("s1", { role: "bogus" as unknown as "user", content: "x" }),
        isSessionErrorWith("invalid-message"),
      );
      await assert.rejects(
        store.appendMessage("missing", { role: "user", content: "x" }),
        isSessionErrorWith("not-found"),
      );
      await assert.rejects(
        store.updateStatus("s1", "archived", { expectedRevision: 99 }),
        isRevisionConflict("s1", 99, 1),
      );
      await assert.rejects(
        store.updateStatus("s1", "bogus" as unknown as "active"),
        isSessionErrorWith("invalid-transition"),
      );
      await store.archive("s1");
      await assert.rejects(store.archive("s1"), isSessionErrorWith("invalid-transition"));
      await assert.rejects(
        store.saveCheckpoint(checkpointOf("s1", "cp", -1)),
        isSessionErrorWith("invalid-checkpoint"),
      );
      await assert.rejects(store.resume("s1", { fromSequence: -1 }), isSessionErrorWith("invalid-options"));
      await store.delete("s1");
      await assert.rejects(
        store.appendMessage("s1", { role: "user", content: "late" }),
        isSessionErrorWith("deleted"),
      );
    } finally {
      await database.close();
    }
  });
});
