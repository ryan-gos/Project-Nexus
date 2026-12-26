import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DatabaseError, MigrationError } from "@nexus/contracts";
import {
  MIGRATIONS_TABLE,
  Migrator,
  SqliteDatabase,
  baselineMigration,
  defineMigration,
  infrastructureMigrations,
} from "@nexus/infrastructure";

describe("SqliteDatabase", () => {
  it("executes statements and queries with parameters", async () => {
    const database = new SqliteDatabase();
    try {
      await database.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, qty INTEGER NOT NULL)");
      const inserted = await database.run("INSERT INTO items (name, qty) VALUES (?, ?)", ["widget", 3]);
      assert.equal(inserted.changes, 1);
      assert.equal(inserted.lastInsertRowid, 1);

      const rows = await database.query<{ name: string; qty: number }>("SELECT name, qty FROM items WHERE qty >= ?", [1]);
      assert.deepEqual(rows, [{ name: "widget", qty: 3 }]);
    } finally {
      await database.close();
    }
  });

  it("rolls back failed transactions", async () => {
    const database = new SqliteDatabase();
    try {
      await database.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)");
      await assert.rejects(
        () =>
          database.transaction(async (tx) => {
            await tx.run("INSERT INTO items (name) VALUES (?)", ["temp"]);
            throw new Error("abort");
          }),
        /abort/,
      );
      const rows = await database.query("SELECT name FROM items");
      assert.deepEqual(rows, []);
    } finally {
      await database.close();
    }
  });

  it("wraps open failures in DatabaseError", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nexus-db-open-"));
    try {
      assert.throws(() => new SqliteDatabase({ location: dir }), DatabaseError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects nested transactions and use after close", async () => {
    const database = new SqliteDatabase();
    await database.transaction(async (tx) => {
      await assert.rejects(() => tx.transaction(async () => undefined), DatabaseError);
    });
    await database.close();
    await assert.rejects(() => database.exec("SELECT 1"), /closed/);
    await assert.rejects(() => database.query("SELECT 1"), /closed/);
  });

  it("wraps transaction begin failures in DatabaseError", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nexus-db-busy-"));
    const file = join(dir, "busy.db");
    const holder = new SqliteDatabase({ location: file });
    const contender = new SqliteDatabase({ location: file });
    try {
      await holder.exec("CREATE TABLE items (id INTEGER PRIMARY KEY)");
      await holder.exec("BEGIN IMMEDIATE");
      await assert.rejects(
        () => contender.transaction(async (tx) => tx.run("INSERT INTO items (id) VALUES (?)", [1])),
        (error: unknown) =>
          error instanceof DatabaseError &&
          error.details?.operation === "begin" &&
          error.cause instanceof Error,
      );
      await holder.exec("ROLLBACK");
    } finally {
      await holder.close().catch(() => undefined);
      await contender.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("wraps transaction commit failures in DatabaseError and stays usable", async () => {
    const database = new SqliteDatabase();
    try {
      await database.exec("CREATE TABLE parents (id INTEGER PRIMARY KEY)");
      await database.exec(
        "CREATE TABLE children (parent_id INTEGER REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED)",
      );
      await assert.rejects(
        () =>
          database.transaction(async (tx) => {
            await tx.run("INSERT INTO children (parent_id) VALUES (?)", [99]);
          }),
        (error: unknown) =>
          error instanceof DatabaseError &&
          error.details?.operation === "commit" &&
          error.cause instanceof Error,
      );
      assert.deepEqual(await database.query("SELECT parent_id FROM children"), []);
      await database.transaction(async (tx) => {
        await tx.run("INSERT INTO parents (id) VALUES (?)", [1]);
      });
      assert.deepEqual(await database.query("SELECT id FROM parents"), [{ id: 1 }]);
    } finally {
      await database.close();
    }
  });

  it("wraps SQL failures in DatabaseError", async () => {
    const database = new SqliteDatabase();
    try {
      await assert.rejects(() => database.query("SELECT * FROM missing_table"), DatabaseError);
    } finally {
      await database.close();
    }
  });

  it("persists a file-backed database", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nexus-db-"));
    const file = join(dir, "nested", "test.db");
    try {
      const first = new SqliteDatabase({ location: file });
      await first.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)");
      await first.run("INSERT INTO notes (body) VALUES (?)", ["persisted"]);
      await first.close();

      const second = new SqliteDatabase({ location: file });
      const rows = await second.query<{ body: string }>("SELECT body FROM notes");
      await second.close();
      assert.deepEqual(rows, [{ body: "persisted" }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Migrator", () => {
  it("applies migrations once in id order and reports status", async () => {
    const database = new SqliteDatabase();
    try {
      const addressMigration = defineMigration({
        id: "0002_add_address",
        name: "add address column",
        async up(db) {
          await db.exec("ALTER TABLE nexus_settings ADD COLUMN address TEXT");
        },
        async down(db) {
          await db.exec("ALTER TABLE nexus_settings DROP COLUMN address");
        },
      });
      const migrator = new Migrator(database, [addressMigration, baselineMigration]);

      const before = await migrator.status();
      assert.deepEqual(before.pending, ["0001_baseline", "0002_add_address"]);

      const first = await migrator.up();
      assert.deepEqual(first.applied.map((record) => record.id), ["0001_baseline", "0002_add_address"]);
      assert.deepEqual(first.skipped, []);

      const second = await migrator.up();
      assert.deepEqual(second.applied, []);
      assert.deepEqual(second.skipped, ["0001_baseline", "0002_add_address"]);

      const rows = await database.query<{ name: string }>(
        `SELECT name FROM pragma_table_info('nexus_settings') ORDER BY name`,
      );
      assert.ok(rows.some((row) => row.name === "address"));

      const recorded = await database.query<{ id: string }>(`SELECT id FROM ${MIGRATIONS_TABLE} ORDER BY id`);
      assert.deepEqual(recorded, [{ id: "0001_baseline" }, { id: "0002_add_address" }]);
    } finally {
      await database.close();
    }
  });

  it("reverts migrations with down() in reverse order", async () => {
    const database = new SqliteDatabase();
    try {
      const migrator = new Migrator(database, infrastructureMigrations);
      await migrator.up();
      const reverted = await migrator.down(3);
      assert.deepEqual(reverted.map((record) => record.id), [
        "0003_session_revisions",
        "0002_sessions",
        "0001_baseline",
      ]);
      const tables = await database.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'nexus_settings'");
      assert.deepEqual(tables, []);
      const sessionTables = await database.query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'nexus_session%'",
      );
      assert.deepEqual(sessionTables, []);
      assert.deepEqual((await migrator.status()).pending, ["0001_baseline", "0002_sessions", "0003_session_revisions"]);
    } finally {
      await database.close();
    }
  });

  it("validates all rollback targets before reverting any migration", async () => {
    const database = new SqliteDatabase();
    try {
      const noDown = defineMigration({
        id: "0001_no_down",
        name: "creates t1 without down",
        async up(db) {
          await db.exec("CREATE TABLE t1 (id INTEGER PRIMARY KEY)");
        },
      });
      const reversible = defineMigration({
        id: "0002_reversible",
        name: "creates t2",
        async up(db) {
          await db.exec("CREATE TABLE t2 (id INTEGER PRIMARY KEY)");
        },
        async down(db) {
          await db.exec("DROP TABLE t2");
        },
      });
      const migrator = new Migrator(database, [noDown, reversible]);
      await migrator.up();
      await assert.rejects(() => migrator.down(2), MigrationError);
      const tables = await database.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('t1', 't2') ORDER BY name",
      );
      assert.deepEqual(tables, [{ name: "t1" }, { name: "t2" }]);
      assert.deepEqual(
        (await migrator.applied()).map((record) => record.id),
        ["0001_no_down", "0002_reversible"],
      );
    } finally {
      await database.close();
    }
  });

  it("rolls back a failing migration and does not record it", async () => {
    const database = new SqliteDatabase();
    try {
      const broken = defineMigration({
        id: "0002_broken",
        name: "fails half way",
        async up(db) {
          await db.exec("CREATE TABLE half_done (id INTEGER PRIMARY KEY)");
          throw new Error("boom");
        },
      });
      const migrator = new Migrator(database, [baselineMigration, broken]);
      await assert.rejects(() => migrator.up(), MigrationError);
      const recorded = await migrator.applied();
      assert.deepEqual(recorded.map((record) => record.id), ["0001_baseline"]);
      const tables = await database.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'half_done'");
      assert.deepEqual(tables, []);
    } finally {
      await database.close();
    }
  });

  it("rolls back a failing down() and keeps the migration record", async () => {
    const database = new SqliteDatabase();
    try {
      const failingDown = defineMigration({
        id: "0002_bad_down",
        name: "drops then throws",
        async up(db) {
          await db.exec("CREATE TABLE t2 (id INTEGER PRIMARY KEY)");
        },
        async down(db) {
          await db.exec("DROP TABLE t2");
          throw new Error("cannot finish rollback");
        },
      });
      const migrator = new Migrator(database, [baselineMigration, failingDown]);
      await migrator.up();
      await assert.rejects(() => migrator.down(1), MigrationError);
      const tables = await database.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 't2'",
      );
      assert.deepEqual(tables, [{ name: "t2" }]);
      assert.deepEqual(
        (await migrator.applied()).map((record) => record.id),
        ["0001_baseline", "0002_bad_down"],
      );
    } finally {
      await database.close();
    }
  });

  it("detects edited migrations via checksum", async () => {
    const database = new SqliteDatabase();
    try {
      await new Migrator(database, [baselineMigration]).up();
      const tampered = defineMigration({
        id: "0001_baseline",
        name: "create nexus_settings table",
        async up(db) {
          await db.exec("CREATE TABLE IF NOT EXISTS nexus_settings (key TEXT PRIMARY KEY)");
        },
      });
      await assert.rejects(() => new Migrator(database, [tampered]).up(), /Checksum mismatch/);
    } finally {
      await database.close();
    }
  });

  it("validates migration definitions", () => {
    assert.throws(() => defineMigration({ id: "bad-id", name: "x", up: () => undefined }), MigrationError);
    assert.throws(() => new Migrator(new SqliteDatabase(), [baselineMigration, baselineMigration]), /Duplicate/);
  });
});
