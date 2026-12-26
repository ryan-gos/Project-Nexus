import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConfigError, ErrorCodes, NexusError, NotFoundError, toNexusError, ValidationError } from "@nexus/contracts";

describe("error model", () => {
  it("creates typed errors with stable codes", () => {
    const error = new NotFoundError("missing thing", { details: { id: "x" } });
    assert.ok(error instanceof Error);
    assert.ok(error instanceof NexusError);
    assert.equal(error.name, "NotFoundError");
    assert.equal(error.code, ErrorCodes.NOT_FOUND);
    assert.deepEqual(error.details, { id: "x" });
    assert.equal(error.retryable, false);
  });

  it("serializes details, cause and stack", () => {
    const root = new ValidationError("bad field", { details: { field: "name" } });
    const wrapper = new ConfigError("config invalid", { cause: root, retryable: true, moduleId: "core.config" });
    const json = wrapper.toJSON();
    assert.equal(json.name, "ConfigError");
    assert.equal(json.code, ErrorCodes.CONFIG);
    assert.equal(json.retryable, true);
    assert.equal(json.moduleId, "core.config");
    assert.equal(json.cause?.code, ErrorCodes.VALIDATION);
    assert.deepEqual(json.cause?.details, { field: "name" });
    assert.equal(typeof json.stack, "string");
  });

  it("normalizes unknown thrown values", () => {
    const fromError = toNexusError(new Error("boom"), ErrorCodes.DATABASE);
    assert.equal(fromError.code, ErrorCodes.DATABASE);
    assert.equal(fromError.message, "boom");
    assert.ok(fromError.cause instanceof Error);

    const fromString = toNexusError("plain failure");
    assert.equal(fromString.code, ErrorCodes.UNKNOWN);
    assert.equal(fromString.message, "plain failure");

    const existing = new ValidationError("already typed");
    assert.equal(toNexusError(existing), existing);
    assert.equal(NexusError.is(existing), true);
    assert.equal(NexusError.is({ code: "NEXUS_UNKNOWN" }), false);
  });

  it("preserves JSON round-trip", () => {
    const error = new NexusError("wrapped", { code: ErrorCodes.EVENT, details: { n: 1 } });
    const parsed = JSON.parse(JSON.stringify(error.toJSON()));
    assert.equal(parsed.code, ErrorCodes.EVENT);
    assert.deepEqual(parsed.details, { n: 1 });
  });
});
