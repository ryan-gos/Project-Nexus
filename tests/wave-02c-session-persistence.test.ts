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
  type SessionCheckpoint,
  type SessionRole,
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
    return new Date(Date.UTC(2026, 11, 26, 0, 0, 0, tick)).toISOString();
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

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "nexus-qa-session-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function memoryStore(): Promise<{ database: SqliteDatabase; store: SqliteSessionStore }> {
  const database = new SqliteDatabase();
  await new Migrator(database, infrastructureMigrations).up();
  return { database, store: new SqliteSessionStore(database, { now: steppingClock() }) };
}

describe("Wave 02-C C1 QA: 0002_sessions migration", () => {
  it("reports pending/applied/skipped, applies 0001 then 0002 idempotently and creates tables and indexes", async () => {
    const database = new SqliteDatabase();
    try {
      const migrator = new Migrator(database, infrastructureMigrations);
      assert.deepEqual((await migrator.status()).pending, ["0001_baseline", "0002_sessions", "0003_session_revisions"]);
      assert.deepEqual((await migrator.status()).applied, []);

      const first = await migrator.up();
      assert.deepEqual(first.applied.map((record) => record.id), ["0001_baseline", "0002_sessions", "0003_session_revisions"]);
      assert.deepEqual(first.skipped, []);
      assert.deepEqual(
        (await migrator.status()).applied.map((record) => record.id),
        ["0001_baseline", "0002_sessions", "0003_session_revisions"],
      );
      assert.deepEqual((await migrator.status()).pending, []);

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
      const settings = await database.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'nexus_settings'",
      );
      assert.deepEqual(settings, [{ name: "nexus_settings" }]);
    } finally {
      await database.close();
    }
  });

  it("rolls back 0002_sessions with down() and removes every session table while keeping 0001", async () => {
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

      const sessionTables = await database.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'nexus_session%'",
      );
      assert.deepEqual(sessionTables, []);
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
      assert.equal(again.length, 3);

      const fullRollback = await migrator.down(3);
      assert.deepEqual(fullRollback.map((record) => record.id), [
        "0003_session_revisions",
        "0002_sessions",
        "0001_baseline",
      ]);
      assert.deepEqual((await migrator.status()).pending, ["0001_baseline", "0002_sessions", "0003_session_revisions"]);
    } finally {
      await database.close();
    }
  });

  it("exports sessionsMigration as the 0002 tail of infrastructureMigrations with a down()", () => {
    assert.deepEqual(infrastructureMigrations.map((migration) => migration.id), ["0001_baseline", "0002_sessions", "0003_session_revisions"]);
    assert.equal(sessionsMigration.id, "0002_sessions");
    assert.equal(sessionsMigration.name, "create session tables");
    assert.equal(typeof sessionsMigration.up, "function");
    assert.equal(typeof sessionsMigration.down, "function");
  });
});

describe("Wave 02-C C1 QA: SqliteSessionStore CRUD and messages on a temp-file database", () => {
  it("creates, gets and lists sessions in insertion order and excludes deleted sessions", async () => {
    await withTempDir(async (dir) => {
      const database = new SqliteDatabase({ location: join(dir, "nexus-qa.db") });
      try {
        await new Migrator(database, infrastructureMigrations).up();
        const store = new SqliteSessionStore(database, { now: steppingClock() });

        const generated = await store.create({ title: "Chat", agentId: "agent.qa", providerId: "qa.provider", metadata: { pinned: true } });
        assert.match(generated.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
        assert.equal(generated.status, "active");
        assert.equal(generated.title, "Chat");
        assert.equal(generated.agentId, "agent.qa");
        assert.equal(generated.providerId, "qa.provider");
        assert.deepEqual(generated.metadata, { pinned: true });
        assert.equal(generated.createdAt, generated.updatedAt);
        assert.match(generated.createdAt, /^\d{4}-\d{2}-\d{2}T/);

        const first = await store.create({ id: "s-a" });
        const second = await store.create({ id: "s-b", metadata: { n: 2 } });
        await store.create({ id: "s-c" });
        assert.deepEqual(first.metadata, {});
        assert.equal(first.title, undefined);
        assert.equal(first.agentId, undefined);
        assert.equal(first.providerId, undefined);
        assert.equal(second.id, "s-b");
        assert.deepEqual((await store.list()).map((session) => session.id), [generated.id, "s-a", "s-b", "s-c"]);

        assert.equal(await store.get("missing"), undefined);
        const fetched = await store.get("s-b");
        assert.deepEqual(fetched, second);
        assert.deepEqual(await store.list(), [generated, first, second, (await store.get("s-c"))]);
      } finally {
        await database.close();
      }
    });
  });

  it("appends messages with a per-session monotonic sequence starting at 1 and stores correlation fields", async () => {
    const { database, store } = await memoryStore();
    try {
      await store.create({ id: "s1" });
      const first = await store.appendMessage("s1", {
        role: "user",
        content: "hello",
        metadata: { source: "qa" },
        runId: "run-1",
        correlationId: "corr-1",
        causationId: "cause-1",
        eventId: "event-1",
      });
      const second = await store.appendMessage("s1", { role: "assistant", content: "hi" });
      const third = await store.appendMessage("s1", { role: "tool", content: "result" });

      assert.deepEqual([first.sequence, second.sequence, third.sequence], [1, 2, 3]);
      assert.equal(first.sessionId, "s1");
      assert.equal(first.role, "user");
      assert.equal(first.content, "hello");
      assert.match(first.id, /^[0-9a-f-]{36}$/);
      assert.deepEqual(first.metadata, { source: "qa" });
      assert.equal(first.runId, "run-1");
      assert.equal(first.correlationId, "corr-1");
      assert.equal(first.causationId, "cause-1");
      assert.equal(first.eventId, "event-1");
      assert.equal(second.runId, undefined);
      assert.equal(second.metadata, undefined);

      const messages = await store.messages("s1");
      assert.deepEqual(messages.map((message) => message.sequence), [1, 2, 3]);
      assert.deepEqual(messages.map((message) => message.content), ["hello", "hi", "result"]);
      assert.deepEqual(messages[0], first);

      const before = await store.get("s1");
      await store.appendMessage("s1", { role: "user", content: "later" });
      const after = await store.get("s1");
      assert.ok(after !== undefined && before !== undefined);
      assert.ok(after.updatedAt > before.updatedAt, "appendMessage must bump session updatedAt");
      assert.equal(after.createdAt, before.createdAt);
    } finally {
      await database.close();
    }
  });

  it("archives, restores and soft-deletes with terminal deleted state", async () => {
    const { database, store } = await memoryStore();
    try {
      const created = await store.create({ id: "s1" });
      const archived = await store.archive("s1");
      assert.equal(archived.status, "archived");
      assert.ok(archived.updatedAt > created.updatedAt);
      assert.equal((await store.get("s1"))?.status, "archived");
      assert.deepEqual((await store.list()).map((session) => session.id), ["s1"]);

      await assert.rejects(store.archive("s1"), isSessionErrorWith("invalid-transition"));
      const restored = await store.restore("s1");
      assert.equal(restored.status, "active");
      await assert.rejects(store.restore("s1"), isSessionErrorWith("invalid-transition"));

      assert.equal(await store.delete("s1"), true);
      assert.equal(await store.delete("s1"), false);
      assert.equal(await store.delete("missing"), false);
      assert.equal((await store.get("s1"))?.status, "deleted");
      assert.deepEqual(await store.list(), []);

      await store.create({ id: "s2" });
      await assert.rejects(store.create({ id: "s1" }), isSessionErrorWith("conflict"));
      await assert.rejects(store.archive("s1"), isSessionErrorWith("deleted"));
      await assert.rejects(store.restore("s1"), isSessionErrorWith("deleted"));
      await assert.rejects(store.archive("missing"), isSessionErrorWith("not-found"));
      await assert.rejects(store.restore("missing"), isSessionErrorWith("not-found"));
    } finally {
      await database.close();
    }
  });
});

describe("Wave 02-C C1 QA: checkpoints, resume and isolation", () => {
  it("saves and lists checkpoints with state/metadata integrity and ordering", async () => {
    const { database, store } = await memoryStore();
    try {
      await store.create({ id: "s1" });
      const inputState = { nested: { count: 1 }, tags: ["a"] };
      const inputMetadata = { origin: "qa" };
      const cp = checkpointOf("s1", "cp-1", 2, inputState);
      cp.metadata = inputMetadata;
      const saved = await store.saveCheckpoint(cp);
      assert.deepEqual(saved.state, { nested: { count: 1 }, tags: ["a"] });
      assert.deepEqual(saved.metadata, { origin: "qa" });

      inputState.nested.count = 99;
      inputState.tags.push("mutated");
      inputMetadata.origin = "mutated";

      const listed = await store.listCheckpoints("s1");
      assert.equal(listed.length, 1);
      assert.deepEqual(listed[0]?.state, { nested: { count: 1 }, tags: ["a"] });
      assert.deepEqual(listed[0]?.metadata, { origin: "qa" });

      (listed[0]?.state as { nested: { count: number } }).nested.count = 7;
      const reread = await store.listCheckpoints("s1");
      assert.equal((reread[0]?.state as { nested: { count: number } }).nested.count, 1);

      await store.saveCheckpoint(checkpointOf("s1", "cp-3", 4, { turn: 4 }));
      await store.saveCheckpoint(checkpointOf("s1", "cp-tie", 4, { turn: 4, which: "tie" }));
      assert.deepEqual((await store.listCheckpoints("s1")).map((checkpoint) => checkpoint.id), ["cp-1", "cp-3", "cp-tie"]);
    } finally {
      await database.close();
    }
  });

  it("rejects duplicate checkpoint ids, decreasing sequences and invalid checkpoint shapes", async () => {
    const { database, store } = await memoryStore();
    try {
      await store.create({ id: "s1" });
      await store.saveCheckpoint(checkpointOf("s1", "cp-4", 4, { turn: 4 }));

      await assert.rejects(store.saveCheckpoint(checkpointOf("s1", "cp-4", 4)), isSessionErrorWith("conflict"));
      await assert.rejects(store.saveCheckpoint(checkpointOf("s1", "cp-2", 2)), (error: unknown) => {
        if (!isSessionErrorWith("invalid-checkpoint")(error)) return false;
        assert.equal((error as SessionError).details?.latestSequence, 4);
        assert.equal((error as SessionError).details?.checkpointId, "cp-2");
        return true;
      });
      for (const badSequence of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        await assert.rejects(
          store.saveCheckpoint(checkpointOf("s1", "cp-bad-seq-" + String(badSequence), badSequence)),
          isSessionErrorWith("invalid-checkpoint"),
        );
      }
      await assert.rejects(store.saveCheckpoint(null as unknown as SessionCheckpoint), isSessionErrorWith("invalid-checkpoint"));
      await assert.rejects(store.saveCheckpoint([] as unknown as SessionCheckpoint), isSessionErrorWith("invalid-checkpoint"));
      await assert.rejects(store.saveCheckpoint(checkpointOf("s1", "", 5)), isSessionErrorWith("invalid-checkpoint"));
      await assert.rejects(store.saveCheckpoint(checkpointOf("s1", "   ", 5)), isSessionErrorWith("invalid-checkpoint"));

      const valid = checkpointOf("s1", "cp-shapes", 5);
      await assert.rejects(
        store.saveCheckpoint({ ...valid, state: [] as unknown as Record<string, unknown> }),
        isSessionErrorWith("invalid-checkpoint"),
      );
      await assert.rejects(
        store.saveCheckpoint({ ...valid, state: null as unknown as Record<string, unknown> }),
        isSessionErrorWith("invalid-checkpoint"),
      );
      await assert.rejects(
        store.saveCheckpoint({ ...valid, state: "text" as unknown as Record<string, unknown> }),
        isSessionErrorWith("invalid-checkpoint"),
      );
      await assert.rejects(
        store.saveCheckpoint({ ...valid, createdAt: "" }),
        isSessionErrorWith("invalid-checkpoint"),
      );
      await assert.rejects(
        store.saveCheckpoint({ ...valid, createdAt: undefined as unknown as string }),
        isSessionErrorWith("invalid-checkpoint"),
      );
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      await assert.rejects(
        store.saveCheckpoint({ ...valid, state: circular }),
        isSessionErrorWith("invalid-checkpoint"),
      );
      await assert.rejects(
        store.saveCheckpoint({ ...valid, metadata: circular }),
        isSessionErrorWith("invalid-checkpoint"),
      );

      await assert.rejects(store.saveCheckpoint(checkpointOf("missing", "cp-x", 0)), isSessionErrorWith("not-found"));
      await store.delete("s1");
      await assert.rejects(store.saveCheckpoint(checkpointOf("s1", "cp-deleted", 9)), isSessionErrorWith("deleted"));
      await assert.rejects(store.listCheckpoints("missing"), isSessionErrorWith("not-found"));
      await assert.rejects(store.listCheckpoints("s1"), isSessionErrorWith("deleted"));
    } finally {
      await database.close();
    }
  });

  it("resumes by checkpointId, latest checkpoint and fromSequence", async () => {
    const { database, store } = await memoryStore();
    try {
      await store.create({ id: "s1" });
      for (let index = 1; index <= 5; index += 1) {
        await store.appendMessage("s1", { role: index % 2 === 1 ? "user" : "assistant", content: "m" + String(index) });
      }
      await store.saveCheckpoint(checkpointOf("s1", "cp-2", 2, { turn: 2 }));
      await store.saveCheckpoint(checkpointOf("s1", "cp-4", 4, { turn: 4 }));

      const latest = await store.resume("s1");
      assert.equal(latest.session.id, "s1");
      assert.equal(latest.checkpoint?.id, "cp-4");
      assert.deepEqual(latest.checkpoint?.state, { turn: 4 });
      assert.deepEqual(latest.messages.map((message) => message.sequence), [5]);
      assert.equal(latest.nextSequence, 6);

      const byId = await store.resume("s1", { checkpointId: "cp-2" });
      assert.equal(byId.checkpoint?.id, "cp-2");
      assert.deepEqual(byId.messages.map((message) => message.sequence), [3, 4, 5]);
      assert.equal(byId.nextSequence, 6);

      const bySequence = await store.resume("s1", { fromSequence: 1 });
      assert.equal(bySequence.checkpoint?.id, "cp-4");
      assert.deepEqual(bySequence.messages.map((message) => message.sequence), [2, 3, 4, 5]);

      const explicitWins = await store.resume("s1", { checkpointId: "cp-4", fromSequence: 0 });
      assert.deepEqual(explicitWins.messages.map((message) => message.sequence), [1, 2, 3, 4, 5]);

      const ahead = await store.resume("s1", { fromSequence: 10 });
      assert.deepEqual(ahead.messages, []);
      assert.equal(ahead.nextSequence, 6);

      const appended = await store.appendMessage("s1", { role: "user", content: "m6" });
      assert.equal(appended.sequence, 6);

      await assert.rejects(store.resume("s1", { checkpointId: "missing" }), isSessionErrorWith("not-found"));
      await assert.rejects(store.resume("s1", { fromSequence: -1 }), isSessionErrorWith("invalid-options"));
      await assert.rejects(store.resume("s1", { fromSequence: 1.5 }), isSessionErrorWith("invalid-options"));
      await assert.rejects(
        store.resume("s1", { fromSequence: "1" as unknown as number }),
        isSessionErrorWith("invalid-options"),
      );
      await assert.rejects(store.resume("missing"), isSessionErrorWith("not-found"));

      await store.archive("s1");
      const archived = await store.resume("s1", { checkpointId: "cp-4" });
      assert.equal(archived.session.status, "archived");
      await store.delete("s1");
      await assert.rejects(store.resume("s1"), isSessionErrorWith("deleted"));
      await assert.rejects(store.resume("s1", { checkpointId: "cp-4" }), isSessionErrorWith("deleted"));
    } finally {
      await database.close();
    }
  });

  it("resumes from sequence 0 when no checkpoint exists", async () => {
    const { database, store } = await memoryStore();
    try {
      await store.create({ id: "fresh" });
      const empty = await store.resume("fresh");
      assert.equal(empty.session.status, "active");
      assert.equal(empty.checkpoint, undefined);
      assert.deepEqual(empty.messages, []);
      assert.equal(empty.nextSequence, 1);

      await store.appendMessage("fresh", { role: "user", content: "first" });
      const after = await store.resume("fresh", { fromSequence: 0 });
      assert.deepEqual(after.messages.map((message) => message.content), ["first"]);
      assert.equal(after.checkpoint, undefined);
      assert.equal(after.nextSequence, 2);
    } finally {
      await database.close();
    }
  });

  it("isolates messages, sequences, checkpoints and resume per session", async () => {
    const { database, store } = await memoryStore();
    try {
      await store.create({ id: "a" });
      await store.create({ id: "b" });
      await store.appendMessage("a", { role: "user", content: "a-1" });
      await store.appendMessage("b", { role: "user", content: "b-1" });
      await store.appendMessage("a", { role: "user", content: "a-2" });
      await store.appendMessage("b", { role: "user", content: "b-2" });

      const messagesA = await store.messages("a");
      const messagesB = await store.messages("b");
      assert.deepEqual(messagesA.map((message) => message.content), ["a-1", "a-2"]);
      assert.deepEqual(messagesB.map((message) => message.content), ["b-1", "b-2"]);
      assert.deepEqual(messagesA.map((message) => message.sequence), [1, 2]);
      assert.deepEqual(messagesB.map((message) => message.sequence), [1, 2]);
      assert.ok(messagesA.every((message) => message.sessionId === "a"));
      assert.ok(messagesB.every((message) => message.sessionId === "b"));

      await store.saveCheckpoint(checkpointOf("a", "cp-shared", 1, { owner: "a" }));
      await assert.rejects(store.resume("b", { checkpointId: "cp-shared" }), isSessionErrorWith("not-found"));
      assert.equal((await store.resume("b")).checkpoint, undefined);
      assert.deepEqual(await store.listCheckpoints("b"), []);

      const cpB = await store.saveCheckpoint(checkpointOf("b", "cp-shared", 1, { owner: "b" }));
      assert.equal(cpB.sessionId, "b");
      assert.deepEqual((await store.listCheckpoints("a")).map((checkpoint) => checkpoint.sessionId), ["a"]);
      assert.deepEqual((await store.listCheckpoints("b")).map((checkpoint) => checkpoint.sessionId), ["b"]);
      assert.deepEqual((await store.resume("b", { checkpointId: "cp-shared" })).checkpoint?.state, { owner: "b" });

      await store.delete("a");
      await assert.rejects(store.messages("a"), isSessionErrorWith("deleted"));
      await assert.rejects(store.appendMessage("a", { role: "user", content: "late" }), isSessionErrorWith("deleted"));
      assert.deepEqual((await store.messages("b")).map((message) => message.content), ["b-1", "b-2"]);
      assert.equal((await store.get("b"))?.status, "active");
    } finally {
      await database.close();
    }
  });
});

describe("Wave 02-C C1 QA: durability, error categories and JSON deep-clone immunity", () => {
  it("survives closing and reopening the same database file in a new SqliteSessionStore", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "data", "sessions.db");
      const firstDb = new SqliteDatabase({ location: file });
      try {
        await new Migrator(firstDb, infrastructureMigrations).up();
        const firstStore = new SqliteSessionStore(firstDb, { now: steppingClock() });
        await firstStore.create({ id: "s1", title: "Persisted", metadata: { nested: { count: 1 } } });
        await firstStore.appendMessage("s1", { role: "user", content: "one", metadata: { n: 1 } });
        await firstStore.appendMessage("s1", {
          role: "assistant",
          content: "two",
          runId: "run-9",
          correlationId: "corr-9",
          causationId: "cause-9",
          eventId: "event-9",
        });
        await firstStore.saveCheckpoint({
          id: "cp-1",
          sessionId: "s1",
          sequence: 1,
          createdAt: "2026-12-26T00:00:01.000Z",
          state: { cursor: { n: 1 } },
          metadata: { origin: "test" },
        });
        await firstStore.create({ id: "s-archived" });
        await firstStore.archive("s-archived");
        await firstStore.create({ id: "s-deleted" });
        await firstStore.delete("s-deleted");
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
        assert.deepEqual(sessions.map((session) => session.id), ["s1", "s-archived"]);
        assert.equal(sessions[0]?.title, "Persisted");
        assert.deepEqual(sessions[0]?.metadata, { nested: { count: 1 } });
        assert.equal(sessions[1]?.status, "archived");
        assert.equal((await secondStore.get("s-deleted"))?.status, "deleted");

        const messages = await secondStore.messages("s1");
        assert.deepEqual(messages.map((message) => message.sequence), [1, 2]);
        assert.deepEqual(messages.map((message) => message.content), ["one", "two"]);
        assert.deepEqual(messages[0]?.metadata, { n: 1 });
        assert.equal(messages[1]?.runId, "run-9");
        assert.equal(messages[1]?.correlationId, "corr-9");
        assert.equal(messages[1]?.causationId, "cause-9");
        assert.equal(messages[1]?.eventId, "event-9");

        const checkpoints = await secondStore.listCheckpoints("s1");
        assert.deepEqual(checkpoints.map((checkpoint) => checkpoint.id), ["cp-1"]);
        assert.deepEqual(checkpoints[0]?.state, { cursor: { n: 1 } });
        assert.deepEqual(checkpoints[0]?.metadata, { origin: "test" });

        const resumed = await secondStore.resume("s1");
        assert.equal(resumed.checkpoint?.id, "cp-1");
        assert.deepEqual(resumed.messages.map((message) => message.sequence), [2]);
        assert.equal(resumed.nextSequence, 3);

        const continued = await secondStore.appendMessage("s1", { role: "user", content: "three" });
        assert.equal(continued.sequence, 3);
      } finally {
        await secondDb.close();
      }
    });
  });

  it("maps every documented domain failure to its SessionError category", async () => {
    const { database, store } = await memoryStore();
    try {
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      await assert.rejects(store.create({ id: "" }), isSessionErrorWith("invalid-session"));
      await assert.rejects(store.create({ id: "   " }), isSessionErrorWith("invalid-session"));
      await assert.rejects(store.create({ metadata: circular }), (error: unknown) => {
        if (!isSessionErrorWith("invalid-session")(error)) return false;
        assert.ok((error as SessionError).cause instanceof TypeError);
        return true;
      });

      await store.create({ id: "live" });
      await assert.rejects(store.create({ id: "live" }), isSessionErrorWith("conflict"));

      const missingOperations: Array<[string, () => Promise<unknown>]> = [
        ["appendMessage", () => store.appendMessage("ghost", { role: "user", content: "x" })],
        ["messages", () => store.messages("ghost")],
        ["saveCheckpoint", () => store.saveCheckpoint(checkpointOf("ghost", "cp", 0))],
        ["listCheckpoints", () => store.listCheckpoints("ghost")],
        ["resume", () => store.resume("ghost")],
        ["archive", () => store.archive("ghost")],
        ["restore", () => store.restore("ghost")],
      ];
      for (const [operation, run] of missingOperations) {
        await assert.rejects(run(), isSessionErrorWith("not-found"), operation + " must use not-found");
      }

      await assert.rejects(store.appendMessage("live", { role: "bogus" as SessionRole, content: "x" }), isSessionErrorWith("invalid-message"));
      await assert.rejects(
        store.appendMessage("live", { role: "user", content: 42 as unknown as string }),
        isSessionErrorWith("invalid-message"),
      );
      await assert.rejects(
        store.appendMessage("live", { role: "user", content: "x", metadata: circular } as AppendMessageInput),
        isSessionErrorWith("invalid-message"),
      );

      await store.delete("live");
      const deletedOperations: Array<[string, () => Promise<unknown>]> = [
        ["appendMessage", () => store.appendMessage("live", { role: "user", content: "x" })],
        ["messages", () => store.messages("live")],
        ["saveCheckpoint", () => store.saveCheckpoint(checkpointOf("live", "cp", 0))],
        ["listCheckpoints", () => store.listCheckpoints("live")],
        ["resume", () => store.resume("live")],
        ["archive", () => store.archive("live")],
        ["restore", () => store.restore("live")],
      ];
      for (const [operation, run] of deletedOperations) {
        await assert.rejects(run(), isSessionErrorWith("deleted"), operation + " must use deleted");
      }
    } finally {
      await database.close();
    }
  });

  it("wraps closed-database failures as SessionError persistence-failed with the original cause", async () => {
    const { database, store } = await memoryStore();
    await store.create({ id: "s1" });
    await store.appendMessage("s1", { role: "user", content: "one" });
    await store.saveCheckpoint(checkpointOf("s1", "cp-1", 1));
    await database.close();

    const operations: Array<[string, () => Promise<unknown>]> = [
      ["create", () => store.create({ id: "s2" })],
      ["get", () => store.get("s1")],
      ["list", () => store.list()],
      ["appendMessage", () => store.appendMessage("s1", { role: "user", content: "two" })],
      ["messages", () => store.messages("s1")],
      ["delete", () => store.delete("s1")],
      ["archive", () => store.archive("s1")],
      ["restore", () => store.restore("s1")],
      ["saveCheckpoint", () => store.saveCheckpoint(checkpointOf("s1", "cp-2", 2))],
      ["listCheckpoints", () => store.listCheckpoints("s1")],
      ["resume", () => store.resume("s1")],
    ];
    for (const [operation, run] of operations) {
      await assert.rejects(run(), (error: unknown) => {
        assert.ok(error instanceof SessionError, operation + " must throw SessionError");
        assert.equal(error.name, "SessionError");
        assert.equal(error.code, ErrorCodes.SESSION);
        assert.equal(error.details?.category, "persistence-failed");
        assert.equal(error.details?.operation, operation);
        assert.ok(
          error.cause instanceof DatabaseError,
          operation + " cause must be the underlying DatabaseError, got " + String(error.cause),
        );
        assert.equal((error.cause as DatabaseError).code, ErrorCodes.DATABASE);
        return true;
      });
    }
  });

  it("deep-clones session metadata, message metadata and checkpoint state on write and read", async () => {
    const { database, store } = await memoryStore();
    try {
      const sessionMetadata = { nested: { count: 1 }, tags: ["a"] };
      const created = await store.create({ id: "s1", metadata: sessionMetadata });
      sessionMetadata.nested.count = 99;
      sessionMetadata.tags.push("mutated");
      assert.deepEqual((await store.get("s1"))?.metadata, { nested: { count: 1 }, tags: ["a"] });
      (created.metadata.nested as { count: number }).count = 42;
      (created.metadata.tags as string[]).push("returned-mutation");
      assert.deepEqual((await store.get("s1"))?.metadata, { nested: { count: 1 }, tags: ["a"] });

      const messageMetadata = { labels: ["x"], nested: { ok: true } };
      const appended = await store.appendMessage("s1", { role: "user", content: "hi", metadata: messageMetadata });
      messageMetadata.labels.push("mutated");
      messageMetadata.nested.ok = false;
      assert.deepEqual((await store.messages("s1"))[0]?.metadata, { labels: ["x"], nested: { ok: true } });
      (appended.metadata?.labels as string[]).push("returned-mutation");
      assert.deepEqual((await store.messages("s1"))[0]?.metadata, { labels: ["x"], nested: { ok: true } });

      const checkpointState = { cursor: { n: 1 }, items: ["a"] };
      const checkpoint = checkpointOf("s1", "cp-1", 1, checkpointState);
      checkpoint.metadata = { tag: "v1" };
      const saved = await store.saveCheckpoint(checkpoint);
      checkpointState.cursor.n = 99;
      checkpointState.items.push("mutated");
      (checkpoint.metadata as { tag: string }).tag = "mutated";
      assert.deepEqual((await store.listCheckpoints("s1"))[0]?.state, { cursor: { n: 1 }, items: ["a"] });
      assert.deepEqual((await store.listCheckpoints("s1"))[0]?.metadata, { tag: "v1" });
      const resumed = await store.resume("s1");
      assert.deepEqual(resumed.checkpoint?.state, { cursor: { n: 1 }, items: ["a"] });
      (saved.state.cursor as { n: number }).n = 7;
      assert.deepEqual((await store.listCheckpoints("s1"))[0]?.state, { cursor: { n: 1 }, items: ["a"] });

      const withUndefined = await store.create({ id: "s-json", metadata: { keep: 1, drop: undefined } });
      assert.deepEqual(withUndefined.metadata, { keep: 1 });
    } finally {
      await database.close();
    }
  });
});
