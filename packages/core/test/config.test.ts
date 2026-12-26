import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConfigError, ValidationError, type ConfigSectionDefinition } from "@nexus/contracts";
import { ConfigService, coreConfigDefinition } from "@nexus/core";
import { ConfigStore } from "@nexus/infrastructure";

describe("ConfigService", () => {
  it("merges defaults, store and environment in precedence order", () => {
    const store = new ConfigStore({ values: { "core.name": "store", limit: 5 } });
    const config = new ConfigService({
      defaults: { core: { name: "default" }, limit: 1, onlyDefault: "yes" },
      store,
      env: { NEXUS_LIMIT: "9", NEXUS_CORE: '{"name":"env","logLevel":"debug"}' },
    });
    assert.equal(config.get("limit"), 9);
    assert.deepEqual(config.get("core"), { name: "env", logLevel: "debug" });
    assert.equal(config.get("onlyDefault"), "yes");
    assert.equal(config.get("missing"), undefined);
    assert.equal(config.has("onlyDefault"), true);
    assert.equal(config.has("missing"), false);
    assert.deepEqual(config.snapshot().sources, ["defaults", "store", "env"]);
    assert.equal(config.snapshot().schemaVersion, "1.0.0");
  });

  it("requires present keys and validates writes", () => {
    const config = new ConfigService({ defaults: { present: true }, env: {} });
    assert.equal(config.require("present"), true);
    assert.throws(
      () => config.require("absent"),
      (error: unknown) => error instanceof ConfigError && error.code === "NEXUS_CONFIG",
    );
    assert.throws(() => config.set("bad key", 1), ValidationError);
    config.set("runtime.value", 42);
    assert.equal(config.get("runtime.value"), 42);
  });

  it("validates and caches typed sections", () => {
    const config = new ConfigService({
      defaults: { core: { name: "nexus", logLevel: "debug" } },
      env: {},
    });
    const section = config.section(coreConfigDefinition);
    assert.deepEqual(section, { name: "nexus", logLevel: "debug" });
    assert.equal(config.section(coreConfigDefinition), section);

    const conflicting: ConfigSectionDefinition<{ name: string; logLevel: string }> = {
      key: "core",
      version: "2.0.0",
      validate: (value) => ({ ok: true, value: value as { name: string; logLevel: string } }),
    };
    assert.throws(() => config.section(conflicting), /already validated|validated as version/);
  });

  it("reports validation issues for invalid sections", () => {
    const config = new ConfigService({ defaults: { core: { name: "", logLevel: "loud" } }, env: {} });
    const checked = config.checkSection(coreConfigDefinition);
    assert.equal(checked.ok, false);
    assert.throws(
      () => config.section(coreConfigDefinition),
      (error: unknown) => {
        if (!(error instanceof ConfigError)) return false;
        const issues = (error.details as { issues?: { path: string }[] } | undefined)?.issues ?? [];
        return issues.some((issue) => issue.path === "core.logLevel") && issues.some((issue) => issue.path === "core.name");
      },
    );
    const nonObject = new ConfigService({ defaults: { core: "invalid" }, env: {} });
    assert.equal(nonObject.checkSection(coreConfigDefinition).ok, false);
  });

  it("uses default core settings when the section is absent", () => {
    const config = new ConfigService({ env: {} });
    assert.deepEqual(config.section(coreConfigDefinition), { name: "nexus", logLevel: "info" });
  });

  it("invalidates cached sections when a value is set", () => {
    const config = new ConfigService({ defaults: { core: { name: "a", logLevel: "info" } }, env: {} });
    assert.equal(config.section(coreConfigDefinition).name, "a");
    config.set("core", { name: "b", logLevel: "warn" });
    assert.equal(config.section(coreConfigDefinition).name, "b");
  });

  it("assembles typed sections from flat dotted keys and invalidates them on set", () => {
    const store = new ConfigStore({ values: { "core.name": "from-store", "core.logLevel": "debug" } });
    const config = new ConfigService({ defaults: { core: { name: "default", logLevel: "info" } }, store, env: {} });
    assert.equal(config.get("core.name"), "from-store");
    assert.deepEqual(config.section(coreConfigDefinition), { name: "from-store", logLevel: "debug" });
    config.set("core.logLevel", "warn");
    assert.deepEqual(config.section(coreConfigDefinition), { name: "from-store", logLevel: "warn" });
    const withDefaults = new ConfigService({ defaults: { core: { name: "whole", logLevel: "error" } }, store, env: {} });
    assert.deepEqual(withDefaults.section(coreConfigDefinition), { name: "from-store", logLevel: "debug" });
    const withEnv = new ConfigService({
      defaults: { core: { name: "whole", logLevel: "error" } },
      store,
      env: { NEXUS_CORE: '{"name":"env","logLevel":"warn"}' },
    });
    assert.deepEqual(withEnv.section(coreConfigDefinition), { name: "env", logLevel: "warn" });
  });
});
