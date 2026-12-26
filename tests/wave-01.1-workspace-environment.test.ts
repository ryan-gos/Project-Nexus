import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { WorkspaceError } from "@nexus/contracts";
import { WorkspaceService, type Workspace } from "@nexus/core";

const IS_WINDOWS = process.platform === "win32";

/** Error codes Node reports when the OS refuses to create a symlink/junction. */
const REFUSED_LINK_CODES = new Set(["EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP", "UNKNOWN"]);

function isLinkRefusal(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code !== undefined && REFUSED_LINK_CODES.has(code);
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "nexus-workspace-env-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function isPathRejection(error: unknown, path: string): boolean {
  return (
    error instanceof WorkspaceError &&
    error.code === "NEXUS_WORKSPACE" &&
    error.details !== undefined &&
    error.details.path === path
  );
}

async function assertRejected(action: Promise<unknown>, path: string): Promise<void> {
  await assert.rejects(action, (error: unknown) => isPathRejection(error, path));
}

type LinkType = "file" | "dir" | "junction";

/**
 * Attempts to create a link and records the outcome in diagnostics. Returns false only when the
 * OS refused creation (missing privilege / unsupported filesystem); any other error is rethrown.
 */
async function tryCreateLink(
  target: string,
  linkPath: string,
  type: LinkType,
  diagnostics: string[],
): Promise<boolean> {
  try {
    await symlink(target, linkPath, type);
    diagnostics.push(type + ":created");
    return true;
  } catch (error) {
    if (!isLinkRefusal(error)) throw error;
    diagnostics.push(type + ":refused:" + String((error as NodeJS.ErrnoException).code));
    return false;
  }
}

interface Fixture {
  dir: string;
  root: string;
  files: string;
  outside: string;
  workspace: Workspace;
}

async function createFixture(dir: string): Promise<Fixture> {
  const root = join(dir, "workspace");
  const outside = join(dir, "outside");
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "secret.txt"), "secret", "utf8");
  const service = new WorkspaceService();
  const workspace = await service.create({ root, name: "Environment" });
  return { dir, root, files: join(root, "files"), outside, workspace };
}

describe("Wave 01.1 workspace environment compatibility", () => {
  it("normalizes dot segments inside the root and rejects paths that climb out", async () => {
    await withTempDir(async (dir) => {
      const f = await createFixture(dir);
      await f.workspace.writeFile("a/./b.txt", "v1");
      assert.equal(await f.workspace.readFile("a/b.txt"), "v1");
      assert.equal(await f.workspace.readFile("c/../a/b.txt"), "v1");
      await f.workspace.writeFile("a/../top.txt", "top");
      assert.equal(await f.workspace.readFile("top.txt"), "top");

      const escapes = ["a/../..", "a/../../escape.txt", "a/b/../../../escape.txt", "./.."];
      for (const candidate of escapes) {
        await assertRejected(f.workspace.writeFile(candidate, "nope"), candidate);
        await assertRejected(f.workspace.readFile(candidate), candidate);
        await assertRejected(f.workspace.removeFile(candidate), candidate);
      }
      assert.equal(existsSync(join(f.root, "escape.txt")), false);
      assert.equal(existsSync(join(f.dir, "escape.txt")), false);
      assert.equal(await readFile(join(f.outside, "secret.txt"), "utf8"), "secret");
    });
  });

  it("allows a dangling internal link to resolve inside the real files root", async (t: TestContext) => {
    await withTempDir(async (dir) => {
      const f = await createFixture(dir);
      const diagnostics: string[] = [];
      const linked = await tryCreateLink(join(f.files, "future.txt"), join(f.files, "dangling-in.txt"), "file", diagnostics);
      t.diagnostic("internal dangling link: " + diagnostics.join(", "));
      if (!linked) {
        t.skip("OS refused to create file symlink (" + diagnostics.join(", ") + ")");
        return;
      }

      await f.workspace.writeFile("dangling-in.txt", "materialized");
      assert.equal(await f.workspace.readFile("future.txt"), "materialized");
      assert.equal(await f.workspace.readFile("dangling-in.txt"), "materialized");
      assert.deepEqual(await f.workspace.listFiles(), ["dangling-in.txt", "future.txt"]);

      // An external dangling link must still be rejected for writes (target would be created outside).
      const external = await tryCreateLink(join(f.outside, "created.txt"), join(f.files, "dangling-out.txt"), "file", diagnostics);
      if (external) {
        await assertRejected(f.workspace.writeFile("dangling-out.txt", "nope"), "dangling-out.txt");
        assert.equal(existsSync(join(f.outside, "created.txt")), false);
      }
    });
  });

  it("treats a linked files directory as the real files-root boundary", async (t: TestContext) => {
    await withTempDir(async (dir) => {
      const f = await createFixture(dir);
      const store = join(dir, "store");
      await mkdir(store, { recursive: true });
      await rm(f.files, { recursive: true, force: true });
      const diagnostics: string[] = [];
      let linked = await tryCreateLink(store, f.files, IS_WINDOWS ? "junction" : "dir", diagnostics);
      if (!linked && IS_WINDOWS) {
        linked = await tryCreateLink(store, f.files, "dir", diagnostics);
      }
      t.diagnostic("files-root link: " + diagnostics.join(", "));
      if (!linked) {
        t.skip("OS refused to link the files directory (" + diagnostics.join(", ") + ")");
        return;
      }

      await f.workspace.writeFile("inside-via-link.txt", "ok");
      assert.equal(await f.workspace.readFile("inside-via-link.txt"), "ok");
      assert.equal(await readFile(join(store, "inside-via-link.txt"), "utf8"), "ok");
      assert.deepEqual(await f.workspace.listFiles(), ["inside-via-link.txt"]);

      await assertRejected(f.workspace.writeFile("../escape.txt", "nope"), "../escape.txt");
      await assertRejected(f.workspace.readFile("../outside/secret.txt"), "../outside/secret.txt");
      assert.equal(existsSync(join(f.root, "escape.txt")), false);
      assert.equal(existsSync(join(f.dir, "escape.txt")), false);
    });
  });

  it("handles Windows drive-letter casing, extended-length prefixes, UNC and separator variants", async (t: TestContext) => {
    if (!IS_WINDOWS) {
      t.skip("Windows-only path spelling checks");
      return;
    }
    await withTempDir(async (dir) => {
      const f = await createFixture(dir);
      const absOutside = join(f.outside, "secret.txt");
      const colon = absOutside.indexOf(":");
      const lowerDrive = absOutside.slice(0, colon).toLowerCase() + absOutside.slice(colon);
      const escapes = [
        absOutside,
        lowerDrive,
        "\\\\?\\" + absOutside,
        absOutside.replaceAll("\\", "/"),
        "C:escape.txt",
        "c:escape.txt",
        "\\escape.txt",
        "/escape.txt",
        "\\\\server\\share\\share.txt",
        "\\\\?\\UNC\\server\\share\\unc.txt",
        "\\\\?\\" + join(f.files, "x.txt"),
      ];
      for (const candidate of escapes) {
        await assertRejected(f.workspace.writeFile(candidate, "nope"), candidate);
        await assertRejected(f.workspace.readFile(candidate), candidate);
        await assertRejected(f.workspace.removeFile(candidate), candidate);
      }

      await f.workspace.writeFile("Dir/Sub/File.TXT", "cased");
      assert.equal(await f.workspace.readFile("dir/sub/file.txt"), "cased");
      assert.equal(await f.workspace.readFile("DIR\\Sub/file.TXT"), "cased");
      assert.equal(await f.workspace.readFile("dir/./sub/../Sub/File.TXT"), "cased");
      assert.deepEqual(await f.workspace.listFiles(), ["Dir/Sub/File.TXT"]);

      await assertRejected(f.workspace.writeFile("Dir\\..\\..\\escape.txt", "nope"), "Dir\\..\\..\\escape.txt");
      assert.equal(existsSync(join(f.root, "escape.txt")), false);
      assert.equal(existsSync(join(f.dir, "escape.txt")), false);
      assert.equal(await readFile(join(f.outside, "secret.txt"), "utf8"), "secret");
    });
  });

  it("reports Windows symlink/junction capability and enforces containment for a junction", async (t: TestContext) => {
    if (!IS_WINDOWS) {
      t.skip("Windows junction capability check");
      return;
    }
    await withTempDir(async (dir) => {
      const f = await createFixture(dir);
      const diagnostics: string[] = [];
      await tryCreateLink(f.outside, join(f.files, "probe-symlink-dir"), "dir", diagnostics);
      const junctionOk = await tryCreateLink(f.outside, join(f.files, "probe-junction-dir"), "junction", diagnostics);
      t.diagnostic("Windows link capability: " + diagnostics.join(", "));
      if (!junctionOk) {
        t.skip("OS refused to create a directory junction (" + diagnostics.join(", ") + ")");
        return;
      }

      const junctionPath = join(f.files, "probe-junction-dir");
      assert.equal((await lstat(junctionPath)).isSymbolicLink(), true);
      assert.equal(await realpath(junctionPath), await realpath(f.outside));

      await assertRejected(f.workspace.readFile("probe-junction-dir/secret.txt"), "probe-junction-dir/secret.txt");
      await assertRejected(f.workspace.writeFile("probe-junction-dir/new.txt", "nope"), "probe-junction-dir/new.txt");
      await assertRejected(f.workspace.removeFile("probe-junction-dir/secret.txt"), "probe-junction-dir/secret.txt");
      assert.equal(existsSync(join(f.outside, "new.txt")), false);
      assert.equal(await readFile(join(f.outside, "secret.txt"), "utf8"), "secret");
      assert.deepEqual(await f.workspace.listFiles(), []);
    });
  });
});
