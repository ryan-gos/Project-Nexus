import assert from "node:assert/strict";
import { existsSync } from "node:fs";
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

const FIXED_TIME = "2026-12-26T00:00:00.000Z";

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "nexus-qa-02d-concurrency-"));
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
    assert.equal((error.cause as DatabaseError).code, ErrorCodes.DATABASE);
    return true;
  };
}

function isValidationOption(option: string): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert.ok(error instanceof ValidationError, "expected ValidationError, got " + String(error));
    assert.equal(error.code, ErrorCodes.VALIDATION);
    assert.equal(error.details?.option, option);
    return true;
  };
}

/**
 * Worker that takes the SQLite write lock on `file`, signals "locked", releases after
 * `holdMs` in its own event loop (so the timer fires while the main thread is busy-waiting
 * inside SQLite), signals "released" and exits.
 */
function holdWriteLockFor(
  file: string,
  holdMs: number,
): { locked: Promise<void>; exited: Promise<number>; terminate: () => Promise<void> } {
  const script = `
    const { DatabaseSync } = require("node:sqlite");
    const { parentPort, workerData } = require("node:worker_threads");
    const db = new DatabaseSync(workerData.file);
    db.exec("BEGIN IMMEDIATE");
    parentPort.postMessage("locked");
    setTimeout(() => {
      db.exec("ROLLBACK");
      db.close();
      parentPort.postMessage("released");
      process.exit(0);
    }, workerData.holdMs);
  `;
  const worker = new Worker(script, { eval: true, workerData: { file, holdMs } });
  const locked = new Promise<void>((resolve, reject) => {
    const onMessage = (message: unknown): void => {
      if (message === "locked") {
        worker.off("message", onMessage);
        resolve();
        return;
      }
      reject(new Error("unexpected worker message: " + String(message)));
    };
    worker.on("message", onMessage);
    worker.once("error", reject);
  });
  const exited = new Promise<number>((resolve) => {
    worker.once("exit", (code) => resolve(code ?? -1));
  });
  return {
    locked,
    exited,
    terminate: async () => {
      await worker.terminate();
      await exited;
    },
  };
}

/**
 * Worker that holds the SQLite write lock until the test posts "release". Signals "locked"
 * after BEGIN IMMEDIATE, then rolls back, closes, signals "released" and exits.
 */
function startReleaseControlledLock(file: string): {
  locked: Promise<void>;
  release: () => Promise<void>;
  exited: Promise<number>;
  terminate: () => Promise<void>;
} {
  const script = `
    const { DatabaseSync } = require("node:sqlite");
    const { parentPort, workerData } = require("node:worker_threads");
    const db = new DatabaseSync(workerData.file);
    db.exec("BEGIN IMMEDIATE");
    parentPort.on("message", (message) => {
      if (message !== "release") return;
      db.exec("ROLLBACK");
      db.close();
      parentPort.postMessage("released");
      process.exit(0);
    });
    parentPort.postMessage("locked");
  `;
  const worker = new Worker(script, { eval: true, workerData: { file } });
  const locked = new Promise<void>((resolve, reject) => {
    const onMessage = (message: unknown): void => {
      if (message === "locked") {
        worker.off("message", onMessage);
        resolve();
        return;
      }
      reject(new Error("unexpected worker message: " + String(message)));
    };
    worker.on("message", onMessage);
    worker.once("error", reject);
  });
  let onReleased: (() => void) | undefined;
  const released = new Promise<void>((resolve) => {
    onReleased = resolve;
  });
  worker.on("message", (message: unknown) => {
    if (message === "released") onReleased?.();
  });
  const exited = new Promise<number>((resolve) => {
    worker.once("exit", (code) => resolve(code ?? -1));
  });
  return {
    locked,
    release() {
      worker.postMessage("release");
      return released;
    },
    exited,
    terminate: async () => {
      await worker.terminate();
      await exited;
    },
  };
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

// ===========================================================================
// SqliteDatabase — busyTimeoutMs, PRAGMA, readTransaction
// ===========================================================================

describe("Wave 02-D D3 QA: SqliteDatabase busy timeout and readTransaction", () => {
  it("validates busyTimeoutMs and foreignKeys before opening the database file", async () => {
    await withTempDir(async (dir) => {
      const location = join(dir, "not-created", "db.sqlite");
      for (const busyTimeoutMs of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "10" as unknown as number]) {
        assert.throws(() => new SqliteDatabase({ location, busyTimeoutMs }), isValidationOption("busyTimeoutMs"));
      }
      assert.throws(
        () => new SqliteDatabase({ location, foreignKeys: "yes" as unknown as boolean }),
        isValidationOption("foreignKeys"),
      );
      assert.equal(existsSync(location), false, "invalid options must throw before the database is opened");
    });
  });

  it("applies PRAGMA busy_timeout (default 0) and PRAGMA foreign_keys on open", async () => {
    const defaults = new SqliteDatabase();
    const configured = new SqliteDatabase({ busyTimeoutMs: 250, foreignKeys: true });
    const disabled = new SqliteDatabase({ foreignKeys: false });
    try {
      const defaultTimeout = await defaults.query<{ timeout: number }>("PRAGMA busy_timeout");
      assert.equal(Number(defaultTimeout[0]?.timeout), 0, "default busy timeout stays 0");
      const timeout = await configured.query<{ timeout: number }>("PRAGMA busy_timeout");
      assert.equal(Number(timeout[0]?.timeout), 250);
      const fkOn = await configured.query<{ foreign_keys: number }>("PRAGMA foreign_keys");
      assert.equal(Number(fkOn[0]?.foreign_keys), 1);
      const fkOff = await disabled.query<{ foreign_keys: number }>("PRAGMA foreign_keys");
      assert.equal(Number(fkOff[0]?.foreign_keys), 0);
    } finally {
      await defaults.close();
      await configured.close();
      await disabled.close();
    }
  });

  it("readTransaction commits reads, rolls back on error, stays usable and rejects nested transactions", async () => {
    const database = new SqliteDatabase();
    try {
      await database.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
      await database.run("INSERT INTO items (name) VALUES (?)", ["committed"]);
      assert.equal(typeof database.readTransaction, "function");

      const names = await database.readTransaction?.(async (tx) => {
        const rows = await tx.query<{ name: string }>("SELECT name FROM items ORDER BY id");
        return rows.map((row) => row.name);
      });
      assert.deepEqual(names, ["committed"]);

      const sentinel = new Error("abort-read-tx");
      await assert.rejects(
        () =>
          database.readTransaction?.(async (tx) => {
            await tx.run("INSERT INTO items (name) VALUES (?)", ["rolled-back"]);
            throw sentinel;
          }) ?? Promise.resolve(),
        (error: unknown) => error === sentinel,
      );
      assert.deepEqual(
        (await database.query<{ name: string }>("SELECT name FROM items ORDER BY id")).map((row) => row.name),
        ["committed"],
        "a failed readTransaction must roll back its writes",
      );

      // Nested read-in-read, write-in-read, read-in-write all reject with DatabaseError.
      await database.readTransaction?.(async (tx) => {
        await assert.rejects(
          () => tx.readTransaction?.(async () => undefined) ?? Promise.resolve(),
          (error: unknown) => error instanceof DatabaseError && error.code === ErrorCodes.DATABASE,
        );
        await assert.rejects(
          () => tx.transaction(async () => undefined),
          (error: unknown) => error instanceof DatabaseError && error.code === ErrorCodes.DATABASE,
        );
      });
      await database.transaction(async (tx) => {
        await assert.rejects(
          () => tx.readTransaction?.(async () => undefined) ?? Promise.resolve(),
          (error: unknown) => error instanceof DatabaseError && error.code === ErrorCodes.DATABASE,
        );
      });

      // Still usable after the rejected nested attempts and after a failed transaction.
      const stillUsable = await database.transaction(async (tx) => {
        await tx.run("INSERT INTO items (name) VALUES (?)", ["after"]);
        return (await tx.query<{ name: string }>("SELECT name FROM items ORDER BY id")).map((row) => row.name);
      });
      assert.deepEqual(stillUsable, ["committed", "after"]);
      assert.equal(await database.readTransaction?.(async () => 42), 42);
    } finally {
      await database.close();
    }
    await assert.rejects(
      () => database.readTransaction?.(async () => 1) ?? Promise.resolve(),
      (error: unknown) =>
        error instanceof DatabaseError && error.code === ErrorCodes.DATABASE && /closed/.test(error.message),
    );
  });

  it("readTransaction pins one snapshot while another connection commits (WAL)", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "snapshot.sqlite");
      const database = new SqliteDatabase({ location: file });
      const writer = new SqliteDatabase({ location: file });
      try {
        await database.exec("PRAGMA journal_mode = WAL");
        await database.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
        await database.run("INSERT INTO items (name) VALUES (?)", ["before"]);
        const seen = await database.readTransaction?.(async (tx) => {
          const first = (await tx.query<{ name: string }>("SELECT name FROM items ORDER BY id")).map((row) => row.name);
          await writer.run("INSERT INTO items (name) VALUES (?)", ["concurrent"]);
          const second = (await tx.query<{ name: string }>("SELECT name FROM items ORDER BY id")).map((row) => row.name);
          return { first, second };
        });
        assert.deepEqual(seen?.first, ["before"]);
        assert.deepEqual(seen?.second, ["before"], "the read transaction must not observe the concurrent commit");
        const fresh = (await database.query<{ name: string }>("SELECT name FROM items ORDER BY id")).map((row) => row.name);
        assert.deepEqual(fresh, ["before", "concurrent"]);
      } finally {
        await writer.close();
        await database.close();
      }
    });
  });

  it("waits for a lock held by another connection when busyTimeoutMs is configured", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "busy-timeout.sqlite");
      const setup = new SqliteDatabase({ location: file });
      await setup.exec("CREATE TABLE locks (id INTEGER PRIMARY KEY)");
      await setup.close();

      const worker = holdWriteLockFor(file, 25);
      const contender = new SqliteDatabase({ location: file, busyTimeoutMs: 1000 });
      try {
        await worker.locked;
        await contender.transaction(async (tx) => {
          await tx.run("INSERT INTO locks (id) VALUES (?)", [1]);
        });
        const rows = await contender.query<{ id: number }>("SELECT id FROM locks");
        assert.deepEqual(rows.map((row) => Number(row.id)), [1]);
      } finally {
        await contender.close();
        await worker.exited;
        await worker.terminate();
      }
    });
  });

  it("fails immediately with DatabaseError when the busy timeout is the default (0)", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "busy-default.sqlite");
      const holder = new SqliteDatabase({ location: file });
      const contender = new SqliteDatabase({ location: file });
      try {
        await holder.exec("CREATE TABLE locks (id INTEGER PRIMARY KEY)");
        await holder.exec("BEGIN IMMEDIATE");
        await assert.rejects(
          () =>
            contender.transaction(async (tx) => {
              await tx.run("INSERT INTO locks (id) VALUES (?)", [1]);
            }),
          (error: unknown) => {
            assert.ok(error instanceof DatabaseError);
            assert.equal(error.code, ErrorCodes.DATABASE);
            assert.equal(error.details?.operation, "begin");
            assert.match(error.message, /locked|busy/i);
            return true;
          },
        );
        await holder.exec("ROLLBACK");
      } finally {
        await contender.close();
        await holder.close();
      }
    });
  });
});

// ===========================================================================
// SqliteSessionStore — option validation, busy retry, resume snapshot
// ===========================================================================

describe("Wave 02-D D3 QA: SqliteSessionStore concurrency hardening", () => {
  it("validates busyTimeoutMs, retries and retryDelayMs in the constructor", () => {
    const database = new SqliteDatabase();
    try {
      for (const busyTimeoutMs of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.throws(() => new SqliteSessionStore(database, { busyTimeoutMs }), isValidationOption("busyTimeoutMs"));
      }
      for (const retries of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.throws(() => new SqliteSessionStore(database, { retries }), isValidationOption("retries"));
      }
      for (const retryDelayMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.throws(() => new SqliteSessionStore(database, { retryDelayMs }), isValidationOption("retryDelayMs"));
      }
      // Default options are accepted.
      const store = new SqliteSessionStore(database);
      assert.ok(store instanceof SqliteSessionStore);
    } finally {
      void database.close();
    }
  });

  it("applies store busyTimeoutMs lazily before the first operation", async () => {
    const database = new SqliteDatabase();
    try {
      await new Migrator(database, infrastructureMigrations).up();
      const before = await database.query<{ timeout: number }>("PRAGMA busy_timeout");
      assert.equal(Number(before[0]?.timeout), 0, "connection default before any store operation");

      const store = new SqliteSessionStore(database, { busyTimeoutMs: 125 });
      const untouched = await database.query<{ timeout: number }>("PRAGMA busy_timeout");
      assert.equal(Number(untouched[0]?.timeout), 0, "PRAGMA must not be applied before the first store operation");
      assert.deepEqual(await store.list(), []);
      const after = await database.query<{ timeout: number }>("PRAGMA busy_timeout");
      assert.equal(Number(after[0]?.timeout), 125);

      // A second operation does not disturb the applied setting.
      await store.list();
      const stillAfter = await database.query<{ timeout: number }>("PRAGMA busy_timeout");
      assert.equal(Number(stillAfter[0]?.timeout), 125);
    } finally {
      await database.close();
    }
  });

  it("retries a busy failure and succeeds when the lock is released", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "busy-retry.sqlite");
      const setup = new SqliteDatabase({ location: file });
      try {
        await new Migrator(setup, infrastructureMigrations).up();
        const s = new SqliteSessionStore(setup);
        await s.create({ id: "s1" });
      } finally {
        await setup.close();
      }

      const worker = startReleaseControlledLock(file);
      const inner = new SqliteDatabase({ location: file });
      let releaseLock: (() => Promise<void>) | undefined;
      class ReleasingSpyDatabase extends SpyDatabase {
        override transaction<T>(work: (tx: Database) => T | Promise<T>): Promise<T> {
          return super.transaction(work).catch(async (error: unknown) => {
            const release = releaseLock;
            releaseLock = undefined;
            if (release !== undefined) await release();
            throw error;
          });
        }
      }
      const spy = new ReleasingSpyDatabase(inner);
      try {
        await worker.locked;
        const store = new SqliteSessionStore(spy, { retries: 2000, retryDelayMs: 2 });
        releaseLock = () => worker.release();
        // The first attempt fails with a busy error while the worker holds the lock; the spy
        // then releases the lock and the store's retry succeeds. No timers are involved.
        const message = await store.appendMessage("s1", { role: "user", content: "retried" });
        await worker.exited;
        assert.equal(message.sequence, 1);
        assert.equal(message.content, "retried");
        assert.ok(
          spy.calls.transaction > 1,
          "the busy failure must have been retried (transactions=" + String(spy.calls.transaction) + ")",
        );
        const stored = await new SqliteSessionStore(inner).messages("s1");
        assert.deepEqual(stored.map((entry) => entry.content), ["retried"]);
      } finally {
        await inner.close();
        await worker.terminate();
      }
    });
  });

  it("attempts exactly retries + 1 times when the lock stays held and surfaces persistence-failed with the DatabaseError cause", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "busy-exhausted.sqlite");
      const setup = new SqliteDatabase({ location: file });
      try {
        await new Migrator(setup, infrastructureMigrations).up();
      } finally {
        await setup.close();
      }

      const worker = startReleaseControlledLock(file);
      const inner = new SqliteDatabase({ location: file });
      const spy = new SpyDatabase(inner);
      try {
        await worker.locked;
        const store = new SqliteSessionStore(spy, { retries: 2, retryDelayMs: 1 });
        await assert.rejects(store.create({ id: "s1" }), isPersistenceFailed("create"));
        assert.equal(spy.calls.transaction, 3, "initial attempt plus two retries");
        await worker.release();
        await worker.exited;
        const created = await store.create({ id: "s1" });
        assert.equal(created.id, "s1");
        assert.equal(spy.calls.transaction, 4, "a non-busy attempt runs exactly once");
      } finally {
        await inner.close();
        await worker.terminate();
      }
    });
  });

  it("does not retry with the default retries: 0 and never retries domain SessionErrors or non-busy failures", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "busy-default-retries.sqlite");
      const setup = new SqliteDatabase({ location: file });
      try {
        await new Migrator(setup, infrastructureMigrations).up();
      } finally {
        await setup.close();
      }

      const worker = startReleaseControlledLock(file);
      const inner = new SqliteDatabase({ location: file });
      const spy = new SpyDatabase(inner);
      try {
        await worker.locked;
        const store = new SqliteSessionStore(spy);
        await assert.rejects(store.create({ id: "s1" }), isPersistenceFailed("create"));
        assert.equal(spy.calls.transaction, 1, "default retries=0 performs exactly one attempt");
        await worker.release();
        await worker.exited;

        // A domain SessionError (duplicate id -> conflict) is never retried.
        await store.create({ id: "s1" });
        const attemptsAfterCreate = spy.calls.transaction;
        await assert.rejects(store.create({ id: "s1" }), (error: unknown) => {
          assert.ok(error instanceof SessionError);
          assert.equal(error.details?.category, "conflict");
          return true;
        });
        assert.equal(spy.calls.transaction, attemptsAfterCreate + 1, "domain SessionError must not be retried");
      } finally {
        await inner.close();
        await worker.terminate();
      }
    });

    // Non-busy database failure (missing tables) is not retried even with retries configured.
    const memory = new SqliteDatabase();
    const spy = new SpyDatabase(memory);
    try {
      const store = new SqliteSessionStore(spy, { retries: 5, retryDelayMs: 1 });
      await assert.rejects(store.create({ id: "unmigrated" }), isPersistenceFailed("create"));
      assert.equal(spy.calls.transaction, 1, "missing-table failure is not a busy error and must not be retried");
    } finally {
      await memory.close();
    }
  });
});

describe("Wave 02-D D3 QA: resume snapshot via readTransaction", () => {
  async function seededSpy(): Promise<{ inner: SqliteDatabase; spy: SpyDatabase; store: SqliteSessionStore }> {
    const inner = new SqliteDatabase();
    await new Migrator(inner, infrastructureMigrations).up();
    const setup = new SqliteSessionStore(inner);
    await setup.create({ id: "s1", title: "Snapshot" });
    await setup.appendMessage("s1", { role: "user", content: "one" });
    await setup.appendMessage("s1", { role: "assistant", content: "two" });
    await setup.saveCheckpoint({
      id: "cp-1",
      sessionId: "s1",
      sequence: 1,
      createdAt: FIXED_TIME,
      state: { step: 1 },
    });
    const spy = new SpyDatabase(inner);
    return { inner, spy, store: new SqliteSessionStore(spy) };
  }

  it("runs every resume read on one readTransaction snapshot handle", async () => {
    const { inner, spy, store } = await seededSpy();
    try {
      const resumed = await store.resume("s1");
      assert.equal(resumed.session.id, "s1");
      assert.equal(resumed.session.title, "Snapshot");
      assert.equal(resumed.checkpoint?.id, "cp-1");
      assert.deepEqual(resumed.messages.map((message) => message.sequence), [2]);
      assert.equal(resumed.messages[0]?.content, "two");
      assert.equal(resumed.nextSequence, 3);
      assert.equal(spy.calls.readTransaction, 1);
      assert.equal(spy.calls.transaction, 0);
      assert.equal(spy.calls.plainQueries, 0, "resume must not read outside the snapshot handle");
      assert.equal(spy.calls.txQueries, 4, "session, checkpoint, messages, next sequence");
    } finally {
      await inner.close();
    }
  });

  it("keeps resume error categories unchanged and rolls back the snapshot cleanly", async () => {
    const { inner, spy, store } = await seededSpy();
    try {
      await assert.rejects(store.resume("missing"), (error: unknown) => {
        assert.ok(error instanceof SessionError);
        assert.equal(error.code, ErrorCodes.SESSION);
        assert.equal(error.details?.category, "not-found");
        return true;
      });
      assert.equal(spy.calls.readTransaction, 1);

      await assert.rejects(store.resume("s1", { checkpointId: "missing" }), (error: unknown) => {
        assert.ok(error instanceof SessionError);
        assert.equal(error.details?.category, "not-found");
        assert.equal(error.details?.checkpointId, "missing");
        return true;
      });
      assert.equal(spy.calls.readTransaction, 2);

      for (const fromSequence of [-1, 1.5, Number.NaN]) {
        await assert.rejects(store.resume("s1", { fromSequence }), (error: unknown) => {
          assert.ok(error instanceof SessionError);
          assert.equal(error.details?.category, "invalid-options");
          return true;
        });
      }
      assert.equal(spy.calls.readTransaction, 5);

      // The snapshot guard is released after each error: a normal resume still works.
      const afterErrors = await store.resume("s1");
      assert.equal(afterErrors.checkpoint?.id, "cp-1");
      assert.deepEqual(afterErrors.messages.map((message) => message.content), ["two"]);
      assert.equal(spy.calls.readTransaction, 6);

      // Deleted sessions still map to the "deleted" category from resume().
      await store.delete("s1");
      await assert.rejects(store.resume("s1"), (error: unknown) => {
        assert.ok(error instanceof SessionError);
        assert.equal(error.details?.category, "deleted");
        return true;
      });
      assert.equal(spy.calls.plainQueries, 0, "even failing resume reads stay inside the snapshot handle");
    } finally {
      await inner.close();
    }
  });

  it("honours fromSequence and explicit checkpoint selection in the returned window", async () => {
    const { inner, store } = await seededSpy();
    try {
      const fromStart = await store.resume("s1", { fromSequence: 0 });
      assert.deepEqual(fromStart.messages.map((message) => message.content), ["one", "two"]);
      assert.equal(fromStart.nextSequence, 3);
      assert.equal(fromStart.checkpoint?.id, "cp-1", "the latest checkpoint is still reported");

      const explicit = await store.resume("s1", { checkpointId: "cp-1", fromSequence: 2 });
      assert.deepEqual(explicit.messages.map((message) => message.content), []);
      assert.equal(explicit.nextSequence, 3);

      await store.appendMessage("s1", { role: "user", content: "three" });
      const afterAppend = await store.resume("s1", { fromSequence: 2 });
      assert.deepEqual(afterAppend.messages.map((message) => message.content), ["three"]);
      assert.equal(afterAppend.nextSequence, 4);
    } finally {
      await inner.close();
    }
  });

  it("falls back to transaction when the Database has no readTransaction", async () => {
    const inner = new SqliteDatabase();
    try {
      await new Migrator(inner, infrastructureMigrations).up();
      const setup = new SqliteSessionStore(inner);
      await setup.create({ id: "s1" });
      await setup.appendMessage("s1", { role: "user", content: "one" });

      const fallback = new FallbackDatabase(inner);
      assert.equal("readTransaction" in fallback, false);
      const store = new SqliteSessionStore(fallback);
      const resumed = await store.resume("s1", { fromSequence: 0 });
      assert.deepEqual(resumed.messages.map((message) => message.content), ["one"]);
      assert.equal(resumed.nextSequence, 2);
      assert.equal(fallback.calls.transaction, 1);
      await assert.rejects(store.resume("s1", { checkpointId: "missing" }), (error: unknown) => {
        assert.ok(error instanceof SessionError);
        assert.equal(error.details?.category, "not-found");
        return true;
      });
      assert.equal(fallback.calls.transaction, 2);
    } finally {
      await inner.close();
    }
  });
});
