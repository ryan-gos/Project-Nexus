import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { AgentError, type AgentAdapter, type AgentRequest } from "@nexus/contracts";
import { createAgentRun } from "@nexus/core";
import { runCli, type CliIo } from "@nexus/cli";

const CLI_MAIN = fileURLToPath(new URL("../packages/cli/dist/main.js", import.meta.url));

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
  const dir = await mkdtemp(join(tmpdir(), "nexus-w03-product-"));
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
  session: { id: string; title?: string; status?: string };
  messages: { role: string; content: string; runId?: string; sequence?: number }[];
  checkpoints: { id: string; sequence: number }[];
}

async function runJson(args: string[]): Promise<{ exit: number; payload: RunJson; err: string[] }> {
  const captured = captureIo();
  const exit = await runCli(args, captured.io);
  assert.equal(exit, 0, "expected exit 0 for " + JSON.stringify(args) + ", stderr: " + captured.err.join(" | "));
  assert.deepEqual(captured.err, [], "successful --json runs must keep stderr empty");
  assert.equal(captured.out.length, 1, "successful --json runs must emit exactly one stdout line");
  const payload = JSON.parse(captured.out[0] ?? "") as RunJson;
  assert.equal(typeof payload, "object");
  assert.ok(payload !== null && !Array.isArray(payload), "stdout must decode to one JSON object");
  return { exit, payload, err: captured.err };
}

describe("Wave 03 product command: nexus run", () => {
  it("runs an echo task without a session (plain output, empty stderr)", async () => {
    const captured = captureIo();
    assert.equal(await runCli(["run", "hello wave three", "--no-session"], captured.io), 0);
    assert.deepEqual(captured.err, []);
    assert.equal(captured.out.length, 2);
    assert.match(captured.out[0] ?? "", /^run: run_/);
    assert.equal(captured.out[1], "hello wave three");
  });

  it("records a session by default when --db is provided and persists user+assistant messages", async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, "run.db");
      const captured = captureIo();
      assert.equal(await runCli(["run", "remember wave three", "--db", dbPath], captured.io), 0);
      assert.deepEqual(captured.err, ["migrations: applied 2, skipped 0"]);
      assertNoStackTrace(captured.err);
      assert.equal(captured.out.length, 3);
      assert.match(captured.out[0] ?? "", /^run: run_/);
      assert.equal(captured.out[1], "remember wave three");
      const sessionId = (captured.out[2] ?? "").replace(/^session: /, "");
      assert.ok(sessionId.length > 0);

      const shown = captureIo();
      assert.equal(
        await runCli(["session", "show", sessionId, "--db", dbPath, "--json"], shown.io),
        0,
      );
      assert.deepEqual(shown.err, []);
      assert.equal(shown.out.length, 1);
      const detail = JSON.parse(shown.out.join("\n")) as ShowJson;
      assert.equal(detail.session.id, sessionId);
      assert.equal(detail.session.title, "remember wave three");
      assert.deepEqual(
        detail.messages.map((message) => message.role),
        ["user", "assistant"],
      );
      assert.deepEqual(
        detail.messages.map((message) => message.content),
        ["remember wave three", "remember wave three"],
      );
      assert.ok(detail.messages.every((message) => typeof message.runId === "string"));
      assert.deepEqual(
        detail.messages.map((message) => message.sequence),
        [1, 2],
      );
      assert.equal(detail.checkpoints.length, 2);
    });
  });

  it("emits one pure compact JSON object with expected fields (with and without session)", async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, "json.db");
      const withSession = await runJson(["run", "json task", "--db", dbPath, "--json"]);
      assert.match(withSession.payload.runId, /^run_/);
      assert.equal(withSession.payload.agentId, "echo.agent");
      assert.equal(withSession.payload.status, "succeeded");
      assert.equal(withSession.payload.output, "json task");
      assert.equal(withSession.payload.finishReason, "stop");
      assert.equal(typeof withSession.payload.sessionId, "string");
      assert.ok((withSession.payload.sessionId ?? "").length > 0);
      assert.equal(withSession.payload.checkpointIds.length, 2);

      const plain = await runJson(["run", "pure json", "--no-session", "--json"]);
      assert.equal(plain.payload.agentId, "echo.agent");
      assert.equal(plain.payload.status, "succeeded");
      assert.equal(plain.payload.output, "pure json");
      assert.equal(plain.payload.finishReason, "stop");
      assert.equal(plain.payload.sessionId, undefined, "sessionId must be omitted without a session");
      assert.deepEqual(plain.payload.checkpointIds, []);
    });
  });

  it("keeps real child-process stdout/stderr pure in --json mode", async () => {
    await withTempDir(async (dir) => {
      const result = spawnSync(
        process.execPath,
        ["--disable-warning=ExperimentalWarning", CLI_MAIN, "run", "child json", "--no-session", "--json"],
        { cwd: dir, encoding: "utf8" },
      );
      assert.equal(result.status, 0, "stderr: " + result.stderr);
      assert.equal(result.stderr, "", "stderr must be empty in --json mode");
      const lines = result.stdout.trim().split(/\r?\n/);
      assert.equal(lines.length, 1, "stdout must be exactly one line");
      const payload = JSON.parse(lines[0] ?? "") as RunJson;
      assert.equal(payload.output, "child json");
      assert.equal(payload.status, "succeeded");
      assert.equal(payload.sessionId, undefined);
      const leftovers = await readdir(dir);
      assert.deepEqual(leftovers, [], "a no-session run must not create files in the cwd");
    });
  });

  it("routes --model through ProviderRuntime and rejects invalid routes with NEXUS_PROVIDER", async () => {
    const valid = await runJson([
      "run",
      "modeled",
      "--no-session",
      "--json",
      "--model",
      "echo.echo-provider/echo-large",
    ]);
    assert.equal(valid.payload.output, "modeled");

    const variant = await runJson([
      "run",
      "varianted",
      "--no-session",
      "--json",
      "--model",
      "echo.echo-provider/echo-small@fast",
    ]);
    assert.equal(variant.payload.output, "varianted");

    for (const route of ["echo.echo-provider/missing-model", "not-a-route", "echo.echo-provider/"]) {
      const captured = captureIo();
      assert.equal(
        await runCli(["run", "task", "--no-session", "--model", route], captured.io),
        1,
        "route " + route + " must be rejected",
      );
      assert.match(captured.err.join("\n"), /^error: NEXUS_PROVIDER /);
      assert.equal(captured.out.length, 0);
      assertNoStackTrace(captured.err);
    }
  });

  it("exits 1 for an unknown agent (NEXUS_NOT_FOUND), empty agent, empty/whitespace task", async () => {
    const missingAgent = captureIo();
    assert.equal(
      await runCli(["run", "hello", "--no-session", "--agent", "missing.agent"], missingAgent.io),
      1,
    );
    assert.match(missingAgent.err.join("\n"), /^error: NEXUS_NOT_FOUND /);
    assert.equal(missingAgent.out.length, 0);
    assertNoStackTrace(missingAgent.err);

    const emptyAgent = captureIo();
    assert.equal(
      await runCli(["run", "hello", "--no-session", "--agent", ""], emptyAgent.io),
      1,
    );
    assert.match(emptyAgent.err.join("\n"), /^error: NEXUS_VALIDATION /);
    assert.equal(emptyAgent.out.length, 0);

    for (const args of [
      ["run", "--no-session"],
      ["run", "   ", "--no-session"],
      ["run", "", "--no-session"],
    ]) {
      const captured = captureIo();
      assert.equal(await runCli(args, captured.io), 1, JSON.stringify(args));
      assert.match(captured.err.join("\n"), /^error: NEXUS_VALIDATION /);
      assert.equal(captured.out.length, 0);
    }
  });

  it("validates --timeout values and accepts a positive budget", async () => {
    const ok = await runJson(["run", "timed", "--no-session", "--timeout", "5000", "--json"]);
    assert.equal(ok.payload.output, "timed");

    // The echo agent completes synchronously (microtasks) before any timer can fire, so a zero
    // budget is accepted and still succeeds; see acceptance report D-W03-1 for the requirement gap.
    const zero = await runJson(["run", "timed zero", "--no-session", "--timeout", "0", "--json"]);
    assert.equal(zero.payload.output, "timed zero");

    for (const bad of ["soon", "-1", "1.5", "1e3", ""]) {
      const captured = captureIo();
      assert.equal(
        await runCli(["run", "hello", "--no-session", "--timeout", bad], captured.io),
        1,
        "timeout " + JSON.stringify(bad) + " must be rejected",
      );
      assert.match(captured.err.join("\n"), /^error: NEXUS_VALIDATION /);
      assert.equal(captured.out.length, 0);
    }
  });

  it("enforces a timeout budget at the runtime layer used by nexus run (slow adapter -> timeout)", async () => {
    const slowAdapter: AgentAdapter = {
      descriptor: {
        id: "slow.agent",
        name: "Slow Agent",
        version: "1.0.0",
        capabilities: [],
      },
      run(_request: AgentRequest): Promise<never> {
        return new Promise<never>(() => {
          // Never settles: only the runtime timeout can end this run.
        });
      },
    };
    const run = createAgentRun(
      slowAdapter,
      { input: "wait forever" },
      { timeoutMs: 5 },
    );
    await assert.rejects(
      run.result(),
      (error: unknown) => {
        assert.ok(error instanceof AgentError);
        assert.equal(error.details?.category, "timeout");
        return true;
      },
    );
  });

  it("rejects conflicting session flags, missing sessions and deleted sessions", async () => {
    const conflict = captureIo();
    assert.equal(
      await runCli(["run", "hello", "--no-session", "--session", "abc"], conflict.io),
      1,
    );
    assert.match(conflict.err.join("\n"), /^error: NEXUS_VALIDATION /);
    assert.equal(conflict.out.length, 0);

    await withTempDir(async (dir) => {
      const dbPath = join(dir, "missing.db");
      const missing = captureIo();
      assert.equal(
        await runCli(["run", "hello", "--session", "does-not-exist", "--db", dbPath], missing.io),
        1,
      );
      assert.ok(
        missing.err.some((line) => line.startsWith("error: NEXUS_SESSION ")),
        missing.err.join("\n"),
      );
      assert.equal(missing.out.length, 0);
      assertNoStackTrace(missing.err);

      const created = captureIo();
      assert.equal(
        await runCli(["session", "create", "--title", "Existing", "--db", dbPath, "--json"], created.io),
        0,
      );
      const descriptor = JSON.parse(created.out.join("\n")) as { id: string };

      const existing = await runJson([
        "run",
        "follow up",
        "--session",
        descriptor.id,
        "--db",
        dbPath,
        "--json",
      ]);
      assert.equal(existing.payload.sessionId, descriptor.id);
      assert.equal(existing.payload.output, "follow up");

      const del = captureIo();
      assert.equal(await runCli(["session", "delete", descriptor.id, "--db", dbPath], del.io), 0);
      const deletedRun = captureIo();
      assert.equal(
        await runCli(["run", "after delete", "--session", descriptor.id, "--db", dbPath], deletedRun.io),
        1,
      );
      assert.ok(
        deletedRun.err.some((line) => line.startsWith("error: NEXUS_SESSION ")),
        deletedRun.err.join("\n"),
      );
      assert.equal(deletedRun.out.length, 0);
    });
  });

  it("rejects unknown options and unknown session subcommands with the documented exit codes", async () => {
    const unknownRun = captureIo();
    assert.equal(
      await runCli(["run", "hello", "--no-session", "--bogus", "x"], unknownRun.io),
      1,
    );
    assert.match(unknownRun.err.join("\n"), /^error: NEXUS_VALIDATION Unknown option: --bogus/);
    assert.equal(unknownRun.out.length, 0);

    const captured = captureIo();
    assert.equal(await runCli(["session", "nope"], captured.io), 2);
    assert.match(captured.err.join("\n"), /^Unknown session command: nope/);
  });

  it("creates a session (plain id and JSON descriptor) and deletes it; missing delete exits 1", async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, "sessions.db");
      const plain = captureIo();
      assert.equal(await runCli(["session", "create", "--title", "Plain", "--db", dbPath], plain.io), 0);
      assert.equal(plain.out.length, 1);
      assert.ok((plain.out[0] ?? "").length > 0);
      assert.deepEqual(plain.err, ["migrations: applied 2, skipped 0"]);

      const json = captureIo();
      assert.equal(
        await runCli(["session", "create", "--title", "Json", "--db", dbPath, "--json"], json.io),
        0,
      );
      assert.deepEqual(json.err, []);
      assert.equal(json.out.length, 1);
      const descriptor = JSON.parse(json.out[0] ?? "") as { id: string; title?: string };
      assert.equal(descriptor.title, "Json");
      assert.ok(descriptor.id.length > 0);

      const deleted = captureIo();
      assert.equal(
        await runCli(["session", "delete", descriptor.id, "--db", dbPath], deleted.io),
        0,
      );
      assert.equal(deleted.out.join("\n"), "deleted: " + descriptor.id);

      for (const id of [descriptor.id, "never-existed"]) {
        const missing = captureIo();
        assert.equal(
          await runCli(["session", "delete", id, "--db", dbPath], missing.io),
          1,
        );
        assert.ok(
          missing.err.some((line) => line.startsWith("error: NEXUS_SESSION ")),
          missing.err.join("\n"),
        );
        assert.equal(missing.out.length, 0);
        assertNoStackTrace(missing.err);
      }

      const missingId = captureIo();
      assert.equal(await runCli(["session", "delete", "--db", dbPath], missingId.io), 1);
      assert.match(missingId.err.join("\n"), /^error: NEXUS_VALIDATION /);

      const unknownCreate = captureIo();
      assert.equal(
        await runCli(["session", "create", "--bogus", "x", "--db", join(dir, "none.db")], unknownCreate.io),
        1,
      );
      assert.match(unknownCreate.err.join("\n"), /^error: NEXUS_VALIDATION Unknown option: --bogus/);
      await assert.rejects(() => stat(join(dir, "none.db")), { code: "ENOENT" });
    });
  });

  it("truncates the default session title to 60 characters", async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, "title.db");
      const task = "y".repeat(85);
      const run = await runJson(["run", task, "--db", dbPath, "--json"]);
      const shown = captureIo();
      assert.equal(
        await runCli(["session", "show", run.payload.sessionId ?? "", "--db", dbPath, "--json"], shown.io),
        0,
      );
      const detail = JSON.parse(shown.out.join("\n")) as ShowJson;
      assert.equal(detail.session.title, "y".repeat(60));
    });
  });

  it("creates no database file when --no-session and no --db (or neither flag)", async () => {
    await withTempDir(async (dir) => {
      const previous = process.cwd();
      process.chdir(dir);
      try {
        const noSession = captureIo();
        assert.equal(await runCli(["run", "no db please", "--no-session"], noSession.io), 0);
        const plain = captureIo();
        assert.equal(await runCli(["run", "still no db"], plain.io), 0);
        await assert.rejects(() => stat(join(dir, "nexus.db")), { code: "ENOENT" });
        assert.deepEqual(await readdir(dir), []);
      } finally {
        process.chdir(previous);
      }
    });
  });
});
