import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  CONTRACT_VERSION,
  ConfigError,
  CoreEventTypes,
  LifecycleError,
  NEXUS_VERSION,
  ValidationError,
  WorkspaceError,
  type NexusEvent,
  type NexusModule,
} from "@nexus/contracts";
import { ConfigService, NexusKernel, coreConfigDefinition } from "@nexus/core";
import {
  ConfigStore,
  Migrator,
  SqliteDatabase,
  createConsoleSink,
  createLogger,
  createMemorySink,
  defineMigration,
  infrastructureMigrations,
} from "@nexus/infrastructure";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "nexus-foundation-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function silentLogger() {
  return createLogger({ level: "fatal", sinks: [() => undefined] });
}

interface ModuleHooks {
  init?: () => void;
  start?: () => void;
  stop?: () => void;
  dispose?: () => void;
}

function makeModule(id: string, dependencies: string[], log: string[], hooks: ModuleHooks = {}): NexusModule {
  return {
    descriptor: { id, version: "1.0.0", dependencies },
    init() {
      log.push(`init:${id}`);
      hooks.init?.();
    },
    start() {
      log.push(`start:${id}`);
      hooks.start?.();
    },
    stop() {
      log.push(`stop:${id}`);
      hooks.stop?.();
    },
    dispose() {
      log.push(`dispose:${id}`);
      hooks.dispose?.();
    },
  };
}

describe("Foundation acceptance: kernel lifecycle", () => {
  it("creates, initializes, starts and shuts down cleanly in dependency order", async () => {
    const log: string[] = [];
    const kernel = new NexusKernel({
      name: "foundation",
      logger: silentLogger(),
      configOptions: { env: {} },
    });

    assert.equal(kernel.state, "created");
    assert.equal(kernel.name, "foundation");
    assert.equal(kernel.version, NEXUS_VERSION);

    kernel.register(makeModule("demo.base", [], log));
    kernel.register(makeModule("demo.feature", ["demo.base"], log));
    kernel.register(makeModule("demo.sibling", ["demo.base"], log));

    await kernel.initialize();
    assert.deepEqual(log, ["init:demo.base", "init:demo.feature", "init:demo.sibling"]);
    assert.equal(kernel.state, "initialized");
    for (const id of ["demo.base", "demo.feature", "demo.sibling"]) {
      assert.equal(kernel.moduleState(id), "initialized");
    }

    await kernel.start();
    assert.deepEqual(log.slice(3), ["start:demo.base", "start:demo.feature", "start:demo.sibling"]);
    assert.equal(kernel.state, "running");
    const healthy = kernel.health();
    assert.equal(healthy.healthy, true);
    assert.equal(healthy.state, "running");
    assert.equal(healthy.contractVersion, CONTRACT_VERSION);
    assert.deepEqual(
      healthy.modules.map((module) => module.state),
      ["active", "active", "active"],
    );

    assert.equal(kernel.services.get<unknown>("nexus.core.kernel"), kernel);
    for (const key of [
      "nexus.core.config",
      "nexus.core.events",
      "nexus.core.diagnostics",
      "nexus.core.metrics",
      "nexus.core.modules",
      "nexus.core.workspaces",
      "nexus.core.providers",
    ]) {
      assert.equal(kernel.services.has(key), true, `expected service ${key}`);
    }

    await kernel.stop();
    assert.deepEqual(log.slice(6), [
      "stop:demo.sibling",
      "dispose:demo.sibling",
      "stop:demo.feature",
      "dispose:demo.feature",
      "stop:demo.base",
      "dispose:demo.base",
    ]);
    assert.equal(kernel.state, "stopped");
    assert.equal(kernel.health().healthy, false);
    assert.equal(kernel.moduleState("demo.base"), "stopped");

    await kernel.stop();
    assert.equal(log.length, 12, "second stop must be idempotent");
    await assert.rejects(() => kernel.initialize(), LifecycleError);
  });

  it("rejects invalid core configuration at kernel creation", () => {
    assert.throws(
      () =>
        new NexusKernel({
          logger: silentLogger(),
          configOptions: { defaults: { core: { name: "bad", logLevel: "loud" } }, env: {} },
        }),
      ConfigError,
    );
  });
});

describe("Foundation acceptance: event bus dispatch", () => {
  it("delivers envelopes in registration order and isolates handler failures", async () => {
    const kernel = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
    const order: string[] = [];

    kernel.events.on("foundation.**", (event: NexusEvent) => {
      order.push(`wildcard:${event.type}`);
    });
    kernel.events.on("foundation.demo.ping", async () => {
      await Promise.resolve();
      order.push("async");
    });
    kernel.events.on("foundation.demo.ping", () => {
      order.push("boom");
      throw new Error("handler failed");
    });
    kernel.events.on("foundation.demo.ping", () => {
      order.push("last");
    });

    const emitted = await kernel.events.emit(
      "foundation.demo.ping",
      { value: 1 },
      { correlationId: "corr-1" },
    );

    assert.equal(emitted.type, "foundation.demo.ping");
    assert.equal(typeof emitted.id, "string");
    assert.match(emitted.id, /^[0-9a-f-]{36}$/);
    assert.equal(emitted.source, "nexus.core/nexus");
    assert.equal(Number.isNaN(Date.parse(emitted.timestamp)), false);
    assert.equal(emitted.contractVersion, CONTRACT_VERSION);
    assert.deepEqual(emitted.payload, { value: 1 });
    assert.equal(emitted.correlationId, "corr-1");
    assert.deepEqual(order, ["wildcard:foundation.demo.ping", "async", "boom", "last"]);
    assert.ok(kernel.diagnostics.count("error") >= 1, "handler failure must be recorded in diagnostics");

    let onceCalls = 0;
    kernel.events.once("foundation.once", () => {
      onceCalls += 1;
    });
    await kernel.events.emit("foundation.once", {});
    await kernel.events.emit("foundation.once", {});
    assert.equal(onceCalls, 1);

    let offCalls = 0;
    const handler = () => {
      offCalls += 1;
    };
    kernel.events.on("foundation.off", handler);
    kernel.events.off("foundation.off", handler);
    await kernel.events.emit("foundation.off", {});
    assert.equal(offCalls, 0);
  });

  it("emits ModuleRegistered when a module is registered on the kernel", async () => {
    const kernel = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
    const events: string[] = [];
    kernel.events.on(CoreEventTypes.ModuleRegistered, (event: NexusEvent) => {
      events.push(event.type);
    });
    kernel.register(makeModule("demo.module", [], []));
    await kernel.events.emit("foundation.flush", {});
    assert.deepEqual(events, [CoreEventTypes.ModuleRegistered]);
  });
});

describe("Foundation acceptance: workspace", () => {
  it("creates, reads, writes, lists and reopens a workspace in a real temp directory", async () => {
    await withTempDir(async (dir) => {
      const kernel = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
      const events: string[] = [];
      kernel.events.on("nexus.core.workspace.**", (event: NexusEvent) => {
        events.push(event.type);
      });

      const root = join(dir, "workspace");
      const workspace = await kernel.workspaces.create({
        root,
        name: "Foundation WS",
        metadata: { owner: "qa" },
      });

      assert.equal(workspace.root, resolve(root));
      assert.equal(workspace.name, "Foundation WS");
      assert.equal(workspace.manifest.schemaVersion, "1.0.0");
      assert.match(workspace.id, /^[0-9a-f-]{36}$/);
      assert.deepEqual(workspace.manifest.metadata, { owner: "qa" });
      assert.equal(await kernel.workspaces.exists(root), true);
      assert.equal(existsSync(join(root, "nexus.workspace.json")), true);
      assert.equal(existsSync(join(root, "files")), true);

      const onDisk = JSON.parse(await readFile(join(root, "nexus.workspace.json"), "utf8"));
      assert.equal(onDisk.id, workspace.id);
      assert.equal(onDisk.name, "Foundation WS");

      assert.equal(await workspace.readFile("notes/hello.md"), null);
      await workspace.writeFile("notes/hello.md", "hello nexus");
      await workspace.writeFile("a.txt", "A");
      assert.equal(await workspace.readFile("notes/hello.md"), "hello nexus");
      assert.deepEqual(await workspace.listFiles(), ["a.txt", "notes/hello.md"]);

      const opened = await kernel.workspaces.open(root);
      assert.equal(opened.id, workspace.id);
      assert.equal(opened.name, "Foundation WS");
      assert.equal(await opened.readFile("notes/hello.md"), "hello nexus");
      assert.equal(await opened.removeFile("a.txt"), true);
      assert.deepEqual(await opened.listFiles(), ["notes/hello.md"]);

      await opened.updateManifest({ name: "Renamed WS", metadata: { revision: 2 } });
      const reopened = await kernel.workspaces.open(root);
      assert.equal(reopened.name, "Renamed WS");
      assert.deepEqual(reopened.manifest.metadata, { revision: 2 });

      await assert.rejects(() => reopened.writeFile("../escape.txt", "nope"), WorkspaceError);
      await assert.rejects(() => reopened.readFile("../../outside.txt"), WorkspaceError);
      await assert.rejects(() => reopened.writeFile("", "nope"), WorkspaceError);
      await assert.rejects(() => reopened.writeFile(resolve(dir, "absolute.txt"), "nope"), WorkspaceError);
      assert.equal(existsSync(join(dir, "escape.txt")), false);

      await kernel.events.emit("foundation.flush", {});
      assert.deepEqual(events.slice(0, 2), [
        CoreEventTypes.WorkspaceCreated,
        CoreEventTypes.WorkspaceOpened,
      ]);
    });
  });
});

describe("Foundation acceptance: configuration", () => {
  it("merges defaults, store and env and validates the core section", () => {
    const store = new ConfigStore({ values: { limit: 5, "feature.flag": true } });
    const config = new ConfigService({
      defaults: { core: { name: "cfg", logLevel: "info" }, limit: 1, onlyDefault: "yes" },
      store,
      env: { NEXUS_LIMIT: "9", NEXUS_FEATURE__ENABLED: "true" },
    });

    assert.equal(config.get("limit"), 9);
    assert.equal(config.get("feature.enabled"), true);
    assert.equal(config.get("feature.flag"), true);
    assert.equal(config.get("onlyDefault"), "yes");
    assert.equal(config.get("missing"), undefined);
    assert.deepEqual(config.section(coreConfigDefinition), { name: "cfg", logLevel: "info" });
    assert.deepEqual(config.snapshot().sources, ["defaults", "store", "env"]);
    assert.equal(config.snapshot().schemaVersion, "1.0.0");
    assert.equal(config.require("limit"), 9);
    assert.throws(() => config.require("missing"), ConfigError);

    const invalid = new ConfigService({
      defaults: { core: { name: "", logLevel: "loud" } },
      env: {},
    });
    const checked = invalid.checkSection(coreConfigDefinition);
    assert.equal(checked.ok, false);
    assert.throws(
      () => invalid.section(coreConfigDefinition),
      (error: unknown) => {
        if (!(error instanceof ConfigError)) return false;
        const issues = (error.details as { issues?: { path: string }[] } | undefined)?.issues ?? [];
        return (
          issues.some((issue) => issue.path === "core.name") &&
          issues.some((issue) => issue.path === "core.logLevel")
        );
      },
    );
  });

  it("derives the kernel name from the core config section", () => {
    const kernel = new NexusKernel({
      logger: silentLogger(),
      configOptions: {
        defaults: { core: { name: "configured", logLevel: "info" } },
        env: {},
      },
    });
    assert.equal(kernel.name, "configured");
    assert.equal(kernel.config.section(coreConfigDefinition).name, "configured");
  });
});

describe("Foundation acceptance: sqlite and migrations", () => {
  it("applies and rolls back migrations against a temp-file database", async () => {
    await withTempDir(async (dir) => {
      const databasePath = join(dir, "data", "nexus.db");
      const database = new SqliteDatabase({ location: databasePath });
      try {
        const migrator = new Migrator(database, infrastructureMigrations);
        assert.deepEqual((await migrator.status()).pending, ["0001_baseline", "0002_sessions", "0003_session_revisions"]);

        const first = await migrator.up();
        assert.deepEqual(first.applied.map((record) => record.id), ["0001_baseline", "0002_sessions", "0003_session_revisions"]);
        assert.deepEqual(first.skipped, []);

        const second = await migrator.up();
        assert.deepEqual(second.applied, []);
        assert.deepEqual(second.skipped, ["0001_baseline", "0002_sessions", "0003_session_revisions"]);

        await database.run(
          "INSERT INTO nexus_settings (key, value, updated_at) VALUES (?, ?, ?)",
          ["theme", "dark", "2026-01-01T00:00:00.000Z"],
        );
        const rows = await database.query<{ key: string; value: string }>(
          "SELECT key, value FROM nexus_settings WHERE key = ?",
          ["theme"],
        );
        assert.deepEqual(rows, [{ key: "theme", value: "dark" }]);

        const reverted = await migrator.down(3);
        assert.deepEqual(reverted.map((record) => record.id), [
          "0003_session_revisions",
          "0002_sessions",
          "0001_baseline",
        ]);
        assert.deepEqual((await migrator.status()).pending, ["0001_baseline", "0002_sessions", "0003_session_revisions"]);
        const tables = await database.query(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'nexus_settings'",
        );
        assert.deepEqual(tables, []);
      } finally {
        await database.close();
      }
      const file = await stat(databasePath);
      assert.ok(file.size > 0, "temp-file database must be persisted on disk");
    });
  });

  it("rolls back a failing migration atomically and does not record it", async () => {
    const database = new SqliteDatabase();
    try {
      const broken = defineMigration({
        id: "0002_broken",
        name: "fails halfway",
        async up(tx) {
          await tx.exec("CREATE TABLE half_done (id INTEGER PRIMARY KEY)");
          throw new ValidationError("boom");
        },
      });
      const migrator = new Migrator(database, [...infrastructureMigrations, broken]);
      await assert.rejects(() => migrator.up(), /Migration "0002_broken" failed/);
      assert.deepEqual(
        (await migrator.applied()).map((record) => record.id),
        ["0001_baseline"],
      );
      const tables = await database.query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'half_done'",
      );
      assert.deepEqual(tables, []);
    } finally {
      await database.close();
    }
  });
});

describe("Foundation acceptance: structured logging", () => {
  it("emits structured records with redaction and serialized errors", () => {
    const memory = createMemorySink();
    const logger = createLogger({
      level: "debug",
      module: "foundation.logger",
      bindings: { runId: "run-1" },
      sinks: [memory.sink],
    });

    logger.info("request handled", { count: 2, accessToken: "secret-value" });
    logger.error("operation failed", {
      error: new ConfigError("bad config", { details: { password: "p@ss", safe: "ok" } }),
    });

    assert.equal(memory.records.length, 2);
    const info = memory.records[0];
    assert.ok(info);
    assert.deepEqual(Object.keys(info).sort(), ["bindings", "fields", "level", "message", "module", "timestamp"]);
    assert.equal(info.level, "info");
    assert.equal(info.message, "request handled");
    assert.equal(info.module, "foundation.logger");
    assert.deepEqual(info.bindings, { runId: "run-1" });
    assert.deepEqual(info.fields, { count: 2, accessToken: "[REDACTED]" });
    assert.equal(Number.isNaN(Date.parse(info.timestamp)), false);
    assert.match(info.timestamp, /^\d{4}-\d{2}-\d{2}T/);

    const error = memory.records[1];
    assert.ok(error);
    assert.deepEqual(Object.keys(error).sort(), ["bindings", "error", "level", "message", "module", "timestamp"]);
    assert.equal(error.level, "error");
    assert.equal(error.error?.code, "NEXUS_CONFIG");
    assert.equal(error.error?.message, "bad config");
    const details = error.error?.details as Record<string, unknown>;
    assert.equal(details.password, "[REDACTED]");
    assert.equal(details.safe, "ok");
    assert.deepEqual(JSON.parse(JSON.stringify(info)), info, "record must be JSON-serializable");
  });

  it("writes console sink output as JSON lines and routes warn/error to stderr", () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const sink = createConsoleSink({
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    });
    const logger = createLogger({ level: "trace", module: "foundation.console", sinks: [sink] });

    logger.info("info event", { value: 1 });
    logger.warn("warn event");

    assert.equal(stdout.length, 1);
    assert.equal(stderr.length, 1);
    const infoLine = JSON.parse(stdout[0] ?? "{}");
    const warnLine = JSON.parse(stderr[0] ?? "{}");
    assert.equal(infoLine.message, "info event");
    assert.equal(infoLine.level, "info");
    assert.equal(infoLine.module, "foundation.console");
    assert.deepEqual(infoLine.fields, { value: 1 });
    assert.equal(warnLine.level, "warn");
    assert.equal(warnLine.message, "warn event");
  });
});

describe("Foundation acceptance: CLI smoke", () => {
  it("runs the built CLI entrypoint and reports version 0.1.0", () => {
    const result = spawnSync(process.execPath, ["packages/cli/dist/main.js", "version"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 30_000,
    });

    assert.equal(result.error, undefined);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /nexus 0\.1\.0 \(contract 1\.0\.0\)/);
    assert.ok(result.stdout.includes(NEXUS_VERSION));
  });

  it("reports a healthy doctor check from the built CLI entrypoint", () => {
    const result = spawnSync(process.execPath, ["packages/cli/dist/main.js", "doctor"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 30_000,
    });

    assert.equal(result.error, undefined);
    assert.equal(result.status, 0);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, true);
    assert.ok(
      report.checks.some((check: { name: string; ok: boolean }) => check.name === "node>=24" && check.ok === true),
    );
  });
});

interface ImportRecord {
  specifier: string;
  line: number;
}

function extractImports(content: string): ImportRecord[] {
  const found: ImportRecord[] = [];
  const lines = content.split("\n");
  const fromLinePattern = /^\s*(?:import|export)\b.*\bfrom\s+["']([^"']+)["']/;
  const closingFromPattern = /^\s*\}\s*from\s+["']([^"']+)["']/;
  const sideEffectPattern = /^\s*import\s+["']([^"']+)["']/;
  const dynamicPattern = /\bimport\(\s*["']([^"']+)["']\s*\)/g;
  lines.forEach((lineText, index) => {
    for (const pattern of [fromLinePattern, closingFromPattern, sideEffectPattern]) {
      const match = pattern.exec(lineText);
      if (match !== null) found.push({ specifier: match[1] ?? "", line: index + 1 });
    }
    for (const match of lineText.matchAll(dynamicPattern)) {
      found.push({ specifier: match[1] ?? "", line: index + 1 });
    }
  });
  return found;
}

async function collectTsFiles(directory: string, files: string[]): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "dist" || entry.name === "node_modules") continue;
      await collectTsFiles(full, files);
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(full);
    }
  }
}

describe("Foundation acceptance: dependency boundaries", () => {
  const allowed: Record<string, readonly string[]> = {
    contracts: [],
    infrastructure: ["@nexus/contracts"],
    core: ["@nexus/contracts", "@nexus/infrastructure"],
    cli: ["@nexus/contracts", "@nexus/infrastructure", "@nexus/core"],
  };

  it("keeps package dependencies one-way and imports only public package roots", async () => {
    const packagesDir = join(repoRoot, "packages");
    const entries = (await readdir(packagesDir, { withFileTypes: true })).filter((entry) => entry.isDirectory());
    const packageNames = entries.map((entry) => entry.name).sort();
    const violations: string[] = [];

    for (const pkgName of packageNames) {
      const pkgDir = join(packagesDir, pkgName);
      const pkgJson = JSON.parse(await readFile(join(pkgDir, "package.json"), "utf8"));
      const allowedInternal = allowed[pkgName];
      assert.ok(allowedInternal !== undefined, `no dependency rule registered for ${pkgName}`);
      assert.equal(pkgJson.name, `@nexus/${pkgName}`);
      assert.ok(pkgJson.exports?.["."], `${pkgName} must export the package root`);

      const declared = new Set(Object.keys(pkgJson.dependencies ?? {}));
      for (const dependency of Object.keys(pkgJson.dependencies ?? {})) {
        if (!allowedInternal.includes(dependency)) {
          violations.push(`packages/${pkgName}/package.json:1: dependency "${dependency}" is not allowed`);
        }
      }
      for (const dependency of declared) {
        if (!dependency.startsWith("@nexus/")) {
          violations.push(`packages/${pkgName}/package.json:1: runtime dependency "${dependency}" is not allowed`);
        }
      }

      const files: string[] = [];
      await collectTsFiles(join(pkgDir, "src"), files);
      for (const file of files) {
        const content = await readFile(file, "utf8");
        const rel = relative(repoRoot, file).split(sep).join("/");
        for (const { specifier, line } of extractImports(content)) {
          const at = `${rel}:${line}`;
          if (specifier.startsWith("node:")) {
            if (pkgName === "contracts") {
              violations.push(`${at}: @nexus/contracts must not import Node built-in "${specifier}"`);
            }
            continue;
          }
          if (specifier.startsWith("@nexus/")) {
            const target = specifier.slice("@nexus/".length);
            if (target === pkgName) {
              violations.push(`${at}: self-import "${specifier}"`);
            } else if (!allowedInternal.includes(specifier)) {
              violations.push(
                `${at}: "${specifier}" violates dependency direction for @nexus/${pkgName} (allowed: ${
                  allowedInternal.join(", ") || "none"
                })`,
              );
            }
            if (!declared.has(specifier)) {
              violations.push(`${at}: "${specifier}" is not declared in packages/${pkgName}/package.json`);
            }
            continue;
          }
          if (specifier.startsWith(".")) {
            if (!specifier.endsWith(".js") && !specifier.endsWith(".json") && !specifier.endsWith(".node")) {
              violations.push(`${at}: relative import "${specifier}" must use the ".js" extension`);
            }
            const target = resolve(dirname(file), specifier);
            if (!(target + sep).startsWith(pkgDir + sep)) {
              violations.push(`${at}: relative import "${specifier}" escapes package "${pkgName}"`);
            }
            continue;
          }
          violations.push(`${at}: external dependency "${specifier}" is not permitted`);
        }
      }
    }

    assert.deepEqual(
      packageNames,
      ["cli", "contracts", "core", "infrastructure"],
      "Wave 01 defines exactly four top-level packages",
    );
    assert.deepEqual(violations, [], `dependency boundary violations:\n${violations.join("\n")}`);
  });
});
