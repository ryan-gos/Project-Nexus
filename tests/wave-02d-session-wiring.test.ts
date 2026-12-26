import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  ConflictError,
  ErrorCodes,
  MigrationError,
  ModuleError,
  NexusError,
  SessionError,
  ValidationError,
  type LogRecord,
  type Logger,
  type NexusModule,
  type ProviderAdapter,
  type ProviderDescriptor,
  type SessionStore,
} from "@nexus/contracts";
import {
  InMemorySessionStore,
  NexusKernel,
  SESSION_STORE_MODULE_ID,
  SESSION_STORE_SERVICE_KEY,
  createKernelComposition,
  createSessionStoreModule,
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

function isSessionErrorWith(category: string, operation?: string): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert.ok(error instanceof SessionError, "expected SessionError, got " + String(error));
    assert.equal(error.code, ErrorCodes.SESSION);
    assert.equal(error.details?.category, category);
    if (operation !== undefined) assert.equal(error.details?.operation, operation);
    return true;
  };
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "nexus-qa-02d-wiring-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function echoAdapter(id: string, log: string[]): ProviderAdapter {
  const descriptor: ProviderDescriptor = {
    id,
    name: "QA Provider " + id,
    version: "1.0.0",
    contractVersion: "1.1.0",
    capabilities: [{ id: "chat.completion", version: "1.0.0" }],
  };
  return {
    descriptor,
    async invoke() {
      return { content: "ok", finishReason: "stop" };
    },
    dispose() {
      log.push("dispose:" + id);
    },
  };
}

// ===========================================================================
// D1: createSessionStoreModule on a real kernel
// ===========================================================================

describe("Wave 02-D D1 QA: createSessionStoreModule on a real kernel", () => {
  it("exposes the documented descriptor constants and publishes the store under nexus.core.sessions from init", async () => {
    assert.equal(SESSION_STORE_SERVICE_KEY, "nexus.core.sessions");
    assert.equal(SESSION_STORE_MODULE_ID, "nexus.core.sessions");

    const db = new SqliteDatabase({ location: ":memory:" });
    const logs: LogRecord[] = [];
    try {
      const module = createSessionStoreModule({ database: db, migrate: true, now: () => FIXED_TIME });
      assert.equal(module.descriptor.id, SESSION_STORE_MODULE_ID);
      assert.equal(module.descriptor.version, "1.0.0");
      assert.deepEqual(module.descriptor.provides, [SESSION_STORE_SERVICE_KEY]);
      assert.equal(typeof module.stop, "undefined", "module must not own stop/dispose lifecycle");
      assert.equal(typeof module.dispose, "undefined", "module must not own stop/dispose lifecycle");

      const kernel = new NexusKernel({ logger: captureLogger(logs), configOptions: { env: {} } });
      kernel.register(module);
      assert.equal(kernel.services.has(SESSION_STORE_SERVICE_KEY), false, "not published before init");
      assert.equal(getSessionStore(kernel), undefined);

      await kernel.initialize();
      const store = getSessionStore(kernel);
      assert.ok(store instanceof SqliteSessionStore);
      assert.equal(kernel.services.get(SESSION_STORE_SERVICE_KEY), store);

      // create -> append -> checkpoint -> resume through the published store.
      const session = await store.create({ id: "qa-d1", title: "wired", metadata: { origin: "qa" } });
      assert.equal(session.id, "qa-d1");
      assert.equal(session.status, "active");
      assert.equal(session.createdAt, FIXED_TIME);
      const first = await store.appendMessage("qa-d1", { role: "user", content: "one" });
      assert.equal(first.sequence, 1);
      assert.equal(first.createdAt, FIXED_TIME);
      const saved = await store.saveCheckpoint(checkpoint("cp-1", "qa-d1", 1));
      assert.equal(saved.id, "cp-1");
      const second = await store.appendMessage("qa-d1", { role: "assistant", content: "two" });
      assert.equal(second.sequence, 2);

      const resumed = await store.resume("qa-d1");
      assert.equal(resumed.session.id, "qa-d1");
      assert.equal(resumed.checkpoint?.id, "cp-1");
      assert.deepEqual(resumed.messages.map((message) => message.content), ["two"]);
      assert.equal(resumed.nextSequence, 3);

      // init ran infrastructureMigrations and logged applied/skipped ids.
      const status = await new Migrator(db, infrastructureMigrations).status();
      assert.deepEqual(status.applied.map((record) => record.id), ["0001_baseline", "0002_sessions", "0003_session_revisions"]);
      assert.deepEqual(status.pending, []);
      const migrationLog = logs.find((record) => record.message === "session store migrations applied");
      assert.ok(migrationLog !== undefined, "init must log applied migrations");
      assert.equal(migrationLog.fields?.moduleId, SESSION_STORE_MODULE_ID);
      assert.deepEqual(migrationLog.fields?.applied, ["0001_baseline", "0002_sessions", "0003_session_revisions"]);
      assert.deepEqual(migrationLog.fields?.skipped, []);

      await kernel.start();
      assert.equal(kernel.health().healthy, true);
      await kernel.stop();
      assert.equal(kernel.state, "stopped");
    } finally {
      await db.close();
    }
  });

  it("does not close the caller-owned database: the store stays usable after kernel.stop", async () => {
    const db = new SqliteDatabase({ location: ":memory:" });
    try {
      const kernel = createKernelComposition(baseOptions({ database: db }));
      await kernel.initialize();
      await kernel.start();
      const store = getSessionStore(kernel);
      assert.ok(store !== undefined);
      await store.create({ id: "survivor" });
      await store.appendMessage("survivor", { role: "user", content: "still here" });

      await kernel.stop();
      assert.equal(kernel.state, "stopped");
      assert.equal(getSessionStore(kernel), store, "service stays published after stop");
      const descriptor = await store.get("survivor");
      assert.equal(descriptor?.id, "survivor");
      const messages = await store.messages("survivor");
      assert.deepEqual(messages.map((message) => message.content), ["still here"]);
      // A direct query proves the connection itself is still open.
      const rows = await db.query<{ ok: number }>("SELECT 1 AS ok");
      assert.equal(Number(rows[0]?.ok), 1);
      // Writes still work through the store after the kernel stopped.
      const after = await store.appendMessage("survivor", { role: "assistant", content: "after stop" });
      assert.equal(after.sequence, 2);
    } finally {
      await db.close();
    }
  });

  it("keeps the existing service when nexus.core.sessions is already taken", async () => {
    const sentinel = new InMemorySessionStore();
    const db = new SqliteDatabase({ location: ":memory:" });
    try {
      const kernel = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
      kernel.register(createSessionStoreModule({ database: db, migrate: true }));
      kernel.services.register(SESSION_STORE_SERVICE_KEY, sentinel);
      await kernel.initialize();
      assert.equal(kernel.services.get(SESSION_STORE_SERVICE_KEY), sentinel);
      assert.equal(getSessionStore(kernel), sentinel);
      await kernel.stop();
    } finally {
      await db.close();
    }
  });

  it("does not migrate unless asked and reports database failures as SessionError persistence-failed", async () => {
    const db = new SqliteDatabase({ location: ":memory:" });
    try {
      const kernel = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
      kernel.register(createSessionStoreModule({ database: db }));
      await kernel.initialize();
      const store = getSessionStore(kernel);
      assert.ok(store instanceof SqliteSessionStore);
      await assert.rejects(() => store.create({ id: "unmigrated" }), isSessionErrorWith("persistence-failed", "create"));
      const status = await new Migrator(db, infrastructureMigrations).status();
      assert.deepEqual(status.applied, [], "init must not migrate when migrate is not requested");

      await new Migrator(db, infrastructureMigrations).up();
      const created = await store.create({ id: "after-migrate" });
      assert.equal(created.id, "after-migrate");
      await kernel.stop();
    } finally {
      await db.close();
    }
  });

  it("rejects invalid module options and duplicate module registration with typed errors", () => {
    assert.throws(
      () => createSessionStoreModule({}),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.code, ErrorCodes.VALIDATION);
        assert.equal(error.details?.moduleId, SESSION_STORE_MODULE_ID);
        return true;
      },
    );
    assert.throws(
      () => createSessionStoreModule({ sessionStore: new InMemorySessionStore(), migrate: true }),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.details?.option, "migrate");
        return true;
      },
    );
    assert.throws(
      () => createSessionStoreModule(null as unknown as SessionStoreModuleOptions),
      (error: unknown) => error instanceof ValidationError && error.code === ErrorCodes.VALIDATION,
    );

    const db = new SqliteDatabase({ location: ":memory:" });
    try {
      const kernel = createKernelComposition(baseOptions({ database: db }));
      assert.throws(
        () => kernel.register(createSessionStoreModule({ sessionStore: new InMemorySessionStore() })),
        (error: unknown) => error instanceof ConflictError && error.code === ErrorCodes.CONFLICT,
      );
    } finally {
      void db.close();
    }
  });

  it("surfaces a migration failure as ModuleError with MigrationError cause, ends the kernel failed and stays stoppable", async () => {
    const db = new SqliteDatabase({ location: ":memory:" });
    try {
      await db.exec(
        "CREATE TABLE nexus_schema_migrations (" +
          "id TEXT PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)",
      );
      await db.run("INSERT INTO nexus_schema_migrations (id, name, checksum, applied_at) VALUES (?, ?, ?, ?)", [
        "0001_baseline",
        "create nexus_settings table",
        "tampered-checksum",
        FIXED_TIME,
      ]);

      const kernel = createKernelComposition(baseOptions({ database: db }));
      await assert.rejects(
        () => kernel.initialize(),
        (error: unknown) => {
          assert.ok(error instanceof NexusError);
          assert.ok(error instanceof ModuleError);
          assert.equal(error.code, ErrorCodes.MODULE);
          assert.equal(error.moduleId, SESSION_STORE_MODULE_ID);
          assert.equal(error.details?.moduleId, SESSION_STORE_MODULE_ID);
          assert.equal(error.details?.phase, "init");
          assert.ok(error.cause instanceof MigrationError, "cause must be the MigrationError");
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
    } finally {
      await db.close();
    }
  });

  it("lets dependent modules resolve the store during init and keeps adapter disposal last", async () => {
    const db = new SqliteDatabase({ location: ":memory:" });
    const log: string[] = [];
    try {
      const kernel = createKernelComposition(baseOptions({ database: db }));
      const consumer: NexusModule = {
        descriptor: { id: "qa.session-consumer", version: "1.0.0", dependencies: [SESSION_STORE_MODULE_ID] },
        init(context) {
          const store = context.services.tryGet<SessionStore>(SESSION_STORE_SERVICE_KEY);
          log.push("consumer.init:" + String(store instanceof SqliteSessionStore));
        },
        start() {
          log.push("consumer.start");
        },
        stop() {
          log.push("consumer.stop");
        },
        dispose() {
          log.push("consumer.dispose");
        },
      };
      kernel.register(consumer);
      kernel.providers.register({ providerId: "qa.echo", create: () => echoAdapter("qa.echo", log) });

      await kernel.initialize();
      await kernel.start();
      await kernel.providerRuntime.createAdapter("qa.echo");
      await kernel.stop();

      assert.deepEqual(log, ["consumer.init:true", "consumer.start", "consumer.stop", "consumer.dispose", "dispose:qa.echo"]);
      assert.equal(getSessionStore(kernel) instanceof SqliteSessionStore, true);
    } finally {
      await db.close();
    }
  });
});

// ===========================================================================
// D1: createKernelComposition session wiring
// ===========================================================================

describe("Wave 02-D D1 QA: createKernelComposition session wiring", () => {
  it("exposes getSessionStore identity with the service key across initialize/start/stop for a database", async () => {
    const db = new SqliteDatabase({ location: ":memory:" });
    try {
      const kernel = createKernelComposition(baseOptions({ database: db }));
      assert.equal(kernel.modules.has(SESSION_STORE_MODULE_ID), true);
      assert.equal(kernel.services.has(SESSION_STORE_SERVICE_KEY), false, "default is not published until init");
      assert.equal(getSessionStore(kernel), undefined);

      await kernel.initialize();
      const store = getSessionStore(kernel);
      assert.ok(store instanceof SqliteSessionStore);
      assert.equal(kernel.services.get(SESSION_STORE_SERVICE_KEY), store);
      const status = await new Migrator(db, infrastructureMigrations).status();
      assert.deepEqual(status.pending, [], "migrateSessions defaults to true when a database is supplied");

      // Provider runtime composition is unaffected (default on, kernel-owned).
      assert.equal(getProviderRuntime(kernel), kernel.providerRuntime);
      assert.equal(kernel.services.get("nexus.core.providerRuntime"), kernel.providerRuntime);

      await store.create({ id: "identity" });
      await kernel.start();
      assert.equal(getSessionStore(kernel), store);
      await kernel.stop();
      assert.equal(getSessionStore(kernel), store);
      assert.equal(kernel.state, "stopped");
    } finally {
      await db.close();
    }
  });

  it("wraps an explicit sessionStore without a database and never migrates", async () => {
    const store = new InMemorySessionStore({ now: () => FIXED_TIME });
    const kernel = createKernelComposition(baseOptions({ sessionStore: store }));
    assert.equal(kernel.modules.has(SESSION_STORE_MODULE_ID), true);
    assert.equal(getSessionStore(kernel), undefined);
    await kernel.initialize();
    assert.equal(getSessionStore(kernel), store);
    const session = await store.create({ id: "explicit" });
    assert.equal(session.createdAt, FIXED_TIME);
    await store.appendMessage("explicit", { role: "user", content: "explicit store" });
    await kernel.stop();
    assert.equal(getSessionStore(kernel), store);
  });

  it("honours migrateSessions: false, sessions: false and rejects invalid session option combinations", async () => {
    const db = new SqliteDatabase({ location: ":memory:" });
    try {
      const noMigrate = createKernelComposition(baseOptions({ database: db, migrateSessions: false }));
      await noMigrate.initialize();
      const store = getSessionStore(noMigrate);
      assert.ok(store instanceof SqliteSessionStore);
      await assert.rejects(() => store.create({ id: "unmigrated" }), isSessionErrorWith("persistence-failed", "create"));
      assert.deepEqual((await new Migrator(db, infrastructureMigrations).status()).applied, []);
      await noMigrate.stop();
    } finally {
      await db.close();
    }

    const disabled = createKernelComposition(baseOptions({ sessionStore: new InMemorySessionStore(), sessions: false }));
    assert.equal(disabled.modules.has(SESSION_STORE_MODULE_ID), false);
    assert.equal(disabled.services.has(SESSION_STORE_SERVICE_KEY), false);

    assert.throws(
      () => createKernelComposition(baseOptions({ sessions: true })),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.code, ErrorCodes.VALIDATION);
        assert.equal(error.details?.option, "sessions");
        return true;
      },
    );
    assert.throws(
      () => createKernelComposition(baseOptions({ migrateSessions: true })),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.code, ErrorCodes.VALIDATION);
        assert.equal(error.details?.option, "migrateSessions");
        return true;
      },
    );
  });

  it("keeps the default composition unchanged when no session inputs are supplied", async () => {
    const composed = createKernelComposition(baseOptions());
    assert.deepEqual(composed.modules.ids(), []);
    assert.equal(composed.services.has(SESSION_STORE_SERVICE_KEY), false);
    assert.equal(getSessionStore(composed), undefined);
    await composed.initialize();
    await composed.start();
    await composed.stop();
    assert.deepEqual(composed.modules.ids(), []);
    assert.equal(composed.services.has(SESSION_STORE_SERVICE_KEY), false);
    assert.equal(getSessionStore(composed), undefined);

    const plain = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
    assert.equal(plain.services.has(SESSION_STORE_SERVICE_KEY), false);
    assert.equal(getSessionStore(plain), undefined);
    await plain.stop();
  });

  it("runs infrastructureMigrations once per database and reports applied then skipped across kernels", async () => {
    await withTempDir(async (dir) => {
      const location = join(dir, "wiring.sqlite");
      const first = new SqliteDatabase({ location });
      try {
        const logs: LogRecord[] = [];
        const kernel = createKernelComposition(
          baseOptions({ database: first, logger: captureLogger(logs) }),
        );
        await kernel.initialize();
        await kernel.start();
        const store = getSessionStore(kernel);
        assert.ok(store instanceof SqliteSessionStore);
        await store.create({ id: "durable", title: "durable" });
        await store.appendMessage("durable", { role: "user", content: "persist me" });
        await store.saveCheckpoint(checkpoint("cp-durable", "durable", 1));
        await store.appendMessage("durable", { role: "assistant", content: "after checkpoint" });
        await kernel.stop();

        const firstLog = logs.find((record) => record.message === "session store migrations applied");
        assert.ok(firstLog !== undefined);
        assert.deepEqual(firstLog.fields?.applied, ["0001_baseline", "0002_sessions", "0003_session_revisions"]);
        assert.deepEqual(firstLog.fields?.skipped, []);
      } finally {
        await first.close();
      }

      const second = new SqliteDatabase({ location });
      try {
        const logs: LogRecord[] = [];
        const kernel = createKernelComposition(
          baseOptions({ database: second, logger: captureLogger(logs) }),
        );
        await kernel.initialize();
        const secondLog = logs.find((record) => record.message === "session store migrations applied");
        assert.ok(secondLog !== undefined);
        assert.deepEqual(secondLog.fields?.applied, [], "already-applied migrations must be skipped");
        assert.deepEqual(secondLog.fields?.skipped, ["0001_baseline", "0002_sessions", "0003_session_revisions"]);

        const store = getSessionStore(kernel);
        assert.ok(store instanceof SqliteSessionStore);
        const resumed = await store.resume("durable");
        assert.equal(resumed.session.title, "durable");
        assert.equal(resumed.checkpoint?.id, "cp-durable");
        assert.deepEqual(resumed.messages.map((message) => message.content), ["after checkpoint"]);
        assert.equal(resumed.nextSequence, 3);
        await kernel.stop();
      } finally {
        await second.close();
      }
    });
  });
});
