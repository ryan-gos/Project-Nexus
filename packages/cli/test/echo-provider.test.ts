import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type Logger,
  type ModelMetadata,
  type ProviderRequest,
  type ProviderStreamEvent,
} from "@nexus/contracts";
import {
  CapabilitySet,
  NexusKernel,
  ProviderRuntime,
  type ProviderRuntimeRegistry,
} from "@nexus/core";
import { createLogger } from "@nexus/infrastructure";
import {
  createEchoProviderFactory,
  echoProviderDescriptor,
} from "../dist/providers/echo-provider.js";

const ECHO_ID = "echo.echo-provider";

function silentLogger(): Logger {
  return createLogger({ level: "fatal", sinks: [() => undefined] });
}

function makeKernel(): NexusKernel {
  return new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
}

function request(modelId: string, content: string | readonly { type: "text"; text: string }[]): ProviderRequest {
  return {
    model: { providerId: ECHO_ID, modelId },
    messages: [{ role: "user", content }],
  };
}

async function endToEndRuntime(): Promise<{ kernel: NexusKernel; runtime: ProviderRuntime }> {
  const kernel = makeKernel();
  kernel.providers.register(createEchoProviderFactory());
  const runtime = new ProviderRuntime({ registry: kernel.providers });
  await runtime.createAdapter(ECHO_ID);
  await runtime.refreshModels(ECHO_ID);
  return { kernel, runtime };
}

describe("echo reference provider contract surface", () => {
  it("exposes the required descriptor and valid provider id", () => {
    assert.equal(echoProviderDescriptor.id, ECHO_ID);
    assert.equal(echoProviderDescriptor.name, "Echo (reference provider)");
    assert.equal(echoProviderDescriptor.version, "1.0.0");
    assert.equal(echoProviderDescriptor.contractVersion, "1.1.0");
    assert.deepEqual(echoProviderDescriptor.capabilities, [
      { id: "chat.completion", version: "1.0.0" },
      { id: "tools", version: "1.0.0", optional: true },
      { id: "streaming", version: "1.0.0", optional: true },
    ]);

    const capabilities = new CapabilitySet(echoProviderDescriptor.capabilities);
    assert.equal(capabilities.supports("chat.completion", "1.0.0"), true);
    assert.equal(capabilities.supports("tools"), true);
    assert.equal(capabilities.supports("streaming"), true);
    assert.equal(capabilities.supports("does.not.exist"), false);
    capabilities.require("chat.completion", "1.0.0");
  });

  it("factory creates adapters that pass the real ProviderRegistry contract gate", async () => {
    const factory = createEchoProviderFactory();
    assert.equal(factory.providerId, ECHO_ID);

    const kernel = makeKernel();
    kernel.providers.register(factory);
    const adapter = await kernel.providerRuntime.createAdapter(ECHO_ID);
    assert.equal(adapter.descriptor, echoProviderDescriptor);
    assert.equal(kernel.providerRuntime.hasAdapter(ECHO_ID), true);
    await kernel.stop();
  });
});

describe("echo reference provider runtime behavior", () => {
  it("lists two deterministic models through ProviderRuntime.refreshModels", async () => {
    const { kernel, runtime } = await endToEndRuntime();
    const models = runtime.listModels(ECHO_ID);
    assert.equal(models.length, 2);

    const small = models.find((model: ModelMetadata) => model.modelId === "echo-small");
    const large = models.find((model: ModelMetadata) => model.modelId === "echo-large");
    assert.ok(small !== undefined);
    assert.ok(large !== undefined);
    assert.equal(small.providerId, ECHO_ID);
    assert.equal(small.contextWindow, 8192);
    assert.equal(small.maxOutputTokens, 1024);
    assert.equal(small.toolCalling, false);
    assert.equal(small.streaming, true);
    assert.equal(large.contextWindow, 32768);
    assert.equal(large.maxOutputTokens, 4096);
    assert.equal(large.toolCalling, false);
    assert.equal(large.streaming, true);

    assert.deepEqual(await runtime.refreshModels(ECHO_ID), models);
    await kernel.stop();
  });

  it("invokes deterministically, echoing the last user message with stop and stable usage", async () => {
    const { kernel, runtime } = await endToEndRuntime();
    const first = await runtime.invoke({
      model: { providerId: ECHO_ID, modelId: "echo-small" },
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "first" },
        { role: "assistant", content: "ignored" },
        { role: "user", content: "hello world" },
      ],
    });
    assert.equal(first.content, "hello world");
    assert.equal(first.finishReason, "stop");
    assert.deepEqual(first.usage, { inputTokens: 11, outputTokens: 11, totalTokens: 22 });
    assert.deepEqual(first.model, { providerId: ECHO_ID, modelId: "echo-small" });

    const second = await runtime.invoke(request("echo-small", "hello world"));
    assert.deepEqual(second, first, "responses are deterministic");

    const parts = await runtime.invoke(
      request("echo-large", [
        { type: "text", text: "hi " },
        { type: "text", text: "there" },
      ]),
    );
    assert.equal(parts.content, "hi there");
    assert.deepEqual(parts.usage, { inputTokens: 8, outputTokens: 8, totalTokens: 16 });
    await kernel.stop();
  });

  it("streams start -> deltas that rebuild the content -> done matching the invoke response", async () => {
    const { kernel, runtime } = await endToEndRuntime();
    const req = request("echo-large", "hello brave world");
    const events: ProviderStreamEvent[] = [];
    for await (const event of runtime.stream(req)) {
      events.push(event);
    }
    assert.equal(events[0]?.type, "start");
    assert.equal(events.at(-1)?.type, "done");
    const deltas = events.filter((event) => event.type === "delta");
    assert.ok(deltas.length > 0, "streaming emits at least one delta");
    assert.ok(
      events.every((event) => event.type !== "delta" || event.text.length > 0),
      "every delta carries text",
    );
    const joined = deltas.map((event) => (event.type === "delta" ? event.text : "")).join("");
    const direct = await runtime.invoke(req);
    assert.equal(joined, direct.content);

    const start = events[0];
    assert.deepEqual(start, { type: "start", model: { providerId: ECHO_ID, modelId: "echo-large" } });
    const done = events.at(-1);
    assert.ok(done !== undefined && done.type === "done");
    if (done !== undefined && done.type === "done") {
      assert.deepEqual(done.response, direct);
    }

    const emptyEvents: string[] = [];
    for await (const event of runtime.stream(request("echo-small", ""))) {
      emptyEvents.push(event.type);
    }
    assert.deepEqual(emptyEvents, ["start", "done"], "empty content yields no deltas");
    await kernel.stop();
  });

  it("resolves routes through ProviderRuntime and reports healthy/disposable adapter", async () => {
    const { kernel, runtime } = await endToEndRuntime();
    runtime.setDefaultProvider(ECHO_ID);
    const route = runtime.resolveRoute();
    assert.deepEqual(route, { providerId: ECHO_ID, modelId: "echo-small" });
    const response = await runtime.invoke({ model: route, messages: [{ role: "user", content: "routed" }] });
    assert.equal(response.content, "routed");

    const adapter = await runtime.createAdapter(ECHO_ID);
    const health = await adapter.healthCheck?.();
    assert.equal(health?.status, "healthy");
    assert.ok(typeof health?.checkedAt === "string");
    assert.equal(new Date(health?.checkedAt ?? "").toISOString(), health?.checkedAt);

    await adapter.dispose?.();
    await adapter.dispose?.();
    assert.equal(await runtime.disposeAdapter(ECHO_ID), true);
    assert.equal(runtime.hasAdapter(ECHO_ID), false);
    await kernel.stop();
  });

  it("works through the real ProviderRegistry directly", async () => {
    const kernel = makeKernel();
    kernel.providers.register(createEchoProviderFactory());
    const registry: ProviderRuntimeRegistry = kernel.providers;
    assert.equal(registry.has(ECHO_ID), true);
    const adapter = await registry.create(ECHO_ID);
    const models = await adapter.listModels?.();
    assert.deepEqual(
      models?.map((model) => model.modelId),
      ["echo-small", "echo-large"],
    );
    const response = await adapter.invoke?.(request("echo-small", "direct"));
    assert.equal(response?.content, "direct");
    await kernel.stop();
  });

  it("streams leading and trailing whitespace so deltas reconstruct the content exactly", async () => {
    const { kernel, runtime } = await endToEndRuntime();
    const content = "  hi   there ";
    const response = await runtime.invoke(request("echo-small", content));
    assert.equal(response.content, content);

    const deltas: string[] = [];
    for await (const event of runtime.stream(request("echo-small", content))) {
      if (event.type === "delta") deltas.push(event.text);
    }
    assert.equal(deltas.join(""), content, "streamed deltas must join back to the exact content");
    assert.ok(deltas.some((chunk) => chunk.startsWith("  ")), "leading whitespace must be streamed");
    await kernel.stop();
  });
});
