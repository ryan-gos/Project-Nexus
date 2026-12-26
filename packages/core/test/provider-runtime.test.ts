import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CONTRACT_VERSION,
  CoreEventTypes,
  ProviderError,
  type NexusEvent,
  type ProviderAdapter,
  type ProviderDescriptor,
  type ProviderRequest,
  type ProviderResponse,
} from "@nexus/contracts";
import {
  CapabilitySet,
  NexusKernel,
  collectProviderStream,
  invokeProvider,
  validateProviderRequest,
} from "@nexus/core";
import { createLogger } from "@nexus/infrastructure";

function silentLogger() {
  return createLogger({ level: "fatal", sinks: [() => undefined] });
}

const baseDescriptor: ProviderDescriptor = {
  id: "acme",
  name: "Acme Provider",
  version: "1.0.0",
  contractVersion: CONTRACT_VERSION,
  capabilities: [
    { id: "chat.completion", version: "1.1.0" },
    { id: "tools", version: "1.0.0" },
    { id: "streaming", version: "1.0.0" },
  ],
};

const baseRequest: ProviderRequest = {
  model: { providerId: "acme", modelId: "chat-large" },
  messages: [{ role: "user", content: "hello" }],
};

function fakeAdapter(methods: Partial<ProviderAdapter> = {}): ProviderAdapter {
  return { descriptor: baseDescriptor, ...methods };
}

function isInvalidRequest(error: unknown, path?: string): boolean {
  if (!(error instanceof ProviderError)) return false;
  assert.equal(error.details?.category, "invalid-request");
  const issues = error.details?.issues;
  assert.ok(Array.isArray(issues) && issues.length > 0, "invalid-request must include details.issues");
  if (path !== undefined) {
    assert.ok(
      issues.some((issue) => (issue as { path?: string }).path === path),
      "expected an issue for path " + path,
    );
  }
  return true;
}

describe("ProviderRegistry integration with the runtime skeleton", () => {
  it("registers, discovers, creates and disposes adapters", async () => {
    const kernel = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
    const events: string[] = [];
    kernel.events.on("nexus.core.provider.**", (event: NexusEvent) => {
      events.push(event.type);
    });

    let created = 0;
    let disposed = 0;
    let seenProviderId: string | undefined;
    kernel.providers.register({
      providerId: "acme",
      create(_config, context) {
        created += 1;
        seenProviderId = context.providerId;
        return {
          descriptor: baseDescriptor,
          async dispose() {
            disposed += 1;
          },
        };
      },
    });

    assert.equal(kernel.providers.has("acme"), true);
    assert.deepEqual(kernel.providers.list(), ["acme"]);
    const adapter = await kernel.providers.create("acme", {});
    assert.equal(created, 1);
    assert.equal(seenProviderId, "acme");
    assert.equal(adapter.descriptor.id, "acme");
    assert.equal(kernel.providers.unregister("acme"), true);
    await adapter.dispose?.();
    assert.equal(disposed, 1);
    assert.deepEqual(events, [CoreEventTypes.ProviderRegistered, CoreEventTypes.ProviderCreated]);
  });

  it("keeps declared capabilities consistent with the adapter methods actually exposed", async () => {
    const capabilities = new CapabilitySet(baseDescriptor.capabilities);
    assert.equal(capabilities.supports("chat.completion", "1.1.0"), true);
    assert.equal(capabilities.supports("streaming", "1.0.0"), true);
    assert.doesNotThrow(() => capabilities.require("tools", "1.0.0"));

    let invokeCalls = 0;
    const adapter = fakeAdapter({
      async invoke() {
        invokeCalls += 1;
        return { content: "ok", finishReason: "stop" };
      },
    });
    assert.equal(typeof adapter.invoke, "function");
    assert.equal(adapter.stream, undefined);
    assert.equal(adapter.listModels, undefined);

    const response = await invokeProvider(adapter, baseRequest);
    assert.equal(response.content, "ok");
    assert.equal(invokeCalls, 1);

    await assert.rejects(
      async () => {
        for await (const _event of collectProviderStream(adapter, baseRequest)) {
          // unreachable: streaming was declared but not implemented
        }
      },
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "invalid-request");
        assert.match(error.message, /stream/);
        return true;
      },
    );
  });
});

describe("validateProviderRequest", () => {
  it("accepts a well-formed request and reports structured issues for malformed ones", () => {
    assert.doesNotThrow(() => validateProviderRequest(baseRequest));
    assert.doesNotThrow(() =>
      validateProviderRequest({
        model: { providerId: "acme", modelId: "chat-large" },
        messages: [
          { role: "system", content: "be helpful" },
          {
            role: "user",
            content: [
              { type: "text", text: "look" },
              { type: "image", url: "https://example.test/a.png" },
              { type: "file", uri: "file:///tmp/a.pdf" },
            ],
          },
          { role: "tool", content: "result", toolCallId: "call-1" },
        ],
        tools: [{ name: "lookup", description: "find", parameters: { type: "object" } }],
        params: { temperature: 0 },
        metadata: { traceId: "t1" },
      }),
    );

    const badCases: Array<[string, unknown, string]> = [
      ["missing model", { messages: baseRequest.messages }, "model"],
      ["empty providerId", { model: { providerId: "  ", modelId: "m" }, messages: baseRequest.messages }, "model.providerId"],
      ["empty modelId", { model: { providerId: "acme", modelId: "" }, messages: baseRequest.messages }, "model.modelId"],
      ["empty messages", { model: baseRequest.model, messages: [] }, "messages"],
      ["non-array messages", { model: baseRequest.model, messages: "hi" }, "messages"],
      ["bad role", { model: baseRequest.model, messages: [{ role: "robot", content: "hi" }] }, "messages[0].role"],
      ["bad content", { model: baseRequest.model, messages: [{ role: "user", content: 42 }] }, "messages[0].content"],
      ["empty content parts", { model: baseRequest.model, messages: [{ role: "user", content: [] }] }, "messages[0].content"],
      [
        "bad content part",
        { model: baseRequest.model, messages: [{ role: "user", content: [{ type: "text", text: "" }] }] },
        "messages[0].content[0].text",
      ],
      [
        "unknown content part",
        { model: baseRequest.model, messages: [{ role: "user", content: [{ type: "audio" }] }] },
        "messages[0].content[0].type",
      ],
      [
        "empty tool name",
        { model: baseRequest.model, messages: baseRequest.messages, tools: [{ name: " " }] },
        "tools[0].name",
      ],
    ];

    for (const [label, request, expectedPath] of badCases) {
      assert.throws(
        () => validateProviderRequest(request as ProviderRequest),
        (error: unknown) => isInvalidRequest(error, expectedPath),
        label,
      );
    }
  });

  it("rejects invalid invoke options and malformed requests before calling the adapter", async () => {
    let calls = 0;
    const adapter = fakeAdapter({
      async invoke() {
        calls += 1;
        return { content: "ok", finishReason: "stop" };
      },
    });

    await assert.rejects(
      () => invokeProvider(adapter, baseRequest, { timeoutMs: -5 }),
      (error: unknown) => isInvalidRequest(error, "options.timeoutMs"),
    );
    await assert.rejects(
      () => invokeProvider(adapter, { model: baseRequest.model, messages: [] }),
      (error: unknown) => isInvalidRequest(error, "messages"),
    );
    assert.equal(calls, 0, "invalid requests must not reach the adapter");
  });
});

describe("collectProviderStream", () => {
  it("yields start, delta, tool-call and done events in order", async () => {
    const adapter = fakeAdapter({
      async *stream(request) {
        yield { type: "start", model: request.model };
        yield { type: "delta", text: "Hel" };
        yield { type: "delta", text: "lo" };
        yield { type: "tool-call", toolCall: { id: "call-1", name: "lookup", arguments: { id: 1 } } };
        yield { type: "done", response: { content: "Hello", finishReason: "stop" } };
      },
    });

    const events = [];
    for await (const event of collectProviderStream(adapter, baseRequest)) {
      events.push(event);
    }
    assert.deepEqual(
      events.map((event) => event.type),
      ["start", "delta", "delta", "tool-call", "done"],
    );
    assert.deepEqual(events[0], { type: "start", model: baseRequest.model });
    assert.deepEqual(events[2], { type: "delta", text: "lo" });
    assert.deepEqual(events[3], {
      type: "tool-call",
      toolCall: { id: "call-1", name: "lookup", arguments: { id: 1 } },
    });
    assert.deepEqual(events[4], {
      type: "done",
      response: { content: "Hello", finishReason: "stop" },
    });
  });

  it("maps terminal error events to ProviderError using category and retryable", async () => {
    const adapter = fakeAdapter({
      async *stream() {
        yield { type: "start" };
        yield { type: "error", error: { message: "slow down", category: "rate-limit", retryable: true } };
      },
    });

    const seen: string[] = [];
    await assert.rejects(
      async () => {
        for await (const event of collectProviderStream(adapter, baseRequest)) {
          seen.push(event.type);
        }
      },
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.message, "slow down");
        assert.equal(error.details?.category, "rate-limit");
        assert.equal(error.retryable, true);
        return true;
      },
    );
    assert.deepEqual(seen, ["start"]);

    const unclassified = fakeAdapter({
      async *stream() {
        yield { type: "error", error: { message: "upstream exploded" } };
      },
    });
    await assert.rejects(
      async () => {
        for await (const _event of collectProviderStream(unclassified, baseRequest)) {
          // unreachable: the first event is a terminal error
        }
      },
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "provider-failed");
        assert.equal(error.retryable, false);
        assert.match(error.message, /upstream exploded/);
        return true;
      },
    );
  });

  it("reports a clear error when the adapter does not implement stream()", async () => {
    const adapter = fakeAdapter({});
    await assert.rejects(
      async () => {
        for await (const _event of collectProviderStream(adapter, baseRequest)) {
          // unreachable
        }
      },
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "invalid-request");
        assert.match(error.message, /does not support stream\(\)/);
        return true;
      },
    );
  });
});

describe("timeout and cancellation", () => {
  it("rejects with timeout when an adapter ignores the abort signal", async () => {
    let observedSignal: AbortSignal | undefined;
    const adapter = fakeAdapter({
      invoke(_request, options) {
        observedSignal = options?.signal;
        return new Promise<ProviderResponse>(() => undefined);
      },
    });

    await assert.rejects(
      () => invokeProvider(adapter, baseRequest, { timeoutMs: 15 }),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "timeout");
        assert.equal(error.retryable, true);
        assert.match(error.message, /timed out after 15ms/);
        return true;
      },
    );
    assert.equal(observedSignal?.aborted, true, "the internal signal must be aborted on timeout");
  });

  it("applies timeoutMs to streaming as well", async () => {
    const adapter = fakeAdapter({
      async *stream() {
        await new Promise<void>(() => undefined);
      },
    });
    await assert.rejects(
      async () => {
        for await (const _event of collectProviderStream(adapter, baseRequest, { timeoutMs: 15 })) {
          // unreachable: the stream never yields
        }
      },
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "timeout");
        assert.equal(error.retryable, true);
        return true;
      },
    );
  });

  it("maps caller abort to cancelled and skips already-aborted calls", async () => {
    const controller = new AbortController();
    const adapter = fakeAdapter({
      invoke(_request, options) {
        return new Promise<ProviderResponse>((_resolve, reject) => {
          options?.signal?.addEventListener(
            "abort",
            () => {
              reject(new Error("adapter observed abort"));
            },
            { once: true },
          );
        });
      },
    });

    const pending = invokeProvider(adapter, baseRequest, { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "cancelled");
      assert.equal(error.retryable, false);
      return true;
    });

    let called = false;
    const counting = fakeAdapter({
      async invoke() {
        called = true;
        return { content: "ok", finishReason: "stop" };
      },
    });
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () => invokeProvider(counting, baseRequest, { signal: preAborted.signal }),
      (error: unknown) => error instanceof ProviderError && error.details?.category === "cancelled",
    );
    assert.equal(called, false, "pre-aborted calls must not reach the adapter");
  });

  it("stops a stream on caller abort with category cancelled", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const adapter = fakeAdapter({
      async *stream() {
        yield { type: "start" };
        await gate;
        yield { type: "done", response: { content: "late", finishReason: "stop" } };
      },
    });

    const controller = new AbortController();
    const iterator = collectProviderStream(adapter, baseRequest, { signal: controller.signal })[
      Symbol.asyncIterator
    ]();
    const first = await iterator.next();
    assert.equal(first.done, false);
    assert.equal(first.value.type, "start");

    const second = iterator.next();
    controller.abort();
    await assert.rejects(second, (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "cancelled");
      assert.equal(error.retryable, false);
      return true;
    });
    release?.();
  });
});

describe("adapter failures", () => {
  it("wraps unknown failures as provider-failed with the cause preserved", async () => {
    const cause = new Error("socket closed");
    const adapter = fakeAdapter({
      async invoke() {
        throw cause;
      },
    });
    await assert.rejects(
      () => invokeProvider(adapter, baseRequest),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "provider-failed");
        assert.equal(error.retryable, false);
        assert.equal(error.cause, cause);
        assert.match(error.message, /socket closed/);
        return true;
      },
    );
  });

  it("keeps classified ProviderError instances and adds a category when missing", async () => {
    const classified = new ProviderError("rate limited", {
      details: { category: "rate-limit", providerId: "acme" },
      retryable: true,
    });
    const classifiedAdapter = fakeAdapter({
      async invoke() {
        throw classified;
      },
    });
    await assert.rejects(
      () => invokeProvider(classifiedAdapter, baseRequest),
      (error: unknown) => error === classified,
    );

    const unclassified = new ProviderError("upstream broke");
    const unclassifiedAdapter = fakeAdapter({
      async invoke() {
        throw unclassified;
      },
    });
    await assert.rejects(
      () => invokeProvider(unclassifiedAdapter, baseRequest),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.notEqual(error, unclassified);
        assert.equal(error.details?.category, "provider-failed");
        assert.equal(error.cause, unclassified);
        assert.equal(error.message, "upstream broke");
        return true;
      },
    );
  });

  it("wraps stream iterator failures as provider-failed with cause preserved", async () => {
    const cause = new Error("connection reset");
    const adapter = fakeAdapter({
      async *stream() {
        yield { type: "start" };
        throw cause;
      },
    });
    const seen: string[] = [];
    await assert.rejects(
      async () => {
        for await (const event of collectProviderStream(adapter, baseRequest)) {
          seen.push(event.type);
        }
      },
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "provider-failed");
        assert.equal(error.cause, cause);
        return true;
      },
    );
    assert.deepEqual(seen, ["start"]);
  });

  it("reports a clear error when the adapter does not implement invoke()", async () => {
    const adapter = fakeAdapter({});
    await assert.rejects(
      () => invokeProvider(adapter, baseRequest),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "invalid-request");
        assert.match(error.message, /does not support invoke\(\)/);
        return true;
      },
    );
  });
});
