import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  Migrator,
  SqliteDatabase,
  SqliteSessionStore,
  infrastructureMigrations,
} from "@nexus/infrastructure";
import { runCli, type CliIo } from "@nexus/cli";

interface CapturedIo {
  io: CliIo;
  out: string[];
  err: string[];
}

function captureIo(): CapturedIo {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    },
    out,
    err,
  };
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "nexus-cli-sessions-e4-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function seedStore(
  databasePath: string,
  setup: (store: SqliteSessionStore) => Promise<void>,
): Promise<void> {
  const database = new SqliteDatabase({ location: databasePath });
  try {
    const migrator = new Migrator(database, infrastructureMigrations);
    await migrator.up();
    await setup(new SqliteSessionStore(database));
  } finally {
    await database.close();
  }
}

function parseJson<T>(lines: string[]): T {
  return JSON.parse(lines.join("\n")) as T;
}

function migrationLines(err: string[]): string[] {
  return err.filter((line) => line.startsWith("migrations:"));
}

function assertNoStackTrace(err: string[]): void {
  const text = err.join("\n");
  assert.doesNotMatch(text, /\n\s+at\s/);
  assert.doesNotMatch(text, /\bat \S+:\d+:\d+/);
}

interface ListEntry {
  id: string;
  status: string;
  title: string | null;
  updatedAt: string;
  messageCount: number;
}

interface ShowResult {
  session: { id: string; status?: string; title?: string };
  messages: { sequence?: number; role: string; content: string; runId?: string }[];
  checkpoints: { id: string; sequence: number; createdAt: string }[];
}

interface ResumeResultJson {
  session: { id: string; status?: string };
  checkpoint?: { id: string; sequence: number };
  messages: { sequence?: number; role: string; content: string }[];
  nextSequence: number;
}

interface DoctorReport {
  ok: boolean;
  node: string;
  checks: { name: string; ok: boolean; detail: string }[];
}

function doctorSessionCheck(report: DoctorReport): { name: string; ok: boolean; detail: string } {
  const check = report.checks.find((entry) => entry.name === "session-store");
  assert.ok(check !== undefined, "doctor must include a session-store check row");
  return check;
}

const SESSION_ID = "22222222-2222-4222-8222-222222222222";

describe("Wave 02-E CLI sessions: lifecycle commands", () => {
  it("lists an empty fresh database with pure JSON and reports migrations once in plain mode", async () => {
    await withTempDir(async (dir) => {
      const freshJsonDb = join(dir, "fresh-json.db");
      const jsonCapture = captureIo();
      assert.equal(
        await runCli(["session", "list", "--db", freshJsonDb, "--json"], jsonCapture.io),
        0,
      );
      assert.deepEqual(parseJson<ListEntry[]>(jsonCapture.out), []);
      assert.deepEqual(jsonCapture.err, [], "JSON mode must not print migration lines to stderr");

      const freshPlainDb = join(dir, "fresh-plain.db");
      const plain = captureIo();
      assert.equal(await runCli(["session", "list", "--db", freshPlainDb], plain.io), 0);
      assert.equal(plain.out.join("\n"), "(no sessions)");
      assert.deepEqual(migrationLines(plain.err), ["migrations: applied 3, skipped 0"]);

      const againPlain = captureIo();
      assert.equal(await runCli(["session", "list", "--db", freshPlainDb], againPlain.io), 0);
      assert.deepEqual(migrationLines(againPlain.err), ["migrations: applied 0, skipped 3"]);

      const againJson = captureIo();
      assert.equal(
        await runCli(["session", "list", "--db", freshPlainDb, "--json"], againJson.io),
        0,
      );
      assert.deepEqual(parseJson<ListEntry[]>(againJson.out), []);
      assert.deepEqual(againJson.err, []);
    });
  });

  it("drives append, checkpoint, resume, archive, restore and show end to end", async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, "flow.db");
      await seedStore(dbPath, async (store) => {
        await store.create({ id: SESSION_ID, title: "Flow" });
      });

      const appendUser = captureIo();
      assert.equal(
        await runCli(
          ["session", "append", SESSION_ID, "--role", "user", "--text", "hello", "--run-id", "run-1", "--db", dbPath],
          appendUser.io,
        ),
        0,
      );
      assert.equal(appendUser.out.join("\n").trim(), "1");

      const appendAssistant = captureIo();
      assert.equal(
        await runCli(
          ["session", "append", SESSION_ID, "--role", "assistant", "--text", "hi there", "--db", dbPath],
          appendAssistant.io,
        ),
        0,
      );
      assert.equal(appendAssistant.out.join("\n").trim(), "2");

      const checkpoint = captureIo();
      assert.equal(
        await runCli(
          [
            "session",
            "checkpoint",
            SESSION_ID,
            "--state",
            '{"turn":1}',
            "--id",
            "cp-1",
            "--db",
            dbPath,
          ],
          checkpoint.io,
        ),
        0,
      );
      assert.equal(checkpoint.out.join("\n").trim(), "checkpoint: cp-1 sequence: 2");

      const resumeJson = captureIo();
      assert.equal(
        await runCli(["session", "resume", SESSION_ID, "--db", dbPath, "--json"], resumeJson.io),
        0,
      );
      assert.deepEqual(resumeJson.err, []);
      const resumed = parseJson<ResumeResultJson>(resumeJson.out);
      assert.equal(resumed.session.id, SESSION_ID);
      assert.equal(resumed.checkpoint?.id, "cp-1");
      assert.equal(resumed.checkpoint?.sequence, 2);
      assert.deepEqual(resumed.messages, [], "resume after the latest checkpoint returns later messages only");
      assert.equal(resumed.nextSequence, 3);

      const resumeFromStart = captureIo();
      assert.equal(
        await runCli(
          ["session", "resume", SESSION_ID, "--from-sequence", "0", "--db", dbPath, "--json"],
          resumeFromStart.io,
        ),
        0,
      );
      assert.deepEqual(resumeFromStart.err, []);
      const fullWindow = parseJson<ResumeResultJson>(resumeFromStart.out);
      assert.deepEqual(
        fullWindow.messages.map((message) => message.content),
        ["hello", "hi there"],
      );

      const resumePlain = captureIo();
      assert.equal(
        await runCli(["session", "resume", SESSION_ID, "--db", dbPath], resumePlain.io),
        0,
      );
      const resumeText = resumePlain.out.join("\n");
      assert.match(resumeText, new RegExp("session: " + SESSION_ID));
      assert.match(resumeText, /messages: 0/);
      assert.match(resumeText, /nextSequence: 3/);
      assert.match(resumeText, /checkpoint: cp-1/);

      const archive = captureIo();
      assert.equal(await runCli(["session", "archive", SESSION_ID, "--db", dbPath], archive.io), 0);
      assert.equal(archive.out.join("\n").trim(), "status: archived");

      const listed = captureIo();
      assert.equal(
        await runCli(["session", "list", "--db", dbPath, "--json"], listed.io),
        0,
      );
      const entries = parseJson<ListEntry[]>(listed.out);
      assert.equal(entries.length, 1);
      assert.equal(entries[0]?.status, "archived");
      assert.equal(entries[0]?.messageCount, 2);

      const restore = captureIo();
      assert.equal(await runCli(["session", "restore", SESSION_ID, "--db", dbPath], restore.io), 0);
      assert.equal(restore.out.join("\n").trim(), "status: active");

      const show = captureIo();
      assert.equal(
        await runCli(["session", "show", SESSION_ID, "--db", dbPath, "--json"], show.io),
        0,
      );
      assert.deepEqual(show.err, []);
      const shown = parseJson<ShowResult>(show.out);
      assert.equal(shown.session.status, "active");
      assert.equal(shown.session.title, "Flow");
      assert.deepEqual(
        shown.messages.map((message) => ({ sequence: message.sequence, role: message.role })),
        [
          { sequence: 1, role: "user" },
          { sequence: 2, role: "assistant" },
        ],
      );
      assert.equal(shown.messages[0]?.runId, "run-1");
      assert.deepEqual(
        shown.checkpoints.map((entry) => ({ id: entry.id, sequence: entry.sequence })),
        [{ id: "cp-1", sequence: 2 }],
      );

      const showPlain = captureIo();
      assert.equal(await runCli(["session", "show", SESSION_ID, "--db", dbPath], showPlain.io), 0);
      const showText = showPlain.out.join("\n");
      assert.match(showText, /status: active/);
      assert.match(showText, /messages: 2/);
      assert.match(showText, /#1 user .* run=run-1: hello/);
      assert.match(showText, /#2 assistant .*: hi there/);
      assert.match(showText, /checkpoint: cp-1 sequence=2/);
    });
  });

  it("lists active and archived sessions in insertion order with message counts", async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, "list.db");
      await seedStore(dbPath, async (store) => {
        await store.create({ id: "s-alpha", title: "Alpha" });
        await store.create({ id: "s-archived" });
        await store.create({ id: "s-deleted", title: "Gone" });
        await store.appendMessage("s-alpha", { role: "user", content: "one" });
        await store.appendMessage("s-alpha", { role: "assistant", content: "two" });
        await store.archive("s-archived");
        await store.delete("s-deleted");
      });

      const listed = captureIo();
      assert.equal(await runCli(["session", "list", "--db", dbPath, "--json"], listed.io), 0);
      assert.deepEqual(listed.err, []);
      const entries = parseJson<ListEntry[]>(listed.out);
      assert.deepEqual(
        entries.map((entry) => entry.id),
        ["s-alpha", "s-archived"],
      );
      assert.equal(entries[0]?.status, "active");
      assert.equal(entries[0]?.title, "Alpha");
      assert.equal(entries[0]?.messageCount, 2);
      assert.match(entries[0]?.updatedAt ?? "", /^\d{4}-\d{2}-\d{2}T/);
      assert.equal(entries[1]?.status, "archived");
      assert.equal(entries[1]?.title, null);
      assert.equal(entries[1]?.messageCount, 0);

      const plain = captureIo();
      assert.equal(await runCli(["session", "list", "--db", dbPath], plain.io), 0);
      const text = plain.out.join("\n");
      assert.match(text, /^id\tstatus\tmessages\tupdatedAt\ttitle$/m);
      assert.match(text, /s-alpha\tactive\t2\t\S+\tAlpha/);
      assert.match(text, /s-archived\tarchived\t0\t\S+\t\(untitled\)/);
      assert.doesNotMatch(text, /s-deleted/);
    });
  });
});

describe("Wave 02-E CLI sessions: exit codes and error format", () => {
  it("returns 1 with formatted error lines and no stack traces for invalid input and store errors", async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, "errors.db");
      await seedStore(dbPath, async (store) => {
        await store.create({ id: SESSION_ID });
        await store.appendMessage(SESSION_ID, { role: "user", content: "one" });
      });

      const missingId = captureIo();
      assert.equal(await runCli(["session", "show", "--db", dbPath], missingId.io), 1);
      assert.match(missingId.err.join("\n"), /^error: NEXUS_VALIDATION Missing session id/m);
      assertNoStackTrace(missingId.err);

      const unknownSession = captureIo();
      assert.equal(
        await runCli(["session", "show", "does-not-exist", "--db", dbPath], unknownSession.io),
        1,
      );
      assert.match(
        unknownSession.err.join("\n"),
        /^error: NEXUS_SESSION Session "does-not-exist" was not found/m,
      );
      assertNoStackTrace(unknownSession.err);

      const badRole = captureIo();
      assert.equal(
        await runCli(
          ["session", "append", SESSION_ID, "--role", "robot", "--text", "x", "--db", dbPath],
          badRole.io,
        ),
        1,
      );
      assert.match(badRole.err.join("\n"), /^error: NEXUS_VALIDATION /m);
      assertNoStackTrace(badRole.err);

      const missingText = captureIo();
      assert.equal(
        await runCli(["session", "append", SESSION_ID, "--role", "user", "--db", dbPath], missingText.io),
        1,
      );
      assert.match(missingText.err.join("\n"), /^error: NEXUS_VALIDATION Missing required --text/m);

      const missingState = captureIo();
      assert.equal(
        await runCli(["session", "checkpoint", SESSION_ID, "--db", dbPath], missingState.io),
        1,
      );
      assert.match(missingState.err.join("\n"), /^error: NEXUS_VALIDATION Missing required --state/m);

      const badJson = captureIo();
      assert.equal(
        await runCli(
          ["session", "checkpoint", SESSION_ID, "--state", "{not json", "--db", dbPath],
          badJson.io,
        ),
        1,
      );
      assert.match(badJson.err.join("\n"), /^error: NEXUS_VALIDATION Invalid JSON for --state/m);
      assertNoStackTrace(badJson.err);

      const nonObjectState = captureIo();
      assert.equal(
        await runCli(
          ["session", "checkpoint", SESSION_ID, "--state", "[1,2]", "--db", dbPath],
          nonObjectState.io,
        ),
        1,
      );
      assert.match(nonObjectState.err.join("\n"), /^error: NEXUS_VALIDATION --state must be a JSON object/m);

      const badSequence = captureIo();
      assert.equal(
        await runCli(
          ["session", "resume", SESSION_ID, "--from-sequence", "-1", "--db", dbPath],
          badSequence.io,
        ),
        1,
      );
      assert.match(
        badSequence.err.join("\n"),
        /^error: NEXUS_VALIDATION --from-sequence must be a non-negative integer/m,
      );

      const invalidTransition = captureIo();
      assert.equal(
        await runCli(["session", "restore", SESSION_ID, "--db", dbPath], invalidTransition.io),
        1,
      );
      assert.match(invalidTransition.err.join("\n"), /^error: NEXUS_SESSION /m);
      assertNoStackTrace(invalidTransition.err);
    });
  });

  it("returns 2 for unknown session subcommands and unknown top-level commands", async () => {
    const unknownSession = captureIo();
    assert.equal(await runCli(["session", "bogus"], unknownSession.io), 2);
    assert.match(unknownSession.err.join("\n"), /Unknown session command: bogus/);
    assert.match(unknownSession.err.join("\n"), /Usage: nexus session/);
    assert.equal(unknownSession.out.length, 0);

    const unknownTop = captureIo();
    assert.equal(await runCli(["bogus"], unknownTop.io), 2);
    assert.match(unknownTop.err.join("\n"), /Unknown command: bogus/);
    assert.match(unknownTop.err.join("\n"), /Project Nexus CLI/);

    const help = captureIo();
    assert.equal(await runCli(["session", "help"], help.io), 0);
    assert.match(help.out.join("\n"), /Subcommands:/);
    assert.match(help.out.join("\n"), /checkpoint/);
  });

  it("uses NEXUS_DB as the default database and lets --db override it", async () => {
    await withTempDir(async (dir) => {
      const envDb = join(dir, "env-default.db");
      const explicitDb = join(dir, "explicit.db");
      const previous = process.env.NEXUS_DB;
      process.env.NEXUS_DB = envDb;
      try {
        const fromEnv = captureIo();
        assert.equal(await runCli(["session", "list"], fromEnv.io), 0);
        assert.equal(fromEnv.out.join("\n"), "(no sessions)");
        assert.deepEqual(migrationLines(fromEnv.err), ["migrations: applied 3, skipped 0"]);
        await stat(envDb);

        const explicit = captureIo();
        assert.equal(await runCli(["session", "list", "--db", explicitDb], explicit.io), 0);
        await stat(explicitDb);
      } finally {
        if (previous === undefined) delete process.env.NEXUS_DB;
        else process.env.NEXUS_DB = previous;
      }
    });
  });
});

describe("Wave 02-E CLI sessions: doctor session-store check", () => {
  it("treats an absent database as informational ok and creates no file", async () => {
    await withTempDir(async (dir) => {
      const absentPath = join(dir, "absent.db");
      const capture = captureIo();
      assert.equal(await runCli(["doctor", "--db", absentPath], capture.io), 0);
      const report = parseJson<DoctorReport>(capture.out);
      assert.equal(report.ok, true);
      const check = doctorSessionCheck(report);
      assert.equal(check.ok, true);
      assert.match(check.detail, /no database at /);
      await assert.rejects(() => stat(absentPath), { code: "ENOENT" });
    });
  });

  it("reports a migrated database as healthy", async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, "migrated.db");
      await seedStore(dbPath, async (store) => {
        await store.create({ id: SESSION_ID });
      });
      const capture = captureIo();
      assert.equal(await runCli(["doctor", "--db", dbPath], capture.io), 0);
      const report = parseJson<DoctorReport>(capture.out);
      assert.equal(report.ok, true);
      const check = doctorSessionCheck(report);
      assert.equal(check.ok, true);
      assert.match(check.detail, /3 tables/);
      assert.match(check.detail, /3 migrations/);
    });
  });

  it("fails with exit 1 for an unmigrated database file", async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, "unmigrated.db");
      await writeFile(dbPath, "", "utf8");
      const capture = captureIo();
      assert.equal(await runCli(["doctor", "--db", dbPath], capture.io), 1);
      const report = parseJson<DoctorReport>(capture.out);
      assert.equal(report.ok, false);
      const check = doctorSessionCheck(report);
      assert.equal(check.ok, false);
      assert.match(check.detail, /missing tables: /);
    });
  });

  it("fails with exit 1 for a corrupted database file", async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, "corrupt.db");
      await writeFile(dbPath, "this is not a sqlite database at all", "utf8");
      const capture = captureIo();
      assert.equal(await runCli(["doctor", "--db", dbPath], capture.io), 1);
      const report = parseJson<DoctorReport>(capture.out);
      assert.equal(report.ok, false);
      const check = doctorSessionCheck(report);
      assert.equal(check.ok, false);
      assert.match(check.detail, /cannot read database: /);
    });
  });
});
