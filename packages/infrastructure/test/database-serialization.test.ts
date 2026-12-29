import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DatabaseError } from "@nexus/contracts";
import { SqliteDatabase, type Database } from "../dist/index.js";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

const tick = (): Promise<void> => new Promise((done) => setImmediate(done));

async function open(): Promise<SqliteDatabase> {
  const db = new SqliteDatabase();
  await db.exec("CREATE TABLE t (v TEXT NOT NULL)");
  return db;
}

async function values(db: Database): Promise<string[]> {
  return (await db.query<{ v: string }>("SELECT v FROM t ORDER BY rowid")).map((row) => row.v);
}

const insert = (db: Database, v: string) => db.run("INSERT INTO t (v) VALUES (?)", [v]);

/** Starts a transaction and holds it open until `release()`. */
async function hold(db: SqliteDatabase, mode: "transaction" | "readTransaction", fail = false) {
  const entered = deferred();
  const gate = deferred();
  let handle!: Database;
  const done = db[mode](async (tx) => {
    handle = tx;
    await insert(tx, "first");
    entered.resolve();
    await gate.promise;
    await insert(tx, "last");
    if (fail) throw new Error("boom");
  });
  await entered.promise;
  return { done, handle, release: gate.resolve };
}

describe("SqliteDatabase — same-connection serialization", () => {
  for (const mode of ["transaction", "readTransaction"] as const) {
    it(`holds outside operations until ${mode} finishes, in call order`, async () => {
      const db = await open();
      const held = await hold(db, mode);
      const settled: string[] = [];
      const outside = [
        db.exec("INSERT INTO t (v) VALUES ('exec')").then(() => settled.push("exec")),
        insert(db, "run").then(() => settled.push("run")),
        db.transaction((tx) => insert(tx, "tx")).then(() => settled.push("tx")),
        values(db).then((rows) => {
          settled.push("query");
          return rows;
        }),
      ] as const;
      await tick();
      assert.deepEqual(settled, []);
      held.release();
      await held.done;
      const rows = (await Promise.all(outside))[3];
      assert.deepEqual(settled, ["exec", "run", "tx", "query"]);
      assert.deepEqual(rows, ["first", "last", "exec", "run", "tx"]);
      await db.close();
    });
  }

  it("keeps outside writes when the transaction rolls back, and stays usable", async () => {
    const db = await open();
    const held = await hold(db, "transaction", true);
    const outside = insert(db, "outside");
    held.release();
    await assert.rejects(held.done, /boom/);
    await outside;
    assert.deepEqual(await values(db), ["outside"]);
    await db.close();
  });

  it("rolls back and releases queued work when COMMIT fails", async () => {
    const db = await open();
    await db.exec("PRAGMA foreign_keys = ON");
    await db.exec(
      "CREATE TABLE parent (id INTEGER PRIMARY KEY);" +
        "CREATE TABLE child (parent_id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)",
    );

    const entered = deferred();
    const gate = deferred();
    const transaction = db.transaction(async (tx) => {
      await tx.run("INSERT INTO child (parent_id) VALUES (?)", [999]);
      entered.resolve();
      await gate.promise;
    });
    await entered.promise;
    const queued = insert(db, "after");
    gate.resolve();

    await assert.rejects(transaction, (error: unknown) => {
      assert.ok(error instanceof DatabaseError);
      assert.equal(error.details?.operation, "commit");
      assert.match(error.message, /SQLite commit failed/);
      return true;
    });
    await queued;
    assert.deepEqual(await db.query("SELECT parent_id FROM child"), []);
    assert.deepEqual(await values(db), ["after"]);
    await db.close();
  });

  it("releases the queue after a failed statement and a synchronous throw", async () => {
    const db = await open();
    const results = await Promise.allSettled([
      db.run("not sql"),
      db.transaction(() => {
        throw new Error("sync");
      }),
      insert(db, "after"),
    ]);
    assert.deepEqual(results.map((result) => result.status), ["rejected", "rejected", "fulfilled"]);
    assert.deepEqual(await values(db), ["after"]);
    await db.close();
  });

  it("joins calls made on the instance inside the callback and rejects nesting", async () => {
    const db = await open();
    await assert.rejects(
      db.transaction(async () => {
        await insert(db, "joined");
        await assert.rejects(db.transaction(async () => undefined), /Nested/);
        await assert.rejects(db.readTransaction(async () => undefined), /Nested/);
        await assert.rejects(db.close(), /inside a transaction/);
        throw new Error("undo");
      }),
      /undo/,
    );
    assert.deepEqual(await values(db), []);
    await db.close();
  });

  it("rejects a transaction handle once the transaction has ended", async () => {
    const db = await open();
    for (const fail of [false, true]) {
      const held = await hold(db, "transaction", fail);
      held.release();
      await held.done.catch(() => undefined);
      const stale = held.handle;
      for (const call of [stale.exec("SELECT 1"), stale.query("SELECT 1"), insert(stale, "late")]) {
        await assert.rejects(call, DatabaseError);
      }
      await assert.rejects(stale.transaction(async () => undefined), /no longer active/);
    }
    assert.deepEqual(await values(db), ["first", "last"]);
    await db.close();
  });

  it("queues work that outlives its callback like any outside caller", async () => {
    const db = await open();
    const later = deferred();
    let leaked!: Promise<unknown>;
    await db.transaction(() => {
      leaked = later.promise.then(() => insert(db, "leaked"));
    });
    const held = await hold(db, "transaction", true);
    later.resolve();
    await tick();
    held.release();
    await assert.rejects(held.done, /boom/);
    await leaked;
    assert.deepEqual(await values(db), ["leaked"]);
    await db.close();
  });

  it("binds parameter values as they were at call time", async () => {
    const db = await open();
    await db.exec("CREATE TABLE b (v BLOB)");
    const text = ["a"];
    const bytes = new Uint8Array([1]);
    const first = db.run("INSERT INTO t (v) VALUES (?)", text);
    const blob = db.run("INSERT INTO b (v) VALUES (?)", [bytes]);
    text[0] = "b";
    bytes[0] = 2;
    await Promise.all([first, blob, db.run("INSERT INTO t (v) VALUES (?)", text)]);
    assert.deepEqual(await values(db), ["a", "b"]);
    const rows = await db.query<{ v: Uint8Array }>("SELECT v FROM b");
    assert.deepEqual([...rows[0]!.v], [1]);
    await db.close();
  });

  it("close waits for issued work and rejects later calls", async () => {
    const db = await open();
    const held = await hold(db, "transaction");
    const queued = values(db);
    let closed = 0;
    const closes = [db.close().then(() => closed++), db.close().then(() => closed++)];
    await assert.rejects(insert(db, "too-late"), /closed/);
    await assert.rejects(db.transaction(async () => undefined), /closed/);
    await tick();
    assert.equal(closed, 0);
    held.release();
    await held.done;
    assert.deepEqual(await queued, ["first", "last"]);
    await Promise.all(closes);
    assert.equal(closed, 2);
  });
});
