import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  DatabaseError,
  ErrorCodes,
  SessionError,
  type AppendMessageInput,
  type ResumeResult,
  type SessionCheckpoint,
  type SessionStore,
} from "@nexus/contracts";
import {
  Migrator,
  SqliteDatabase,
  SqliteSessionStore,
  infrastructureMigrations,
  sessionsMigration,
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

async function migratedDb(): Promise<SqliteDatabase> {
  const database = new SqliteDatabase();
  await new Migrator(database, infrastructureMigrations).up();
  return database;
}

async function freshStore(
  now: () => string = steppingClock(),
): Promise<{ database: SqliteDatabase; store: SqliteSessionStore }> {
  const database = await migratedDb();
  return { database, store: new SqliteSessionStore(database, { now }) };
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "nexus-session-store-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("0002_sessions migration", () => {
  it("applies 0001 and 0002 in order, creates tables and indexes, and re-runs idempotently", async () => {
    const database = new SqliteDatabase();
    try {
      const migrator = new Migrator(database, infrastructureMigrations);
      assert.deepEqual((await migrator.status()).pending, ["0001_baseline", "0002_sessions", "0003_session_revisions"]);

      const first = await migrator.up();
      assert.deepEqual(first.applied.map((record) => record.id), ["0001_baseline", "0002_sessions", "0003_session_revisions"]);

      const second = await migrator.up();
      assert.deepEqual(second.applied, []);
      assert.deepEqual(second.skipped, ["0001_baseline", "0002_sessions", "0003_session_revisions"]);

      const tables = await database.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'nexus_session%' ORDER BY name",
      );
      assert.deepEqual(tables.map((row) => row.name), [
        "nexus_session_checkpoints",
        "nexus_session_messages",
        "nexus_sessions",
      ]);

      const indexes = await database.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_nexus_session%' ORDER BY name",
      );
      assert.deepEqual(indexes.map((row) => row.name), [
        "idx_nexus_session_checkpoints_sequence",
        "idx_nexus_session_messages_session_id",
        "idx_nexus_sessions_status_seq",
      ]);

      const recorded = await database.query<{ id: string }>(
        "SELECT id FROM nexus_schema_migrations ORDER BY id",
      );
      assert.deepEqual(recorded.map((row) => row.id), ["0001_baseline", "0002_sessions", "0003_session_revisions"]);
    } finally {
      await database.close();
    }
  });

  it("rolls back only 0002_sessions with down(1), keeps nexus_settings, and can re-apply", async () => {
    const database = new SqliteDatabase();
    try {
      const migrator = new Migrator(database, infrastructureMigrations);
      await migrator.up();

      const reverted = await migrator.down(2);
      assert.deepEqual(reverted.map((record) => record.id), [
        "0003_session_revisions",
        "0002_sessions",
      ]);
      assert.deepEqual((await migrator.status()).pending, [
        "0002_sessions",
        "0003_session_revisions",
      ]);

      const tables = await database.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'nexus_session%'",
      );
      assert.deepEqual(tables, []);
      const settings = await database.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'nexus_settings'",
      );
      assert.deepEqual(settings, [{ name: "nexus_settings" }]);

      const reapplied = await migrator.up();
      assert.deepEqual(reapplied.applied.map((record) => record.id), [
        "0002_sessions",
        "0003_session_revisions",
      ]);
      const again = await database.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'nexus_session%' ORDER BY name",
      );
      assert.deepEqual(again.map((row) => row.name), [
        "nexus_session_checkpoints",
        "nexus_session_messages",
        "nexus_sessions",
      ]);

      const full = await migrator.down(3);
      assert.deepEqual(full.map((record) => record.id), [
        "0003_session_revisions",
        "0002_sessions",
        "0001_baseline",
      ]);
      assert.deepEqual((await migrator.status()).pending, ["0001_baseline", "0002_sessions", "0003_session_revisions"]);
    } finally {
      await database.close();
    }
  });

  it("exports 0002_sessions as the tail of infrastructureMigrations with a down()", () => {
    assert.deepEqual(infrastructureMigrations.map((migration) => migration.id), ["0001_baseline", "0002_sessions", "0003_session_revisions"]);
    assert.equal(sessionsMigration.id, "0002_sessions");
    assert.equal(sessionsMigration.name, "create session tables");
    assert.equal(typeof sessionsMigration.down, "function");
  });
});

describe("SqliteSessionStore — sessions", () => {
  it("creates sessions with generated UUIDs, active status, timestamps and rejects bad ids", async () => {
    const { database, store } = await freshStore();
    try {
      const session = await store.create({
        title: "Chat",
        agentId: "agent.echo",
        providerId: "echo",
        metadata: { pinned: true },
      });
      assert.match(session.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      assert.equal(session.status, "active");
      assert.equal(session.title, "Chat");
      assert.equal(session.agentId, "agent.echo");
      assert.equal(session.providerId, "echo");
      assert.deepEqual(session.metadata, { pinned: true });
      assert.match(session.createdAt, /^\d{4}-\d{2}-\d{2}T/);
      assert.equal(session.createdAt, session.updatedAt);

      const custom = await store.create({ id: "session-fixed" });
      assert.equal(custom.id, "session-fixed");
      assert.equal(custom.status, "active");
      assert.equal(custom.title, undefined);
      assert.equal(custom.agentId, undefined);
      assert.equal(custom.providerId, undefined);
      assert.deepEqual(custom.metadata, {});
      await assert.rejects(store.create({ id: "session-fixed" }), isSessionErrorWith("conflict"));
      await assert.rejects(store.create({ id: "" }), isSessionErrorWith("invalid-session"));
      await assert.rejects(store.create({ id: "   " }), isSessionErrorWith("invalid-session"));

      const circular: Record<string, unknown> = {};
      circular.self = circular;
      await assert.rejects(store.create({ metadata: circular }), isSessionErrorWith("invalid-session"));

      assert.equal(await store.get("missing"), undefined);
      const fetched = await store.get("session-fixed");
      assert.deepEqual(fetched, custom);
    } finally {
      await database.close();
    }
  });

  it("returns defensive JSON copies of descriptors", async () => {
    const { database, store } = await freshStore();
    try {
      const inputMetadata = { nested: { count: 1 }, tags: ["a"] };
      const created = await store.create({ metadata: inputMetadata });
      inputMetadata.nested.count = 99;
      inputMetadata.tags.push("mutated");
      const stored = await store.get(created.id);
      assert.equal((stored?.metadata.nested as { count: number }).count, 1);
      assert.deepEqual(stored?.metadata.tags, ["a"]);

      const fromOwn = await store.create({ metadata: { nested: { count: 1 }, tags: ["a"] } });
      (fromOwn.metadata.nested as { count: number }).count = 42;
      (fromOwn.metadata.tags as string[]).push("mutated");
      const reread = await store.get(fromOwn.id);
      assert.equal((reread?.metadata.nested as { count: number }).count, 1);
      assert.deepEqual(reread?.metadata.tags, ["a"]);

      const withUndefined = await store.create({ id: "json", metadata: { keep: 1, drop: undefined } });
      assert.deepEqual(withUndefined.metadata, { keep: 1 });
    } finally {
      await database.close();
    }
  });

  it("lists non-deleted sessions in insertion order and supports archive/restore/delete", async () => {
    const { database, store } = await freshStore();
    try {
      const a = await store.create({ id: "a" });
      await store.create({ id: "b" });
      await store.create({ id: "c" });
      assert.deepEqual((await store.list()).map((s) => s.id), ["a", "b", "c"]);

      const archived = await store.archive(a.id);
      assert.equal(archived.status, "archived");
      assert.equal(archived.updatedAt > a.createdAt, true);
      assert.equal((await store.get("a"))?.status, "archived");
      assert.deepEqual((await store.list()).map((s) => s.id), ["a", "b", "c"]);
      await assert.rejects(store.archive(a.id), (error: unknown) => {
        if (!isSessionErrorWith("invalid-transition")(error)) return false;
        assert.equal((error as SessionError).details?.from, "archived");
        assert.equal((error as SessionError).details?.to, "archived");
        return true;
      });
      const restored = await store.restore(a.id);
      assert.equal(restored.status, "active");
      await assert.rejects(store.restore(a.id), isSessionErrorWith("invalid-transition"));

      assert.equal(await store.delete("b"), true);
      assert.equal(await store.delete("b"), false);
      assert.equal(await store.delete("missing"), false);
      assert.equal((await store.get("b"))?.status, "deleted");
      assert.deepEqual((await store.list()).map((s) => s.id), ["a", "c"]);

      await store.create({ id: "d" });
      assert.deepEqual((await store.list()).map((s) => s.id), ["a", "c", "d"]);

      await assert.rejects(store.archive("b"), isSessionErrorWith("deleted"));
      await assert.rejects(store.restore("b"), isSessionErrorWith("deleted"));
      await assert.rejects(store.archive("missing"), isSessionErrorWith("not-found"));
      await assert.rejects(store.restore("missing"), isSessionErrorWith("not-found"));
      await assert.rejects(store.create({ id: "b" }), isSessionErrorWith("conflict"));

      await store.archive("c");
      assert.equal(await store.delete("c"), true);
      await assert.rejects(store.archive("c"), isSessionErrorWith("deleted"));
    } finally {
      await database.close();
    }
  });
});

describe("SqliteSessionStore — messages", () => {
  it("assigns a monotonic per-session sequence starting at 1 and stores correlation fields", async () => {
    const { database, store } = await freshStore();
    try {
      const session = await store.create({ id: "s1" });
      const first = await store.appendMessage("s1", { role: "user", content: "hello", metadata: { source: "cli" } });
      const second = await store.appendMessage("s1", {
        role: "assistant",
        content: "hi",
        runId: "run-1",
        correlationId: "corr-1",
        causationId: "cause-1",
        eventId: "event-1",
      });
      const third = await store.appendMessage("s1", { role: "tool", content: "result" });

      assert.equal(first.sequence, 1);
      assert.equal(second.sequence, 2);
      assert.equal(third.sequence, 3);
      assert.equal(first.sessionId, "s1");
      assert.match(first.id, /^[0-9a-f-]{36}$/);
      assert.deepEqual(first.metadata, { source: "cli" });
      assert.equal(first.runId, undefined);
      assert.equal(second.metadata, undefined);
      assert.equal(second.runId, "run-1");
      assert.equal(second.correlationId, "corr-1");
      assert.equal(second.causationId, "cause-1");
      assert.equal(second.eventId, "event-1");
      assert.equal(third.metadata, undefined);

      const listed = await store.messages("s1");
      assert.deepEqual(listed.map((m) => m.sequence), [1, 2, 3]);
      assert.deepEqual(listed.map((m) => m.content), ["hello", "hi", "result"]);
      assert.deepEqual(listed[1], second);

      const updated = await store.get("s1");
      assert.equal(updated !== undefined && updated.updatedAt > session.updatedAt, true);
    } finally {
      await database.close();
    }
  });

  it("rejects appendMessage/messages for missing, deleted and invalid input", async () => {
    const { database, store } = await freshStore();
    try {
      const session = await store.create({ id: "s1" });
      await assert.rejects(
        store.appendMessage("missing", { role: "user", content: "x" }),
        isSessionErrorWith("not-found"),
      );
      await assert.rejects(store.messages("missing"), isSessionErrorWith("not-found"));
      // Missing session wins over invalid role, matching InMemorySessionStore.
      await assert.rejects(
        store.appendMessage("missing", { role: "bogus" as never, content: "x" }),
        isSessionErrorWith("not-found"),
      );
      await assert.rejects(
        store.appendMessage("s1", { role: "bogus" as never, content: "x" }),
        isSessionErrorWith("invalid-message"),
      );
      await assert.rejects(
        store.appendMessage("s1", { role: "user", content: 42 as never }),
        isSessionErrorWith("invalid-message"),
      );
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      await assert.rejects(
        store.appendMessage("s1", { role: "user", content: "x", metadata: circular }),
        isSessionErrorWith("invalid-message"),
      );

      assert.equal(await store.delete(session.id), true);
      await assert.rejects(
        store.appendMessage("s1", { role: "user", content: "x" }),
        isSessionErrorWith("deleted"),
      );
      await assert.rejects(store.messages("s1"), isSessionErrorWith("deleted"));
      assert.equal((await store.get("s1"))?.status, "deleted");
    } finally {
      await database.close();
    }
  });

  it("deep-clones message metadata on write and read", async () => {
    const { database, store } = await freshStore();
    try {
      await store.create({ id: "s1" });
      const metadata = { tags: ["a"], nested: { count: 1 } };
      const input: AppendMessageInput = { role: "user", content: "hi", metadata };
      const appended = await store.appendMessage("s1", input);
      metadata.tags.push("mutated");
      metadata.nested.count = 99;
      appended.metadata = { tags: ["mutated"] };

      const stored = await store.messages("s1");
      assert.equal(stored.length, 1);
      assert.deepEqual(stored[0]?.metadata, { tags: ["a"], nested: { count: 1 } });

      const first = stored[0];
      assert.ok(first !== undefined);
      first.content = "changed";
      first.metadata = { tags: ["mutated-again"] };
      const again = await store.messages("s1");
      assert.equal(again[0]?.content, "hi");
      assert.deepEqual(again[0]?.metadata, { tags: ["a"], nested: { count: 1 } });
    } finally {
      await database.close();
    }
  });
});

describe("SqliteSessionStore — checkpoints", () => {
  it("saves checkpoints with deep-cloned state and lists them in sequence order", async () => {
    const { database, store } = await freshStore();
    try {
      await store.create({ id: "s1" });
      const state = { turn: 1, nested: { scratch: ["x"] } };
      const input: SessionCheckpoint = {
        id: "cp-1",
        sessionId: "s1",
        sequence: 2,
        createdAt: "2026-12-26T00:00:01.000Z",
        state,
        metadata: { label: "first" },
      };
      const saved = await store.saveCheckpoint(input);
      assert.deepEqual(saved.state, { turn: 1, nested: { scratch: ["x"] } });
      assert.deepEqual(saved.metadata, { label: "first" });

      // Mutating the input after save must not change the stored checkpoint.
      state.turn = 99;
      state.nested.scratch.push("mutated");
      // Mutating the returned copy must not change the stored checkpoint.
      saved.state.nested = { scratch: ["replaced"] };
      saved.metadata = { label: "changed" };

      const cp2 = await store.saveCheckpoint(checkpointOf("s1", "cp-2", 5, { turn: 5 }));
      assert.equal(cp2.sequence, 5);
      assert.equal(cp2.metadata, undefined);

      const listed = await store.listCheckpoints("s1");
      assert.deepEqual(listed.map((c) => c.id), ["cp-1", "cp-2"]);
      assert.deepEqual(listed[0]?.state, { turn: 1, nested: { scratch: ["x"] } });
      assert.deepEqual(listed[0]?.metadata, { label: "first" });

      listed[0].state.turn = 123;
      const again = await store.listCheckpoints("s1");
      assert.equal(again[0]?.state.turn, 1);
    } finally {
      await database.close();
    }
  });

  it("validates checkpoint session, id, sequence, monotonicity and state", async () => {
    const { database, store } = await freshStore();
    try {
      await store.create({ id: "s1" });
      await store.create({ id: "s2" });

      await assert.rejects(
        store.saveCheckpoint(null as unknown as SessionCheckpoint),
        isSessionErrorWith("invalid-checkpoint"),
      );
      await assert.rejects(
        store.saveCheckpoint(checkpointOf("missing", "cp-0", 0)),
        isSessionErrorWith("not-found"),
      );
      await assert.rejects(
        store.saveCheckpoint(checkpointOf("s1", "", 0)),
        isSessionErrorWith("invalid-checkpoint"),
      );
      await assert.rejects(
        store.saveCheckpoint(checkpointOf("s1", "   ", 0)),
        isSessionErrorWith("invalid-checkpoint"),
      );
      await assert.rejects(
        store.saveCheckpoint(checkpointOf("s1", "cp-neg", -1)),
        isSessionErrorWith("invalid-checkpoint"),
      );
      await assert.rejects(
        store.saveCheckpoint(checkpointOf("s1", "cp-frac", 1.5)),
        isSessionErrorWith("invalid-checkpoint"),
      );
      await assert.rejects(
        store.saveCheckpoint(checkpointOf("s1", "cp-array", 0, [] as unknown as Record<string, unknown>)),
        isSessionErrorWith("invalid-checkpoint"),
      );
      await assert.rejects(
        store.saveCheckpoint(checkpointOf("s1", "cp-null", 0, null as unknown as Record<string, unknown>)),
        isSessionErrorWith("invalid-checkpoint"),
      );
      await assert.rejects(
        store.saveCheckpoint({ ...checkpointOf("s1", "cp-bad-created", 0), createdAt: "" }),
        isSessionErrorWith("invalid-checkpoint"),
      );
      const circularState: Record<string, unknown> = {};
      circularState.self = circularState;
      await assert.rejects(
        store.saveCheckpoint(checkpointOf("s1", "cp-circular", 0, circularState)),
        (error: unknown) => {
          if (!isSessionErrorWith("invalid-checkpoint")(error)) return false;
          assert.ok((error as SessionError).cause instanceof Error);
          return true;
        },
      );

      await store.saveCheckpoint(checkpointOf("s1", "cp-3", 3));
      await assert.rejects(store.saveCheckpoint(checkpointOf("s1", "cp-2", 2)), (error: unknown) => {
        if (!isSessionErrorWith("invalid-checkpoint")(error)) return false;
        assert.equal((error as SessionError).details?.latestSequence, 3);
        return true;
      });
      await assert.rejects(store.saveCheckpoint(checkpointOf("s1", "cp-3", 3)), isSessionErrorWith("conflict"));

      // Equal sequence is allowed (non-decreasing).
      const sameSequence = await store.saveCheckpoint(checkpointOf("s1", "cp-3b", 3));
      assert.equal(sameSequence.sequence, 3);

      // Checkpoints and checkpoint ids are scoped per session.
      const otherCheckpoint = await store.saveCheckpoint(checkpointOf("s2", "cp-other", 0));
      assert.equal(otherCheckpoint.sequence, 0);
      const sameIdOtherSession = await store.saveCheckpoint(checkpointOf("s2", "cp-3", 3));
      assert.equal(sameIdOtherSession.sessionId, "s2");

      await assert.rejects(store.listCheckpoints("missing"), isSessionErrorWith("not-found"));
      await store.delete("s1");
      await assert.rejects(
        store.saveCheckpoint(checkpointOf("s1", "cp-deleted", 9)),
        isSessionErrorWith("deleted"),
      );
      await assert.rejects(store.listCheckpoints("s1"), isSessionErrorWith("deleted"));
    } finally {
      await database.close();
    }
  });
});

describe("SqliteSessionStore — resume", () => {
  it("resumes from the latest checkpoint, a specific checkpoint or an explicit fromSequence", async () => {
    const { database, store } = await freshStore();
    try {
      await store.create({ id: "s1" });
      for (let index = 1; index <= 5; index += 1) {
        await store.appendMessage("s1", { role: "user", content: "m" + index });
      }
      await store.saveCheckpoint(checkpointOf("s1", "cp-2", 2, { turn: 2 }));
      await store.saveCheckpoint(checkpointOf("s1", "cp-4", 4, { turn: 4 }));

      const latest: ResumeResult = await store.resume("s1");
      assert.equal(latest.session.id, "s1");
      assert.equal(latest.session.status, "active");
      assert.equal(latest.checkpoint?.id, "cp-4");
      assert.deepEqual(latest.checkpoint?.state, { turn: 4 });
      assert.deepEqual(latest.messages.map((m) => m.sequence), [5]);
      assert.equal(latest.nextSequence, 6);

      const byId = await store.resume("s1", { checkpointId: "cp-2" });
      assert.equal(byId.checkpoint?.id, "cp-2");
      assert.deepEqual(byId.messages.map((m) => m.sequence), [3, 4, 5]);
      assert.equal(byId.nextSequence, 6);

      const bySequence = await store.resume("s1", { fromSequence: 1 });
      assert.equal(bySequence.checkpoint?.id, "cp-4");
      assert.deepEqual(bySequence.messages.map((m) => m.sequence), [2, 3, 4, 5]);
      assert.equal(bySequence.nextSequence, 6);

      const explicitWins = await store.resume("s1", { checkpointId: "cp-4", fromSequence: 0 });
      assert.deepEqual(explicitWins.messages.map((m) => m.sequence), [1, 2, 3, 4, 5]);

      const all = await store.resume("s1", { fromSequence: 0 });
      assert.equal(all.messages.length, 5);
      assert.equal(all.checkpoint?.id, "cp-4");

      // The next append continues the sequence.
      const appended = await store.appendMessage("s1", { role: "user", content: "m6" });
      assert.equal(appended.sequence, 6);

      await assert.rejects(store.resume("s1", { checkpointId: "missing" }), isSessionErrorWith("not-found"));
      await assert.rejects(store.resume("s1", { fromSequence: -1 }), isSessionErrorWith("invalid-options"));
      await assert.rejects(store.resume("s1", { fromSequence: 1.5 }), isSessionErrorWith("invalid-options"));
      await assert.rejects(store.resume("missing"), isSessionErrorWith("not-found"));

      // Archived sessions remain resumable; deleted sessions do not.
      await store.archive("s1");
      const archivedResume = await store.resume("s1", { checkpointId: "cp-4" });
      assert.equal(archivedResume.session.status, "archived");
      assert.equal(archivedResume.messages[0]?.sequence, 5);
      await store.delete("s1");
      await assert.rejects(store.resume("s1"), isSessionErrorWith("deleted"));
    } finally {
      await database.close();
    }
  });

  it("resumes with no checkpoints from sequence 0", async () => {
    const { database, store } = await freshStore();
    try {
      await store.create({ id: "fresh" });
      const result = await store.resume("fresh");
      assert.equal(result.session.status, "active");
      assert.equal(result.checkpoint, undefined);
      assert.deepEqual(result.messages, []);
      assert.equal(result.nextSequence, 1);

      await store.appendMessage("fresh", { role: "assistant", content: "first" });
      const after = await store.resume("fresh");
      assert.deepEqual(after.messages.map((m) => m.content), ["first"]);
      assert.equal(after.nextSequence, 2);

      const ahead = await store.resume("fresh", { fromSequence: 10 });
      assert.deepEqual(ahead.messages, []);
      assert.equal(ahead.nextSequence, 2);
    } finally {
      await database.close();
    }
  });

  it("selects the most recently saved checkpoint when sequences tie", async () => {
    const { database, store } = await freshStore();
    try {
      await store.create({ id: "s1" });
      await store.saveCheckpoint(checkpointOf("s1", "cp-first", 2, { which: "first" }));
      await store.saveCheckpoint(checkpointOf("s1", "cp-second", 2, { which: "second" }));
      const listed = await store.listCheckpoints("s1");
      assert.deepEqual(listed.map((c) => c.id), ["cp-first", "cp-second"]);
      const latest = await store.resume("s1");
      assert.equal(latest.checkpoint?.id, "cp-second");
      assert.deepEqual(latest.checkpoint?.state, { which: "second" });
      // The saved state mirrors seq; tied checkpoints are both returned by explicit id.
      const first = await store.resume("s1", { checkpointId: "cp-first" });
      assert.deepEqual(first.checkpoint?.state, { which: "first" });
    } finally {
      await database.close();
    }
  });

  it("isolates sessions across messages, checkpoints, sequences and resume", async () => {
    const { database, store } = await freshStore();
    try {
      await store.create({ id: "a" });
      await store.create({ id: "b" });
      await store.appendMessage("a", { role: "user", content: "a-1" });
      await store.appendMessage("b", { role: "user", content: "b-1" });
      await store.appendMessage("a", { role: "user", content: "a-2" });
      await store.appendMessage("b", { role: "user", content: "b-2" });

      const messagesA = await store.messages("a");
      const messagesB = await store.messages("b");
      assert.deepEqual(messagesA.map((m) => m.content), ["a-1", "a-2"]);
      assert.deepEqual(messagesB.map((m) => m.content), ["b-1", "b-2"]);
      assert.deepEqual(messagesA.map((m) => m.sequence), [1, 2]);
      assert.deepEqual(messagesB.map((m) => m.sequence), [1, 2]);
      assert.equal(messagesA.every((m) => m.sessionId === "a"), true);
      assert.equal(messagesB.every((m) => m.sessionId === "b"), true);

      await store.saveCheckpoint(checkpointOf("a", "cp-shared", 1));
      await assert.rejects(store.resume("b", { checkpointId: "cp-shared" }), isSessionErrorWith("not-found"));
      const resumeB = await store.resume("b");
      assert.equal(resumeB.checkpoint, undefined);
      assert.deepEqual(resumeB.messages.map((m) => m.content), ["b-1", "b-2"]);
      assert.deepEqual(await store.listCheckpoints("b"), []);

      const cpB = await store.saveCheckpoint(checkpointOf("b", "cp-shared", 1));
      assert.equal(cpB.sessionId, "b");
      assert.deepEqual((await store.listCheckpoints("a")).map((c) => c.sessionId), ["a"]);
      assert.deepEqual((await store.listCheckpoints("b")).map((c) => c.sessionId), ["b"]);

      assert.equal(await store.delete("a"), true);
      await assert.rejects(store.messages("a"), isSessionErrorWith("deleted"));
      await assert.rejects(store.listCheckpoints("a"), isSessionErrorWith("deleted"));
      await assert.rejects(store.saveCheckpoint(checkpointOf("a", "cp-late", 2)), isSessionErrorWith("deleted"));
      assert.deepEqual((await store.messages("b")).map((m) => m.content), ["b-1", "b-2"]);
      assert.equal((await store.get("b"))?.status, "active");
      const resumeAfterDelete = await store.resume("b", { checkpointId: "cp-shared" });
      assert.equal(resumeAfterDelete.checkpoint?.sessionId, "b");
      assert.equal(resumeAfterDelete.nextSequence, 3);
    } finally {
      await database.close();
    }
  });
});

describe("SqliteSessionStore — durability and failures", () => {
  it("persists sessions, messages and checkpoints across close and reopen", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "data", "sessions.db");
      const firstDb = new SqliteDatabase({ location: file });
      try {
        await new Migrator(firstDb, infrastructureMigrations).up();
        const firstStore = new SqliteSessionStore(firstDb, { now: steppingClock() });
        await firstStore.create({ id: "s1", title: "Persisted", metadata: { nested: { count: 1 } } });
        await firstStore.appendMessage("s1", { role: "user", content: "one", metadata: { n: 1 } });
        await firstStore.appendMessage("s1", { role: "assistant", content: "two", runId: "run-9" });
        await firstStore.saveCheckpoint({
          id: "cp-1",
          sessionId: "s1",
          sequence: 1,
          createdAt: "2026-12-26T00:00:01.000Z",
          state: { cursor: { n: 1 } },
          metadata: { origin: "test" },
        });
      } finally {
        await firstDb.close();
      }

      const secondDb = new SqliteDatabase({ location: file });
      try {
        const plan = await new Migrator(secondDb, infrastructureMigrations).up();
        assert.deepEqual(plan.applied, []);
        assert.deepEqual(plan.skipped, ["0001_baseline", "0002_sessions", "0003_session_revisions"]);

        const secondStore = new SqliteSessionStore(secondDb, { now: steppingClock() });
        const sessions = await secondStore.list();
        assert.deepEqual(sessions.map((s) => s.id), ["s1"]);
        assert.equal(sessions[0]?.title, "Persisted");
        assert.deepEqual(sessions[0]?.metadata, { nested: { count: 1 } });

        const messages = await secondStore.messages("s1");
        assert.deepEqual(messages.map((m) => m.sequence), [1, 2]);
        assert.deepEqual(messages.map((m) => m.content), ["one", "two"]);
        assert.deepEqual(messages[0]?.metadata, { n: 1 });
        assert.equal(messages[1]?.runId, "run-9");

        const checkpoints = await secondStore.listCheckpoints("s1");
        assert.deepEqual(checkpoints.map((c) => c.id), ["cp-1"]);
        assert.deepEqual(checkpoints[0]?.state, { cursor: { n: 1 } });
        assert.deepEqual(checkpoints[0]?.metadata, { origin: "test" });

        const resumed = await secondStore.resume("s1");
        assert.equal(resumed.checkpoint?.id, "cp-1");
        assert.deepEqual(resumed.messages.map((m) => m.sequence), [2]);
        assert.equal(resumed.nextSequence, 3);

        const continued = await secondStore.appendMessage("s1", { role: "user", content: "three" });
        assert.equal(continued.sequence, 3);
      } finally {
        await secondDb.close();
      }
    });
  });

  it("assigns unique monotonic sequences from two stores on the same file database", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "shared.db");
      const dbA = new SqliteDatabase({ location: file });
      const dbB = new SqliteDatabase({ location: file });
      try {
        await new Migrator(dbA, infrastructureMigrations).up();
        const storeA = new SqliteSessionStore(dbA, { now: steppingClock() });
        const storeB = new SqliteSessionStore(dbB, { now: steppingClock() });
        await storeA.create({ id: "s1" });

        const first = await storeA.appendMessage("s1", { role: "user", content: "a-1" });
        const second = await storeB.appendMessage("s1", { role: "assistant", content: "b-2" });
        const third = await storeA.appendMessage("s1", { role: "user", content: "a-3" });
        const fourth = await storeB.appendMessage("s1", { role: "assistant", content: "b-4" });

        assert.deepEqual([first.sequence, second.sequence, third.sequence, fourth.sequence], [1, 2, 3, 4]);
        const seenByA = await storeA.messages("s1");
        const seenByB = await storeB.messages("s1");
        assert.deepEqual(seenByA.map((m) => m.sequence), [1, 2, 3, 4]);
        assert.deepEqual(seenByB.map((m) => m.content), ["a-1", "b-2", "a-3", "b-4"]);
        assert.equal(new Set(seenByA.map((m) => m.id)).size, 4);
      } finally {
        await dbA.close();
        await dbB.close();
      }
    });
  });

  it("wraps database failures in SessionError persistence-failed with the original cause", async () => {
    const unmigrated = new SqliteDatabase();
    try {
      const store = new SqliteSessionStore(unmigrated);
      await assert.rejects(store.list(), (error: unknown) => {
        assert.ok(error instanceof SessionError, "expected SessionError, got " + String(error));
        assert.equal(error.name, "SessionError");
        assert.equal(error.code, ErrorCodes.SESSION);
        assert.equal(error.details?.category, "persistence-failed");
        assert.equal(error.details?.operation, "list");
        assert.ok(error.cause instanceof DatabaseError);
        return true;
      });
      await assert.rejects(store.create({ id: "s1" }), (error: unknown) => {
        assert.ok(error instanceof SessionError);
        assert.equal(error.details?.category, "persistence-failed");
        assert.equal(error.details?.operation, "create");
        assert.ok(error.cause instanceof DatabaseError);
        return true;
      });
    } finally {
      await unmigrated.close();
    }

    const { database, store } = await freshStore();
    await database.close();
    await assert.rejects(store.get("s1"), (error: unknown) => {
      assert.ok(error instanceof SessionError);
      assert.equal(error.details?.category, "persistence-failed");
      assert.equal(error.details?.operation, "get");
      assert.ok(error.cause instanceof DatabaseError);
      return true;
    });
  });

  it("satisfies the SessionStore contract including the optional checkpoint and resume methods", async () => {
    const { database, store } = await freshStore();
    try {
      const contract: SessionStore = store;
      assert.equal(typeof contract.listCheckpoints, "function");
      assert.equal(typeof contract.saveCheckpoint, "function");
      assert.equal(typeof contract.resume, "function");
      const created = await contract.create();
      assert.equal(created.status, "active");
      const appended = await contract.appendMessage(created.id, { role: "user", content: "hello" });
      assert.equal(appended.sequence, 1);
      const resumed = await contract.resume?.(created.id);
      assert.equal(resumed?.nextSequence, 2);
      assert.deepEqual(resumed?.messages.map((m) => m.sequence), [1]);
    } finally {
      await database.close();
    }
  });
});
