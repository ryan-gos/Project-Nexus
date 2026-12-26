import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Worker } from "node:worker_threads";
import { DatabaseError, ErrorCodes, SessionError, ValidationError } from "@nexus/contracts";
import {
  Migrator,
  SqliteDatabase,
  SqliteSessionStore,
  infrastructureMigrations,
  type Database,
  type QueryExecutionResult,
  type SqlParams,
} from "@nexus/infrastructure";

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "nexus-session-concurrency-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function isPersistenceFailed(operation: string): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert.ok(error instanceof SessionError, "expected SessionError, got " + String(error));
    assert.equal(error.code, ErrorCodes.SESSION);
    assert.equal(error.details?.category, "persistence-failed");
    assert.equal(error.details?.operation, operation);
    assert.ok(error.cause instanceof DatabaseError, "cause must be the wrapped DatabaseError");
    return true;
  };
}

/**
 * Runs a worker thread that takes the SQLite write lock on `file`, signals "locked", holds it
 * for `holdMs` (its own event loop so the timer fires while the main thread is blocked in
 * SQLite's busy wait), then rolls back and signals "released".
 */
function holdWriteLockInWorker(file: string, holdMs: number): { locked: Promise<void>; released: Promise<void> } {
  const script = `
    const { DatabaseSync } = require("node:sqlite");
    const { parentPort, workerData } = require("node:worker_threads");
    const db = new DatabaseSync(workerData.file);
    db.exec("BEGIN IMMEDIATE");
    parentPort.postMessage("locked");
    setTimeout(() => {
      try {
        db.exec("ROLLBACK");
        db.close();
        parentPort.postMessage("released");
      } catch (error) {
        throw error;
      }
    }, workerData.holdMs);
  `;
  const worker = new Worker(script, { eval: true, workerData: { file, holdMs } });
  const locked = new Promise<void>((resolve, reject) => {
    const onMessage = (message: unknown): void => {
      if (message === "locked") {
        worker.off("message", onMessage);
        resolve();
      } else {
        reject(new Error("unexpected worker message: " + String(message)));
      }
    };
    worker.on("message", onMessage);
    worker.once("error", reject);
  });
  const released = new Promise<void>((resolve, reject) => {
    const onMessage = (message: unknown): void => {
      if (message === "released") {
        worker.off("message", onMessage);
        resolve();
      }
    };
    worker.on("message", onMessage);
    worker.once("error", reject);
  });
  // Keep the worker referenced until released; terminate on completion to avoid leaks.
  void released.then(
    () => worker.terminate(),
    () => undefined,
  );
  return { locked, released };
}

class SpyDatabase implements Database {
  readonly dialect: string;
  readonly calls = { readTransaction: 0, transaction: 0, txQueries: 0, plainQueries: 0 };
  private readonly inner: Database;

  constructor(inner: Database) {
    this.inner = inner;
    this.dialect = inner.dialect;
  }

  exec(sql: string): Promise<void> {
    return this.inner.exec(sql);
  }

  query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: SqlParams): Promise<T[]> {
    this.calls.plainQueries += 1;
    return this.inner.query<T>(sql, params);
  }

  run(sql: string, params?: SqlParams): Promise<QueryExecutionResult> {
    return this.inner.run(sql, params);
  }

  transaction<T>(work: (tx: Database) => T | Promise<T>): Promise<T> {
    this.calls.transaction += 1;
    return this.inner.transaction(work);
  }

  readTransaction<T>(work: (tx: Database) => T | Promise<T>): Promise<T> {
    this.calls.readTransaction += 1;
    const inner = this.inner;
    assert.ok(inner.readTransaction !== undefined, "inner database must implement readTransaction");
    return inner.readTransaction(async (tx) => await work(this.spyTransaction(tx)));
  }

  close(): Promise<void> {
    return this.inner.close();
  }

  private spyTransaction(tx: Database): Database {
    const calls = this.calls;
    return {
      dialect: tx.dialect,
      exec: (sql) => tx.exec(sql),
      query: async <T extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
        params?: SqlParams,
      ): Promise<T[]> => {
        calls.txQueries += 1;
        return await tx.query<T>(sql, params);
      },
      run: (sql, params) => tx.run(sql, params),
      transaction: (work) => tx.transaction(work),
      readTransaction: (work) => {
        assert.ok(tx.readTransaction !== undefined, "tx must implement readTransaction");
        return tx.readTransaction(work);
      },
      close: () => tx.close(),
    };
  }
}

class FallbackDatabase implements Database {
  readonly dialect: string;
  readonly calls = { transaction: 0 };
  private readonly inner: Database;

  constructor(inner: Database) {
    this.inner = inner;
    this.dialect = inner.dialect;
  }

  exec(sql: string): Promise<void> {
    return this.inner.exec(sql);
  }

  query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: SqlParams): Promise<T[]> {
    return this.inner.query<T>(sql, params);
  }

  run(sql: string, params?: SqlParams): Promise<QueryExecutionResult> {
    return this.inner.run(sql, params);
  }

  transaction<T>(work: (tx: Database) => T | Promise<T>): Promise<T> {
    this.calls.transaction += 1;
    return this.inner.transaction(work);
  }

  close(): Promise<void> {
    return this.inner.close();
  }
}

describe("SqliteDatabase — busyTimeoutMs, foreignKeys and readTransaction", () => {
  it("applies busyTimeoutMs and foreignKeys pragmas on open and keeps the busy timeout default at 0", async () => {
    const defaults = new SqliteDatabase();
    const enabled = new SqliteDatabase({ busyTimeoutMs: 250, foreignKeys: true });
    const disabled = new SqliteDatabase({ foreignKeys: false });
    try {
      const defaultTimeout = await defaults.query<{ timeout: number }>("PRAGMA busy_timeout");
      assert.equal(Number(defaultTimeout[0]?.timeout), 0);

      const timeout = await enabled.query<{ timeout: number }>("PRAGMA busy_timeout");
      assert.equal(Number(timeout[0]?.timeout), 250);
      const enabledForeignKeys = await enabled.query<{ foreign_keys: number }>("PRAGMA foreign_keys");
      assert.equal(Number(enabledForeignKeys[0]?.foreign_keys), 1);
      const disabledForeignKeys = await disabled.query<{ foreign_keys: number }>("PRAGMA foreign_keys");
      assert.equal(Number(disabledForeignKeys[0]?.foreign_keys), 0);
    } finally {
      await defaults.close();
      await enabled.close();
      await disabled.close();
    }
  });

  it("rejects invalid busyTimeoutMs and foreignKeys options with ValidationError", () => {
    for (const busyTimeoutMs of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () => new SqliteDatabase({ busyTimeoutMs }),
        (error: unknown) =>
          error instanceof ValidationError && error.details?.option === "busyTimeoutMs",
      );
    }
    assert.throws(
      () => new SqliteDatabase({ foreignKeys: "yes" as unknown as boolean }),
      (error: unknown) => error instanceof ValidationError && error.details?.option === "foreignKeys",
    );
  });

  it("readTransaction commits, rolls back on error and is usable after a failed transaction", async () => {
    const database = new SqliteDatabase();
    try {
      await database.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
      await database.run("INSERT INTO items (name) VALUES (?)", ["committed"]);
      assert.equal(typeof database.readTransaction, "function");

      const names = await database.readTransaction(async (tx) => {
        const rows = await tx.query<{ name: string }>("SELECT name FROM items ORDER BY id");
        return rows.map((row) => row.name);
      });
      assert.deepEqual(names, ["committed"]);

      await assert.rejects(
        () =>
          database.readTransaction(async (tx) => {
            await tx.run("INSERT INTO items (name) VALUES (?)", ["rolled-back"]);
            throw new Error("abort-read-tx");
          }),
        /abort-read-tx/,
      );
      assert.deepEqual(
        (await database.query<{ name: string }>("SELECT name FROM items ORDER BY id")).map((row) => row.name),
        ["committed"],
      );
      const stillUsable = await database.transaction(async (tx) => {
        await tx.run("INSERT INTO items (name) VALUES (?)", ["after"]);
        return (await tx.query<{ name: string }>("SELECT name FROM items ORDER BY id")).map((row) => row.name);
      });
      assert.deepEqual(stillUsable, ["committed", "after"]);
    } finally {
      await database.close();
    }
  });

  it("readTransaction rejects nested read/write transactions and use after close", async () => {
    const database = new SqliteDatabase();
    try {
      await database.readTransaction(async (tx) => {
        await assert.rejects(
          () => tx.readTransaction?.(async () => undefined) ?? Promise.resolve(),
          DatabaseError,
        );
        await assert.rejects(() => tx.transaction(async () => undefined), DatabaseError);
      });
      await database.transaction(async (tx) => {
        await assert.rejects(
          () => tx.readTransaction?.(async () => undefined) ?? Promise.resolve(),
          DatabaseError,
        );
      });
      const value = await database.readTransaction(async () => 42);
      assert.equal(value, 42);
    } finally {
      await database.close();
    }
    await assert.rejects(() => database.readTransaction?.(async () => 1) ?? Promise.resolve(), /closed/);
  });

  it("readTransaction pins a consistent snapshot while another connection writes (WAL)", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "snapshot.db");
      const database = new SqliteDatabase({ location: file });
      try {
        await database.exec("PRAGMA journal_mode = WAL");
        await database.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
        await database.run("INSERT INTO items (name) VALUES (?)", ["main"]);
        const snapshot = await database.readTransaction(async (tx) => {
          const before = await tx.query<{ name: string }>("SELECT name FROM items ORDER BY id");
          await new Promise<void>((resolve, reject) => {
            const worker = new Worker(
              `const { DatabaseSync } = require("node:sqlite");
               const { parentPort, workerData } = require("node:worker_threads");
               const db = new DatabaseSync(workerData.file);
               db.exec("INSERT INTO items (name) VALUES ('worker')");
               db.close();
               parentPort.postMessage("written");`,
              { eval: true, workerData: { file } },
            );
            worker.once("message", () => resolve());
            worker.once("error", reject);
            worker.once("exit", (code) => {
              if (code !== 0) reject(new Error("writer worker exited with code " + code));
            });
          });
          const after = await tx.query<{ name: string }>("SELECT name FROM items ORDER BY id");
          return { before: before.map((row) => row.name), after: after.map((row) => row.name) };
        });
        assert.deepEqual(snapshot.before, ["main"]);
        assert.deepEqual(snapshot.after, ["main"], "snapshot must not observe the concurrent commit");
        const outside = await database.query<{ name: string }>("SELECT name FROM items ORDER BY id");
        assert.deepEqual(outside.map((row) => row.name), ["main", "worker"]);
      } finally {
        await database.close();
      }
    });
  });
});

describe("SqliteDatabase — busy timeout contention", () => {
  it("waits for a lock held by another connection when busyTimeoutMs is configured", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "busy-timeout.db");
      const holderSetup = new SqliteDatabase({ location: file });
      await holderSetup.exec("CREATE TABLE locks (id INTEGER PRIMARY KEY)");
      await holderSetup.close();

      const { locked, released } = holdWriteLockInWorker(file, 25);
      const contender = new SqliteDatabase({ location: file, busyTimeoutMs: 1000 });
      try {
        await locked;
        await contender.transaction(async (tx) => {
          await tx.run("INSERT INTO locks (id) VALUES (?)", [1]);
        });
        await released;
        const rows = await contender.query<{ id: number }>("SELECT id FROM locks");
        assert.deepEqual(rows.map((row) => Number(row.id)), [1]);
      } finally {
        await contender.close();
      }
    });
  });
});

describe("SqliteSessionStore — concurrency hardening options", () => {
  it("validates busyTimeoutMs, retries and retryDelayMs options", () => {
    const database = new SqliteDatabase();
    try {
      assert.throws(
        () => new SqliteSessionStore(database, { busyTimeoutMs: -1 }),
        (error: unknown) => error instanceof ValidationError && error.details?.option === "busyTimeoutMs",
      );
      for (const retries of [-1, 1.5, Number.NaN]) {
        assert.throws(
          () => new SqliteSessionStore(database, { retries }),
          (error: unknown) => error instanceof ValidationError && error.details?.option === "retries",
        );
      }
      for (const retryDelayMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.throws(
          () => new SqliteSessionStore(database, { retryDelayMs }),
          (error: unknown) => error instanceof ValidationError && error.details?.option === "retryDelayMs",
        );
      }
    } finally {
      void database.close();
    }
  });

  it("applies busyTimeoutMs via PRAGMA before the first store operation", async () => {
    const database = new SqliteDatabase();
    try {
      await new Migrator(database, infrastructureMigrations).up();
      const store = new SqliteSessionStore(database, { busyTimeoutMs: 125 });
      assert.deepEqual(await store.list(), []);
      const rows = await database.query<{ timeout: number }>("PRAGMA busy_timeout");
      assert.equal(Number(rows[0]?.timeout), 125);
    } finally {
      await database.close();
    }
  });

  it("maps a busy lock to persistence-failed when retries are disabled (default)", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "busy-default.db");
      const setup = new SqliteDatabase({ location: file });
      await new Migrator(setup, infrastructureMigrations).up();
      await setup.close();

      const holder = new SqliteDatabase({ location: file });
      const contender = new SqliteDatabase({ location: file });
      try {
        const store = new SqliteSessionStore(contender);
        await holder.exec("BEGIN IMMEDIATE");
        await assert.rejects(store.create({ id: "s1" }), isPersistenceFailed("create"));
        await holder.exec("ROLLBACK");
        const created = await store.create({ id: "s1" });
        assert.equal(created.id, "s1");
      } finally {
        await holder.close();
        await contender.close();
      }
    });
  });

  it("retries busy failures and succeeds once the lock is released", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "busy-retry.db");
      const setup = new SqliteDatabase({ location: file });
      await new Migrator(setup, infrastructureMigrations).up();
      await setup.close();

      const holder = new SqliteDatabase({ location: file });
      await holder.transaction(async (tx) => {
        await tx.run(
          "INSERT INTO nexus_sessions (id, title, agent_id, provider_id, status, created_at, updated_at, metadata) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          ["s1", null, null, null, "active", "2026-12-26T00:00:00.000Z", "2026-12-26T00:00:00.000Z", "{}"],
        );
      });
      const inner = new SqliteDatabase({ location: file });
      const spy = new SpyDatabase(inner);
      try {
        const store = new SqliteSessionStore(spy, { retries: 5, retryDelayMs: 5 });
        await holder.exec("BEGIN IMMEDIATE");
        const releaseTimer = setTimeout(() => {
          void holder.exec("ROLLBACK").catch(() => undefined);
        }, 12);
        try {
          const message = await store.appendMessage("s1", { role: "user", content: "retried" });
          assert.equal(message.sequence, 1);
        } finally {
          clearTimeout(releaseTimer);
        }
        assert.ok(spy.calls.transaction > 1, "busy failure must have been retried");
      } finally {
        await inner.close();
        await holder.close();
      }
    });
  });

  it("attempts exactly retries + 1 times when the lock stays held, then surfaces persistence-failed", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "busy-exhausted.db");
      const setup = new SqliteDatabase({ location: file });
      await new Migrator(setup, infrastructureMigrations).up();
      await setup.close();

      const holder = new SqliteDatabase({ location: file });
      const inner = new SqliteDatabase({ location: file });
      const spy = new SpyDatabase(inner);
      try {
        const store = new SqliteSessionStore(spy, { retries: 2, retryDelayMs: 1 });
        await holder.exec("BEGIN IMMEDIATE");
        await assert.rejects(store.create({ id: "s1" }), isPersistenceFailed("create"));
        assert.equal(spy.calls.transaction, 3, "initial attempt plus two retries");
        await holder.exec("ROLLBACK");
      } finally {
        await inner.close();
        await holder.close();
      }
    });
  });

  it("does not retry non-busy failures", async () => {
    const inner = new SqliteDatabase();
    const spy = new SpyDatabase(inner);
    try {
      const store = new SqliteSessionStore(spy, { retries: 3, retryDelayMs: 1 });
      await assert.rejects(store.create({ id: "s1" }), isPersistenceFailed("create"));
      assert.equal(spy.calls.transaction, 1);
    } finally {
      await inner.close();
    }
  });
});

describe("SqliteSessionStore — resume snapshot", () => {
  it("runs resume inside readTransaction so every read uses the snapshot handle", async () => {
    const inner = new SqliteDatabase();
    try {
      await new Migrator(inner, infrastructureMigrations).up();
      const setupStore = new SqliteSessionStore(inner);
      await setupStore.create({ id: "s1", title: "Snapshot" });
      await setupStore.appendMessage("s1", { role: "user", content: "one" });
      await setupStore.appendMessage("s1", { role: "assistant", content: "two" });
      await setupStore.saveCheckpoint({
        id: "cp-1",
        sessionId: "s1",
        sequence: 1,
        createdAt: "2026-12-26T00:00:00.000Z",
        state: { step: 1 },
      });

      const spy = new SpyDatabase(inner);
      const store = new SqliteSessionStore(spy);
      const resumed = await store.resume("s1");
      assert.equal(resumed.checkpoint?.id, "cp-1");
      assert.deepEqual(resumed.messages.map((message) => message.sequence), [2]);
      assert.equal(resumed.nextSequence, 3);
      assert.equal(spy.calls.readTransaction, 1);
      assert.equal(spy.calls.transaction, 0);
      assert.equal(spy.calls.plainQueries, 0, "resume must not query the database outside the snapshot");
      assert.equal(spy.calls.txQueries, 4, "session, checkpoint, messages, next sequence");

      await assert.rejects(store.resume("s1", { checkpointId: "missing" }), (error: unknown) => {
        assert.ok(error instanceof SessionError);
        assert.equal(error.details?.category, "not-found");
        return true;
      });
      assert.equal(spy.calls.readTransaction, 2);
      assert.equal(spy.calls.txQueries, 6);
      const afterError = await store.resume("s1");
      assert.equal(afterError.nextSequence, 3);
    } finally {
      await inner.close();
    }
  });

  it("falls back to transaction when the database has no readTransaction", async () => {
    const inner = new SqliteDatabase();
    try {
      await new Migrator(inner, infrastructureMigrations).up();
      const setupStore = new SqliteSessionStore(inner);
      await setupStore.create({ id: "s1" });
      await setupStore.appendMessage("s1", { role: "user", content: "one" });

      const fallback = new FallbackDatabase(inner);
      const store = new SqliteSessionStore(fallback);
      assert.equal("readTransaction" in fallback, false);
      const resumed = await store.resume("s1", { fromSequence: 0 });
      assert.deepEqual(resumed.messages.map((message) => message.content), ["one"]);
      assert.equal(resumed.nextSequence, 2);
      assert.equal(fallback.calls.transaction, 1);
    } finally {
      await inner.close();
    }
  });
});
