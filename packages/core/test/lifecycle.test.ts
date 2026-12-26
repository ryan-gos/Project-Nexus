import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LifecycleError } from "@nexus/contracts";
import { LifecycleMachine, assertModuleTransition, canTransitionModule } from "@nexus/core";

describe("LifecycleMachine", () => {
  it("walks the full kernel lifecycle in order", () => {
    const machine = new LifecycleMachine();
    assert.equal(machine.state, "created");
    const transitions: string[] = [];
    machine.onChange((from, to) => transitions.push(`${from}->${to}`));

    machine.transition("initializing");
    machine.transition("initialized");
    machine.transition("starting");
    machine.transition("running");
    machine.transition("stopping");
    machine.transition("stopped");

    assert.equal(machine.state, "stopped");
    assert.deepEqual(transitions, [
      "created->initializing",
      "initializing->initialized",
      "initialized->starting",
      "starting->running",
      "running->stopping",
      "stopping->stopped",
    ]);
    assert.equal(machine.canTransition("initializing"), false);
  });

  it("rejects invalid transitions with LifecycleError", () => {
    const machine = new LifecycleMachine();
    assert.throws(
      () => machine.transition("running"),
      (error: unknown) => error instanceof LifecycleError && error.code === "NEXUS_LIFECYCLE",
    );
    machine.transition("initializing");
    assert.throws(() => machine.transition("running"), LifecycleError);
    machine.transition("failed");
    assert.equal(machine.state, "failed");
    machine.transition("stopping");
    machine.transition("stopped");
    assert.equal(machine.state, "stopped");
  });

  it("validates module transitions", () => {
    assert.equal(canTransitionModule("registered", "initializing"), true);
    assert.equal(canTransitionModule("active", "stopping"), true);
    assert.equal(canTransitionModule("stopped", "initializing"), false);
    assert.doesNotThrow(() => assertModuleTransition("demo", "initialized", "starting"));
    assert.throws(
      () => assertModuleTransition("demo", "registered", "active"),
      (error: unknown) => error instanceof LifecycleError && error.moduleId === "demo",
    );
  });
});
