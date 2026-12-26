import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  CONTRACT_VERSION,
  ConflictError,
  ErrorCodes,
  MigrationError,
  ModuleError,
  NexusError,
  SessionError,
  ValidationError,
  type Logger,
  type LogRecord,
  type NexusModule,
  type ProviderAdapter,
  type ProviderDescriptor,
  type SessionStore,
} from "@nexus/contracts";
import {
  InMemorySessionStore,
  SESSION_STORE_MODULE_ID,
  SESSION_STORE_SERVICE_KEY,
  createKernelComposition,
  createSessionStoreModule,
  NexusKernel,
  getProviderRuntime,
  getSessionStore,
  type CompositionOptions,
  type SessionStoreModuleOptions,
} from "@nexus/core";
import {
  Migrator,
  SqliteDatabase,
  SqliteSessionStore,
  createLogger,
  infrastructureMigrations,
} from "@nexus/infrastructure";

const FIXED_TIME = "2026-12-26T00:00:00.000Z";

function silentLogger(): Logger {
  return createLogger({ level: "fatal", sinks: [() => undefined] });
}

function captureLogger(records: LogRecord[]): Logger {
  return createLogger({ level: "trace", sinks: [(record) => records.push(record)] });
}

function baseOptions(overrides: CompositionOptions = {}): CompositionOptions {
  return { logger: silentLogger(), configOptions: { env: {} }, ...overrides };
}

function checkpoint(id: string, sessionId: string, sequence: number) {
  return { id, sessionId, sequence, createdAt: FIXED_TIME, state: { cursor: sequence } };
}

function echoAdapter(id: string, log: string[]): ProviderAdapter {
  const descriptor: ProviderDescriptor = {
    id,
    name: "Provider " + id,
    version: "1.0.0",
    contractVersion: CONTRACT_VERSION,
    capabilities: [{ id: "chat.completion", version: "1.0.0" }],
  };
  return {
    descriptor,
    dispose() {
      log.push("dispose:adapter");
    },
  };
}

describe("Wave 02-D D1: SQLite session store module", () => {
  it("declares the nexus.core.sessions descriptor and publishes the store from init", async () => {
    const db = new SqliteDatabase({ location: ":memory:" });
    const logs: LogRecord[] = [];
    const module = createSessionStoreModule({ database: db, migrate: true, now: () => FIXED_TIME });
    assert.equal(module.descriptor.id, SESSION_STORE_MODULE_ID);
    assert.equal(SESSION_STORE_MODULE_ID, "nexus.core.sessions");
    assert.equal(module.descriptor.version, "1.0.0");
    assert.deepEqual(module.descriptor.provides, [SESSION_STORE_SERVICE_KEY]);
    assert.equal(SESSION_STORE_SERVICE_KEY, "nexus.core.sessions");

    const kernel = new NexusKernel({ logger: captureLogger(logs), configOptions: { env: {} } });
    kernel.register(module);
    assert.equal(getSessionStore(kernel), undefined, "service is not published before init");
    await kernel.initialize();

    const store = getSessionStore(kernel);
    assert.ok(store instanceof SqliteSessionStore);
    assert.equal(kernel.services.get(SESSION_STORE_SERVICE_KEY), store);

    // Store is usable after init: create, append, checkpoint, resume.
    const session = await store.create({ title: "wired", metadata: { source: "d1" } });
    assert.equal(session.status, "active");
    assert.equal(session.createdAt, FIXED_TIME);
    const message = await store.appendMessage(session.id, { role: "user", content: "hello" });
    assert.equal(message.sequence, 1);
    const saved = await store.saveCheckpoint(checkpoint("cp1", session.id, 1));
    assert.equal(saved.id, "cp1");
    const followUp = await store.appendMessage(session.id, { role: "assistant", content: "resumed" });
    assert.equal(followUp.sequence, 2);
    const resumed = await store.resume(session.id);
    assert.equal(resumed.checkpoint?.id, "cp1");
    assert.equal(resumed.messages.length, 1);
    assert.equal(resumed.messages[0]?.content, "resumed");
    assert.equal(resumed.nextSequence, 3);

    // Migrations applied through Migrator and reported in the log.
    const status = await new Migrator(db, infrastructureMigrations).status();
    assert.deepEqual(
      status.applied.map((record) => record.id),
      ["0001_baseline", "0002_sessions", "0003_session_revisions"],
    );
    assert.deepEqual(status.pending, []);
    const migrationLog = logs.find((record) => record.message === "session store migrations applied");
    assert.ok(migrationLog !== undefined, "init must report applied migrations");
    assert.match(JSON.stringify(migrationLog), /0002_sessions/);

    await kernel.start();
    assert.equal(kernel.health().healthy, true);
    await kernel.stop();
    assert.equal(kernel.state, "stopped");
    await db.close();
  });

  it("requires a database or explicit store and rejects migrate without a database", () => {
    assert.throws(
      () => createSessionStoreModule({}),
      (error: unknown) => error instanceof ValidationError && error.code === ErrorCodes.VALIDATION,
    );
    assert.throws(
      () => createSessionStoreModule({ sessionStore: new InMemorySessionStore(), migrate: true }),
      (error: unknown) =>
        error instanceof ValidationError && (error.details as { option?: string }).option === "migrate",
    );
    assert.throws(
      () => createSessionStoreModule(null as unknown as SessionStoreModuleOptions),
      ValidationError,
    );
  });

  it("does not touch the database when migrate is not requested and assumes the caller migrated", async () => {
    const db = new SqliteDatabase({ location: ":memory:" });
    const kernel = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
    kernel.register(createSessionStoreModule({ database: db }));
    await kernel.initialize();

    const store = getSessionStore(kernel);
    assert.ok(store !== undefined);
    await assert.rejects(
      () => store.create({ id: "early" }),
      (error: unknown) =>
        error instanceof SessionError &&
        error.code === ErrorCodes.SESSION &&
        (error.details as { category?: string }).category === "persistence-failed",
    );
    assert.deepEqual(await new Migrator(db, infrastructureMigrations).status().then((s) => s.applied), []);

    // Caller migrates explicitly; the already-published store becomes usable.
    await new Migrator(db, infrastructureMigrations).up();
    const session = await store.create({ id: "after-migrate" });
    assert.equal(session.id, "after-migrate");
    await kernel.stop();
    await db.close();
  });

  it("keeps an existing service under nexus.core.sessions instead of overwriting it", async () => {
    const sentinel = new InMemorySessionStore();
    const db = new SqliteDatabase({ location: ":memory:" });
    const kernel = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
    kernel.register(createSessionStoreModule({ database: db, migrate: true }));
    kernel.services.register(SESSION_STORE_SERVICE_KEY, sentinel);

    await kernel.initialize();
    assert.equal(kernel.services.get(SESSION_STORE_SERVICE_KEY), sentinel);
    assert.equal(getSessionStore(kernel), sentinel);
    await kernel.stop();
    await db.close();
  });
});

describe("Wave 02-D D1: createKernelComposition session wiring", () => {
  it("leaves the default composition unchanged (default-off session wiring)", async () => {
    const kernel = createKernelComposition(baseOptions());
    assert.equal(kernel.modules.has(SESSION_STORE_MODULE_ID), false);
    assert.equal(kernel.services.has(SESSION_STORE_SERVICE_KEY), false);
    assert.equal(getSessionStore(kernel), undefined);
    await kernel.initialize();
    await kernel.start();
    await kernel.stop();
    assert.deepEqual(kernel.modules.ids(), []);
    assert.equal(getSessionStore(kernel), undefined);
  });

  it("registers the session module for a database, migrates by default and exposes getSessionStore across the lifecycle", async () => {
    const db = new SqliteDatabase({ location: ":memory:" });
    const kernel = createKernelComposition(baseOptions({ database: db }));
    assert.equal(kernel.modules.has(SESSION_STORE_MODULE_ID), true);
    assert.equal(getSessionStore(kernel), undefined, "not published until initialize()");
    assert.equal(kernel.services.has(SESSION_STORE_SERVICE_KEY), false);

    await kernel.initialize();
    const store = getSessionStore(kernel);
    assert.ok(store instanceof SqliteSessionStore);
    assert.equal(kernel.services.get(SESSION_STORE_SERVICE_KEY), store);
    // Provider runtime composition is untouched.
    assert.equal(getProviderRuntime(kernel), kernel.providerRuntime);

    const status = await new Migrator(db, infrastructureMigrations).status();
    assert.deepEqual(status.pending, [], "migrateSessions defaults to true for a database");

    const session = await store.create({ id: "composed" });
    await store.appendMessage(session.id, { role: "user", content: "hi" });
    await kernel.start();
    assert.equal(getSessionStore(kernel), store);
    await kernel.stop();
    assert.equal(getSessionStore(kernel), store, "service stays published after stop");
    assert.equal(kernel.state, "stopped");

    // The kernel does not close the caller-owned database.
    assert.equal((await store.get("composed"))?.id, "composed");
    await db.close();
  });

  it("honours migrateSessions: false, explicit sessionStore and sessions: false", async () => {
    const db = new SqliteDatabase({ location: ":memory:" });
    const noMigrate = createKernelComposition(baseOptions({ database: db, migrateSessions: false }));
    await noMigrate.initialize();
    const store = getSessionStore(noMigrate);
    assert.ok(store instanceof SqliteSessionStore);
    await assert.rejects(
      () => store.create({ id: "unmigrated" }),
      (error: unknown) =>
        error instanceof SessionError &&
        (error.details as { category?: string }).category === "persistence-failed",
    );
    await noMigrate.stop();
    await db.close();

    const memoryKernel = createKernelComposition(
      baseOptions({ sessionStore: new InMemorySessionStore() }),
    );
    await memoryKernel.initialize();
    assert.ok(getSessionStore(memoryKernel) instanceof InMemorySessionStore);
    await memoryKernel.stop();

    const disabled = createKernelComposition(
      baseOptions({ sessionStore: new InMemorySessionStore(), sessions: false }),
    );
    assert.equal(disabled.modules.has(SESSION_STORE_MODULE_ID), false);
    assert.equal(disabled.services.has(SESSION_STORE_SERVICE_KEY), false);

    assert.throws(
      () => createKernelComposition(baseOptions({ sessions: true })),
      ValidationError,
      "sessions: true needs a sessionStore or database",
    );
    assert.throws(
      () => createKernelComposition(baseOptions({ migrateSessions: true })),
      ValidationError,
      "migrateSessions: true needs a database",
    );
  });

  it("rejects a duplicate module registration under nexus.core.sessions", () => {
    const db = new SqliteDatabase({ location: ":memory:" });
    const kernel = createKernelComposition(baseOptions({ database: db }));
    assert.throws(
      () => kernel.register(createSessionStoreModule({ sessionStore: new InMemorySessionStore() })),
      (error: unknown) => error instanceof ConflictError && error.code === ErrorCodes.CONFLICT,
    );
  });

  it("keeps module/adapter ordering and lets dependent modules resolve the store during init", async () => {
    const db = new SqliteDatabase({ location: ":memory:" });
    const log: string[] = [];
    const kernel = createKernelComposition(baseOptions({ database: db }));
    const consumer: NexusModule = {
      descriptor: { id: "app.consumer", version: "1.0.0", dependencies: [SESSION_STORE_MODULE_ID] },
      init(context) {
        const store = context.services.get<SessionStore>(SESSION_STORE_SERVICE_KEY);
        log.push("init:app.consumer:" + String(store !== undefined));
      },
      start() {
        log.push("start:app.consumer");
      },
      stop() {
        log.push("stop:app.consumer");
      },
      dispose() {
        log.push("dispose:app.consumer");
      },
    };
    kernel.register(consumer);
    kernel.providers.register({ providerId: "echo", create: () => echoAdapter("echo", log) });

    await kernel.initialize();
    await kernel.start();
    assert.equal(kernel.health().healthy, true);
    assert.deepEqual(kernel.modules.resolveOrder().map((module) => module.descriptor.id), [
      SESSION_STORE_MODULE_ID,
      "app.consumer",
    ]);
    await kernel.providerRuntime.createAdapter("echo");
    await kernel.stop();

    assert.deepEqual(log, [
      "init:app.consumer:true",
      "start:app.consumer",
      "stop:app.consumer",
      "dispose:app.consumer",
      "dispose:adapter",
    ]);
    await db.close();
  });

  it("persists sessions across kernel stop and a database reopen without kernel corruption", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nexus-d1-sessions-"));
    const location = join(dir, "sessions.sqlite");
    try {
      const db1 = new SqliteDatabase({ location });
      const kernel = createKernelComposition(baseOptions({ database: db1 }));
      await kernel.initialize();
      await kernel.start();
      const store = getSessionStore(kernel);
      assert.ok(store instanceof SqliteSessionStore);
      const session = await store.create({ id: "durable", title: "durable" });
      await store.appendMessage(session.id, { role: "user", content: "persist me" });
      await store.saveCheckpoint(checkpoint("cp-durable", session.id, 1));
      await store.appendMessage(session.id, { role: "assistant", content: "after checkpoint" });

      await kernel.stop();
      assert.equal(kernel.state, "stopped");
      // Service remains readable after stop while the caller keeps the db open.
      assert.equal((await store.get("durable"))?.title, "durable");
      await db1.close();

      const db2 = new SqliteDatabase({ location });
      try {
        const reopened = new SqliteSessionStore(db2);
        const resumed = await reopened.resume("durable");
        assert.equal(resumed.session.title, "durable");
        assert.equal(resumed.messages.length, 1);
        assert.equal(resumed.messages[0]?.content, "after checkpoint");
        assert.equal(resumed.checkpoint?.id, "cp-durable");
        assert.equal(resumed.nextSequence, 3);
        const descriptor = await reopened.get("durable");
        assert.equal(descriptor?.status, "active");
      } finally {
        await db2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("surfaces migration failures as a typed NexusError and ends the kernel failed, then stoppable", async () => {
    const db = new SqliteDatabase({ location: ":memory:" });
    await db.exec(
      "CREATE TABLE nexus_schema_migrations (" +
        "id TEXT PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)",
    );
    await db.run(
      "INSERT INTO nexus_schema_migrations (id, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
      ["0001_baseline", "create nexus_settings table", "not-a-real-checksum", FIXED_TIME],
    );

    const kernel = createKernelComposition(baseOptions({ database: db }));
    await assert.rejects(
      () => kernel.initialize(),
      (error: unknown) => {
        assert.ok(error instanceof NexusError);
        assert.ok(error instanceof ModuleError);
        assert.equal(error.code, ErrorCodes.MODULE);
        assert.equal(error.moduleId, SESSION_STORE_MODULE_ID);
        assert.ok(error.cause instanceof MigrationError);
        assert.equal(error.cause.code, ErrorCodes.MIGRATION);
        return true;
      },
    );
    assert.equal(kernel.state, "failed");
    assert.equal(kernel.moduleState(SESSION_STORE_MODULE_ID), "failed");
    assert.equal(kernel.services.has(SESSION_STORE_SERVICE_KEY), false);
    assert.equal(getSessionStore(kernel), undefined);

    await kernel.stop();
    assert.equal(kernel.state, "stopped");
    await db.close();
  });
});
