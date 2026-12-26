import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CONTRACT_VERSION,
  CoreEventTypes,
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

function kernelOptions(overrides: KernelOptions = {}): KernelOptions {
  return { logger: silentLogger(), configOptions: { env: {} }, providerRuntime: true, ...overrides };
}

function adapterOf(id: string, log: string[] = [], failDispose = false): ProviderAdapter {
  const descriptor: ProviderDescriptor = {
    id,
    name: "Provider " + id,
    version: "1.0.0",
    contractVersion: CONTRACT_VERSION,
    capabilities: [{ id: "chat.completion", version: "1.0.0" }],
  };
  return {
    descriptor,
    async listModels() {
      return [{ providerId: id, modelId: "m1" }];
    },
    async invoke() {
      return { content: "ok:" + id, finishReason: "stop" };
    },
    dispose() {
      log.push("dispose:adapter");
      if (failDispose) throw new Error("adapter dispose boom");
    },
  };
}

function registerProvider(kernel: NexusKernel, id: string, log: string[] = [], failDispose = false): void {
  kernel.providers.register({
    providerId: id,
    create() {
      return adapterOf(id, log, failDispose);
    },
  });
}

function request(providerId: string, modelId: string): ProviderRequest {
  return { model: { providerId, modelId }, messages: [{ role: "user", content: "hello" }] };
}

function makeModule(id: string, log: string[]): NexusModule {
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

describe("Wave 02-C C2: NexusKernel ProviderRuntime composition", () => {
  it("exposes a kernel-owned ProviderRuntime and publishes the service only when opted in", () => {
    const defaultKernel = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
    assert.ok(defaultKernel.providerRuntime instanceof ProviderRuntime);
    assert.equal(
      defaultKernel.services.has(PROVIDER_RUNTIME_SERVICE_KEY),
      false,
      "default construction keeps the wave-02b service key free (existing tests rely on it)",
    );

    const kernel = new NexusKernel(kernelOptions());
    assert.ok(kernel.providerRuntime instanceof ProviderRuntime);
    assert.equal(kernel.services.has(PROVIDER_RUNTIME_SERVICE_KEY), true);
    assert.equal(kernel.services.get<ProviderRuntime>(PROVIDER_RUNTIME_SERVICE_KEY), kernel.providerRuntime);
    assert.equal(getProviderRuntime(kernel), kernel.providerRuntime);
  });

  it("keeps the same service instance before and after initialize/start/stop", async () => {
    const kernel = new NexusKernel(kernelOptions());
    assert.equal(kernel.services.get<ProviderRuntime>(PROVIDER_RUNTIME_SERVICE_KEY), kernel.providerRuntime);
    await kernel.initialize();
    assert.equal(kernel.services.get<ProviderRuntime>(PROVIDER_RUNTIME_SERVICE_KEY), kernel.providerRuntime);
    await kernel.start();
    assert.equal(kernel.services.get<ProviderRuntime>(PROVIDER_RUNTIME_SERVICE_KEY), kernel.providerRuntime);
    await kernel.stop();
    assert.equal(kernel.services.get<ProviderRuntime>(PROVIDER_RUNTIME_SERVICE_KEY), kernel.providerRuntime);
    assert.equal(kernel.state, "stopped");
  });

  it("creates, lists and invokes adapters through the real ProviderRegistry", async () => {
    const kernel = new NexusKernel(kernelOptions());
    registerProvider(kernel, "echo");

    const adapter = await kernel.providerRuntime.createAdapter("echo");
    assert.equal(adapter.descriptor.id, "echo");
    assert.equal(kernel.providerRuntime.hasAdapter("echo"), true);
    assert.deepEqual(await kernel.providerRuntime.refreshModels("echo"), [{ providerId: "echo", modelId: "m1" }]);
    assert.deepEqual(kernel.providerRuntime.listModels("echo"), [{ providerId: "echo", modelId: "m1" }]);

    const response = await kernel.providerRuntime.invoke(request("echo", "m1"));
    assert.equal(response.content, "ok:echo");
    await kernel.stop();
    assert.equal(kernel.providerRuntime.hasAdapter("echo"), false);
  });

  it("stops and disposes modules before disposing provider adapters and adds no module rows", async () => {
    const log: string[] = [];
    const kernel = new NexusKernel(kernelOptions());
    const events: string[] = [];
    kernel.events.on("nexus.core.**", (event: NexusEvent) => {
      events.push(event.type);
    });
    kernel.register(makeModule("demo", log));
    registerProvider(kernel, "echo", log);

    await kernel.initialize();
    await kernel.start();
    assert.equal(kernel.health().healthy, true);
    assert.deepEqual(
      kernel.health().modules.map((module) => module.id),
      ["demo"],
    );
    assert.deepEqual(kernel.modules.ids(), ["demo"]);
    assert.equal(kernel.modules.has(PROVIDER_RUNTIME_MODULE_ID), false);

    await kernel.providerRuntime.createAdapter("echo");
    await kernel.stop();

    assert.deepEqual(log, ["init:demo", "start:demo", "stop:demo", "dispose:demo", "dispose:adapter"]);
    assert.equal(kernel.modules.has(PROVIDER_RUNTIME_MODULE_ID), false);
    assert.equal(kernel.health().modules.length, 1);
    assert.equal(events.filter((type) => type === CoreEventTypes.ModuleRegistered).length, 1);
    assert.equal(events.at(-1), CoreEventTypes.KernelStopped);
  });

  it("disposes all adapters exactly once across a double stop", async () => {
    const log: string[] = [];
    const kernel = new NexusKernel(kernelOptions());
    registerProvider(kernel, "acme", log);
    await kernel.providerRuntime.createAdapter("acme");
    await kernel.stop();
    assert.deepEqual(log, ["dispose:adapter"]);
    await kernel.stop();
    assert.deepEqual(log, ["dispose:adapter"]);
    assert.equal(kernel.state, "stopped");
  });

  it("disposes adapters created after construction when stopped from the created state", async () => {
    const log: string[] = [];
    const kernel = new NexusKernel(kernelOptions());
    registerProvider(kernel, "acme", log);
    await kernel.providerRuntime.createAdapter("acme");
    assert.equal(kernel.state, "created");

    await kernel.stop();
    assert.deepEqual(log, ["dispose:adapter"]);
    assert.equal(kernel.state, "stopped");
    assert.equal(kernel.providerRuntime.hasAdapter("acme"), false);

    await kernel.stop();
    assert.deepEqual(log, ["dispose:adapter"]);
  });

  it("aggregates adapter dispose failures into the stop error and still reaches stopped", async () => {
    const kernel = new NexusKernel(kernelOptions());
    registerProvider(kernel, "acme", [], true);
    await kernel.initialize();
    await kernel.start();
    await kernel.providerRuntime.createAdapter("acme");

    await assert.rejects(
      () => kernel.stop(),
      (error: unknown) => {
        assert.ok(error instanceof NexusError);
        assert.equal(error.code, "NEXUS_LIFECYCLE");
        const details = error.details as { errors?: { code?: string; message?: string; details?: { category?: string } }[] };
        assert.equal(details.errors?.length, 1);
        assert.equal(details.errors?.[0]?.code, "NEXUS_PROVIDER");
        assert.match(details.errors?.[0]?.message ?? "", /Failed to dispose 1 provider adapter\(s\): acme/);
        assert.equal(details.errors?.[0]?.details?.category, "provider-failed");
        return true;
      },
    );
    assert.equal(kernel.state, "stopped");
    assert.equal(kernel.providerRuntime.hasAdapter("acme"), false);
    assert.ok(kernel.diagnostics.count("error") >= 1);
    assert.ok(kernel.diagnostics.list().length >= 1);

    // Stays stopped and idempotent after the failure.
    await kernel.stop();
    assert.equal(kernel.state, "stopped");
  });

  it("aggregates module stop failures and adapter dispose failures together", async () => {
    const kernel = new NexusKernel(kernelOptions());
    kernel.register({
      descriptor: { id: "bad.module", version: "1.0.0" },
      stop() {
        throw new Error("module stop boom");
      },
    });
    registerProvider(kernel, "acme", [], true);
    await kernel.initialize();
    await kernel.start();
    await kernel.providerRuntime.createAdapter("acme");

    await assert.rejects(
      () => kernel.stop(),
      (error: unknown) => {
        assert.ok(error instanceof NexusError);
        assert.equal(error.code, "NEXUS_LIFECYCLE");
        const details = error.details as { errors?: { code?: string }[] };
        assert.deepEqual(
          details.errors?.map((entry) => entry.code),
          ["NEXUS_MODULE", "NEXUS_PROVIDER"],
        );
        return true;
      },
    );
    assert.equal(kernel.state, "stopped");
    assert.equal(kernel.moduleState("bad.module"), "failed");
  });

  it("createKernelComposition enables the service and getProviderRuntime resolves it", async () => {
    const log: string[] = [];
    const kernel = createKernelComposition({ logger: silentLogger(), configOptions: { env: {} } });
    assert.equal(kernel.services.has(PROVIDER_RUNTIME_SERVICE_KEY), true);
    assert.equal(getProviderRuntime(kernel), kernel.providerRuntime);
    assert.equal(getProviderRuntime(kernel), kernel.services.get<ProviderRuntime>(PROVIDER_RUNTIME_SERVICE_KEY));

    registerProvider(kernel, "echo", log);
    await kernel.providerRuntime.createAdapter("echo");
    await kernel.stop();
    assert.deepEqual(log, ["dispose:adapter"]);
  });

  it("keeps createProviderRuntimeModule available as an explicit, non-default composition mode", async () => {
    const kernel = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
    assert.deepEqual(kernel.modules.ids(), []);
    assert.equal(kernel.services.has(PROVIDER_RUNTIME_SERVICE_KEY), false);

    const log: string[] = [];
    registerProvider(kernel, "acme", log);
    const runtime = new ProviderRuntime({ registry: kernel.providers });
    kernel.register(createProviderRuntimeModule(runtime));
    await kernel.initialize();
    await kernel.start();
    assert.equal(kernel.services.get<ProviderRuntime>(PROVIDER_RUNTIME_SERVICE_KEY), runtime);
    assert.equal(getProviderRuntime(kernel), runtime);
    await runtime.createAdapter("acme");
    await kernel.stop();
    assert.deepEqual(log, ["dispose:adapter"]);
    assert.equal(kernel.state, "stopped");
  });
});
