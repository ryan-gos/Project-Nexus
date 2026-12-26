import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConflictError, ModuleError, ValidationError, type NexusModule } from "@nexus/contracts";
import { ModuleRegistry } from "@nexus/core";

function moduleOf(id: string, dependencies?: string[]): NexusModule {
  return { descriptor: { id, version: "1.0.0", dependencies } };
}

describe("ModuleRegistry", () => {
  it("registers modules and resolves dependency order", () => {
    const registry = new ModuleRegistry();
    registry.register(moduleOf("core.alpha"));
    registry.register(moduleOf("core.beta"));
    registry.register(moduleOf("core.gamma", ["core.alpha"]));
    registry.register(moduleOf("core.delta", ["core.beta", "core.gamma"]));

    assert.deepEqual(
      registry.resolveOrder().map((module) => module.descriptor.id),
      ["core.alpha", "core.beta", "core.gamma", "core.delta"],
    );
    assert.deepEqual(registry.ids(), ["core.alpha", "core.beta", "core.gamma", "core.delta"]);
    assert.equal(registry.has("core.alpha"), true);
    assert.equal(registry.get("missing"), undefined);
    assert.equal(registry.require("core.alpha").descriptor.id, "core.alpha");
    assert.equal(registry.list().length, 4);
  });

  it("keeps registration order among independent modules", () => {
    const registry = new ModuleRegistry();
    registry.register(moduleOf("zeta"));
    registry.register(moduleOf("alpha", ["zeta"]));
    registry.register(moduleOf("beta"));
    assert.deepEqual(
      registry.resolveOrder().map((module) => module.descriptor.id),
      ["zeta", "alpha", "beta"],
    );
  });

  it("rejects duplicate and malformed registrations", () => {
    const registry = new ModuleRegistry();
    registry.register(moduleOf("core.alpha"));
    assert.throws(() => registry.register(moduleOf("core.alpha")), ConflictError);
    assert.throws(() => registry.register(moduleOf("Core.Alpha")), ValidationError);
    assert.throws(() => registry.register(moduleOf("core.beta", ["core.alpha", "core.alpha"])), ValidationError);
    assert.throws(
      () => registry.register({ descriptor: { id: "core.empty", version: "" } }),
      ValidationError,
    );
    assert.throws(
      () => registry.register(moduleOf("core.self", ["core.self"])),
      (error: unknown) => error instanceof ModuleError && /depend on itself/.test(error.message),
    );
  });

  it("rejects a module with a null descriptor as ValidationError", () => {
    const registry = new ModuleRegistry();
    assert.throws(
      () => registry.register({ descriptor: null } as unknown as NexusModule),
      ValidationError,
    );
    assert.equal(registry.list().length, 0);
  });

  it("requires dependencies to be registered first", () => {
    const registry = new ModuleRegistry();
    assert.throws(
      () => registry.register(moduleOf("core.beta", ["core.alpha"])),
      (error: unknown) => error instanceof ModuleError && /not registered/.test(error.message),
    );
  });

  it("reports missing modules and clears state", () => {
    const registry = new ModuleRegistry();
    registry.register(moduleOf("core.alpha"));
    assert.throws(() => registry.require("missing"), ModuleError);
    registry.clear();
    assert.equal(registry.list().length, 0);
  });
});
