import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type ModelMetadata,
  type ProviderAdapter,
  type ProviderRequest,
  type ProviderStreamEvent,
} from "@nexus/contracts";
import { CapabilitySet, ConfigService, EventBus, ProviderRegistry, ProviderRuntime } from "@nexus/core";
import { createLogger } from "@nexus/infrastructure";
import {
  createEchoProviderFactory,
  echoProviderDescriptor,
} from "../packages/cli/dist/providers/echo-provider.js";

const ECHO_ID = "echo.echo-provider";

function silentLogger() {
  return createLogger({ level: "fatal", sinks: [() => undefined] });
}

function makeRegistry(): ProviderRegistry {
  return new ProviderRegistry({
    logger: silentLogger(),
    config: new ConfigService({ env: {} }),
    events: new EventBus(),
  });
}

async function endToEnd(): Promise<{ registry: ProviderRegistry; runtime: ProviderRuntime }> {
  const registry = makeRegistry();
  registry.register(createEchoProviderFactory());
  const runtime = new ProviderRuntime({ registry });
  await runtime.createAdapter(ECHO_ID);
  await runtime.refreshModels(ECHO_ID);
  return { registry, runtime };
}

function request(providerId: string, modelId: string, content: string): ProviderRequest {
  return { model: { providerId, modelId }, messages: [{ role: "user", content }] };
}

describe("Wave 02-E reference echo provider: contract surface", () => {
  it("declares the documented descriptor and a chat.completion capability", () => {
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

  it("passes the real ProviderRegistry contract-version gate for 1.1.0 adapters", async () => {
    const factory = createEchoProviderFactory();
    assert.equal(factory.providerId, ECHO_ID);
    const registry = makeRegistry();
    registry.register(factory);
    const adapter = await registry.create(ECHO_ID);
    assert.equal(adapter.descriptor, echoProviderDescriptor);
    assert.equal(adapter.descriptor.contractVersion, "1.1.0");
    assert.ok(adapter.descriptor.capabilities.some((capability) => capability.id === "chat.completion"));
  });
});

describe("Wave 02-E reference echo provider: end-to-end runtime", () => {
  it("creates an adapter, refreshes the two deterministic models and exposes their metadata", async () => {
    const { runtime } = await endToEnd();
    const models = runtime.listModels(ECHO_ID);
    assert.equal(models.length, 2);
    const byId = new Map(models.map((model: ModelMetadata) => [model.modelId, model]));
    const small = byId.get("echo-small");
    const large = byId.get("echo-large");
    assert.ok(small !== undefined);
    assert.ok(large !== undefined);
    assert.equal(small.providerId, ECHO_ID);
    assert.equal(small.displayName, "Echo Small");
    assert.equal(small.contextWindow, 8192);
    assert.equal(small.maxOutputTokens, 1024);
    assert.equal(small.toolCalling, false);
    assert.equal(small.streaming, true);
    assert.equal(large.providerId, ECHO_ID);
    assert.equal(large.displayName, "Echo Large");
    assert.equal(large.contextWindow, 32768);
    assert.equal(large.maxOutputTokens, 4096);
    assert.equal(large.toolCalling, false);
    assert.equal(large.streaming, true);

    const adapter = await runtime.createAdapter(ECHO_ID);
    const direct = await adapter.listModels?.();
    assert.deepEqual(direct, models, "adapter.listModels matches the refreshed catalog");
    await runtime.disposeAdapter(ECHO_ID);
  });

  it("resolves routes and invokes deterministically with last-user echo, stop and char-count usage", async () => {
    const { runtime } = await endToEnd();
    runtime.setDefaultProvider(ECHO_ID);
    assert.deepEqual(runtime.resolveRoute(), { providerId: ECHO_ID, modelId: "echo-small" });
    assert.deepEqual(runtime.resolveRoute("echo.echo-provider/echo-large@fast"), {
      providerId: ECHO_ID,
      modelId: "echo-large",
      variant: "fast",
    });

    const routed = runtime.resolveRoute();
    const response = await runtime.invoke({
      model: routed,
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "first" },
        { role: "assistant", content: "ignored" },
        { role: "user", content: "hello world" },
      ],
    });
    assert.equal(response.content, "hello world");
    assert.equal(response.finishReason, "stop");
    assert.deepEqual(response.usage, { inputTokens: 11, outputTokens: 11, totalTokens: 22 });
    assert.deepEqual(response.model, { providerId: ECHO_ID, modelId: "echo-small" });

    const repeat = await runtime.invoke(request(ECHO_ID, "echo-small", "hello world"));
    assert.deepEqual(repeat, response, "responses are deterministic");

    const textParts = await runtime.invoke({
      model: { providerId: ECHO_ID, modelId: "echo-large" },
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "hi " },
            { type: "text", text: "there" },
          ],
        },
      ],
    });
    assert.equal(textParts.content, "hi there");
    assert.deepEqual(textParts.usage, { inputTokens: 8, outputTokens: 8, totalTokens: 16 });

    const noUser = await runtime.invoke({
      model: { providerId: ECHO_ID, modelId: "echo-small" },
      messages: [{ role: "assistant", content: "no user here" }],
    });
    assert.equal(noUser.content, "");
    assert.deepEqual(noUser.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0 });
    await runtime.disposeAdapter(ECHO_ID);
  });

  it("streams start -> deltas -> done whose concatenation and response match invoke", async () => {
    const { runtime } = await endToEnd();
    const req = request(ECHO_ID, "echo-large", "hello brave world");
    const events: ProviderStreamEvent[] = [];
    for await (const event of runtime.stream(req)) {
      events.push(event);
    }
    assert.equal(events[0]?.type, "start");
    assert.equal(events.at(-1)?.type, "done");
    assert.ok(
      events.every((event) => event.type !== "delta" || event.text.length > 0),
      "every delta carries text",
    );
    const start = events[0];
    assert.deepEqual(start, {
      type: "start",
      model: { providerId: ECHO_ID, modelId: "echo-large" },
    });
    const deltas = events.filter((event) => event.type === "delta");
    assert.ok(deltas.length > 0, "streaming emits at least one delta");
    const joined = deltas
      .map((event) => (event.type === "delta" ? event.text : ""))
      .join("");
    const direct = await runtime.invoke(req);
    assert.equal(joined, direct.content);
    assert.equal(events.at(-1)?.type, "done");
    const done = events.at(-1);
    if (done !== undefined && done.type === "done") {
      assert.deepEqual(done.response, direct);
    }

    const emptyTypes: string[] = [];
    for await (const event of runtime.stream(request(ECHO_ID, "echo-small", ""))) {
      emptyTypes.push(event.type);
    }
    assert.deepEqual(emptyTypes, ["start", "done"], "empty content yields no deltas");
    await runtime.disposeAdapter(ECHO_ID);
  });

  it("reports healthy with an ISO timestamp and disposes idempotently", async () => {
    const { runtime } = await endToEnd();
    const adapter: ProviderAdapter = await runtime.createAdapter(ECHO_ID);
    const health = await adapter.healthCheck?.();
    assert.equal(health?.status, "healthy");
    assert.equal(typeof health?.checkedAt, "string");
    assert.equal(new Date(health?.checkedAt ?? "").toISOString(), health?.checkedAt);

    await adapter.dispose?.();
    await adapter.dispose?.();
    assert.equal(await runtime.disposeAdapter(ECHO_ID), true);
    assert.equal(await runtime.disposeAdapter(ECHO_ID), false);
    assert.equal(runtime.hasAdapter(ECHO_ID), false);
  });
});
