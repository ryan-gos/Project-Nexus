import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compareSemVer, CONTRACT_VERSION, isSemVer, isVersionCompatible, parseSemVer } from "@nexus/contracts";

describe("semver helpers", () => {
  it("parses a valid version", () => {
    assert.deepEqual(parseSemVer("1.2.3"), { major: 1, minor: 2, patch: 3 });
  });

  it("rejects invalid versions", () => {
    assert.equal(isSemVer("1.2"), false);
    assert.equal(isSemVer("01.2.3"), false);
    assert.equal(isSemVer("1.2.3-beta"), false);
    assert.throws(() => parseSemVer("1.x.3"), RangeError);
  });

  it("compares versions", () => {
    assert.equal(compareSemVer("1.2.3", "1.2.4"), -1);
    assert.equal(compareSemVer("2.0.0", "1.9.9"), 1);
    assert.equal(compareSemVer("1.0.0", "1.0.0"), 0);
  });

  it("applies major-compatible forward compatibility", () => {
    assert.equal(isVersionCompatible("1.2.0", "1.3.0"), true);
    assert.equal(isVersionCompatible("1.2.0", "1.2.0"), true);
    assert.equal(isVersionCompatible("1.2.0", "1.1.9"), false);
    assert.equal(isVersionCompatible("1.2.0", "2.0.0"), false);
  });

  it("exposes a valid contract version", () => {
    assert.equal(isSemVer(CONTRACT_VERSION), true);
    assert.equal(CONTRACT_VERSION, "1.0.0");
  });
});
