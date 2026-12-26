import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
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
  const dir = await mkdtemp(join(tmpdir(), "nexus-product-cli-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function assertNoStackTrace(err: string[]): void {
  const text = err.join("\n");
  assert.doesNotMatch(text, /\n\s+at\s/);
  assert.doesNotMatch(text, /\bat \S+:\d+:\d+/);
}

interface RunJson {
  runId: string;
  agentId: string;
  sessionId?: string;
  status: string;
  output: string;
  finishReason: string;
  checkpointIds: string[];
}

interface ShowJson {
  session: { id: string; title?: string };
  messages: { role: string; content: string; runId?: string }[];
  checkpoints: { id: string }[];
}

describe("nexus run product command", () => {
  it("runs the echo agent end to end without a session", async () => {
    const captured = captureIo();
    const exit = await runCli(["run", "hello nexus", "--no-session"], captured.io);
    assert.equal(exit, 0);
    assert.equal(captured.err.length, 0);
    assert.equal(captured.out.length, 2);
    assert.match(captured.out[0] ?? "", /^run: /);
    assert.equal(captured.out[1], "hello nexus");
  });

  it("records a new session by default when --db is provided", async () => {
    await withTempDir(async (dir) => {
      const databasePath = join(dir, "run.db");
      const captured = captureIo();
      const exit = await runCli(["run", "remember this", "--db", databasePath], captured.io);
      assert.equal(exit, 0);
      assert.equal(captured.out.length, 3);
      assert.match(captured.out[0] ?? "", /^run: /);
      assert.equal(captured.out[1], "remember this");
      assert.match(captured.out[2] ?? "", /^session: /);
      assert.match(captured.err.join("\n"), /migrations: applied 3, skipped 0/);
      assertNoStackTrace(captured.err);

      const sessionId = (captured.out[2] ?? "").replace(/^session: /, "");
      assert.ok(sessionId.length > 0);

      const shown = captureIo();
      const showExit = await runCli(
        ["session", "show", sessionId, "--db", databasePath, "--json"],
        shown.io,
      );
      assert.equal(showExit, 0);
      assert.deepEqual(shown.err, []);
      const detail = JSON.parse(shown.out.join("\n")) as ShowJson;
      assert.equal(detail.session.id, sessionId);
      assert.equal(detail.session.title, "remember this");
      assert.deepEqual(
        detail.messages.map((message) => message.role),
        ["user", "assistant"],
      );
      assert.deepEqual(
        detail.messages.map((message) => message.content),
        ["remember this", "remember this"],
      );
      assert.ok(detail.messages.every((message) => typeof message.runId === "string"));
      assert.equal(detail.checkpoints.length, 2);
    });
  });

  it("emits one pure JSON object with checkpointIds when recorded", async () => {
    await withTempDir(async (dir) => {
      const databasePath = join(dir, "json.db");
      const captured = captureIo();
      const exit = await runCli(
        ["run", "json task", "--db", databasePath, "--json"],
        captured.io,
      );
      assert.equal(exit, 0);
      assert.deepEqual(captured.err, []);
      assert.equal(captured.out.length, 1);
      const payload = JSON.parse(captured.out[0] ?? "") as RunJson;
      assert.match(payload.runId, /^run/);
      assert.equal(payload.agentId, "echo.agent");
      assert.equal(payload.status, "succeeded");
      assert.equal(payload.output, "json task");
      assert.equal(payload.finishReason, "stop");
      assert.equal(typeof payload.sessionId, "string");
      assert.ok((payload.sessionId ?? "").length > 0);
      assert.equal(payload.checkpointIds.length, 2);

      const unrecorded = captureIo();
      assert.equal(
        await runCli(["run", "pure json", "--no-session", "--json"], unrecorded.io),
        0,
      );
      assert.deepEqual(unrecorded.err, []);
      assert.equal(unrecorded.out.length, 1);
      const plainPayload = JSON.parse(unrecorded.out[0] ?? "") as RunJson;
      assert.equal(plainPayload.sessionId, undefined);
      assert.equal(plainPayload.output, "pure json");
      assert.deepEqual(plainPayload.checkpointIds, []);
    });
  });

  it("forwards --model to the provider route and rejects invalid routes", async () => {
    const ok = captureIo();
    assert.equal(
      await runCli(
        ["run", "modeled", "--no-session", "--json", "--model", "echo.echo-provider/echo-small"],
        ok.io,
      ),
      0,
    );
    const payload = JSON.parse(ok.out[0] ?? "") as RunJson;
    assert.equal(payload.output, "modeled");

    for (const bad of ["echo.echo-provider/missing-model", "not-a-route"]) {
      const invalid = captureIo();
      assert.equal(
        await runCli(["run", "task", "--no-session", "--model", bad], invalid.io),
        1,
      );
      assert.match(invalid.err.join("\n"), /^error: NEXUS_PROVIDER /);
      assert.equal(invalid.out.length, 0);
      assertNoStackTrace(invalid.err);
    }
  });

  it("exits 1 for a missing agent, empty task and invalid timeout", async () => {
    const missingAgent = captureIo();
    assert.equal(
      await runCli(["run", "hello", "--no-session", "--agent", "missing"], missingAgent.io),
      1,
    );
    assert.match(missingAgent.err.join("\n"), /^error: /);
    assert.match(missingAgent.err.join("\n"), /missing/);
    assert.equal(missingAgent.out.length, 0);
    assertNoStackTrace(missingAgent.err);

    const emptyTask = captureIo();
    assert.equal(await runCli(["run", "--no-session"], emptyTask.io), 1);
    assert.match(emptyTask.err.join("\n"), /^error: NEXUS_VALIDATION /);
    assert.equal(emptyTask.out.length, 0);

    const badTimeout = captureIo();
    assert.equal(
      await runCli(["run", "hello", "--no-session", "--timeout", "soon"], badTimeout.io),
      1,
    );
    assert.match(badTimeout.err.join("\n"), /^error: NEXUS_VALIDATION /);

    for (const value of ["0", "-5"]) {
      const zeroTimeout = captureIo();
      assert.equal(
        await runCli(["run", "hello", "--no-session", "--timeout", value], zeroTimeout.io),
        1,
        "--timeout " + value + " must be rejected",
      );
      assert.match(
        zeroTimeout.err.join("\n"),
        /^error: NEXUS_VALIDATION --timeout must be a positive integer/,
      );
      assert.equal(zeroTimeout.out.length, 0);
    }

    const unknownFlag = captureIo();
    assert.equal(
      await runCli(["run", "hello", "--no-session", "--bogus", "x"], unknownFlag.io),
      1,
    );
    assert.match(unknownFlag.err.join("\n"), /^error: NEXUS_VALIDATION Unknown option: --bogus/);
    assert.equal(unknownFlag.out.length, 0);
  });

  it("errors when --session refers to a missing session", async () => {
    await withTempDir(async (dir) => {
      const databasePath = join(dir, "missing-session.db");
      const captured = captureIo();
      assert.equal(
        await runCli(
          ["run", "hello", "--session", "does-not-exist", "--db", databasePath],
          captured.io,
        ),
        1,
      );
      assert.ok(
        captured.err.some((line) => line.startsWith("error: NEXUS_SESSION ")),
        captured.err.join("\n"),
      );
      assert.equal(captured.out.length, 0);
      assertNoStackTrace(captured.err);
    });
  });

  it("uses an existing session when --session is provided", async () => {
    await withTempDir(async (dir) => {
      const databasePath = join(dir, "existing.db");
      const created = captureIo();
      assert.equal(
        await runCli(
          ["session", "create", "--title", "Existing", "--db", databasePath, "--json"],
          created.io,
        ),
        0,
      );
      const descriptor = JSON.parse(created.out.join("\n")) as { id: string };

      const run = captureIo();
      assert.equal(
        await runCli(
          ["run", "follow up", "--session", descriptor.id, "--db", databasePath, "--json"],
          run.io,
        ),
        0,
      );
      const payload = JSON.parse(run.out[0] ?? "") as RunJson;
      assert.equal(payload.sessionId, descriptor.id);
      assert.equal(payload.output, "follow up");

      const shown = captureIo();
      assert.equal(
        await runCli(["session", "show", descriptor.id, "--db", databasePath, "--json"], shown.io),
        0,
      );
      const detail = JSON.parse(shown.out.join("\n")) as ShowJson;
      assert.equal(detail.messages.length, 2);
    });
  });

  it("does not create a database file for --no-session without --db", async () => {
    await withTempDir(async (dir) => {
      const previous = process.cwd();
      process.chdir(dir);
      try {
        const captured = captureIo();
        assert.equal(await runCli(["run", "no db please", "--no-session"], captured.io), 0);
        await assert.rejects(() => stat(join(dir, "nexus.db")), { code: "ENOENT" });
      } finally {
        process.chdir(previous);
      }
    });
  });

  it("truncates the default session title to 60 characters", async () => {
    await withTempDir(async (dir) => {
      const databasePath = join(dir, "long.db");
      const task = "x".repeat(80);
      const run = captureIo();
      assert.equal(await runCli(["run", task, "--db", databasePath, "--json"], run.io), 0);
      const payload = JSON.parse(run.out[0] ?? "") as RunJson;
      const shown = captureIo();
      assert.equal(
        await runCli(["session", "show", payload.sessionId ?? "", "--db", databasePath, "--json"], shown.io),
        0,
      );
      const detail = JSON.parse(shown.out.join("\n")) as ShowJson;
      assert.equal(detail.session.title, "x".repeat(60));
    });
  });
});

describe("nexus session create/delete product commands", () => {
  it("creates a session (plain id or JSON descriptor) and deletes it", async () => {
    await withTempDir(async (dir) => {
      const databasePath = join(dir, "sessions.db");

      const plain = captureIo();
      assert.equal(await runCli(["session", "create", "--title", "Plain", "--db", databasePath], plain.io), 0);
      assert.equal(plain.out.length, 1);
      const plainId = plain.out[0] ?? "";
      assert.ok(plainId.length > 0);
      assert.match(plain.err.join("\n"), /migrations: applied 3, skipped 0/);

      const json = captureIo();
      assert.equal(
        await runCli(["session", "create", "--title", "Json", "--db", databasePath, "--json"], json.io),
        0,
      );
      assert.deepEqual(json.err, []);
      const descriptor = JSON.parse(json.out.join("\n")) as { id: string; title?: string };
      assert.equal(descriptor.title, "Json");
      assert.ok(descriptor.id.length > 0);

      const deleted = captureIo();
      assert.equal(
        await runCli(["session", "delete", descriptor.id, "--db", databasePath], deleted.io),
        0,
      );
      assert.equal(deleted.out.join("\n"), `deleted: ${descriptor.id}`);

      const missing = captureIo();
      assert.equal(
        await runCli(["session", "delete", descriptor.id, "--db", databasePath], missing.io),
        1,
      );
      assert.ok(
        missing.err.some((line) => line.startsWith("error: NEXUS_SESSION ")),
        missing.err.join("\n"),
      );
      assert.equal(missing.out.length, 0);
      assertNoStackTrace(missing.err);

      const unknown = captureIo();
      assert.equal(await runCli(["session", "delete", "never-existed", "--db", databasePath], unknown.io), 1);
      assert.ok(unknown.err.some((line) => line.startsWith("error: NEXUS_SESSION ")));
    });
  });
});
