import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ProviderError,
  type Logger,
  type ProviderRequest,
  type ProviderResponse,
  type ProviderStreamEvent,
} from "@nexus/contracts";
import { ConfigService, EventBus, ProviderRegistry, ProviderRuntime, checkProviderAdapter } from "@nexus/core";
import { createLogger } from "@nexus/infrastructure";
import {
  createFixtureProviderFactory,
  fixtureProviderDescriptor,
  type ProviderFixture,
} from "../dist/providers/fixture-provider.js";

const FIXTURE_ID = "fixture.fixture-provider";

const smallModelRef = { providerId: FIXTURE_ID, modelId: "fixture-small" };
const parisResponse: ProviderResponse = {
  content: "Paris",
  finishReason: "stop",
  usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 },
  model: smallModelRef,
};
const parisStream: ProviderStreamEvent[] = [
  { type: "start", model: smallModelRef },
  { type: "delta", text: "Pa" },
  { type: "delta", text: "ris" },
  { type: "done", response: parisResponse },
];

const fixture: ProviderFixture = {
  models: [
    {
      providerId: FIXTURE_ID,
      modelId: "fixture-small",
      displayName: "Fixture Small",
      contextWindow: 4096,
      maxOutputTokens: 512,
      toolCalling: false,
      streaming: true,
    },
    {
      providerId: FIXTURE_ID,
      modelId: "fixture-large",
      displayName: "Fixture Large",
      contextWindow: 16384,
      maxOutputTokens: 2048,
      toolCalling: false,
      streaming: true,
    },
  ],
  responses: [
    { match: { modelId: "fixture-small", contains: "capital of France" }, response: parisResponse, stream: parisStream },
    { match: { contains: "weather" }, response: { content: "Sunny with a chance of fixtures", finishReason: "stop" } },
    { match: { modelId: "fixture-small", contains: "ping" }, response: { content: "pong", finishReason: "stop" } },
    { match: { modelId: "fixture-large" }, response: { content: "Large default answer", finishReason: "stop" } },
  ],
};

function silentLogger(): Logger {
  return createLogger({ level: "fatal", sinks: [() => undefined] });
}

function makeRegistry(): ProviderRegistry {
  return new ProviderRegistry({
    logger: silentLogger(),
    config: new ConfigService({ env: {} }),
    events: new EventBus(),
  });
}

async function endToEnd(source: ProviderFixture = fixture): Promise<ProviderRegistry> {
  const registry = makeRegistry();
  registry.register(createFixtureProviderFactory(source));
  return registry;
}

async function endToEndRuntime(source: ProviderFixture = fixture): Promise<ProviderRuntime> {
  const registry = await endToEnd(source);
  const runtime = new ProviderRuntime({ registry });
  await runtime.createAdapter(FIXTURE_ID);
  await runtime.refreshModels(FIXTURE_ID);
  return runtime;
}

function request(modelId: string, content: string): ProviderRequest {
  return { model: { providerId: FIXTURE_ID, modelId }, messages: [{ role: "user", content }] };
}

async function collect(stream: AsyncIterable<ProviderStreamEvent>): Promise<ProviderStreamEvent[]> {
  const events: ProviderStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe("fixture provider: descriptor surface", () => {
  it("declares the documented identity, contract version and capabilities", () => {
    assert.equal(fixtureProviderDescriptor.id, FIXTURE_ID);
    assert.equal(fixtureProviderDescriptor.contractVersion, "1.1.0");
    assert.deepEqual(fixtureProviderDescriptor.capabilities, [
      { id: "chat.completion", version: "1.0.0" },
      { id: "streaming", version: "1.0.0", optional: true },
    ]);
    const factory = createFixtureProviderFactory(fixture);
    assert.equal(factory.providerId, FIXTURE_ID);
  });
});

describe("fixture provider: end-to-end through ProviderRegistry and ProviderRuntime", () => {
  it("registers, creates an adapter, refreshes models and resolves routes", async () => {
    const registry = await endToEnd();
    const runtime = new ProviderRuntime({ registry });
    assert.equal(registry.has(FIXTURE_ID), true);
    const adapter = await runtime.createAdapter(FIXTURE_ID);
    assert.equal(adapter.descriptor, fixtureProviderDescriptor);
    const models = await runtime.refreshModels(FIXTURE_ID);
    assert.deepEqual(
      models.map((model) => model.modelId),
      ["fixture-small", "fixture-large"],
    );
    assert.equal(runtime.listModels(FIXTURE_ID).length, 2);

    runtime.setDefaultProvider(FIXTURE_ID);
    assert.deepEqual(runtime.resolveRoute(), { providerId: FIXTURE_ID, modelId: "fixture-small" });
    assert.deepEqual(runtime.resolveRoute(FIXTURE_ID + "/fixture-large"), {
      providerId: FIXTURE_ID,
      modelId: "fixture-large",
    });
    assert.equal(await runtime.disposeAdapter(FIXTURE_ID), true);
  });

  it("invokes by modelId and by contains, returning deep copies", async () => {
    const runtime = await endToEndRuntime();
    const byModel = await runtime.invoke(request("fixture-large", "anything at all"));
    assert.equal(byModel.content, "Large default answer");

    const byContains = await runtime.invoke(request("fixture-large", "what is the weather?"));
    assert.equal(byContains.content, "Sunny with a chance of fixtures");

    const paris = await runtime.invoke(request("fixture-small", "What is the capital of France?"));
    assert.deepEqual(paris, parisResponse);

    const mutated = await runtime.invoke(request("fixture-small", "What is the capital of France?"));
    mutated.content = "mutated by caller";
    const again = await runtime.invoke(request("fixture-small", "What is the capital of France?"));
    assert.equal(again.content, "Paris", "adapters must return deep copies of fixture responses");

    const ping = await runtime.invoke(request("fixture-small", "ping please"));
    assert.equal(ping.content, "pong");
    await runtime.disposeAdapter(FIXTURE_ID);
  });

  it("replays a recorded fixture stream exactly", async () => {
    const runtime = await endToEndRuntime();
    const events = await collect(runtime.stream(request("fixture-small", "What is the capital of France?")));
    assert.deepEqual(events, parisStream);
    await runtime.disposeAdapter(FIXTURE_ID);
  });

  it("synthesises start/delta/done when no recorded stream exists", async () => {
    const runtime = await endToEndRuntime();
    const req = request("fixture-large", "anything at all");
    const events = await collect(runtime.stream(req));
    assert.equal(events[0]?.type, "start");
    assert.equal(events.at(-1)?.type, "done");
    const deltas = events.filter((event) => event.type === "delta");
    const joined = deltas.map((event) => (event.type === "delta" ? event.text : "")).join("");
    const direct = await runtime.invoke(req);
    assert.equal(joined, direct.content, "synthesised deltas must rebuild the response content");
    const done = events.at(-1);
    assert.ok(done !== undefined && done.type === "done");
    if (done !== undefined && done.type === "done") {
      assert.deepEqual(done.response, direct);
    }
    await runtime.disposeAdapter(FIXTURE_ID);
  });

  it("rejects an unknown model with invalid-request", async () => {
    const runtime = await endToEndRuntime();
    const adapter = await runtime.createAdapter(FIXTURE_ID);
    await assert.rejects(
      () => Promise.resolve(adapter.invoke?.(request("ghost-model", "hello"))),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "invalid-request");
        assert.equal(error.details?.modelId, "ghost-model");
        return true;
      },
    );
    await runtime.disposeAdapter(FIXTURE_ID);
  });

  it("rejects a listed model with no matching recorded response as provider-failed", async () => {
    const sparse: ProviderFixture = {
      models: [{ providerId: FIXTURE_ID, modelId: "only-model" }],
      responses: [{ match: { contains: "needle" }, response: { content: "found", finishReason: "stop" } }],
    };
    const registry = await endToEnd(sparse);
    const adapter = await registry.create(FIXTURE_ID);
    await assert.rejects(
      () => Promise.resolve(adapter.invoke?.(request("only-model", "nothing matching here"))),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "provider-failed");
        assert.equal(error.details?.reason, "no recorded response matched the request");
        return true;
      },
    );
    const matched = await adapter.invoke?.(request("only-model", "here is the needle"));
    assert.equal(matched?.content, "found");
  });

  it("rejects a malformed recorded stream with provider-failed", async () => {
    const broken: ProviderFixture = {
      models: [{ providerId: FIXTURE_ID, modelId: "broken-model" }],
      responses: [
        {
          match: { modelId: "broken-model" },
          response: { content: "x", finishReason: "stop" },
          stream: [{ type: "delta", text: "x" }],
        },
      ],
    };
    const adapter = await (await endToEnd(broken)).create(FIXTURE_ID);
    await assert.rejects(
      async () => {
        for await (const _event of adapter.stream!(request("broken-model", "hello"))) {
          // unreachable: validation fails before the first frame
        }
      },
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "provider-failed");
        assert.match(error.message, /must start with a "start" event/);
        return true;
      },
    );
  });

  it("reports healthy and disposes idempotently", async () => {
    const runtime = await endToEndRuntime();
    const adapter = await runtime.createAdapter(FIXTURE_ID);
    const health = await adapter.healthCheck?.();
    assert.equal(health?.status, "healthy");
    assert.equal(new Date(health?.checkedAt ?? "").toISOString(), health?.checkedAt);
    await adapter.dispose?.();
    await adapter.dispose?.();
    assert.equal(runtime.hasAdapter(FIXTURE_ID), true);
    await runtime.disposeAdapter(FIXTURE_ID);
  });
});

describe("fixture provider: conformance kit", () => {
  it("passes every conformance check against the fixture adapter", async () => {
    const runtime = await endToEndRuntime();
    const adapter = await runtime.createAdapter(FIXTURE_ID);
    const report = await checkProviderAdapter(adapter, {
      request: request("fixture-small", "What is the capital of France?"),
      probeTimeoutMs: 100,
      expectStreaming: true,
      expectDeterministic: true,
    });
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter((check) => !check.ok)));
    assert.equal(report.adapterId, FIXTURE_ID);
    assert.equal(report.checks.every((check) => check.ok), true);
    await runtime.disposeAdapter(FIXTURE_ID);
  });
});
