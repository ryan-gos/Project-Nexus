import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Migrator, SqliteDatabase, SqliteSessionStore, infrastructureMigrations } from "@nexus/infrastructure";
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
  const dir = await mkdtemp(join(tmpdir(), "nexus-session-cli-"));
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

function assertNoStackTrace(err: string[]): void {
  const text = err.join("\n");
  assert.doesNotMatch(text, /\n\s+at\s/);
  assert.doesNotMatch(text, /\bat \S+:\d+:\d+/);
}

const SESSION_ID = "11111111-1111-4111-8111-111111111111";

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

describe("nexus session commands", () => {
  it("lists sessions with pure JSON and applies migrations once on a fresh database", async () => {
    await withTempDir(async (dir) => {
      const databasePath = join(dir, "fresh.db");

      const jsonDb = await withFreshStorePath(databasePath);
      const jsonCapture = captureIo();
      assert.equal(
        await runCli(["session", "list", "--db", jsonDb, "--json"], jsonCapture.io),
        0,
      );
      assert.deepEqual(parseJson<ListEntry[]>(jsonCapture.out), []);
      assert.deepEqual(jsonCapture.err, []);

      const freshPath = join(dir, "fresh-plain.db");
      const plain = captureIo();
      assert.equal(await runCli(["session", "list", "--db", freshPath], plain.io), 0);
      assert.match(plain.err.join("\n"), /migrations: applied 3, skipped 0/);
      assert.equal(plain.out.join("\n"), "(no sessions)");

      // Second invocation reports skipped migrations and still only lists.
      const second = captureIo();
      assert.equal(await runCli(["session", "list", "--db", freshPath, "--json"], second.io), 0);
      assert.deepEqual(parseJson<ListEntry[]>(second.out), []);
      assert.deepEqual(second.err, []);
    });
  });

  it("lists non-deleted sessions with status, title, updatedAt and message count", async () => {
    await withTempDir(async (dir) => {
      const databasePath = join(dir, "list.db");
      await seedStore(databasePath, async (store) => {
        await store.create({ id: "s-alpha", title: "Alpha" });
        await store.create({ id: "s-archived" });
        await store.create({ id: "s-deleted", title: "Gone" });
        await store.appendMessage("s-alpha", { role: "user", content: "one" });
        await store.appendMessage("s-alpha", { role: "assistant", content: "two" });
        await store.archive("s-archived");
        await store.delete("s-deleted");
      });

      const jsonCapture = captureIo();
      assert.equal(
        await runCli(["session", "list", "--db", databasePath, "--json"], jsonCapture.io),
        0,
      );
      assert.deepEqual(jsonCapture.err, []);
      const entries = parseJson<ListEntry[]>(jsonCapture.out);
      assert.deepEqual(
        entries.map((entry) => entry.id),
        ["s-alpha", "s-archived"],
      );
      const alpha = entries[0];
      assert.ok(alpha);
      assert.equal(alpha.status, "active");
      assert.equal(alpha.title, "Alpha");
      assert.equal(alpha.messageCount, 2);
      assert.match(alpha.updatedAt, /^\d{4}-\d{2}-\d{2}T/);
      const archived = entries[1];
      assert.ok(archived);
      assert.equal(archived.status, "archived");
      assert.equal(archived.title, null);
      assert.equal(archived.messageCount, 0);

      const plain = captureIo();
      assert.equal(await runCli(["session", "list", "--db", databasePath], plain.io), 0);
      const text = plain.out.join("\n");
      assert.match(text, /^id\tstatus\tmessages\tupdatedAt\ttitle$/m);
      assert.match(text, /s-alpha\tactive\t2\t\S+\tAlpha/);
      assert.match(text, /s-archived\tarchived\t0\t\S+\t\(untitled\)/);
      assert.doesNotMatch(text, /s-deleted/);
      assert.match(plain.err.join("\n"), /migrations: applied 0, skipped 3/);
    });
  });

  it("shows a session with ordered messages and checkpoint summary", async () => {
    await withTempDir(async (dir) => {
      const databasePath = join(dir, "show.db");
      await seedStore(databasePath, async (store) => {
        await store.create({ id: SESSION_ID, title: "Demo" });
        await store.appendMessage(SESSION_ID, { role: "user", content: "hello", runId: "run-1" });
        await store.appendMessage(SESSION_ID, { role: "assistant", content: "hi there" });
        await store.saveCheckpoint({
          id: "cp-1",
          sessionId: SESSION_ID,
          sequence: 1,
          createdAt: "2026-01-01T00:00:00.000Z",
          state: { turn: 1 },
        });
      });

      const jsonCapture = captureIo();
      assert.equal(
        await runCli(["session", "show", SESSION_ID, "--db", databasePath, "--json"], jsonCapture.io),
        0,
      );
      assert.deepEqual(jsonCapture.err, []);
      const shown = parseJson<ShowResult>(jsonCapture.out);
      assert.equal(shown.session.id, SESSION_ID);
      assert.equal(shown.session.status, "active");
      assert.equal(shown.session.title, "Demo");
      assert.deepEqual(
        shown.messages.map((message) => message.sequence),
        [1, 2],
      );
      assert.deepEqual(
        shown.messages.map((message) => message.role),
        ["user", "assistant"],
      );
      assert.equal(shown.messages[0]?.runId, "run-1");
      assert.deepEqual(
        shown.checkpoints.map((checkpoint) => ({ id: checkpoint.id, sequence: checkpoint.sequence })),
        [{ id: "cp-1", sequence: 1 }],
      );

      const plain = captureIo();
      assert.equal(await runCli(["session", "show", SESSION_ID, "--db", databasePath], plain.io), 0);
      const text = plain.out.join("\n");
      assert.match(text, /session: 11111111-1111-4111-8111-111111111111/);
      assert.match(text, /status: active/);
      assert.match(text, /messages: 2/);
      assert.match(text, /#1 user .* run=run-1: hello/);
      assert.match(text, /#2 assistant .*: hi there/);
      assert.match(text, /checkpoint: cp-1 sequence=1/);
    });
  });

  it("reports missing session id and unknown sessions without stack traces", async () => {
    await withTempDir(async (dir) => {
      const databasePath = join(dir, "missing.db");

      const noId = captureIo();
      assert.equal(await runCli(["session", "show", "--db", databasePath], noId.io), 1);
      assert.match(noId.err.join("\n"), /error: NEXUS_VALIDATION Missing session id/);
      assertNoStackTrace(noId.err);

      const unknown = captureIo();
      assert.equal(
        await runCli(["session", "show", "does-not-exist", "--db", databasePath], unknown.io),
        1,
      );
      assert.match(unknown.err.join("\n"), /error: NEXUS_SESSION Session "does-not-exist" was not found/);
      assertNoStackTrace(unknown.err);

      const unknownSub = captureIo();
      assert.equal(await runCli(["session", "bogus"], unknownSub.io), 2);
      assert.match(unknownSub.err.join("\n"), /Unknown session command: bogus/);
    });
  });

  it("appends messages and prints sequence numbers, validating role and text", async () => {
    await withTempDir(async (dir) => {
      const databasePath = join(dir, "append.db");
      await seedStore(databasePath, async (store) => {
        await store.create({ id: SESSION_ID });
      });

      const first = captureIo();
      assert.equal(
        await runCli(
          [
            "session",
            "append",
            SESSION_ID,
            "--role",
            "user",
            "--text",
            "hello",
            "--run-id",
            "run-9",
            "--db",
            databasePath,
          ],
          first.io,
        ),
        0,
      );
      assert.equal(first.out.join("\n").trim(), "1");

      const second = captureIo();
      assert.equal(
        await runCli(
          ["session", "append", SESSION_ID, "--role", "assistant", "--text", "world", "--db", databasePath],
          second.io,
        ),
        0,
      );
      assert.equal(second.out.join("\n").trim(), "2");

      const shown = captureIo();
      assert.equal(
        await runCli(["session", "show", SESSION_ID, "--db", databasePath, "--json"], shown.io),
        0,
      );
      const parsed = parseJson<ShowResult>(shown.out);
      assert.equal(parsed.messages.length, 2);
      assert.equal(parsed.messages[0]?.runId, "run-9");

      const badRole = captureIo();
      assert.equal(
        await runCli(
          ["session", "append", SESSION_ID, "--role", "robot", "--text", "x", "--db", databasePath],
          badRole.io,
        ),
        1,
      );
      assert.match(badRole.err.join("\n"), /error: NEXUS_VALIDATION Invalid or missing --role/);
      assertNoStackTrace(badRole.err);

      const missingText = captureIo();
      assert.equal(
        await runCli(["session", "append", SESSION_ID, "--role", "user", "--db", databasePath], missingText.io),
        1,
      );
      assert.match(missingText.err.join("\n"), /error: NEXUS_VALIDATION Missing required --text/);

      const missingId = captureIo();
      assert.equal(
        await runCli(["session", "append", "--role", "user", "--text", "x", "--db", databasePath], missingId.io),
        1,
      );
      assert.match(missingId.err.join("\n"), /error: NEXUS_VALIDATION Missing session id/);

      const unknown = captureIo();
      assert.equal(
        await runCli(
          ["session", "append", "nope", "--role", "user", "--text", "x", "--db", databasePath],
          unknown.io,
        ),
        1,
      );
      assert.match(unknown.err.join("\n"), /error: NEXUS_SESSION Session "nope" was not found/);
    });
  });

  it("saves checkpoints, rejects invalid JSON and sequence regressions", async () => {
    await withTempDir(async (dir) => {
      const databasePath = join(dir, "checkpoint.db");
      await seedStore(databasePath, async (store) => {
        await store.create({ id: SESSION_ID });
        await store.appendMessage(SESSION_ID, { role: "user", content: "one" });
        await store.appendMessage(SESSION_ID, { role: "assistant", content: "two" });
      });

      const explicit = captureIo();
      assert.equal(
        await runCli(
          [
            "session",
            "checkpoint",
            SESSION_ID,
            "--state",
            '{"turn":2}',
            "--id",
            "cp-1",
            "--sequence",
            "2",
            "--db",
            databasePath,
          ],
          explicit.io,
        ),
        0,
      );
      assert.equal(explicit.out.join("\n").trim(), "checkpoint: cp-1 sequence: 2");

      const auto = captureIo();
      assert.equal(
        await runCli(
          ["session", "checkpoint", SESSION_ID, "--state", '{"turn":3}', "--db", databasePath],
          auto.io,
        ),
        0,
      );
      assert.match(auto.out.join("\n").trim(), /^checkpoint: \S+ sequence: 2$/);

      const regression = captureIo();
      assert.equal(
        await runCli(
          [
            "session",
            "checkpoint",
            SESSION_ID,
            "--state",
            '{"turn":1}',
            "--id",
            "cp-old",
            "--sequence",
            "1",
            "--db",
            databasePath,
          ],
          regression.io,
        ),
        1,
      );
      assert.match(regression.err.join("\n"), /error: NEXUS_SESSION .*lower than the latest checkpoint sequence 2/);
      assertNoStackTrace(regression.err);

      const badJson = captureIo();
      assert.equal(
        await runCli(
          ["session", "checkpoint", SESSION_ID, "--state", "{not json", "--db", databasePath],
          badJson.io,
        ),
        1,
      );
      assert.match(badJson.err.join("\n"), /error: NEXUS_VALIDATION Invalid JSON for --state/);
      assertNoStackTrace(badJson.err);

      const notObject = captureIo();
      assert.equal(
        await runCli(
          ["session", "checkpoint", SESSION_ID, "--state", "[]", "--db", databasePath],
          notObject.io,
        ),
        1,
      );
      assert.match(notObject.err.join("\n"), /error: NEXUS_VALIDATION --state must be a JSON object/);

      const badSequence = captureIo();
      assert.equal(
        await runCli(
          ["session", "checkpoint", SESSION_ID, "--state", "{}", "--sequence", "-1", "--db", databasePath],
          badSequence.io,
        ),
        1,
      );
      assert.match(badSequence.err.join("\n"), /error: NEXUS_VALIDATION --sequence must be a non-negative integer/);
    });
  });

  it("resumes from a checkpoint, explicit checkpoint, explicit sequence and JSON mode", async () => {
    await withTempDir(async (dir) => {
      const databasePath = join(dir, "resume.db");
      await seedStore(databasePath, async (store) => {
        await store.create({ id: SESSION_ID });
        await store.appendMessage(SESSION_ID, { role: "user", content: "one" });
        await store.appendMessage(SESSION_ID, { role: "assistant", content: "two" });
        await store.appendMessage(SESSION_ID, { role: "user", content: "three" });
        await store.saveCheckpoint({
          id: "cp-a",
          sessionId: SESSION_ID,
          sequence: 1,
          createdAt: "2026-01-01T00:00:00.000Z",
          state: { turn: 1 },
        });
        await store.saveCheckpoint({
          id: "cp-b",
          sessionId: SESSION_ID,
          sequence: 2,
          createdAt: "2026-01-01T00:01:00.000Z",
          state: { turn: 2 },
        });
      });

      const latest = captureIo();
      assert.equal(await runCli(["session", "resume", SESSION_ID, "--db", databasePath], latest.io), 0);
      const latestText = latest.out.join("\n");
      assert.match(latestText, /messages: 1/);
      assert.match(latestText, /nextSequence: 4/);
      assert.match(latestText, /checkpoint: cp-b/);

      const byCheckpoint = captureIo();
      assert.equal(
        await runCli(
          ["session", "resume", SESSION_ID, "--checkpoint", "cp-a", "--db", databasePath],
          byCheckpoint.io,
        ),
        0,
      );
      assert.match(byCheckpoint.out.join("\n"), /messages: 2/);
      assert.match(byCheckpoint.out.join("\n"), /checkpoint: cp-a/);

      const fromZero = captureIo();
      assert.equal(
        await runCli(
          ["session", "resume", SESSION_ID, "--from-sequence", "0", "--db", databasePath],
          fromZero.io,
        ),
        0,
      );
      assert.match(fromZero.out.join("\n"), /messages: 3/);
      assert.match(fromZero.out.join("\n"), /nextSequence: 4/);

      const jsonCapture = captureIo();
      assert.equal(
        await runCli(
          ["session", "resume", SESSION_ID, "--checkpoint", "cp-a", "--db", databasePath, "--json"],
          jsonCapture.io,
        ),
        0,
      );
      assert.deepEqual(jsonCapture.err, []);
      const resumed = parseJson<ResumeResultJson>(jsonCapture.out);
      assert.equal(resumed.session.id, SESSION_ID);
      assert.equal(resumed.checkpoint?.id, "cp-a");
      assert.equal(resumed.nextSequence, 4);
      assert.deepEqual(
        resumed.messages.map((message) => message.sequence),
        [2, 3],
      );

      const badSequence = captureIo();
      assert.equal(
        await runCli(
          ["session", "resume", SESSION_ID, "--from-sequence", "abc", "--db", databasePath],
          badSequence.io,
        ),
        1,
      );
      assert.match(badSequence.err.join("\n"), /error: NEXUS_VALIDATION --from-sequence must be a non-negative integer/);

      const unknownCheckpoint = captureIo();
      assert.equal(
        await runCli(
          ["session", "resume", SESSION_ID, "--checkpoint", "nope", "--db", databasePath],
          unknownCheckpoint.io,
        ),
        1,
      );
      assert.match(unknownCheckpoint.err.join("\n"), /error: NEXUS_SESSION .*not found in session/);
      assertNoStackTrace(unknownCheckpoint.err);
    });
  });

  it("archives and restores sessions and reports invalid transitions", async () => {
    await withTempDir(async (dir) => {
      const databasePath = join(dir, "archive.db");
      await seedStore(databasePath, async (store) => {
        await store.create({ id: SESSION_ID });
      });

      const archived = captureIo();
      assert.equal(await runCli(["session", "archive", SESSION_ID, "--db", databasePath], archived.io), 0);
      assert.equal(archived.out.join("\n").trim(), "status: archived");

      const shown = captureIo();
      assert.equal(
        await runCli(["session", "show", SESSION_ID, "--db", databasePath, "--json"], shown.io),
        0,
      );
      assert.equal(parseJson<ShowResult>(shown.out).session.status, "archived");

      const invalidArchive = captureIo();
      assert.equal(
        await runCli(["session", "archive", SESSION_ID, "--db", databasePath], invalidArchive.io),
        1,
      );
      assert.match(invalidArchive.err.join("\n"), /error: NEXUS_SESSION Invalid session state transition/);
      assertNoStackTrace(invalidArchive.err);

      const restored = captureIo();
      assert.equal(await runCli(["session", "restore", SESSION_ID, "--db", databasePath], restored.io), 0);
      assert.equal(restored.out.join("\n").trim(), "status: active");

      const invalidRestore = captureIo();
      assert.equal(
        await runCli(["session", "restore", SESSION_ID, "--db", databasePath], invalidRestore.io),
        1,
      );
      assert.match(invalidRestore.err.join("\n"), /error: NEXUS_SESSION Invalid session state transition/);

      const missing = captureIo();
      assert.equal(await runCli(["session", "archive", "nope", "--db", databasePath], missing.io), 1);
      assert.match(missing.err.join("\n"), /error: NEXUS_SESSION Session "nope" was not found/);
    });
  });

  it("reads the default database path from NEXUS_DB", async () => {
    await withTempDir(async (dir) => {
      const databasePath = join(dir, "env.db");
      await seedStore(databasePath, async (store) => {
        await store.create({ id: SESSION_ID, title: "FromEnv" });
      });
      const previous = process.env.NEXUS_DB;
      process.env.NEXUS_DB = databasePath;
      try {
        const capture = captureIo();
        assert.equal(await runCli(["session", "list", "--json"], capture.io), 0);
        const entries = parseJson<ListEntry[]>(capture.out);
        assert.equal(entries.length, 1);
        assert.equal(entries[0]?.title, "FromEnv");
      } finally {
        if (previous === undefined) delete process.env.NEXUS_DB;
        else process.env.NEXUS_DB = previous;
      }
    });
  });

  it("doctor reports no database without creating a file", async () => {
    await withTempDir(async (dir) => {
      const missingPath = join(dir, "nested", "absent.db");
      const capture = captureIo();
      assert.equal(await runCli(["doctor", "--db", missingPath], capture.io), 0);
      const report = parseJson<DoctorReport>(capture.out);
      assert.equal(report.ok, true);
      const check = report.checks.find((entry) => entry.name === "session-store");
      assert.ok(check);
      assert.equal(check.ok, true);
      assert.match(check.detail, /no database/);
      await assert.rejects(stat(missingPath));
    });
  });

  it("doctor reports an ok row for a migrated database", async () => {
    await withTempDir(async (dir) => {
      const databasePath = join(dir, "doctor-ok.db");
      await seedStore(databasePath, async (store) => {
        await store.create({ id: SESSION_ID });
      });
      const capture = captureIo();
      assert.equal(await runCli(["doctor", "--db", databasePath], capture.io), 0);
      const report = parseJson<DoctorReport>(capture.out);
      assert.equal(report.ok, true);
      const check = report.checks.find((entry) => entry.name === "session-store");
      assert.ok(check);
      assert.equal(check.ok, true);
      assert.match(check.detail, /3 tables, 3 migrations/);
      // Existing doctor rows stay intact.
      assert.ok(report.checks.some((entry) => entry.name === "node>=24" && entry.ok === true));
    });
  });

  it("doctor reports a failed row for an unmigrated database", async () => {
    await withTempDir(async (dir) => {
      const databasePath = join(dir, "doctor-unmigrated.db");
      const database = new SqliteDatabase({ location: databasePath });
      await database.close();
      const capture = captureIo();
      assert.equal(await runCli(["doctor", "--db", databasePath], capture.io), 1);
      const report = parseJson<DoctorReport>(capture.out);
      assert.equal(report.ok, false);
      const check = report.checks.find((entry) => entry.name === "session-store");
      assert.ok(check);
      assert.equal(check.ok, false);
      assert.match(check.detail, /missing tables: nexus_sessions/);
    });
  });

  it("doctor reports a failed row for a corrupted database", async () => {
    await withTempDir(async (dir) => {
      const databasePath = join(dir, "doctor-corrupt.db");
      await writeFile(databasePath, "this is not a sqlite database", "utf8");
      const capture = captureIo();
      assert.equal(await runCli(["doctor", "--db", databasePath], capture.io), 1);
      const report = parseJson<DoctorReport>(capture.out);
      assert.equal(report.ok, false);
      const check = report.checks.find((entry) => entry.name === "session-store");
      assert.ok(check);
      assert.equal(check.ok, false);
      assert.match(check.detail, /cannot read database/);
    });
  });
});

/** Creates a migrated store path and returns it (convenience for JSON-purity assertions). */
async function withFreshStorePath(databasePath: string): Promise<string> {
  await seedStore(databasePath, async () => undefined);
  return databasePath;
}
