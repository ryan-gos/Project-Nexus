import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { NEXUS_VERSION } from "@nexus/contracts";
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

describe("nexus cli", () => {
  it("prints version and help", async () => {
    const version = captureIo();
    assert.equal(await runCli(["version"], version.io), 0);
    assert.match(version.out.join("\n"), new RegExp(NEXUS_VERSION.replace(/\./g, "\\.")));

    const help = captureIo();
    assert.equal(await runCli(["help"], help.io), 0);
    assert.match(help.out.join("\n"), /Usage: nexus <command>/);

    const unknown = captureIo();
    assert.equal(await runCli(["nope"], unknown.io), 2);
    assert.match(unknown.err.join("\n"), /Unknown command: nope/);
  });

  it("reports doctor checks", async () => {
    const captured = captureIo();
    assert.equal(await runCli(["doctor"], captured.io), 0);
    const report = JSON.parse(captured.out.join("\n"));
    assert.equal(report.ok, true);
    assert.ok(report.checks.some((check: { name: string; ok: boolean }) => check.name === "node>=24" && check.ok === true));
  });

  it("initializes and inspects a workspace", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nexus-cli-"));
    try {
      const workspaceDir = join(dir, "demo");
      const init = captureIo();
      assert.equal(await runCli(["init", workspaceDir, "--name", "Demo"], init.io), 0);
      const created = JSON.parse(init.out.join("\n"));
      assert.equal(created.ok, true);
      assert.equal(created.workspace.name, "Demo");
      assert.equal(created.root, resolve(workspaceDir));

      const status = captureIo();
      assert.equal(await runCli(["status", workspaceDir], status.io), 0);
      const inspected = JSON.parse(status.out.join("\n"));
      assert.equal(inspected.workspace.id, created.workspace.id);
      assert.deepEqual(inspected.files, []);

      const duplicate = captureIo();
      assert.equal(await runCli(["init", workspaceDir], duplicate.io), 1);
      assert.match(duplicate.err.join("\n"), /ConflictError/);

      const missing = captureIo();
      assert.equal(await runCli(["status", join(dir, "missing")], missing.io), 1);
      assert.match(missing.err.join("\n"), /NotFoundError/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("applies database migrations idempotently", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nexus-cli-"));
    try {
      const databasePath = join(dir, "nested", "nexus.db");

      const first = captureIo();
      assert.equal(await runCli(["migrate", "--db", databasePath], first.io), 0);
      const firstReport = JSON.parse(first.out.join("\n"));
      assert.equal(firstReport.ok, true);
      assert.deepEqual(firstReport.applied, ["0001_baseline", "0002_sessions", "0003_session_revisions"]);
      assert.deepEqual(firstReport.pending, []);

      const second = captureIo();
      assert.equal(await runCli(["migrate", "--db", databasePath], second.io), 0);
      const secondReport = JSON.parse(second.out.join("\n"));
      assert.deepEqual(secondReport.applied, []);
      assert.deepEqual(secondReport.skipped, ["0001_baseline", "0002_sessions", "0003_session_revisions"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
