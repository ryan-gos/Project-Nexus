import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ConflictError,
  ErrorCodes,
  SessionError,
  type SessionCheckpoint,
  type SessionStatus,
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

function isConflict(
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
    return new Date(Date.UTC(2026, 11, 26, 0, 0, 0, tick)).toISOString();
  };
}

async function freshStore(): Promise<{ database: SqliteDatabase; store: SqliteSessionStore }> {
  const database = new SqliteDatabase();
  await new Migrator(database, infrastructureMigrations).up();
  return { database, store: new SqliteSessionStore(database, { now: steppingClock() }) };
}

function checkpointOf(sessionId: string, id: string, sequence: number): SessionCheckpoint {
  return {
    id,
    sessionId,
    sequence,
    createdAt: "2026-12-26T00:00:00.000Z",
    state: { turn: sequence },
  };
}

async function revisionColumnInfo(
  database: SqliteDatabase,
): Promise<{ name: string; type: string; notnull: number; dflt_value: string | null }[]> {
  const columns = await database.query<{ name: string; type: string; notnull: number; dflt_value: string | null }>(
    "PRAGMA table_info(nexus_sessions)",
  );
  return columns.filter((column) => column.name === "revision");
}

async function rawRevision(database: SqliteDatabase, sessionId: string): Promise<number> {
  const rows = await database.query<{ revision: number }>(
    "SELECT revision FROM nexus_sessions WHERE id = ?",
    [sessionId],
  );
  return Number(rows[0]?.revision);
}

describe("Wave 04 session revision: migration 0003", () => {
  it("appends 0003_session_revisions after 0001/0002 and applies idempotently", async () => {
    const database = new SqliteDatabase();
    try {
      const migrator = new Migrator(database, infrastructureMigrations);
      assert.deepEqual(
        infrastructureMigrations.map((migration) => migration.id),
        ["0001_baseline", "0002_sessions", "0003_session_revisions"],
      );
      assert.equal(sessionRevisionsMigration.id, "0003_session_revisions");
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
      const columns = await revisionColumnInfo(database);
      assert.equal(columns.length, 1);
      assert.equal(columns[0]?.name, "revision");
      assert.equal(columns[0]?.type, "INTEGER");
      assert.equal(Number(columns[0]?.notnull), 1);
      assert.equal(String(columns[0]?.dflt_value), "1");

      const second = await migrator.up();
      assert.deepEqual(second.applied, []);
      assert.deepEqual(second.skipped, [
        "0001_baseline",
        "0002_sessions",
        "0003_session_revisions",
      ]);
      assert.deepEqual((await migrator.status()).pending, []);
      assert.equal((await revisionColumnInfo(database)).length, 1, "re-running up() creates no duplicate column");

      await migrator.down();
      const afterDown = await migrator.status();
      assert.deepEqual(afterDown.pending, ["0003_session_revisions"]);
      assert.equal((await revisionColumnInfo(database)).length, 1, "down() leaves the additive column in place");
      const reapplied = await migrator.up();
      assert.deepEqual(
        reapplied.applied.map((record) => record.id),
        ["0003_session_revisions"],
      );
      assert.equal((await revisionColumnInfo(database)).length, 1);
    } finally {
      await database.close();
    }
  });

  it("is idempotent when the migration up() runs directly more than once", async () => {
    const database = new SqliteDatabase();
    try {
      await new Migrator(database, [infrastructureMigrations[0]!, infrastructureMigrations[1]!]).up();
      assert.equal((await revisionColumnInfo(database)).length, 0, "0002 schema has no revision column");
      await sessionRevisionsMigration.up(database);
      await sessionRevisionsMigration.up(database);
      assert.equal((await revisionColumnInfo(database)).length, 1);
      await sessionRevisionsMigration.down?.(database);
      await sessionRevisionsMigration.up(database);
      assert.equal((await revisionColumnInfo(database)).length, 1);
    } finally {
      await database.close();
    }
  });
});

describe("Wave 04 session revision: revision counter", () => {
  it("starts at 1 and bumps by 1 on append, checkpoint, archive, restore and delete", async () => {
    const { database, store } = await freshStore();
    try {
      const id = "rev-session";
      await store.create({ id });
      assert.equal(await store.revision(id), 1);

      await store.appendMessage(id, { role: "user", content: "one" });
      assert.equal(await store.revision(id), 2);
      await store.appendMessage(id, { role: "assistant", content: "two" });
      assert.equal(await store.revision(id), 3);

      await store.saveCheckpoint(checkpointOf(id, "cp-1", 1));
      assert.equal(await store.revision(id), 4);

      const archived = await store.archive(id);
      assert.equal(archived.status, "archived");
      assert.equal(await store.revision(id), 5);

      const restored = await store.restore(id);
      assert.equal(restored.status, "active");
      assert.equal(await store.revision(id), 6);

      assert.equal(await store.delete(id), true);
      assert.equal(await rawRevision(database, id), 7, "delete bumps the stored revision");
      assert.equal(await store.delete(id), false, "second delete is a no-op");
      assert.equal(await rawRevision(database, id), 7, "no-op delete does not bump");
      await assert.rejects(() => store.revision(id), isSessionErrorWith("deleted"));
    } finally {
      await database.close();
    }
  });

  it("updateStatus applies transitions and returns the new revision and status", async () => {
    const { database, store } = await freshStore();
    try {
      const id = "status-session";
      await store.create({ id });
      assert.deepEqual(await store.updateStatus(id, "archived", { expectedRevision: 1 }), {
        revision: 2,
        status: "archived",
      });
      assert.equal(await store.revision(id), 2);
      assert.deepEqual(await store.updateStatus(id, "active"), { revision: 3, status: "active" });
      assert.equal(await store.revision(id), 3);

      await assert.rejects(
        () => store.updateStatus(id, "bogus" as SessionStatus),
        (error: unknown) => {
          assert.ok(error instanceof SessionError);
          assert.equal(error.details?.category, "invalid-transition");
          return true;
        },
      );
      assert.equal(await store.revision(id), 3, "invalid transition does not bump");

      await store.archive(id);
      assert.equal(await store.revision(id), 4);
      await assert.rejects(
        () => store.archive(id),
        (error: unknown) => {
          assert.ok(error instanceof SessionError);
          assert.equal(error.details?.category, "invalid-transition");
          return true;
        },
      );
      assert.equal(await store.revision(id), 4, "failed transition does not bump");
    } finally {
      await database.close();
    }
  });
});

describe("Wave 04 session revision: optimistic concurrency", () => {
  it("rejects stale archive/restore/updateStatus with ConflictError details and leaves state unchanged", async () => {
    const { database, store } = await freshStore();
    try {
      const id = "opt-session";
      await store.create({ id });
      assert.equal(await store.revision(id), 1);

      await assert.rejects(
        () => store.archive(id, { expectedRevision: 5 }),
        isConflict(id, 5, 1),
      );
      assert.equal((await store.get(id))?.status, "active");
      assert.equal(await store.revision(id), 1, "conflict does not bump");

      const archived = await store.archive(id, { expectedRevision: 1 });
      assert.equal(archived.status, "archived");
      assert.equal(await store.revision(id), 2);

      await assert.rejects(
        () => store.restore(id, { expectedRevision: 1 }),
        isConflict(id, 1, 2),
      );
      assert.equal((await store.get(id))?.status, "archived");
      assert.equal(await store.revision(id), 2);

      const restored = await store.restore(id, { expectedRevision: 2 });
      assert.equal(restored.status, "active");
      assert.equal(await store.revision(id), 3);

      await assert.rejects(
        () => store.updateStatus(id, "archived", { expectedRevision: 2 }),
        isConflict(id, 2, 3),
      );
      assert.equal((await store.get(id))?.status, "active");
      assert.equal(await store.revision(id), 3);

      assert.deepEqual(await store.updateStatus(id, "archived", { expectedRevision: 3 }), {
        revision: 4,
        status: "archived",
      });
      assert.deepEqual(await store.updateStatus(id, "deleted", { expectedRevision: 4 }), {
        revision: 5,
        status: "deleted",
      });
      await assert.rejects(() => store.revision(id), isSessionErrorWith("deleted"));
      await assert.rejects(() => store.archive(id, { expectedRevision: 5 }), isSessionErrorWith("deleted"));
      await assert.rejects(() => store.updateStatus(id, "active", { expectedRevision: 5 }), isSessionErrorWith("deleted"));
    } finally {
      await database.close();
    }
  });

  it("keeps last-write-wins when expectedRevision is omitted", async () => {
    const { database, store } = await freshStore();
    try {
      const id = "lww-session";
      await store.create({ id });
      const staleObservation = await store.revision(id);
      assert.equal(staleObservation, 1);
      await store.appendMessage(id, { role: "user", content: "advance revision" });
      assert.equal(await store.revision(id), 2);

      const archived = await store.archive(id);
      assert.equal(archived.status, "archived", "stale observation is ignored when expectedRevision is omitted");
      assert.equal(await store.revision(id), 3);

      const restored = await store.restore(id);
      assert.equal(restored.status, "active");
      assert.equal(await store.revision(id), 4);

      assert.deepEqual(await store.updateStatus(id, "archived"), { revision: 5, status: "archived" });
      assert.equal(await store.revision(id), 5);
    } finally {
      await database.close();
    }
  });

  it("reports not-found, deleted and invalid-options error categories", async () => {
    const { database, store } = await freshStore();
    try {
      for (const id of ["missing-id", 42 as unknown as string, null as unknown as string]) {
        await assert.rejects(() => store.revision(id), isSessionErrorWith("not-found"));
        await assert.rejects(() => store.archive(id), isSessionErrorWith("not-found"));
        await assert.rejects(() => store.restore(id), isSessionErrorWith("not-found"));
        await assert.rejects(() => store.updateStatus(id, "archived"), isSessionErrorWith("not-found"));
      }

      const id = "invalid-options-session";
      await store.create({ id });
      for (const bad of [0, -1, 1.5, Number.NaN, "1" as unknown as number, null as unknown as number]) {
        await assert.rejects(
          () => store.archive(id, { expectedRevision: bad }),
          isSessionErrorWith("invalid-options"),
          "archive expectedRevision " + String(bad),
        );
        await assert.rejects(
          () => store.restore(id, { expectedRevision: bad }),
          isSessionErrorWith("invalid-options"),
          "restore expectedRevision " + String(bad),
        );
        await assert.rejects(
          () => store.updateStatus(id, "archived", { expectedRevision: bad }),
          isSessionErrorWith("invalid-options"),
          "updateStatus expectedRevision " + String(bad),
        );
      }
      assert.equal((await store.get(id))?.status, "active");
      assert.equal(await store.revision(id), 1, "invalid options never change state or revision");

      await assert.rejects(
        () => store.updateStatus(id, "bogus" as SessionStatus),
        isSessionErrorWith("invalid-transition"),
      );
      assert.equal(await store.revision(id), 1);
    } finally {
      await database.close();
    }
  });
});
