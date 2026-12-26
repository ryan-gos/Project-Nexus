import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ProviderError,
  type ProviderAdapter,
  type ProviderDescriptor,
  type ProviderRequest,
  type ProviderResponse,
  type ProviderStreamEvent,
} from "@nexus/contracts";
import {
  ConfigService,
  EventBus,
  ProviderRegistry,
  ProviderRuntime,
  ProviderConformanceCheckIds,
  checkProviderAdapter,
  type ConformanceReport,
} from "@nexus/core";
import { createLogger } from "@nexus/infrastructure";
import { createEchoProviderFactory } from "../packages/cli/dist/providers/echo-provider.js";
import {
  createFixtureProviderFactory,
  fixtureProviderDescriptor,
} from "../packages/cli/dist/providers/fixture-provider.js";

const ECHO_ID = "echo.echo-provider";
const FIXTURE_ID = "fixture.fixture-provider";

const GOOD_DESCRIPTOR: ProviderDescriptor = {
  id: "qa.conformance-provider",
  name: "QA Conformance Provider",
  version: "1.0.0",
  contractVersion: "1.1.0",
  capabilities: [
    { id: "chat.completion", version: "1.0.0" },
    { id: "streaming", version: "1.0.0", optional: true },
  ],
};

function requestFor(providerId: string, modelId: string, content = "hello conformance"): ProviderRequest {
  return {
    model: { providerId, modelId },
    messages: [{ role: "user", content }],
  };
}

const GOOD_REQUEST = requestFor(GOOD_DESCRIPTOR.id, "qa-model");

function goodResponse(request: ProviderRequest): ProviderResponse {
  return {
    content: "hello conformance",
    finishReason: "stop",
    usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 },
    model: { ...request.model },
  };
}

function goodAdapter(overrides: Partial<ProviderAdapter> = {}): ProviderAdapter {
  const adapter: ProviderAdapter = {
    descriptor: GOOD_DESCRIPTOR,
    async invoke(request: ProviderRequest): Promise<ProviderResponse> {
      return goodResponse(request);
    },
    async *stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
      const response = goodResponse(request);
      yield { type: "start", model: { ...request.model } };
      for (const chunk of response.content.match(/\s+|\S+/g) ?? []) {
        yield { type: "delta", text: chunk };
      }
      yield { type: "done", response };
    },
    ...overrides,
  };
  return adapter;
}

function failingIds(report: ConformanceReport): string[] {
  return report.checks.filter((check) => !check.ok).map((check) => check.id);
}

function checkById(report: ConformanceReport, id: string) {
  const check = report.checks.find((entry) => entry.id === id);
  assert.ok(check !== undefined, "report must contain check " + id);
  return check;
}

function silentLogger() {
  return createLogger({ level: "fatal", sinks: [() => undefined] });
}

async function adapterFor(factory: ReturnType<typeof createEchoProviderFactory> | ReturnType<typeof createFixtureProviderFactory>): Promise<{
  adapter: ProviderAdapter;
  runtime: ProviderRuntime;
}> {
  const registry = new ProviderRegistry({
    logger: silentLogger(),
    config: new ConfigService({ env: {} }),
    events: new EventBus(),
  });
  registry.register(factory);
  const runtime = new ProviderRuntime({ registry });
  const adapter = await runtime.createAdapter(factory.providerId);
  return { adapter, runtime };
}

describe("Wave 04 provider conformance: shipped adapters", () => {
  it("reports the full check catalogue in order and passes the echo provider", async () => {
    const { adapter, runtime } = await adapterFor(createEchoProviderFactory());
    try {
      const report = await checkProviderAdapter(adapter, {
        request: requestFor(ECHO_ID, "echo-small"),
        probeTimeoutMs: 100,
        expectStreaming: true,
        expectDeterministic: true,
      });
      assert.deepEqual(
        report.checks.map((check) => check.id),
        ["descriptor.shape", "capability.coherence", "invoke.contract", "stream.contract", "timeout.probe", "determinism"],
      );
      assert.deepEqual([...ProviderConformanceCheckIds], report.checks.map((check) => check.id));
      assert.equal(ProviderConformanceCheckIds.length, 6);
      assert.equal(report.ok, true, JSON.stringify(report.checks.filter((check) => !check.ok)));
      assert.equal(report.adapterId, ECHO_ID);
      assert.equal(report.checks.every((check) => check.ok), true);
    } finally {
      await runtime.disposeAll();
    }
  });

  it("passes the recorded-fixture provider through every check", async () => {
    const modelRef = { providerId: FIXTURE_ID, modelId: "fixture-small" };
    const response: ProviderResponse = {
      content: "fixture conformance",
      finishReason: "stop",
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
      model: modelRef,
    };
    const fixture = {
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
      ],
      responses: [
        {
          match: { modelId: "fixture-small" },
          response,
          stream: [
            { type: "start" as const, model: modelRef },
            { type: "delta" as const, text: "fixture " },
            { type: "delta" as const, text: "conformance" },
            { type: "done" as const, response },
          ],
        },
      ],
    };
    assert.equal(fixtureProviderDescriptor.contractVersion, "1.1.0");
    const { adapter, runtime } = await adapterFor(createFixtureProviderFactory(fixture));
    try {
      const report = await checkProviderAdapter(adapter, {
        request: requestFor(FIXTURE_ID, "fixture-small"),
        probeTimeoutMs: 100,
        expectStreaming: true,
        expectDeterministic: true,
      });
      assert.equal(report.adapterId, FIXTURE_ID);
      assert.equal(report.ok, true, JSON.stringify(report.checks.filter((check) => !check.ok)));
      assert.deepEqual(
        report.checks.map((check) => check.id),
        [...ProviderConformanceCheckIds],
      );
    } finally {
      await runtime.disposeAll();
    }
  });
});

describe("Wave 04 provider conformance: isolated defect classes", () => {
  it("fails exactly descriptor.shape for a bad descriptor id", async () => {
    const adapter = goodAdapter({ descriptor: { ...GOOD_DESCRIPTOR, id: "Bad_Id" } });
    const report = await checkProviderAdapter(adapter, { request: GOOD_REQUEST });
    assert.equal(report.ok, false);
    assert.equal(report.adapterId, undefined);
    assert.deepEqual(failingIds(report), ["descriptor.shape"]);
    assert.match(checkById(report, "descriptor.shape").detail ?? "", /descriptor\.id/);
  });

  it("fails exactly capability.coherence when chat.completion is missing", async () => {
    const adapter = goodAdapter({
      descriptor: {
        ...GOOD_DESCRIPTOR,
        capabilities: [{ id: "streaming", version: "1.0.0", optional: true }],
      },
    });
    const report = await checkProviderAdapter(adapter, { request: GOOD_REQUEST });
    assert.deepEqual(failingIds(report), ["capability.coherence"]);
    assert.match(checkById(report, "capability.coherence").detail ?? "", /chat\.completion/);
  });

  it("fails exactly stream.contract when the stream omits its terminal done frame", async () => {
    const adapter = goodAdapter({
      async *stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
        yield { type: "start", model: { ...request.model } };
        yield { type: "delta", text: "partial" };
      },
    });
    const report = await checkProviderAdapter(adapter, { request: GOOD_REQUEST });
    assert.deepEqual(failingIds(report), ["stream.contract"]);
    assert.match(checkById(report, "stream.contract").detail ?? "", /done.*error|terminate/);
  });

  it("fails exactly stream.contract when frames appear after done", async () => {
    const adapter = goodAdapter({
      async *stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
        const response = goodResponse(request);
        yield { type: "start", model: { ...request.model } };
        yield { type: "delta", text: "hello conformance" };
        yield { type: "done", response };
        yield { type: "delta", text: "after-terminal" };
      },
    });
    const report = await checkProviderAdapter(adapter, { request: GOOD_REQUEST });
    assert.deepEqual(failingIds(report), ["stream.contract"]);
    assert.match(checkById(report, "stream.contract").detail ?? "", /after the terminal frame|appears after/);
  });

  it("fails exactly determinism for a non-deterministic adapter", async () => {
    let calls = 0;
    const adapter: ProviderAdapter = {
      descriptor: GOOD_DESCRIPTOR,
      async invoke(request: ProviderRequest): Promise<ProviderResponse> {
        calls += 1;
        return { ...goodResponse(request), content: "variant-" + String(calls) };
      },
      async *stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
        const response = { ...goodResponse(request), content: "variant-1" };
        yield { type: "start", model: { ...request.model } };
        yield { type: "delta", text: response.content };
        yield { type: "done", response };
      },
    };
    const report = await checkProviderAdapter(adapter, {
      request: GOOD_REQUEST,
      expectDeterministic: true,
    });
    assert.deepEqual(failingIds(report), ["determinism"]);
    assert.equal(checkById(report, "determinism").ok, false);
    assert.match(checkById(report, "determinism").detail ?? "", /different responses/);
  });
});

describe("Wave 04 provider conformance: timeouts and adapter failures", () => {
  it("bounds a non-settling adapter under 2s and reports the timeout probe check", async () => {
    let calls = 0;
    let probeSignal: AbortSignal | undefined;
    const adapter: ProviderAdapter = {
      descriptor: GOOD_DESCRIPTOR,
      async invoke(request: ProviderRequest, options?: { signal?: AbortSignal }): Promise<ProviderResponse> {
        calls += 1;
        if (calls === 1) return goodResponse(request);
        probeSignal = options?.signal;
        return await new Promise<ProviderResponse>(() => {
          // Intentionally never settles; the conformance kit must bound this.
        });
      },
    };
    const startedAt = Date.now();
    const report = await checkProviderAdapter(adapter, {
      request: GOOD_REQUEST,
      invokeTimeoutMs: 40,
      probeTimeoutMs: 40,
    });
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 2000, "non-settling adapter must be bounded under 2s (observed " + String(elapsed) + "ms)");
    assert.equal(report.ok, false);
    assert.deepEqual(failingIds(report), ["timeout.probe"]);
    const probe = checkById(report, "timeout.probe");
    assert.equal(probe.ok, false);
    assert.match(probe.detail ?? "", /did not settle within the 40ms timeout budget/);
    assert.equal(probeSignal?.aborted, true, "the probe aborts its signal when the budget expires");
    assert.equal(checkById(report, "invoke.contract").ok, true, "the first invoke settled within budget");
  });

  it("accepts an adapter that rejects with ProviderError category timeout in the probe", async () => {
    const adapter: ProviderAdapter = {
      descriptor: GOOD_DESCRIPTOR,
      async invoke(request: ProviderRequest, options?: { signal?: AbortSignal }): Promise<ProviderResponse> {
        if (options?.signal !== undefined) {
          throw new ProviderError("timed out", {
            retryable: true,
            details: { category: "timeout" },
          });
        }
        return goodResponse(request);
      },
    };
    const report = await checkProviderAdapter(adapter, {
      request: GOOD_REQUEST,
      probeTimeoutMs: 100,
    });
    assert.equal(checkById(report, "timeout.probe").ok, true);
    assert.match(checkById(report, "timeout.probe").detail ?? "", /category timeout/);
  });

  it("never rejects for throwing adapters and records every failure as a check detail", async () => {
    const throwingAdapter: ProviderAdapter = {
      descriptor: GOOD_DESCRIPTOR,
      invoke(): Promise<ProviderResponse> {
        throw new Error("invoke exploded");
      },
      stream(): AsyncIterable<ProviderStreamEvent> {
        throw new Error("stream exploded");
      },
    };
    const report = await checkProviderAdapter(throwingAdapter, { request: GOOD_REQUEST });
    assert.equal(report.ok, false);
    assert.equal(report.checks.length, 6);
    assert.deepEqual(failingIds(report), ["invoke.contract", "stream.contract"]);
    assert.match(checkById(report, "invoke.contract").detail ?? "", /invoke exploded/);
    assert.match(checkById(report, "stream.contract").detail ?? "", /stream exploded/);

    const brokenDescriptor = {} as ProviderAdapter;
    Object.defineProperty(brokenDescriptor, "descriptor", {
      get(): ProviderDescriptor {
        throw new Error("descriptor getter exploded");
      },
    });
    const getterReport = await checkProviderAdapter(brokenDescriptor, { request: GOOD_REQUEST });
    assert.equal(getterReport.ok, false);
    assert.equal(getterReport.checks.length, 6);
    assert.deepEqual(failingIds(getterReport), ["descriptor.shape", "capability.coherence"]);
    assert.match(checkById(getterReport, "descriptor.shape").detail ?? "", /descriptor access threw/);

    const nullReport = await checkProviderAdapter(null as unknown as ProviderAdapter);
    assert.equal(nullReport.ok, false);
    assert.equal(nullReport.checks.length, 6);
    assert.match(checkById(nullReport, "descriptor.shape").detail ?? "", /adapter must be an object/);
  });
});
