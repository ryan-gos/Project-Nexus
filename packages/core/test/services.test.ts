import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConflictError, NotFoundError, ValidationError } from "@nexus/contracts";
import { ServiceContainer } from "@nexus/core";

describe("ServiceContainer", () => {
  it("registers, resolves and removes services", () => {
    const services = new ServiceContainer();
    services.register("demo.service", { value: 1 });
    assert.equal(services.has("demo.service"), true);
    assert.deepEqual(services.get<{ value: number }>("demo.service"), { value: 1 });
    assert.deepEqual(services.tryGet("demo.service"), { value: 1 });
    assert.equal(services.tryGet("missing"), undefined);
    assert.deepEqual(services.keys(), ["demo.service"]);
    assert.equal(services.unregister("demo.service"), true);
    assert.equal(services.unregister("demo.service"), false);
  });

  it("rejects duplicate, empty and missing services", () => {
    const services = new ServiceContainer();
    services.register("demo.service", 1);
    assert.throws(() => services.register("demo.service", 2), ConflictError);
    assert.throws(() => services.register("", 1), ValidationError);
    assert.throws(() => services.register("null.service", null), ValidationError);
    assert.throws(() => services.get("missing"), NotFoundError);
  });
});
