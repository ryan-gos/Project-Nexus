import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { WorkspaceError } from "@nexus/contracts";
import { WorkspaceService, type Workspace } from "@nexus/core";

const IS_WINDOWS = process.platform === "win32";

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "nexus-workspace-security-"));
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
 * Creates a symlink or directory junction. Skips only when the OS refuses to create the link
 * (missing privilege / unsupported filesystem); any other failure is a real test failure.
 */
async function createLink(t: TestContext, target: string, linkPath: string, type: LinkType): Promise<boolean> {
  try {
    await symlink(target, linkPath, type);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "UNKNOWN") {
      t.skip("OS refused to create " + type + " link (" + String(code) + ")");
      return false;
    }
    throw error;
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
  const workspace = await service.create({ root, name: "Secure" });
  return { dir, root, files: join(root, "files"), outside, workspace };
}

describe("Workspace path confinement (realpath)", () => {
  it("allows normal files and non-existent targets inside the files root", async () => {
    await withTempDir(async (dir) => {
      const f = await createFixture(dir);
      await f.workspace.writeFile("new/deep/file.txt", "hello");
      assert.equal(await f.workspace.readFile("new/deep/file.txt"), "hello");
      assert.equal(await f.workspace.readFile("does-not-exist.txt"), null);
      await f.workspace.writeFile("b.txt", "b");
      assert.deepEqual(await f.workspace.listFiles(), ["b.txt", "new/deep/file.txt"]);
      assert.equal(await f.workspace.removeFile("b.txt"), true);
      assert.equal(await f.workspace.removeFile("b.txt"), false);
      assert.equal(await f.workspace.removeFile("also-missing.txt"), false);
      assert.equal(await f.workspace.readFile("b.txt"), null);
    });
  });

  it("rejects traversal, absolute paths, control characters and the files root itself", async () => {
    await withTempDir(async (dir) => {
      const f = await createFixture(dir);
      const escapes = [
        "../escape.txt",
        "sub/../../escape.txt",
        "..\\..\\escape.txt",
        "../../outside/secret.txt",
        "..",
        ".",
        "",
        "   ",
        "nul\0byte.txt",
        join(f.outside, "secret.txt"),
        join(f.files, "absolute-inside.txt"),
        "/rooted.txt",
      ];
      if (IS_WINDOWS) {
        escapes.push("C:drive-relative.txt");
        escapes.push("\\\\server\\share\\unc.txt");
      }
      for (const candidate of escapes) {
        await assertRejected(f.workspace.writeFile(candidate, "nope"), candidate);
        await assertRejected(f.workspace.readFile(candidate), candidate);
        await assertRejected(f.workspace.removeFile(candidate), candidate);
      }
      assert.equal(await readFile(join(f.outside, "secret.txt"), "utf8"), "secret");
      assert.equal(existsSync(join(f.root, "escape.txt")), false);
      assert.equal(existsSync(join(f.dir, "escape.txt")), false);
      assert.equal(existsSync(join(f.outside, "absolute-inside.txt")), false);
      assert.deepEqual(await f.workspace.listFiles(), []);
    });
  });

  it("rejects external symlinks for read, write, remove and listing", async (t) => {
    await withTempDir(async (dir) => {
      const f = await createFixture(dir);
      await f.workspace.writeFile("inside.txt", "inside");
      if (!(await createLink(t, join(f.outside, "secret.txt"), join(f.files, "ext-file.txt"), "file"))) return;

      await assertRejected(f.workspace.readFile("ext-file.txt"), "ext-file.txt");
      await assertRejected(f.workspace.writeFile("ext-file.txt", "pwned"), "ext-file.txt");
      await assertRejected(f.workspace.removeFile("ext-file.txt"), "ext-file.txt");
      assert.equal(await readFile(join(f.outside, "secret.txt"), "utf8"), "secret");
      assert.equal((await lstat(join(f.files, "ext-file.txt"))).isSymbolicLink(), true);

      if (!(await createLink(t, f.outside, join(f.files, "ext-dir"), "dir"))) return;
      await assertRejected(f.workspace.readFile("ext-dir/secret.txt"), "ext-dir/secret.txt");
      await assertRejected(f.workspace.writeFile("ext-dir/new.txt", "pwned"), "ext-dir/new.txt");
      await assertRejected(f.workspace.writeFile("ext-dir/nested/deep.txt", "pwned"), "ext-dir/nested/deep.txt");
      await assertRejected(f.workspace.removeFile("ext-dir/secret.txt"), "ext-dir/secret.txt");
      assert.equal(existsSync(join(f.outside, "new.txt")), false);
      assert.equal(existsSync(join(f.outside, "nested")), false);
      assert.equal(await readFile(join(f.outside, "secret.txt"), "utf8"), "secret");
      assert.equal(await f.workspace.readFile("inside.txt"), "inside");

      if (!(await createLink(t, join(f.outside, "created.txt"), join(f.files, "dangling.txt"), "file"))) return;
      await assertRejected(f.workspace.writeFile("dangling.txt", "pwned"), "dangling.txt");
      await assertRejected(f.workspace.writeFile("dangling.txt/child.txt", "pwned"), "dangling.txt/child.txt");
      assert.equal(existsSync(join(f.outside, "created.txt")), false);

      assert.deepEqual(await f.workspace.listFiles(), ["inside.txt"]);
    });
  });

  it("allows internal symlinks and keeps operations within the real files root", async (t) => {
    await withTempDir(async (dir) => {
      const f = await createFixture(dir);
      await f.workspace.writeFile("sub/target.txt", "internal");
      if (!(await createLink(t, join(f.files, "sub", "target.txt"), join(f.files, "internal-file.txt"), "file"))) {
        return;
      }

      assert.equal(await f.workspace.readFile("internal-file.txt"), "internal");
      await f.workspace.writeFile("internal-file.txt", "updated");
      assert.equal(await f.workspace.readFile("sub/target.txt"), "updated");
      assert.equal(await f.workspace.removeFile("internal-file.txt"), true);
      assert.equal(existsSync(join(f.files, "internal-file.txt")), false);
      assert.equal((await lstat(join(f.files, "sub", "target.txt"))).isFile(), true);
      assert.equal(await f.workspace.readFile("sub/target.txt"), "updated");

      if (!(await createLink(t, join(f.files, "sub"), join(f.files, "internal-dir"), "dir"))) return;
      assert.equal(await f.workspace.readFile("internal-dir/target.txt"), "updated");
      await f.workspace.writeFile("internal-dir/new.txt", "via-link");
      assert.equal(await f.workspace.readFile("sub/new.txt"), "via-link");
      assert.equal(await f.workspace.removeFile("internal-dir/new.txt"), true);
      assert.equal(existsSync(join(f.files, "sub", "new.txt")), false);

      // Internal link cycle must not hang or escape listing.
      await createLink(t, join(f.files, "sub"), join(f.files, "sub", "loop"), "dir");
      const listed = await f.workspace.listFiles();
      assert.ok(listed.includes("sub/target.txt"));
      assert.ok(listed.includes("internal-dir/target.txt"));
      assert.ok(!listed.some((entry) => entry.startsWith("sub/loop/")));
    });
  });

  it("rejects nested external symlink chains and allows nested internal chains", async (t) => {
    await withTempDir(async (dir) => {
      const f = await createFixture(dir);
      await f.workspace.writeFile("sub/target.txt", "internal");
      if (!(await createLink(t, join(f.files, "sub"), join(f.files, "chain-b"), "dir"))) return;
      if (!(await createLink(t, join(f.files, "chain-b"), join(f.files, "chain-a"), "dir"))) return;
      assert.equal(await f.workspace.readFile("chain-a/target.txt"), "internal");

      if (!(await createLink(t, f.outside, join(f.files, "ext-b"), "dir"))) return;
      if (!(await createLink(t, join(f.files, "ext-b"), join(f.files, "ext-a"), "dir"))) return;
      await assertRejected(f.workspace.readFile("ext-a/secret.txt"), "ext-a/secret.txt");
      await assertRejected(f.workspace.writeFile("ext-a/new.txt", "pwned"), "ext-a/new.txt");
      await assertRejected(f.workspace.removeFile("ext-a/secret.txt"), "ext-a/secret.txt");
      assert.equal(existsSync(join(f.outside, "new.txt")), false);
    });
  });

  it("rejects external directory junctions and allows internal junctions", async (t) => {
    await withTempDir(async (dir) => {
      const f = await createFixture(dir);
      await f.workspace.writeFile("sub/target.txt", "internal");

      if (!(await createLink(t, f.outside, join(f.files, "junction-out"), "junction"))) return;
      await assertRejected(f.workspace.readFile("junction-out/secret.txt"), "junction-out/secret.txt");
      await assertRejected(f.workspace.writeFile("junction-out/new.txt", "pwned"), "junction-out/new.txt");
      await assertRejected(f.workspace.removeFile("junction-out/secret.txt"), "junction-out/secret.txt");
      assert.equal(existsSync(join(f.outside, "new.txt")), false);
      assert.deepEqual(await f.workspace.listFiles(), ["sub/target.txt"]);

      if (!(await createLink(t, join(f.files, "sub"), join(f.files, "junction-in"), "junction"))) return;
      assert.equal(await f.workspace.readFile("junction-in/target.txt"), "internal");
      await f.workspace.writeFile("junction-in/written.txt", "ok");
      assert.equal(await f.workspace.readFile("sub/written.txt"), "ok");
      assert.equal(await f.workspace.removeFile("junction-in/written.txt"), true);
      assert.equal(existsSync(join(f.files, "sub", "written.txt")), false);
    });
  });

  it("rejects non-existent targets reached through escaping links or traversal", async (t) => {
    await withTempDir(async (dir) => {
      const f = await createFixture(dir);
      if (!(await createLink(t, f.outside, join(f.files, "escape-dir"), "dir"))) return;

      await assertRejected(f.workspace.writeFile("escape-dir/new.txt", "pwned"), "escape-dir/new.txt");
      await assertRejected(
        f.workspace.writeFile("escape-dir/nested/deeper/new.txt", "pwned"),
        "escape-dir/nested/deeper/new.txt",
      );
      await assertRejected(f.workspace.readFile("escape-dir/missing.txt"), "escape-dir/missing.txt");
      await assertRejected(f.workspace.removeFile("escape-dir/missing.txt"), "escape-dir/missing.txt");
      await assertRejected(f.workspace.writeFile("sub/../../new-escape.txt", "pwned"), "sub/../../new-escape.txt");

      assert.equal(existsSync(join(f.outside, "new.txt")), false);
      assert.equal(existsSync(join(f.outside, "nested")), false);
      assert.equal(existsSync(join(f.dir, "new-escape.txt")), false);
    });
  });

  it("handles case and separator variations without allowing escapes", async () => {
    await withTempDir(async (dir) => {
      const f = await createFixture(dir);
      await f.workspace.writeFile("Case/File.TXT", "cased");
      assert.equal(await f.workspace.readFile("Case/File.TXT"), "cased");
      if (IS_WINDOWS) {
        assert.equal(await f.workspace.readFile("case/file.txt"), "cased");
        await f.workspace.writeFile("sep\\dir\\file.txt", "separated");
        assert.equal(await f.workspace.readFile("sep/dir/file.txt"), "separated");
        assert.equal(await f.workspace.readFile("SEP\\DIR\\FILE.TXT"), "separated");
        await assertRejected(f.workspace.writeFile("sep\\..\\..\\escape.txt", "pwned"), "sep\\..\\..\\escape.txt");
        await assertRejected(f.workspace.readFile("..\\..\\outside\\secret.txt"), "..\\..\\outside\\secret.txt");
        await assertRejected(f.workspace.writeFile("C:escape.txt", "pwned"), "C:escape.txt");
      } else {
        assert.equal(await f.workspace.readFile("case/file.txt"), null);
        await assertRejected(f.workspace.writeFile("sep\\dir\\file.txt", "separated"), "sep\\dir\\file.txt");
        await assertRejected(f.workspace.writeFile("..\\..\\escape.txt", "pwned"), "..\\..\\escape.txt");
      }
      assert.equal(existsSync(join(f.root, "escape.txt")), false);
      assert.equal(existsSync(join(f.dir, "escape.txt")), false);
      assert.equal(existsSync(join(f.outside, "escape.txt")), false);
      assert.equal(await readFile(join(f.outside, "secret.txt"), "utf8"), "secret");
    });
  });

  it("rejects sibling-prefix directory escapes", async () => {
    await withTempDir(async (dir) => {
      const f = await createFixture(dir);
      const filesOther = join(f.root, "files-other");
      await mkdir(filesOther, { recursive: true });
      await writeFile(join(filesOther, "secret.txt"), "sibling", "utf8");
      const rootOther = join(dir, "workspace-other");
      await mkdir(rootOther, { recursive: true });
      await writeFile(join(rootOther, "secret.txt"), "sibling-root", "utf8");

      const candidates = [
        "../files-other/secret.txt",
        "../../workspace-other/secret.txt",
        "..\\files-other\\secret.txt",
        "..\\..\\workspace-other\\secret.txt",
      ];
      for (const candidate of candidates) {
        await assertRejected(f.workspace.readFile(candidate), candidate);
        await assertRejected(f.workspace.writeFile(candidate, "pwned"), candidate);
        await assertRejected(f.workspace.removeFile(candidate), candidate);
      }
      assert.equal(await readFile(join(filesOther, "secret.txt"), "utf8"), "sibling");
      assert.equal(await readFile(join(rootOther, "secret.txt"), "utf8"), "sibling-root");
      assert.deepEqual(await f.workspace.listFiles(), []);
    });
  });

  it("keeps working and confined when the files directory is missing", async () => {
    await withTempDir(async (dir) => {
      const f = await createFixture(dir);
      await rm(f.files, { recursive: true, force: true });
      assert.equal(await f.workspace.readFile("a.txt"), null);
      assert.equal(await f.workspace.removeFile("a.txt"), false);
      assert.deepEqual(await f.workspace.listFiles(), []);
      await assertRejected(f.workspace.readFile("../escape.txt"), "../escape.txt");
      await f.workspace.writeFile("recreated.txt", "back");
      assert.equal(await f.workspace.readFile("recreated.txt"), "back");
      assert.deepEqual(await f.workspace.listFiles(), ["recreated.txt"]);
    });
  });
});
