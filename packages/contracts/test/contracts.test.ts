import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ContractError,
  ContractRegistry,
  CoreEventTypes,
  DefaultCompatibilityMatrix,
  assertContractCompatible,
  defineCompatibilityMatrix,
  defineContract,
  evaluateCompatibility,
  eventMatches,
  findCompatibility,
  isSupportedVersion,
} from "@nexus/contracts";

describe("forward compatibility contracts", () => {
  it("evaluates compatibility results", () => {
    assert.deepEqual(evaluateCompatibility("1.2.0", "1.3.0"), {
      compatible: true,
      reason: "ok",
      requiredVersion: "1.2.0",
      providedVersion: "1.3.0",
    });
    assert.equal(evaluateCompatibility("1.2.0", "1.1.0").reason, "consumer-ahead");
    assert.equal(evaluateCompatibility("1.2.0", "2.0.0").reason, "major-mismatch");
    assert.equal(evaluateCompatibility("1.2", "1.2.0").reason, "invalid-version");
  });

  it("asserts compatibility with typed contract errors", () => {
    assert.doesNotThrow(() => assertContractCompatible("provider", "1.0.0", "1.4.0"));
    assert.throws(
      () => assertContractCompatible("provider", "1.0.0", "2.0.0"),
      (error: unknown) => error instanceof ContractError && error.code === "NEXUS_CONTRACT",
    );
  });

  it("defines contracts with validated metadata", () => {
    const contract = defineContract("events", "1.0.0", { deprecatedSince: "1.5.0" });
    assert.equal(contract.name, "events");
    assert.equal(contract.version, "1.0.0");
    assert.equal(contract.deprecatedSince, "1.5.0");
    assert.throws(() => defineContract("", "1.0.0"), ContractError);
    assert.throws(() => defineContract("events", "bad" as "1.0.0"), ContractError);
  });

  it("ships a compatibility matrix for all Wave 01 contracts", () => {
    for (const [name, version] of Object.entries(ContractRegistry)) {
      const entry = findCompatibility(DefaultCompatibilityMatrix, name, version);
      assert.ok(entry, `missing matrix entry for ${name}`);
      assert.equal(entry.status, "supported");
      assert.equal(isSupportedVersion(DefaultCompatibilityMatrix, name, version), true);
    }
    const matrix = defineCompatibilityMatrix([{ contract: "core", version: "1.0.0", status: "removed" }]);
    assert.equal(isSupportedVersion(matrix, "core", "1.0.0"), false);
    assert.equal(isSupportedVersion(matrix, "unknown", "1.0.0"), false);
  });
});

describe("event pattern matching", () => {
  it("matches exact types", () => {
    assert.equal(eventMatches(CoreEventTypes.ModuleStarted, "nexus.core.module.started"), true);
    assert.equal(eventMatches(CoreEventTypes.ModuleStarted, "nexus.core.module.stopped"), false);
  });

  it("supports single-segment and prefix wildcards", () => {
    assert.equal(eventMatches("nexus.core.module.*", "nexus.core.module.started"), true);
    assert.equal(eventMatches("nexus.core.module.*", "nexus.core.module"), false);
    assert.equal(eventMatches("nexus.core.**", "nexus.core.module.started"), true);
    assert.equal(eventMatches("nexus.core.**", "nexus.core"), true);
    assert.equal(eventMatches("nexus.core.**", "nexus.other.module.started"), false);
    assert.equal(eventMatches("*", "anything.at.all"), true);
    assert.equal(eventMatches("**", "anything.at.all"), true);
  });
});
