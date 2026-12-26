import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  ConflictError,
  CoreEventTypes,
  NotFoundError,
  ValidationError,
  WorkspaceError,
  type NexusEvent,
} from "@nexus/contracts";
import {
  WORKSPACE_MANIFEST_FILE,
  WorkspaceService,
  parseWorkspaceManifest,
} from "@nexus/core";
import { EventBus } from "@nexus/core";

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "nexus-workspace-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("Workspace", () => {
  it("creates, persists and reopens a workspace", async () => {
    await withTempDir(async (dir) => {
      const events: string[] = [];
      const bus = new EventBus();
      bus.on("nexus.core.workspace.**", (event: NexusEvent) => {
        events.push(event.type);
      });
      const service = new WorkspaceService({ events: bus });
      const root = join(dir, "demo");
      assert.equal(await service.exists(root), false);

      const created = await service.create({ root, name: "Demo", metadata: { owner: "ada" } });
      assert.equal(created.name, "Demo");
      assert.equal(created.root, resolve(root));
      assert.equal(created.manifest.schemaVersion, "1.0.0");
      assert.deepEqual(created.manifest.metadata, { owner: "ada" });
      assert.equal(await service.exists(root), true);

      const onDisk = JSON.parse(await readFile(join(root, WORKSPACE_MANIFEST_FILE), "utf8"));
      assert.equal(onDisk.id, created.id);

      const opened = await service.open(root);
      assert.equal(opened.id, created.id);
      assert.equal(opened.name, "Demo");
      assert.deepEqual(events, [CoreEventTypes.WorkspaceCreated, CoreEventTypes.WorkspaceOpened]);
    });
  });

  it("supports basic file operations inside the workspace", async () => {
    await withTempDir(async (dir) => {
      const service = new WorkspaceService();
      const workspace = await service.create({ root: join(dir, "demo"), name: "Files" });

      assert.equal(await workspace.readFile("notes/readme.md"), null);
      await workspace.writeFile("notes/readme.md", "hello nexus");
      await workspace.writeFile("b.txt", "b");
      await workspace.writeFile("a/c.txt", "c");

      assert.equal(await workspace.readFile("notes/readme.md"), "hello nexus");
      assert.deepEqual(await workspace.listFiles(), ["a/c.txt", "b.txt", "notes/readme.md"]);
      assert.equal(await workspace.removeFile("b.txt"), true);
      assert.equal(await workspace.removeFile("b.txt"), false);
      assert.equal(await workspace.readFile("b.txt"), null);
    });
  });

  it("rejects workspace path traversal", async () => {
    await withTempDir(async (dir) => {
      const service = new WorkspaceService();
      const workspace = await service.create({ root: join(dir, "demo"), name: "Safe" });
      await assert.rejects(() => workspace.writeFile("../escape.txt", "nope"), WorkspaceError);
      await assert.rejects(() => workspace.readFile("../../outside.txt"), WorkspaceError);
      await assert.rejects(() => workspace.writeFile("", "nope"), WorkspaceError);
      await assert.rejects(() => workspace.writeFile(resolve(dir, "abs.txt"), "nope"), WorkspaceError);
      await assert.rejects(() => workspace.readFile(".."), WorkspaceError);
    });
  });

  it("rejects duplicate creation and missing workspaces", async () => {
    await withTempDir(async (dir) => {
      const service = new WorkspaceService();
      const root = join(dir, "demo");
      await service.create({ root, name: "First" });
      await assert.rejects(() => service.create({ root, name: "Second" }), ConflictError);
      await assert.rejects(() => service.open(join(dir, "missing")), NotFoundError);
    });
  });

  it("updates the manifest and persists changes", async () => {
    await withTempDir(async (dir) => {
      const service = new WorkspaceService();
      const root = join(dir, "demo");
      const workspace = await service.create({ root, name: "Before" });
      const updated = await workspace.updateManifest({ name: "After", metadata: { version: 2 } });
      assert.equal(updated.name, "After");
      assert.deepEqual(updated.metadata, { version: 2 });

      const reopened = await service.open(root);
      assert.equal(reopened.name, "After");
      assert.deepEqual(reopened.manifest.metadata, { version: 2 });
    });
  });

  it("validates inputs and wraps filesystem failures in WorkspaceError", async () => {
    await withTempDir(async (dir) => {
      const service = new WorkspaceService();
      await assert.rejects(() => service.open(""), ValidationError);
      await assert.rejects(() => service.create({ root: join(dir, "x"), name: "X", id: "   " }), ValidationError);

      const blocked = join(dir, "blocked");
      await writeFile(blocked, "not a directory", "utf8");
      await assert.rejects(
        () => service.create({ root: blocked, name: "Blocked" }),
        (error: unknown) => error instanceof WorkspaceError && error.cause instanceof Error,
      );

      const workspace = await service.create({ root: join(dir, "demo"), name: "Safe" });
      await workspace.writeFile("file.txt", "content");
      await assert.rejects(
        () => workspace.writeFile("file.txt/child.txt", "nested"),
        (error: unknown) => error instanceof WorkspaceError && error.cause instanceof Error,
      );
      await assert.rejects(
        () => workspace.writeFile("file.txt/child.txt", 42 as never),
        ValidationError,
      );
    });
  });

  it("rejects non-string names and non-object metadata with ValidationError", async () => {
    await withTempDir(async (dir) => {
      const service = new WorkspaceService();
      await assert.rejects(
        () => service.create({ root: join(dir, "bad-metadata"), name: "X", metadata: "oops" as never }),
        ValidationError,
      );
      assert.equal(await service.exists(join(dir, "bad-metadata")), false);

      const workspace = await service.create({ root: join(dir, "demo"), name: "Safe" });
      await assert.rejects(() => workspace.updateManifest({ name: 42 as never }), ValidationError);
      await assert.rejects(() => workspace.updateManifest({ metadata: null as never }), ValidationError);
      await assert.rejects(() => workspace.updateManifest({ metadata: [] as never }), ValidationError);
      assert.equal(workspace.manifest.name, "Safe");
      assert.deepEqual(workspace.manifest.metadata, {});
    });
  });

  it("rejects corrupt or unsupported manifests", async () => {
    await withTempDir(async (dir) => {
      const service = new WorkspaceService();
      const root = join(dir, "broken");
      await service.create({ root, name: "Broken" });
      const manifestPath = join(root, WORKSPACE_MANIFEST_FILE);

      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      await writeFile(manifestPath, JSON.stringify({ ...manifest, schemaVersion: "2.0.0" }), "utf8");
      await assert.rejects(() => service.open(root), /not supported/);

      await writeFile(manifestPath, "{ not json", "utf8");
      await assert.rejects(() => service.open(root), WorkspaceError);

      assert.throws(() => parseWorkspaceManifest(null), WorkspaceError);
      assert.throws(() => parseWorkspaceManifest({ schemaVersion: "1.0.0" }), WorkspaceError);
    });
  });
});
