import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ContractError,
  CoreEventTypes,
  LifecycleError,
  ModuleError,
  NexusError,
  ValidationError,
  type NexusEvent,
  type NexusModule,
} from "@nexus/contracts";
import { NexusKernel } from "@nexus/core";
import { createLogger } from "@nexus/infrastructure";

function silentLogger() {
  return createLogger({ level: "fatal", sinks: [() => undefined] });
}

interface ModuleOptions {
  failInit?: boolean;
  failStart?: boolean;
  failStop?: boolean;
}

function makeModule(id: string, dependencies: string[], log: string[], options: ModuleOptions = {}): NexusModule {
  return {
    descriptor: { id, version: "1.0.0", dependencies },
    init() {
      log.push(`init:${id}`);
      if (options.failInit) throw new Error(`init ${id} failed`);
    },
    start() {
      log.push(`start:${id}`);
      if (options.failStart) throw new Error(`start ${id} failed`);
    },
    stop() {
      log.push(`stop:${id}`);
      if (options.failStop) throw new Error(`stop ${id} failed`);
    },
    dispose() {
      log.push(`dispose:${id}`);
    },
  };
}

describe("NexusKernel lifecycle", () => {
  it("initializes, starts and stops modules in dependency order", async () => {
    const log: string[] = [];
    const kernel = new NexusKernel({ logger: silentLogger() });
    kernel.register(makeModule("base", [], log));
    kernel.register(makeModule("feature", ["base"], log));

    assert.equal(kernel.state, "created");
    await kernel.initialize();
    assert.deepEqual(log, ["init:base", "init:feature"]);
    assert.equal(kernel.state, "initialized");
    assert.equal(kernel.moduleState("base"), "initialized");

    await kernel.start();
    assert.deepEqual(log.slice(2), ["start:base", "start:feature"]);
    assert.equal(kernel.state, "running");
    assert.equal(kernel.moduleState("feature"), "active");
    assert.equal(kernel.health().healthy, true);

    await kernel.stop();
    assert.deepEqual(log.slice(4), ["stop:feature", "dispose:feature", "stop:base", "dispose:base"]);
    assert.equal(kernel.state, "stopped");
    assert.equal(kernel.moduleState("base"), "stopped");
    assert.equal(kernel.health().healthy, false);

    await kernel.stop();
    assert.equal(kernel.state, "stopped");
  });

  it("emits kernel and module events in order", async () => {
    const log: string[] = [];
    const kernel = new NexusKernel({ logger: silentLogger() });
    const events: string[] = [];
    kernel.events.on("nexus.core.**", (event: NexusEvent) => {
      events.push(event.type);
    });
    kernel.register(makeModule("a", [], log));
    kernel.register(makeModule("b", ["a"], log));
    await kernel.initialize();
    await kernel.start();
    await kernel.stop();

    assert.deepEqual(events, [
      CoreEventTypes.ModuleRegistered,
      CoreEventTypes.ModuleRegistered,
      CoreEventTypes.KernelInitializing,
      CoreEventTypes.ModuleInitialized,
      CoreEventTypes.ModuleInitialized,
      CoreEventTypes.KernelInitialized,
      CoreEventTypes.KernelStarting,
      CoreEventTypes.ModuleStarted,
      CoreEventTypes.ModuleStarted,
      CoreEventTypes.KernelStarted,
      CoreEventTypes.KernelStopping,
      CoreEventTypes.ModuleStopping,
      CoreEventTypes.ModuleStopped,
      CoreEventTypes.ModuleStopping,
      CoreEventTypes.ModuleStopped,
      CoreEventTypes.KernelStopped,
    ]);
  });

  it("guards invalid lifecycle transitions", async () => {
    const kernel = new NexusKernel({ logger: silentLogger() });
    await assert.rejects(() => kernel.start(), LifecycleError);

    kernel.register(makeModule("a", [], []));
    await kernel.initialize();
    await assert.rejects(() => kernel.initialize(), LifecycleError);
    assert.throws(() => kernel.register(makeModule("late", [], [])), LifecycleError);
    assert.equal(kernel.health().healthy, false);
    await kernel.start();
    await assert.rejects(() => kernel.start(), LifecycleError);
    await kernel.stop();
    await assert.rejects(() => kernel.initialize(), LifecycleError);
    await assert.rejects(() => kernel.start(), LifecycleError);
  });

  it("can stop before initialization", async () => {
    const kernel = new NexusKernel({ logger: silentLogger() });
    await kernel.stop();
    assert.equal(kernel.state, "stopped");
    assert.equal(kernel.health().healthy, false);
  });

  it("marks the kernel failed when module init fails and still allows stop", async () => {
    const log: string[] = [];
    const kernel = new NexusKernel({ logger: silentLogger() });
    kernel.register(makeModule("a", [], log));
    kernel.register(makeModule("b", ["a"], log, { failInit: true }));
    kernel.register(makeModule("c", ["b"], log));
    const failed: NexusEvent[] = [];
    kernel.events.on("nexus.core.**", (event: NexusEvent) => {
      if (event.type.endsWith(".failed")) failed.push(event);
    });

    await assert.rejects(
      () => kernel.initialize(),
      (error: unknown) => error instanceof ModuleError && error.moduleId === "b" && error.code === "NEXUS_MODULE",
    );
    assert.equal(kernel.state, "failed");
    assert.equal(kernel.moduleState("a"), "initialized");
    assert.equal(kernel.moduleState("b"), "failed");
    assert.equal(kernel.moduleState("c"), "registered");
    assert.ok(failed.some((event) => event.type === CoreEventTypes.ModuleFailed));
    assert.ok(failed.some((event) => event.type === CoreEventTypes.KernelFailed));
    assert.equal(kernel.diagnostics.count("critical") >= 1, true);

    await kernel.stop();
    assert.equal(kernel.state, "stopped");
    assert.equal(kernel.moduleState("a"), "stopped");
    assert.equal(kernel.moduleState("b"), "stopped");
    assert.equal(kernel.moduleState("c"), "registered");
  });

  it("marks the kernel failed when module start fails", async () => {
    const log: string[] = [];
    const kernel = new NexusKernel({ logger: silentLogger() });
    kernel.register(makeModule("a", [], log));
    kernel.register(makeModule("b", ["a"], log, { failStart: true }));
    await kernel.initialize();
    await assert.rejects(
      () => kernel.start(),
      (error: unknown) => error instanceof ModuleError && error.moduleId === "b",
    );
    assert.equal(kernel.state, "failed");
    assert.equal(kernel.moduleState("a"), "active");
    assert.equal(kernel.moduleState("b"), "failed");
    await kernel.stop();
    assert.equal(kernel.state, "stopped");
    assert.equal(kernel.moduleState("a"), "stopped");
    assert.equal(kernel.moduleState("b"), "stopped");
  });

  it("continues stopping other modules and aggregates stop failures", async () => {
    const log: string[] = [];
    const kernel = new NexusKernel({ logger: silentLogger() });
    kernel.register(makeModule("a", [], log));
    kernel.register(makeModule("b", ["a"], log, { failStop: true }));
    await kernel.initialize();
    await kernel.start();

    await assert.rejects(
      () => kernel.stop(),
      (error: unknown) => {
        if (!(error instanceof Error)) return false;
        const details = (error as { details?: { errors?: unknown[] } }).details;
        return error.message.includes("1 error") && Array.isArray(details?.errors) && details.errors.length === 1;
      },
    );
    assert.equal(kernel.state, "stopped");
    assert.equal(kernel.moduleState("a"), "stopped");
    assert.equal(kernel.moduleState("b"), "failed");
    assert.ok(log.includes("stop:a"));
  });

  it("disposes modules even when stop fails and still aggregates the error", async () => {
    const log: string[] = [];
    const kernel = new NexusKernel({ logger: silentLogger() });
    kernel.register(makeModule("a", [], log, { failStop: true }));
    await kernel.initialize();
    await kernel.start();

    await assert.rejects(
      () => kernel.stop(),
      (error: unknown) => {
        if (!(error instanceof NexusError)) return false;
        const details = error.details as { errors?: { message?: string }[] } | undefined;
        return (
          error.code === "NEXUS_LIFECYCLE" &&
          Array.isArray(details?.errors) &&
          details.errors.length === 1 &&
          /stop a failed/.test(details.errors[0]?.message ?? "")
        );
      },
    );
    assert.deepEqual(log, ["init:a", "start:a", "stop:a", "dispose:a"]);
    assert.equal(kernel.state, "stopped");
    assert.equal(kernel.moduleState("a"), "failed");
  });

  it("rejects modules that require an incompatible contract version", () => {
    const kernel = new NexusKernel({ logger: silentLogger() });
    assert.throws(
      () => kernel.register({ descriptor: { id: "future.module", version: "1.0.0", contractVersion: "2.0.0" } }),
      ContractError,
    );
    assert.equal(kernel.modules.has("future.module"), false);
    assert.equal(kernel.moduleState("future.module"), undefined);
    assert.doesNotThrow(() =>
      kernel.register({ descriptor: { id: "ok.module", version: "1.0.0", contractVersion: "1.0.0" } }),
    );
    assert.equal(kernel.modules.has("ok.module"), true);
  });

  it("provides module context config, services and events", async () => {
    const observed: string[] = [];
    const kernel = new NexusKernel({
      logger: silentLogger(),
      configOptions: { defaults: { greeting: "hello" }, env: {} },
    });
    kernel.events.on("demo.module.ready", (event: NexusEvent<{ greeting: string }>) => {
      observed.push(event.payload.greeting);
    });
    kernel.register({
      descriptor: { id: "demo.module", version: "0.1.0" },
      init(context) {
        assert.equal(context.moduleId, "demo.module");
        assert.equal(context.config.get("greeting"), "hello");
        context.services.register("demo.service", { ready: true });
        context.metrics.increment("demo.init");
        context.logger.debug("demo init");
        void context.events.emit("demo.module.ready", { greeting: "hello" });
      },
    });

    await kernel.initialize();
    assert.deepEqual(observed, ["hello"]);
    assert.deepEqual(kernel.services.get<{ ready: boolean }>("demo.service"), { ready: true });
    assert.equal(kernel.services.get<unknown>("nexus.core.kernel"), kernel);
    assert.equal(kernel.services.has("nexus.core.workspaces"), true);
    assert.equal(kernel.services.has("nexus.core.providers"), true);
    assert.equal(kernel.metrics.snapshot().counters.some((entry) => entry.name === "demo.init"), true);
    const health = kernel.health();
    assert.equal(health.state, "initialized");
    assert.equal(health.name, "nexus");
    assert.equal(health.modules[0]?.id, "demo.module");
  });

  it("rejects a module with a null descriptor as ValidationError", () => {
    const kernel = new NexusKernel({ logger: silentLogger() });
    assert.throws(() => kernel.register({ descriptor: null } as unknown as NexusModule), ValidationError);
    assert.equal(kernel.modules.list().length, 0);
    assert.equal(kernel.moduleState("anything"), undefined);
  });

  it("reports a dispose failure once with its phase", async () => {
    const kernel = new NexusKernel({ logger: silentLogger() });
    kernel.register({
      descriptor: { id: "dispose.fails", version: "1.0.0" },
      stop() {
        // stop succeeds; only dispose throws
      },
      dispose() {
        throw new Error("dispose boom");
      },
    });
    await kernel.initialize();
    await kernel.start();
    await assert.rejects(
      () => kernel.stop(),
      (error: unknown) => {
        if (!(error instanceof NexusError)) return false;
        const details = error.details as { errors?: { message?: string; details?: { phase?: string } }[] } | undefined;
        const inner = details?.errors?.[0];
        return (
          inner?.message === 'Module "dispose.fails" failed during dispose: dispose boom' &&
          inner?.details?.phase === "dispose"
        );
      },
    );
    assert.equal(kernel.moduleState("dispose.fails"), "failed");
    assert.equal(kernel.state, "stopped");
  });

  it("aggregates stop and dispose failures into one error without duplicating the message", async () => {
    const kernel = new NexusKernel({ logger: silentLogger() });
    kernel.register({
      descriptor: { id: "both.fail", version: "1.0.0" },
      stop() {
        throw new Error("stop boom");
      },
      dispose() {
        throw new Error("dispose boom");
      },
    });
    await kernel.initialize();
    await kernel.start();
    await assert.rejects(
      () => kernel.stop(),
      (error: unknown) => {
        if (!(error instanceof NexusError)) return false;
        const details = error.details as { errors?: { message?: string; cause?: { message?: string } }[] } | undefined;
        const inner = details?.errors?.[0];
        return (
          inner?.message === 'Module "both.fail" failed during stop and dispose: stop boom; dispose boom' &&
          inner?.cause?.message === "stop boom"
        );
      },
    );
    assert.equal(kernel.moduleState("both.fail"), "failed");
  });

  it("derives the kernel name from core configuration", () => {
    const kernel = new NexusKernel({
      logger: silentLogger(),
      configOptions: { defaults: { core: { name: "configured", logLevel: "info" } }, env: {} },
    });
    assert.equal(kernel.name, "configured");
  });
});
