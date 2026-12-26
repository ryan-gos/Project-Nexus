import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CoreEventTypes,
  ErrorCodes,
  NexusError,
  type Logger,
  type NexusEvent,
  type NexusModule,
  type ProviderAdapter,
  type ProviderDescriptor,
  type ProviderRequest,
} from "@nexus/contracts";
import {
  NexusKernel,
  PROVIDER_RUNTIME_MODULE_ID,
  PROVIDER_RUNTIME_SERVICE_KEY,
  ProviderRuntime,
  createKernelComposition,
  createProviderRuntimeModule,
  getProviderRuntime,
  type KernelOptions,
} from "@nexus/core";
import { createLogger } from "@nexus/infrastructure";

function silentLogger(): Logger {
  return createLogger({ level: "fatal", sinks: [() => undefined] });
}

function baseOptions(overrides: KernelOptions = {}): KernelOptions {
  return { logger: silentLogger(), configOptions: { env: {} }, ...overrides };
}

interface TrackedAdapter {
  adapter: ProviderAdapter;
  log: string[];
}

function trackedAdapter(id: string, log: string[], failDispose = false): TrackedAdapter {
  const descriptor: ProviderDescriptor = {
    id,
    name: "QA Provider " + id,
    version: "1.0.0",
    contractVersion: "1.1.0",
    capabilities: [{ id: "chat.completion", version: "1.0.0" }],
  };
  return {
    log,
    adapter: {
      descriptor,
      async listModels() {
        return [{ providerId: id, modelId: "m1" }];
      },
      async invoke() {
        return { content: "ok:" + id, finishReason: "stop" };
      },
      async dispose() {
        log.push("dispose:" + id);
        if (failDispose) throw new Error("adapter dispose boom: " + id);
      },
    },
  };
}

function registerProvider(kernel: NexusKernel, id: string, log: string[], failDispose = false): void {
  kernel.providers.register({
    providerId: id,
    create() {
      return trackedAdapter(id, log, failDispose).adapter;
    },
  });
}

function request(providerId: string, modelId: string): ProviderRequest {
  return { model: { providerId, modelId }, messages: [{ role: "user", content: "hello" }] };
}

function trackedModule(id: string, log: string[]): NexusModule {
  return {
    descriptor: { id, version: "1.0.0" },
    init() {
      log.push("init:" + id);
    },
    start() {
      log.push("start:" + id);
    },
    stop() {
      log.push("stop:" + id);
    },
    dispose() {
      log.push("dispose:" + id);
    },
  };
}

describe("Wave 02-C C2 QA: kernel-owned ProviderRuntime composition", () => {
  it("always exposes kernel.providerRuntime wired to kernel.providers and keeps the service key free by default", async () => {
    const log: string[] = [];
    const kernel = new NexusKernel(baseOptions());
    try {
      assert.ok(kernel.providerRuntime instanceof ProviderRuntime);
      assert.equal(
        kernel.services.has(PROVIDER_RUNTIME_SERVICE_KEY),
        false,
        "default construction must not publish nexus.core.providerRuntime (Wave 02-B baseline)",
      );
      assert.equal(kernel.services.has("nexus.core.providers"), true);
      assert.equal(kernel.services.get("nexus.core.providers"), kernel.providers);

      registerProvider(kernel, "qa.echo", log);
      const adapter = await kernel.providerRuntime.createAdapter("qa.echo");
      assert.equal(adapter.descriptor.id, "qa.echo");
      assert.equal(kernel.providerRuntime.hasAdapter("qa.echo"), true);
      assert.deepEqual(await kernel.providerRuntime.refreshModels("qa.echo"), [{ providerId: "qa.echo", modelId: "m1" }]);
      assert.deepEqual(kernel.providerRuntime.listModels("qa.echo"), [{ providerId: "qa.echo", modelId: "m1" }]);
      const response = await kernel.providerRuntime.invoke(request("qa.echo", "m1"));
      assert.equal(response.content, "ok:qa.echo");

      await kernel.stop();
      assert.equal(kernel.state, "stopped");
      assert.deepEqual(log, ["dispose:qa.echo"]);
      assert.equal(kernel.providerRuntime.hasAdapter("qa.echo"), false);
    } finally {
      if (kernel.state !== "stopped") await kernel.stop();
    }
  });

  it("publishes nexus.core.providerRuntime via KernelOptions.providerRuntime and createKernelComposition", () => {
    const optedIn = new NexusKernel(baseOptions({ providerRuntime: true }));
    assert.equal(optedIn.services.has(PROVIDER_RUNTIME_SERVICE_KEY), true);
    assert.equal(optedIn.services.get<ProviderRuntime>(PROVIDER_RUNTIME_SERVICE_KEY), optedIn.providerRuntime);
    assert.equal(getProviderRuntime(optedIn), optedIn.providerRuntime);

    const composed = createKernelComposition(baseOptions());
    assert.equal(composed.services.has(PROVIDER_RUNTIME_SERVICE_KEY), true);
    assert.equal(composed.services.get<ProviderRuntime>(PROVIDER_RUNTIME_SERVICE_KEY), composed.providerRuntime);
    assert.equal(getProviderRuntime(composed), composed.providerRuntime);
    assert.equal(composed.modules.ids().includes(PROVIDER_RUNTIME_MODULE_ID), false);
    assert.equal(composed.modules.ids().length, 0);

    const explicitFalse = createKernelComposition(baseOptions({ providerRuntime: false }));
    assert.equal(explicitFalse.services.has(PROVIDER_RUNTIME_SERVICE_KEY), false);
    assert.ok(explicitFalse.providerRuntime instanceof ProviderRuntime);
    assert.equal(getProviderRuntime(explicitFalse), explicitFalse.providerRuntime);
  });

  it("keeps the published instance identical across initialize/start/stop and leaves modules and health unchanged", async () => {
    const log: string[] = [];
    const kernel = createKernelComposition(baseOptions());
    try {
      const events: string[] = [];
      kernel.events.on("nexus.core.**", (event: NexusEvent) => {
        events.push(event.type);
      });
      kernel.register(trackedModule("qa.demo", log));
      registerProvider(kernel, "qa.provider", log);

      const published = kernel.providerRuntime;
      assert.equal(kernel.services.get<ProviderRuntime>(PROVIDER_RUNTIME_SERVICE_KEY), published);
      assert.equal(getProviderRuntime(kernel), published);

      await kernel.initialize();
      assert.deepEqual(kernel.health().modules.map((module) => module.id), ["qa.demo"]);
      assert.equal(kernel.services.get<ProviderRuntime>(PROVIDER_RUNTIME_SERVICE_KEY), published);

      await kernel.start();
      assert.equal(kernel.health().healthy, true);
      assert.equal(kernel.health().state, "running");
      assert.deepEqual(kernel.health().modules.map((module) => module.id), ["qa.demo"]);
      assert.equal(kernel.health().modules[0]?.state, "active");
      assert.deepEqual(kernel.modules.ids(), ["qa.demo"]);
      assert.equal(kernel.modules.has(PROVIDER_RUNTIME_MODULE_ID), false);
      assert.equal(kernel.services.get<ProviderRuntime>(PROVIDER_RUNTIME_SERVICE_KEY), published);

      await kernel.providerRuntime.createAdapter("qa.provider");
      await kernel.stop();

      assert.deepEqual(log, ["init:qa.demo", "start:qa.demo", "stop:qa.demo", "dispose:qa.demo", "dispose:qa.provider"]);
      assert.equal(kernel.state, "stopped");
      assert.equal(kernel.health().state, "stopped");
      assert.equal(kernel.health().healthy, false);
      assert.deepEqual(kernel.health().modules.map((module) => module.id), ["qa.demo"]);
      assert.equal(kernel.modules.has(PROVIDER_RUNTIME_MODULE_ID), false);
      assert.equal(kernel.services.get<ProviderRuntime>(PROVIDER_RUNTIME_SERVICE_KEY), published);
      assert.equal(getProviderRuntime(kernel), published);
      assert.equal(events.filter((type) => type === CoreEventTypes.ModuleRegistered).length, 1);
      assert.equal(events.at(-1), CoreEventTypes.KernelStopped);

      // Double stop is a no-op: no second adapter disposal and no second stop event.
      const eventCount = events.length;
      await kernel.stop();
      assert.deepEqual(log, ["init:qa.demo", "start:qa.demo", "stop:qa.demo", "dispose:qa.demo", "dispose:qa.provider"]);
      assert.equal(events.length, eventCount);
      assert.equal(kernel.state, "stopped");
    } finally {
      if (kernel.state !== "stopped") await kernel.stop();
    }
  });

  it("stops modules and disposes each provider adapter exactly once when stopped from created", async () => {
    const log: string[] = [];
    const kernel = createKernelComposition(baseOptions());
    try {
      registerProvider(kernel, "qa.alpha", log);
      registerProvider(kernel, "qa.beta", log);
      await kernel.providerRuntime.createAdapter("qa.alpha");
      await kernel.providerRuntime.createAdapter("qa.beta");
      assert.equal(kernel.state, "created");

      await kernel.stop();
      assert.equal(kernel.state, "stopped");
      assert.deepEqual([...log].sort(), ["dispose:qa.alpha", "dispose:qa.beta"]);
      assert.equal(log.length, 2);
      assert.equal(kernel.providerRuntime.hasAdapter("qa.alpha"), false);
      assert.equal(kernel.providerRuntime.hasAdapter("qa.beta"), false);

      await kernel.stop();
      assert.equal(log.length, 2, "double stop must not dispose adapters again");
    } finally {
      if (kernel.state !== "stopped") await kernel.stop();
    }
  });

  it("aggregates disposeAll failures into NEXUS_LIFECYCLE, captures diagnostics and still ends stopped", async () => {
    const kernel = createKernelComposition(baseOptions());
    try {
      registerProvider(kernel, "qa.bad", [], true);
      await kernel.initialize();
      await kernel.start();
      await kernel.providerRuntime.createAdapter("qa.bad");

      await assert.rejects(
        () => kernel.stop(),
        (error: unknown) => {
          assert.ok(error instanceof NexusError);
          assert.equal(error.code, ErrorCodes.LIFECYCLE);
          const details = error.details as {
            errors?: Array<{ code?: string; message?: string; details?: Record<string, unknown> }>;
          };
          assert.equal(details.errors?.length, 1);
          assert.equal(details.errors?.[0]?.code, ErrorCodes.PROVIDER);
          assert.equal(details.errors?.[0]?.details?.category, "provider-failed");
          assert.match(details.errors?.[0]?.message ?? "", /Failed to dispose 1 provider adapter\(s\): qa\.bad/);
          return true;
        },
      );
      assert.equal(kernel.state, "stopped");
      assert.equal(kernel.providerRuntime.hasAdapter("qa.bad"), false);
      assert.ok(kernel.diagnostics.count("error") >= 1, "dispose failure must be captured in diagnostics");
      assert.ok(kernel.diagnostics.list().length >= 1);

      await kernel.stop();
      assert.equal(kernel.state, "stopped");
    } finally {
      if (kernel.state !== "stopped") await kernel.stop().catch(() => undefined);
    }
  });

  it("aggregates module stop failures and adapter dispose failures together in lifecycle order", async () => {
    const log: string[] = [];
    const kernel = createKernelComposition(baseOptions());
    try {
      kernel.register({
        descriptor: { id: "qa.failing-module", version: "1.0.0" },
        stop() {
          log.push("stop:qa.failing-module");
          throw new Error("module stop boom");
        },
      });
      registerProvider(kernel, "qa.bad", log, true);
      await kernel.initialize();
      await kernel.start();
      await kernel.providerRuntime.createAdapter("qa.bad");

      await assert.rejects(
        () => kernel.stop(),
        (error: unknown) => {
          assert.ok(error instanceof NexusError);
          assert.equal(error.code, ErrorCodes.LIFECYCLE);
          const details = error.details as { errors?: Array<{ code?: string }> };
          assert.deepEqual(details.errors?.map((entry) => entry.code), [ErrorCodes.MODULE, ErrorCodes.PROVIDER]);
          return true;
        },
      );
      assert.equal(kernel.state, "stopped");
      assert.equal(kernel.moduleState("qa.failing-module"), "failed");
      assert.deepEqual(log, ["stop:qa.failing-module", "dispose:qa.bad"]);
    } finally {
      if (kernel.state !== "stopped") await kernel.stop().catch(() => undefined);
    }
  });

  it("keeps createProviderRuntimeModule available as an explicit non-default composition mode", async () => {
    const log: string[] = [];
    const kernel = new NexusKernel(baseOptions());
    try {
      assert.equal(kernel.services.has(PROVIDER_RUNTIME_SERVICE_KEY), false);
      registerProvider(kernel, "qa.custom", log);
      const runtime = new ProviderRuntime({ registry: kernel.providers });
      kernel.register(createProviderRuntimeModule(runtime));
      await kernel.initialize();
      await kernel.start();
      assert.equal(kernel.services.get<ProviderRuntime>(PROVIDER_RUNTIME_SERVICE_KEY), runtime);
      assert.equal(getProviderRuntime(kernel), runtime);
      await runtime.createAdapter("qa.custom");
      assert.equal(kernel.providerRuntime.hasAdapter("qa.custom"), false, "kernel runtime is separate from the module runtime");

      await kernel.stop();
      assert.deepEqual(log, ["dispose:qa.custom"]);
      assert.equal(kernel.state, "stopped");
    } finally {
      if (kernel.state !== "stopped") await kernel.stop().catch(() => undefined);
    }
  });
});
