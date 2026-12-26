import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CONTRACT_VERSION, type NexusEvent } from "@nexus/contracts";
import { EventBus } from "@nexus/core";
import { DiagnosticCollector } from "@nexus/infrastructure";

describe("EventBus", () => {
  it("emits versioned event envelopes", async () => {
    const bus = new EventBus({ source: "test.source" });
    const event = await bus.emit("demo.event", { value: 1 }, { correlationId: "corr-1", causationId: "cause-1" });
    assert.equal(event.type, "demo.event");
    assert.equal(event.source, "test.source");
    assert.equal(event.contractVersion, CONTRACT_VERSION);
    assert.deepEqual(event.payload, { value: 1 });
    assert.equal(event.correlationId, "corr-1");
    assert.equal(event.causationId, "cause-1");
    assert.equal(typeof event.id, "string");
    assert.equal(Number.isNaN(Date.parse(event.timestamp)), false);
    await assert.rejects(() => bus.emit("", null), /must not be empty/);
  });

  it("delivers to handlers in registration order and awaits async handlers", async () => {
    const bus = new EventBus();
    const order: string[] = [];
    bus.on("demo.*", () => {
      order.push("first");
    });
    bus.on("demo.event", async () => {
      await Promise.resolve();
      order.push("second");
    });
    bus.on("**", () => {
      order.push("third");
    });
    await bus.emit("demo.event", {});
    assert.deepEqual(order, ["first", "second", "third"]);
  });

  it("supports once, unsubscribe and off", async () => {
    const bus = new EventBus();
    const calls: string[] = [];
    bus.once("demo.event", () => {
      calls.push("once");
    });
    const unsubscribe = bus.on("demo.event", () => {
      calls.push("on");
    });
    await bus.emit("demo.event", 1);
    await bus.emit("demo.event", 2);
    assert.equal(bus.listenerCount("demo.event"), 1);
    unsubscribe();
    assert.equal(bus.listenerCount("demo.event"), 0);

    const handler = () => {
      calls.push("off");
    };
    bus.on("demo.event", handler);
    assert.equal(bus.listenerCount(), 1);
    bus.off("demo.event", handler);
    assert.equal(bus.listenerCount(), 0);
    await bus.emit("demo.event", 3);
    assert.deepEqual(calls, ["once", "on", "on"]);
  });

  it("isolates handler failures and reports them", async () => {
    const diagnostics = new DiagnosticCollector();
    const errors: string[] = [];
    const bus = new EventBus({
      diagnostics,
      onError: (error, event) => errors.push(`${event.type}:${error.code}`),
    });
    const seen: string[] = [];
    bus.on("demo.event", () => {
      throw new Error("handler failed");
    });
    bus.on("demo.event", () => {
      seen.push("still runs");
    });
    await assert.doesNotReject(() => bus.emit("demo.event", {}));
    assert.deepEqual(seen, ["still runs"]);
    assert.equal(diagnostics.count("error"), 1);
    assert.equal(errors[0], "demo.event:NEXUS_EVENT");
  });

  it("supports typed handlers via payload generics", async () => {
    interface Ping {
      n: number;
    }
    const bus = new EventBus();
    const received: number[] = [];
    bus.on<Ping>("typed.ping", (event: NexusEvent<Ping>) => {
      received.push(event.payload.n);
    });
    await bus.emit<Ping>("typed.ping", { n: 5 });
    assert.deepEqual(received, [5]);
  });
});
