import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CONTRACT_VERSION,
  ContractError,
  ContractRegistry,
  DefaultCompatibilityMatrix,
  DomainContractRegistry,
  ErrorCodes,
  assertDomainContractCompatible,
  evaluateDomainCompatibility,
  findCompatibility,
  type CompatibilityEntry,
  type DomainCompatibilityReason,
  type DomainContractName,
} from "@nexus/contracts";

const DOMAINS: readonly DomainContractName[] = ["provider", "agent", "session"];

describe("domain contract versions", () => {
  it("ships 1.1.0 for the three domain contracts and keeps global and other contracts at 1.0.0", () => {
    assert.equal(CONTRACT_VERSION, "1.0.0");
    assert.equal(ContractRegistry.core, "1.0.0");
    assert.equal(ContractRegistry.core, CONTRACT_VERSION);
    for (const name of ["events", "config", "module", "workspace"] as const) {
      assert.equal(ContractRegistry[name], "1.0.0");
      const entry = findCompatibility(DefaultCompatibilityMatrix, name, "1.0.0");
      assert.ok(entry, "missing 1.0.0 matrix entry for " + name);
      assert.equal(entry.status, "supported");
    }
    for (const domain of DOMAINS) {
      assert.equal(ContractRegistry[domain], "1.1.0", "ContractRegistry." + domain + " must be 1.1.0");
      for (const version of ["1.0.0", "1.1.0"]) {
        const entries = DefaultCompatibilityMatrix.entries.filter(
          (entry) => entry.contract === domain && entry.version === version,
        );
        assert.equal(entries.length, 1, "expected exactly one matrix entry for " + domain + "@" + version);
        assert.equal(entries[0]?.status, "supported", domain + "@" + version + " must stay supported");
      }
    }
  });

  it("accepts supported domain versions and reports host and minimum supported versions", () => {
    for (const domain of DOMAINS) {
      for (const version of ["1.0.0", "1.1.0"]) {
        assert.deepEqual(evaluateDomainCompatibility(domain, version), {
          compatible: true,
          reason: "ok",
          providedVersion: version,
          hostVersion: "1.1.0",
          minSupportedVersion: "1.0.0",
        });
      }
    }
  });

  it("rejects incompatible versions deterministically across all three domains", () => {
    const cases: Array<[string, DomainCompatibilityReason]> = [
      ["1.2.0", "consumer-ahead"],
      ["1.9.9", "consumer-ahead"],
      ["2.0.0", "major-mismatch"],
      ["0.9.0", "provider-behind"],
      ["1.0.5", "unsupported"],
      ["1.1.1", "consumer-ahead"],
      ["", "invalid-version"],
      ["1.0", "invalid-version"],
      ["v1.0.0", "invalid-version"],
      ["1.0.0-beta", "invalid-version"],
    ];
    for (const domain of DOMAINS) {
      for (const [provided, reason] of cases) {
        const result = evaluateDomainCompatibility(domain, provided);
        assert.deepEqual(
          result,
          {
            compatible: false,
            reason,
            providedVersion: provided,
            hostVersion: "1.1.0",
            minSupportedVersion: "1.0.0",
          },
          domain + "@" + provided + " must be rejected as " + reason,
        );
      }
      assert.deepEqual(evaluateDomainCompatibility(domain, undefined as never), {
        compatible: false,
        reason: "invalid-version",
        providedVersion: "<missing>",
        hostVersion: "1.1.0",
        minSupportedVersion: "1.0.0",
      });
      assert.equal(evaluateDomainCompatibility(domain, null as never).reason, "invalid-version");
    }
  });

  it("keeps provider, agent and session compatibility independent", () => {
    assert.equal(evaluateDomainCompatibility("provider", "1.1.0").reason, "ok");
    assert.equal(evaluateDomainCompatibility("agent", "1.0.0").reason, "ok");
    assert.equal(evaluateDomainCompatibility("agent", "1.1.0").reason, "ok");
    assert.equal(evaluateDomainCompatibility("agent", "1.2.0").reason, "consumer-ahead");
    assert.equal(evaluateDomainCompatibility("session", "1.0.0").reason, "ok");
    assert.equal(evaluateDomainCompatibility("session", "1.1.0").reason, "ok");
    assert.equal(evaluateDomainCompatibility("session", "1.2.0").reason, "consumer-ahead");

    const providerOnly = new DomainContractRegistry([
      { contract: "provider", version: "1.1.0", status: "supported" },
    ]);
    assert.equal(providerOnly.evaluate("provider", "1.1.0").reason, "ok");
    assert.equal(providerOnly.evaluate("provider", "1.0.0").reason, "provider-behind");
    assert.equal(providerOnly.evaluate("agent", "1.1.0").reason, "unsupported");
    assert.equal(providerOnly.evaluate("session", "1.1.0").reason, "unsupported");

    const agentClone = providerOnly.clone();
    agentClone.register("agent", "1.0.0");
    agentClone.register("agent", "1.1.0");
    assert.equal(agentClone.evaluate("agent", "1.1.0").reason, "ok");
    assert.equal(agentClone.evaluate("provider", "1.1.0").reason, "ok");
    assert.equal(agentClone.evaluate("session", "1.1.0").reason, "unsupported");
    assert.equal(providerOnly.evaluate("agent", "1.1.0").reason, "unsupported");
  });

  it("handles removed, deprecated and missing matrix entries", () => {
    const withRemoved = new DomainContractRegistry([
      { contract: "provider", version: "1.0.0", status: "supported" },
      { contract: "provider", version: "1.1.0", status: "removed" },
    ]);
    assert.equal(withRemoved.evaluate("provider", "1.0.0").reason, "ok");
    assert.deepEqual(withRemoved.evaluate("provider", "1.1.0"), {
      compatible: false,
      reason: "unsupported",
      providedVersion: "1.1.0",
      hostVersion: "1.1.0",
      minSupportedVersion: "1.0.0",
    });

    const deprecatedRegistry = new DomainContractRegistry([
      { contract: "session", version: "1.0.0", status: "deprecated" },
      { contract: "session", version: "1.1.0", status: "supported" },
    ]);
    assert.equal(deprecatedRegistry.resolve("session").minSupportedVersion, "1.0.0");
    assert.equal(deprecatedRegistry.evaluate("session", "1.0.0").reason, "ok");

    const empty = new DomainContractRegistry([]);
    assert.deepEqual(empty.resolve("agent"), {
      domain: "agent",
      hostVersion: "1.1.0",
      minSupportedVersion: undefined,
      entries: [],
    });
    assert.deepEqual(empty.evaluate("agent", "1.1.0"), {
      compatible: false,
      reason: "unsupported",
      providedVersion: "1.1.0",
      hostVersion: "1.1.0",
      minSupportedVersion: undefined,
    });
    assert.equal(empty.evaluate("agent", "2.0.0").reason, "major-mismatch");
  });

  it("asserts domain compatibility with typed contract errors and structured details", () => {
    for (const domain of DOMAINS) {
      assert.doesNotThrow(() => assertDomainContractCompatible(domain, "1.0.0"));
      assert.doesNotThrow(() => assertDomainContractCompatible(domain, "1.1.0"));
    }
    const cases: Array<[DomainContractName, string, DomainCompatibilityReason]> = [
      ["provider", "1.2.0", "consumer-ahead"],
      ["agent", "2.0.0", "major-mismatch"],
      ["session", "0.9.0", "provider-behind"],
      ["provider", "1.0.5", "unsupported"],
      ["session", "1.0", "invalid-version"],
    ];
    for (const [domain, provided, reason] of cases) {
      assert.throws(
        () => assertDomainContractCompatible(domain, provided),
        (error: unknown) => {
          if (!(error instanceof ContractError)) return false;
          assert.equal(error.code, ErrorCodes.CONTRACT);
          assert.equal(error.name, "ContractError");
          assert.match(error.message, new RegExp(domain));
          assert.match(error.message, new RegExp(provided.replace(/\./g, "\\.")));
          assert.match(error.message, /1\.1\.0/);
          assert.match(error.message, new RegExp(reason));
          assert.deepEqual(error.details, {
            domain,
            compatible: false,
            reason,
            providedVersion: provided,
            hostVersion: "1.1.0",
            minSupportedVersion: "1.0.0",
          });
          return true;
        },
      );
    }
  });
});

describe("DomainContractRegistry", () => {
  it("seeds from ContractRegistry and DefaultCompatibilityMatrix with list/resolve/find helpers", () => {
    const registry = new DomainContractRegistry();
    assert.equal(registry.list().length, 6);
    assert.deepEqual(
      registry.list("provider").map((entry) => entry.version).sort(),
      ["1.0.0", "1.1.0"],
    );
    assert.equal(registry.list("agent").every((entry) => entry.contract === "agent"), true);
    assert.equal(registry.find("agent", "1.1.0")?.status, "supported");
    assert.equal(registry.find("agent", "1.2.0"), undefined);
    assert.deepEqual(registry.resolve("provider"), {
      domain: "provider",
      hostVersion: "1.1.0",
      minSupportedVersion: "1.0.0",
      entries: [
        { contract: "provider", version: "1.0.0", status: "supported", since: "0.1.0" },
        { contract: "provider", version: "1.1.0", status: "supported", since: "0.1.0" },
      ],
    });
    assert.throws(() => registry.resolve("core" as never), ContractError);
    assert.throws(() => registry.list("bogus" as never), ContractError);
  });

  it("registers new versions on a fresh or cloned registry without mutating shared defaults", () => {
    const fresh = new DomainContractRegistry([]);
    const registered = fresh.register("provider", "1.1.0", { since: "0.1.0", notes: "additive" });
    assert.deepEqual(registered, {
      contract: "provider",
      version: "1.1.0",
      status: "supported",
      since: "0.1.0",
      notes: "additive",
    });
    assert.equal(fresh.evaluate("provider", "1.1.0").reason, "ok");
    assert.equal(fresh.evaluate("provider", "1.0.0").reason, "provider-behind");

    const clone = fresh.clone();
    clone.register("provider", "1.0.5");
    assert.equal(clone.evaluate("provider", "1.0.5").reason, "ok");
    assert.equal(clone.list("provider").length, 2);
    assert.equal(fresh.list("provider").length, 1);
    assert.equal(fresh.evaluate("provider", "1.0.5").reason, "provider-behind");

    const defaults = new DomainContractRegistry();
    assert.throws(() => defaults.register("provider", "1.1.0"), ContractError);
    assert.equal(defaults.list().length, 6);
    // The shared default registry used by evaluateDomainCompatibility is untouched.
    assert.equal(evaluateDomainCompatibility("provider", "1.0.0").reason, "ok");
    assert.equal(evaluateDomainCompatibility("provider", "1.1.0").reason, "ok");
  });

  it("rejects duplicate registrations, invalid domains, invalid versions and invalid statuses", () => {
    const registry = new DomainContractRegistry();
    assert.throws(
      () => registry.register("provider", "1.1.0"),
      (error: unknown) =>
        error instanceof ContractError &&
        error.details?.domain === "provider" &&
        error.details?.version === "1.1.0",
    );

    for (const badDomain of ["core", "events", "", undefined, null] as unknown[]) {
      assert.throws(() => registry.register(badDomain as never, "1.0.0"), ContractError);
    }
    for (const badVersion of ["", "1.0", "v1.0.0", "1.0.0-beta", undefined, null] as unknown[]) {
      assert.throws(() => registry.register("agent", badVersion as never), ContractError);
    }
    assert.throws(
      () => registry.register("agent", "1.0.0", { status: "unknown" as never }),
      ContractError,
    );
    assert.equal(registry.list().length, 6);

    const removed = new DomainContractRegistry([]);
    assert.deepEqual(removed.register("session", "1.0.0", { status: "removed" }), {
      contract: "session",
      version: "1.0.0",
      status: "removed",
    });
    assert.equal(removed.evaluate("session", "1.0.0").reason, "unsupported");
    assert.equal(removed.resolve("session").minSupportedVersion, undefined);

    const deprecated = new DomainContractRegistry([]);
    const entry: CompatibilityEntry = deprecated.register("agent", "1.0.0", { status: "deprecated" });
    assert.equal(entry.status, "deprecated");
    assert.equal(deprecated.evaluate("agent", "1.0.0").reason, "ok");
  });
});
