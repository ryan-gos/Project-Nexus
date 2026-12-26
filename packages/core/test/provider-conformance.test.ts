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
import { checkProviderAdapter, ProviderConformanceCheckIds, type ConformanceReport } from "@nexus/core";

const REQUEST: ProviderRequest = {
  model: { providerId: "conformance.good-provider", modelId: "good-model" },
  messages: [{ role: "user", content: "hello conformance" }],
};

const goodDescriptor: ProviderDescriptor = {
  id: "conformance.good-provider",
  name: "Conformance Good Provider",
  version: "1.0.0",
  contractVersion: "1.1.0",
  capabilities: [
    { id: "chat.completion", version: "1.0.0" },
    { id: "streaming", version: "1.0.0", optional: true },
  ],
};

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
    descriptor: goodDescriptor,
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

describe("provider conformance kit: catalogue", () => {
  it("accepts a conforming adapter and reports every check id in order", async () => {
    const report = await checkProviderAdapter(goodAdapter(), {
      request: REQUEST,
      probeTimeoutMs: 100,
      expectStreaming: true,
      expectDeterministic: true,
    });
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter((check) => !check.ok)));
    assert.equal(report.adapterId, "conformance.good-provider");
    assert.deepEqual(
      report.checks.map((check) => check.id),
      [...ProviderConformanceCheckIds],
    );
    assert.equal(report.checks.every((check) => check.ok), true);
  });

  it("treats optional stream() as conforming when streaming is only optional", async () => {
    const invokeOnly: ProviderAdapter = {
      descriptor: goodDescriptor,
      async invoke(request: ProviderRequest): Promise<ProviderResponse> {
        return goodResponse(request);
      },
    };
    const report = await checkProviderAdapter(invokeOnly, { request: REQUEST });
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter((check) => !check.ok)));
    const stream = report.checks.find((check) => check.id === "stream.contract");
    assert.equal(stream?.ok, true);
    assert.match(stream?.detail ?? "", /not implemented/);
  });

  it("fails the streaming check when expectStreaming is set but stream() is missing", async () => {
    const invokeOnly: ProviderAdapter = {
      descriptor: goodDescriptor,
      async invoke(request: ProviderRequest): Promise<ProviderResponse> {
        return goodResponse(request);
      },
    };
    const report = await checkProviderAdapter(invokeOnly, { request: REQUEST, expectStreaming: true });
    assert.deepEqual(failingIds(report), ["stream.contract"]);
  });
});

describe("provider conformance kit: descriptor and capability defects", () => {
  it("fails exactly descriptor.shape for an invalid provider id", async () => {
    const report = await checkProviderAdapter(goodAdapter({
      descriptor: { ...goodDescriptor, id: "Bad_Id" },
    }), { request: REQUEST });
    assert.deepEqual(failingIds(report), ["descriptor.shape"]);
    assert.equal(report.adapterId, undefined);
  });

  it("fails exactly descriptor.shape for duplicate capabilities or invalid SemVer", async () => {
    const duplicate = await checkProviderAdapter(goodAdapter({
      descriptor: {
        ...goodDescriptor,
        capabilities: [
          { id: "chat.completion", version: "1.0.0" },
          { id: "chat.completion", version: "1.0.0" },
        ],
      },
    }), { request: REQUEST });
    assert.deepEqual(failingIds(duplicate), ["descriptor.shape"]);

    const badVersion = await checkProviderAdapter(goodAdapter({
      descriptor: { ...goodDescriptor, contractVersion: "1.0" as unknown as ProviderDescriptor["contractVersion"] },
    }), { request: REQUEST });
    assert.deepEqual(failingIds(badVersion), ["descriptor.shape"]);
  });

  it("fails exactly capability.coherence when capabilities are empty", async () => {
    const report = await checkProviderAdapter(goodAdapter({
      descriptor: { ...goodDescriptor, capabilities: [] },
    }), { request: REQUEST });
    assert.deepEqual(failingIds(report), ["capability.coherence"]);
  });

  it("fails exactly capability.coherence when chat.completion is not declared", async () => {
    const report = await checkProviderAdapter(goodAdapter({
      descriptor: {
        ...goodDescriptor,
        capabilities: [{ id: "streaming", version: "1.0.0", optional: true }],
      },
    }), { request: REQUEST });
    assert.deepEqual(failingIds(report), ["capability.coherence"]);
  });

  it("fails exactly capability.coherence for a non-optional streaming capability without stream()", async () => {
    const invokeOnly: ProviderAdapter = {
      descriptor: {
        ...goodDescriptor,
        capabilities: [
          { id: "chat.completion", version: "1.0.0" },
          { id: "streaming", version: "1.0.0" },
        ],
      },
      async invoke(request: ProviderRequest): Promise<ProviderResponse> {
        return goodResponse(request);
      },
    };
    const report = await checkProviderAdapter(invokeOnly, { request: REQUEST });
    assert.deepEqual(failingIds(report), ["capability.coherence"]);
  });
});

describe("provider conformance kit: invoke and stream defects", () => {
  it("fails exactly invoke.contract for an invalid finishReason", async () => {
    const adapter: ProviderAdapter = {
      descriptor: goodDescriptor,
      async invoke(request: ProviderRequest): Promise<ProviderResponse> {
        const response = { ...goodResponse(request), finishReason: "bogus" };
        return response as unknown as ProviderResponse;
      },
    };
    const report = await checkProviderAdapter(adapter, { request: REQUEST });
    assert.deepEqual(failingIds(report), ["invoke.contract"]);
    assert.match(report.checks.find((check) => check.id === "invoke.contract")?.detail ?? "", /finishReason/);
  });

  it("fails exactly invoke.contract for negative usage or malformed tool calls", async () => {
    const negativeUsage: ProviderAdapter = {
      descriptor: goodDescriptor,
      async invoke(request: ProviderRequest): Promise<ProviderResponse> {
        return { ...goodResponse(request), usage: { inputTokens: -1 } };
      },
    };
    assert.deepEqual(failingIds(await checkProviderAdapter(negativeUsage, { request: REQUEST })), [
      "invoke.contract",
    ]);

    const badToolCall: ProviderAdapter = {
      descriptor: goodDescriptor,
      async invoke(request: ProviderRequest): Promise<ProviderResponse> {
        return {
          ...goodResponse(request),
          finishReason: "tool-calls",
          toolCalls: [{ id: "", name: "lookup", arguments: {} }],
        };
      },
    };
    assert.deepEqual(failingIds(await checkProviderAdapter(badToolCall, { request: REQUEST })), [
      "invoke.contract",
    ]);
  });

  it("fails exactly stream.contract when the stream never emits done", async () => {
    const adapter = goodAdapter({
      async *stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
        yield { type: "start", model: { ...request.model } };
        yield { type: "delta", text: "hello" };
      },
    });
    const report = await checkProviderAdapter(adapter, { request: REQUEST });
    assert.deepEqual(failingIds(report), ["stream.contract"]);
    assert.match(report.checks.find((check) => check.id === "stream.contract")?.detail ?? "", /done/);
  });

  it("fails exactly stream.contract when frames follow done", async () => {
    const adapter = goodAdapter({
      async *stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
        const response = goodResponse(request);
        yield { type: "start", model: { ...request.model } };
        yield { type: "delta", text: response.content };
        yield { type: "done", response };
        yield { type: "delta", text: "late" };
      },
    });
    const report = await checkProviderAdapter(adapter, { request: REQUEST });
    assert.deepEqual(failingIds(report), ["stream.contract"]);
    assert.match(report.checks.find((check) => check.id === "stream.contract")?.detail ?? "", /after the terminal/);
  });

  it("fails exactly stream.contract for a malformed error frame", async () => {
    const adapter = goodAdapter({
      async *stream(): AsyncIterable<ProviderStreamEvent> {
        yield { type: "start" };
        yield { type: "error", error: { message: "" } };
      },
    });
    const report = await checkProviderAdapter(adapter, { request: REQUEST });
    assert.deepEqual(failingIds(report), ["stream.contract"]);
    assert.match(report.checks.find((check) => check.id === "stream.contract")?.detail ?? "", /message/);
  });

  it("fails exactly stream.contract when done.response differs from invoke", async () => {
    const adapter = goodAdapter({
      async *stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
        yield { type: "start", model: { ...request.model } };
        yield { type: "delta", text: "hello conformance" };
        yield { type: "done", response: { ...goodResponse(request), content: "different" } };
      },
    });
    const report = await checkProviderAdapter(adapter, { request: REQUEST });
    assert.deepEqual(failingIds(report), ["stream.contract"]);
    assert.match(report.checks.find((check) => check.id === "stream.contract")?.detail ?? "", /deep-equal/);
  });

  it("fails exactly stream.contract when non-empty content has no delta frames", async () => {
    const adapter = goodAdapter({
      async *stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
        yield { type: "start", model: { ...request.model } };
        yield { type: "done", response: goodResponse(request) };
      },
    });
    const report = await checkProviderAdapter(adapter, { request: REQUEST });
    assert.deepEqual(failingIds(report), ["stream.contract"]);
    assert.match(report.checks.find((check) => check.id === "stream.contract")?.detail ?? "", /delta/);
  });
});

describe("provider conformance kit: determinism and failure isolation", () => {
  it("fails exactly determinism for a non-deterministic adapter", async () => {
    let calls = 0;
    const adapter: ProviderAdapter = {
      descriptor: goodDescriptor,
      async invoke(request: ProviderRequest): Promise<ProviderResponse> {
        calls += 1;
        return { ...goodResponse(request), content: "call-" + String(calls) };
      },
    };
    const report = await checkProviderAdapter(adapter, { request: REQUEST, expectDeterministic: true });
    assert.deepEqual(failingIds(report), ["determinism"]);
    assert.equal(calls, 3, "one invoke check + two determinism invokes");
  });

  it("reports the timeout probe outcome for a slow adapter without hanging", async () => {
    const slow: ProviderAdapter = {
      descriptor: goodDescriptor,
      invoke(): Promise<ProviderResponse> {
        return new Promise<ProviderResponse>(() => undefined);
      },
    };
    const startedAt = Date.now();
    const report = await checkProviderAdapter(slow, {
      request: REQUEST,
      invokeTimeoutMs: 20,
      probeTimeoutMs: 20,
    });
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 1000, "conformance run must not hang (elapsed " + String(elapsed) + "ms)");
    const probe = report.checks.find((check) => check.id === "timeout.probe");
    assert.ok(probe !== undefined, "timeout.probe check must be present");
    assert.equal(probe.ok, false);
    assert.match(probe.detail ?? "", /timeout/);
    assert.equal(report.ok, false);
  });

  it("accepts an adapter that rejects with a timeout-category ProviderError in the probe", async () => {
    const adapter: ProviderAdapter = {
      descriptor: goodDescriptor,
      async invoke(): Promise<ProviderResponse> {
        throw new ProviderError("adapter timed out", {
          retryable: true,
          details: { category: "timeout" },
        });
      },
    };
    const report = await checkProviderAdapter(adapter, { request: REQUEST, probeTimeoutMs: 50 });
    const probe = report.checks.find((check) => check.id === "timeout.probe");
    assert.equal(probe?.ok, true);
  });

  it("returns a report instead of throwing for throwing and malformed adapters", async () => {
    const throwing = {
      descriptor: goodDescriptor,
      invoke(): Promise<ProviderResponse> {
        throw new Error("sync boom");
      },
      async *stream(): AsyncIterable<ProviderStreamEvent> {
        throw new Error("stream boom");
      },
    } as unknown as ProviderAdapter;
    const report = await checkProviderAdapter(throwing, { request: REQUEST });
    assert.equal(report.ok, false);
    assert.equal(report.adapterId, "conformance.good-provider");
    assert.deepEqual(failingIds(report), ["invoke.contract", "stream.contract"]);

    const empty = {} as unknown as ProviderAdapter;
    const emptyReport = await checkProviderAdapter(empty, { request: REQUEST });
    assert.equal(emptyReport.ok, false);
    assert.deepEqual(
      emptyReport.checks.map((check) => check.id),
      [...ProviderConformanceCheckIds],
    );
    assert.deepEqual(failingIds(emptyReport), ["descriptor.shape", "capability.coherence"]);
  });
});
