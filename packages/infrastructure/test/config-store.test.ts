import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ConfigError } from "@nexus/contracts";
import { CONFIG_SCHEMA_VERSION, ConfigStore, parseEnvConfig } from "@nexus/infrastructure";

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "nexus-config-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("ConfigStore", () => {
  it("stores flat dotted keys and exposes snapshots", () => {
    const store = new ConfigStore({ values: { "core.name": "nexus" } });
    store.set("core.logLevel", "debug");
    assert.equal(store.get("core.logLevel"), "debug");
    assert.equal(store.has("core.name"), true);
    assert.equal(store.delete("core.name"), true);
    assert.equal(store.delete("core.name"), false);
    assert.deepEqual(store.toObject(), { "core.logLevel": "debug" });
    assert.equal(store.schemaVersion, CONFIG_SCHEMA_VERSION);
    assert.deepEqual(store.toJSON().values, { "core.logLevel": "debug" });
  });

  it("saves and reloads from disk", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "nested", "config.json");
      const store = new ConfigStore();
      store.set("core.name", "nexus").set("limit", 5);
      await store.save(file);

      const loaded = await ConfigStore.fromFile(file);
      assert.equal(loaded.get("core.name"), "nexus");
      assert.equal(loaded.get("limit"), 5);

      const missing = await ConfigStore.fromFile(join(dir, "absent.json"));
      assert.deepEqual(missing.toObject(), {});
      assert.equal(missing.schemaVersion, CONFIG_SCHEMA_VERSION);
    });
  });

  it("rejects invalid files and unsupported versions", async () => {
    await withTempDir(async (dir) => {
      const invalidJson = join(dir, "invalid.json");
      await writeFile(invalidJson, "{ not json", "utf8");
      await assert.rejects(() => ConfigStore.fromFile(invalidJson), ConfigError);

      const missingVersion = join(dir, "no-version.json");
      await writeFile(missingVersion, JSON.stringify({ values: {} }), "utf8");
      await assert.rejects(() => ConfigStore.fromFile(missingVersion), ConfigError);

      assert.throws(
        () => ConfigStore.fromObject({ schemaVersion: "2.0.0", values: {} }),
        (error: unknown) => error instanceof ConfigError && /manual migration/.test(error.message),
      );
      assert.throws(() => ConfigStore.fromObject([]), ConfigError);
    });
  });

  it("applies registered config schema migrations", () => {
    const raw = { schemaVersion: "1.0.0", values: { "core.log": "info" } };
    const patched = ConfigStore.fromObject(raw, {
      schemaVersion: "1.1.0",
      migrations: [
        {
          from: "1.0.0",
          to: "1.1.0",
          migrate: (values) => ({ "core.logLevel": values["core.log"] ?? "info" }),
        },
      ],
    });
    assert.equal(patched.schemaVersion, "1.1.0");
    assert.equal(patched.get("core.logLevel"), "info");

    assert.throws(
      () => ConfigStore.fromObject(raw, { schemaVersion: "1.1.0" }),
      (error: unknown) => error instanceof ConfigError && /No config migration/.test(error.message),
    );
  });

  it("rejects config migrations that do not return a plain values object", () => {
    const raw = { schemaVersion: "1.0.0", values: { limit: 1 } };
    for (const invalid of [null, [], "values", 42]) {
      assert.throws(
        () =>
          ConfigStore.fromObject(raw, {
            schemaVersion: "1.1.0",
            migrations: [
              { from: "1.0.0", to: "1.1.0", migrate: () => invalid as unknown as Record<string, unknown> },
            ],
          }),
        (error: unknown) => error instanceof ConfigError && /plain values object/.test(error.message),
      );
    }
  });

  it("maps environment variables to flat config keys", () => {
    const env = {
      NEXUS_CORE: '{"name":"env-nexus","logLevel":"debug"}',
      NEXUS_FEATURE__ENABLED: "true",
      NEXUS_LIMIT__MAX: "42",
      NEXUS_RAW: "plain",
      OTHER_VALUE: "ignored",
      NEXUS_EMPTY: "",
    };
    const parsed = parseEnvConfig(env);
    assert.deepEqual(parsed, {
      core: { name: "env-nexus", logLevel: "debug" },
      "feature.enabled": true,
      "limit.max": 42,
      raw: "plain",
      empty: "",
    });
    assert.deepEqual(parseEnvConfig({ APP_X: "1" }, "APP_"), { x: 1 });
  });

  it("keeps lossy numeric-looking environment values as strings", () => {
    const parsed = parseEnvConfig({
      NEXUS_ID: "007",
      NEXUS_BIG: "9007199254740993",
      NEXUS_PORT: "8080",
      NEXUS_NEGATIVE: "-12",
      NEXUS_RATIO: "0.5",
      NEXUS_LEADING__DECIMAL: "05.5",
    });
    assert.deepEqual(parsed, {
      id: "007",
      big: "9007199254740993",
      port: 8080,
      negative: -12,
      ratio: 0.5,
      "leading.decimal": "05.5",
    });
  });
});
