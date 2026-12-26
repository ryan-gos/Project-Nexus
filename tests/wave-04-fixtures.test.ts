import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ErrorCodes,
  ProviderError,
  assertDomainContractCompatible,
  evaluateDomainCompatibility,
  isSemVer,
  type ProviderRequest,
  type ProviderResponse,
  type ProviderStreamEvent,
} from "@nexus/contracts";
import {
  ConfigService,
  EventBus,
  ProviderRegistry,
  ProviderRuntime,
} from "@nexus/core";
import { createLogger } from "@nexus/infrastructure";
import {
  createFixtureProviderFactory,
  fixtureProviderDescriptor,
  type ProviderFixture,
} from "../packages/cli/dist/providers/fixture-provider.js";

const FIXTURE_ID = "fixture.fixture-provider";
const SMALL_REF = { providerId: FIXTURE_ID, modelId: "fixture-small" };
const LARGE_REF = { providerId: FIXTURE_ID, modelId: "fixture-large" };

const parisResponse: ProviderResponse = {
  content: "Paris",
  finishReason: "stop",
  usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 },
  model: SMALL_REF,
};

const parisStream: ProviderStreamEvent[] = [
  { type: "start", model: SMALL_REF },
  { type: "delta", text: "Pa" },
  { type: "delta", text: "ris" },
  { type: "done", response: parisResponse },
];

const weatherResponse: ProviderResponse = {
  content: "Sunny with a chance of fixtures",
  finishReason: "stop",
};

const pingResponse: ProviderResponse = { content: "pong", finishReason: "stop" };
const largeResponse: ProviderResponse = { content: "Large default answer", finishReason: "stop" };

function makeFixture(): ProviderFixture {
  return JSON.parse(JSON.stringify({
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
      { match: { contains: "weather" }, response: weatherResponse },
      { match: { modelId: "fixture-small", contains: "ping" }, response: pingResponse },
      { match: { modelId: "fixture-large" }, response: largeResponse },
    ],
  })) as ProviderFixture;
}

function silentLogger() {
  return createLogger({ level: "fatal", sinks: [() => undefined] });
}

function makeStack(source: ProviderFixture = makeFixture()): { registry: ProviderRegistry; runtime: ProviderRuntime } {
  const registry = new ProviderRegistry({
    logger: silentLogger(),
    config: new ConfigService({ env: {} }),
    events: new EventBus(),
  });
  registry.register(createFixtureProviderFactory(source));
  const runtime = new ProviderRuntime({ registry });
  return { registry, runtime };
}

async function readyRuntime(source: ProviderFixture = makeFixture()): Promise<ProviderRuntime> {
  const { runtime } = makeStack(source);
  await runtime.createAdapter(FIXTURE_ID);
  await runtime.refreshModels(FIXTURE_ID);
  return runtime;
}

function request(modelId: string, content: string): ProviderRequest {
  return {
    model: { providerId: FIXTURE_ID, modelId },
    messages: [{ role: "user", content }],
  };
}

async function collectEvents(stream: AsyncIterable<ProviderStreamEvent>): Promise<ProviderStreamEvent[]> {
  const events: ProviderStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe("Wave 04 fixture provider: descriptor contract gate", () => {
  it("passes the provider domain contract gate at 1.1.0", () => {
    assert.equal(fixtureProviderDescriptor.id, FIXTURE_ID);
    assert.equal(fixtureProviderDescriptor.contractVersion, "1.1.0");
    assert.equal(isSemVer(fixtureProviderDescriptor.contractVersion), true);
    const compatibility = evaluateDomainCompatibility("provider", fixtureProviderDescriptor.contractVersion);
    assert.equal(compatibility.compatible, true, JSON.stringify(compatibility));
    assert.equal(compatibility.reason, "ok");
    assert.doesNotThrow(() => assertDomainContractCompatible("provider", fixtureProviderDescriptor.contractVersion));
    assert.equal(compatibility.hostVersion, "1.1.0");

    const { registry } = makeStack();
    assert.equal(registry.has(FIXTURE_ID), true);
    assert.equal(registry.list().includes(FIXTURE_ID), true);
  });
});

describe("Wave 04 fixture provider: end-to-end ProviderRegistry + ProviderRuntime", () => {
  it("creates the adapter, lists models, resolves routes and invokes by modelId and contains", async () => {
    const runtime = await readyRuntime();
    try {
      const adapter = await runtime.createAdapter(FIXTURE_ID);
      assert.equal(adapter.descriptor, fixtureProviderDescriptor);
      const models = await runtime.refreshModels(FIXTURE_ID);
      assert.deepEqual(
        models.map((model) => model.modelId),
        ["fixture-small", "fixture-large"],
      );
      assert.deepEqual(runtime.listModels(FIXTURE_ID), models);
      assert.equal(runtime.listModels(FIXTURE_ID).length, 2);
      assert.equal(runtime.listModels("someone.else").length, 0);

      runtime.setDefaultProvider(FIXTURE_ID);
      assert.deepEqual(runtime.resolveRoute(), SMALL_REF);
      assert.deepEqual(runtime.resolveRoute(FIXTURE_ID + "/fixture-large"), LARGE_REF);

      const byModel = await runtime.invoke(request("fixture-large", "anything at all"));
      assert.equal(byModel.content, "Large default answer");
      assert.equal(byModel.finishReason, "stop");

      const byContains = await runtime.invoke(request("fixture-large", "what is the weather?"));
      assert.equal(byContains.content, "Sunny with a chance of fixtures", "contains match wins in fixture order");

      const paris = await runtime.invoke(request("fixture-small", "What is the capital of France?"));
      assert.deepEqual(paris, parisResponse);

      const ping = await runtime.invoke(request("fixture-small", "ping please"));
      assert.equal(ping.content, "pong");

      const viaTextParts = await runtime.invoke({
        model: SMALL_REF,
        messages: [
          { role: "user", content: [{ type: "text", text: "the capital " }, { type: "text", text: "of France" }] },
        ],
      });
      assert.equal(viaTextParts.content, "Paris", "contains matching concatenates text content parts");
    } finally {
      await runtime.disposeAll();
    }
  });

  it("replays the recorded stream exactly and synthesises start/delta/done without a recording", async () => {
    const runtime = await readyRuntime();
    try {
      const replayRequest = request("fixture-small", "What is the capital of France?");
      const events = await collectEvents(runtime.stream(replayRequest));
      assert.deepEqual(events, parisStream);
      assert.deepEqual(events, await collectEvents(runtime.stream(replayRequest)), "replays are stable");

      const synthRequest = request("fixture-large", "anything at all");
      const synthesized = await collectEvents(runtime.stream(synthRequest));
      assert.equal(synthesized[0]?.type, "start");
      assert.equal(synthesized.at(-1)?.type, "done");
      const deltaText = synthesized
        .filter((event): event is Extract<ProviderStreamEvent, { type: "delta" }> => event.type === "delta")
        .map((event) => event.text)
        .join("");
      const invoked = await runtime.invoke(synthRequest);
      assert.equal(deltaText, invoked.content, "synthesised deltas rebuild the exact content including spaces");
      const done = synthesized.at(-1);
      assert.ok(done !== undefined && done.type === "done");
      if (done !== undefined && done.type === "done") {
        assert.deepEqual(done.response, invoked);
      }
    } finally {
      await runtime.disposeAll();
    }
  });

  it("rejects an unknown model with ProviderError invalid-request and available models", async () => {
    const { runtime } = makeStack();
    try {
      await runtime.createAdapter(FIXTURE_ID);
      await assert.rejects(
        () => runtime.invoke(request("fixture-unknown", "hello")),
        (error: unknown) => {
          assert.ok(error instanceof ProviderError, "expected ProviderError, got " + String(error));
          assert.equal(error.code, ErrorCodes.PROVIDER);
          assert.equal(error.details?.category, "invalid-request");
          assert.equal(error.details?.providerId, FIXTURE_ID);
          assert.equal(error.details?.modelId, "fixture-unknown");
          assert.deepEqual(error.details?.available, ["fixture-small", "fixture-large"]);
          return true;
        },
        "adapter-level unknown model before model catalog refresh",
      );

      await runtime.refreshModels(FIXTURE_ID);
      await assert.rejects(
        () => runtime.invoke(request("fixture-unknown", "hello")),
        (error: unknown) => {
          assert.ok(error instanceof ProviderError);
          assert.equal(error.details?.category, "invalid-request");
          assert.equal(error.details?.modelId, "fixture-unknown");
          return true;
        },
        "runtime catalog also rejects unknown models as invalid-request",
      );
    } finally {
      await runtime.disposeAll();
    }
  });

  it("rejects an unmatched request with ProviderError provider-failed", async () => {
    const runtime = await readyRuntime();
    try {
      await assert.rejects(
        () => runtime.invoke(request("fixture-small", "no fixture mentions this text")),
        (error: unknown) => {
          assert.ok(error instanceof ProviderError, "expected ProviderError, got " + String(error));
          assert.equal(error.code, ErrorCodes.PROVIDER);
          assert.equal(error.details?.category, "provider-failed");
          assert.equal(error.details?.providerId, FIXTURE_ID);
          assert.equal(error.details?.modelId, "fixture-small");
          assert.equal(error.details?.reason, "no recorded response matched the request");
          assert.equal(error.details?.messageCount, 1);
          return true;
        },
      );
      await assert.rejects(
        () => collectEvents(runtime.stream(request("fixture-small", "still nothing matches"))),
        (error: unknown) => {
          assert.ok(error instanceof ProviderError);
          assert.equal(error.details?.category, "provider-failed");
          return true;
        },
        "stream surfaces the same provider-failed category",
      );
    } finally {
      await runtime.disposeAll();
    }
  });

  it("isolates fixture snapshots and returns deep copies on invoke, listModels and stream", async () => {
    const source = makeFixture();
    const { runtime } = makeStack(source);
    try {
      source.responses[0]!.response.content = "mutated fixture input";
      source.models[0]!.displayName = "Mutated Model";
      source.responses.push({
        match: {},
        response: { content: "injected", finishReason: "stop" },
      });
      await runtime.createAdapter(FIXTURE_ID);
      await runtime.refreshModels(FIXTURE_ID);

      const req = request("fixture-small", "What is the capital of France?");
      const first = await runtime.invoke(req);
      assert.equal(first.content, "Paris", "factory snapshots the fixture at creation");
      first.content = "caller mutation";
      if (first.model !== undefined) first.model.modelId = "tampered-model";
      if (first.usage !== undefined) first.usage.inputTokens = 999999;
      const second = await runtime.invoke(req);
      assert.deepEqual(second, parisResponse, "mutating a returned response must not affect later invokes");

      const models = runtime.listModels(FIXTURE_ID);
      assert.equal(models[0]?.displayName, "Fixture Small");
      if (models[0] !== undefined) models[0].displayName = "Caller Model";
      assert.equal(runtime.listModels(FIXTURE_ID)[0]?.displayName, "Fixture Small");

      const firstStream = await collectEvents(runtime.stream(req));
      assert.deepEqual(firstStream, parisStream);
      const start = firstStream[0];
      if (start !== undefined && start.type === "start" && start.model !== undefined) start.model.modelId = "tampered";
      const delta = firstStream[1];
      if (delta !== undefined && delta.type === "delta") delta.text = "tampered";
      const done = firstStream[3];
      if (done !== undefined && done.type === "done") done.response.content = "tampered";
      const secondStream = await collectEvents(runtime.stream(req));
      assert.deepEqual(secondStream, parisStream, "mutating a returned stream event must not affect later streams");
    } finally {
      await runtime.disposeAll();
    }
  });
});
