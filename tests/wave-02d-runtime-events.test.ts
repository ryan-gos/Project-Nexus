import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AgentError,
  AgentEventTypes,
  CONTRACT_VERSION,
  ErrorCodes,
  ProviderError,
  ProviderEventTypes,
  SessionError,
  SessionEventTypes,
  type AgentAdapter,
  type AgentFactory,
  type AgentRequest,
  type AgentResponse,
  type AgentRunOptions,
  type EventOptions,
  type EventPublisher,
  type NexusEvent,
  type ProviderAdapter,
  type ProviderInvokeOptions,
  type ProviderRequest,
  type ProviderResponse,
  type SessionRole,
  type SessionStore,
} from "@nexus/contracts";
import {
  AgentRegistry,
  AgentRuntime,
  AgentSessionBridge,
  EventBus,
  InMemorySessionStore,
  ProviderRuntime,
  type ProviderRuntimeRegistry,
} from "@nexus/core";

interface RecordedEvent {
  type: string;
  payload: unknown;
  options: EventOptions;
}

class RecordingPublisher implements EventPublisher {
  readonly events: RecordedEvent[] = [];
  failOn: string | undefined;
  failAll = false;

  async emit<T = unknown>(type: string, payload: T, options: EventOptions = {}): Promise<NexusEvent<T>> {
    this.events.push({ type, payload, options });
    if (this.failAll || this.failOn === type) throw new Error("publisher failed for " + type);
    const event: NexusEvent<T> = {
      id: "evt-" + String(this.events.length),
      type,
      source: "qa.test",
      timestamp: new Date().toISOString(),
      contractVersion: CONTRACT_VERSION,
      payload,
    };
    if (options.correlationId !== undefined) event.correlationId = options.correlationId;
    if (options.causationId !== undefined) event.causationId = options.causationId;
    return event;
  }

  types(): string[] {
    return this.events.map((event) => event.type);
  }

  payload(index: number): Record<string, unknown> {
    const event = this.events[index];
    assert.ok(event !== undefined, "expected recorded event at index " + String(index));
    return event.payload as Record<string, unknown>;
  }

  lastPayload(): Record<string, unknown> {
    return this.payload(this.events.length - 1);
  }
}

function clock(): () => string {
  let counter = 0;
  return () => {
    const stamp = "2026-01-01T00:00:" + String(counter).padStart(2, "0") + ".000Z";
    counter += 1;
    return stamp;
  };
}

function request(providerId = "qa.one", modelId = "m-one"): ProviderRequest {
  return { model: { providerId, modelId }, messages: [{ role: "user", content: "hello" }] };
}

function providerAdapter(id: string, methods: Partial<ProviderAdapter> = {}): ProviderAdapter {
  return {
    descriptor: {
      id,
      name: "QA Provider " + id,
      version: "1.0.0",
      contractVersion: "1.1.0",
      capabilities: [{ id: "chat.completion", version: "1.0.0" }],
    },
    ...methods,
  };
}

function providerRuntime(adapter: ProviderAdapter, publisher?: EventPublisher): ProviderRuntime {
  const registry: ProviderRuntimeRegistry = {
    has: () => true,
    list: () => [adapter.descriptor.id],
    create: async () => adapter,
  };
  return new ProviderRuntime(publisher === undefined ? { registry } : { registry, events: publisher });
}

function agentRegistry(
  handler: (request: AgentRequest, options?: AgentRunOptions) => Promise<AgentResponse> | AgentResponse,
): AgentRegistry {
  const registry = new AgentRegistry();
  const adapter: AgentAdapter = {
    descriptor: { id: "qa.agent", name: "QA Agent", version: "1.0.0", capabilities: [] },
    run: (agentRequest, options) => Promise.resolve(handler(agentRequest, options)),
  };
  const factory: AgentFactory = { agentId: "qa.agent", create: () => adapter };
  registry.registerFactory(factory);
  return registry;
}

function isAgentErrorWith(category: string, reason?: string): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert.ok(error instanceof AgentError, "expected AgentError, got " + String(error));
    assert.equal(error.code, ErrorCodes.AGENT);
    assert.equal(error.details?.category, category);
    if (reason !== undefined) assert.equal(error.details?.reason, reason);
    return true;
  };
}

function terminalEvents(types: string[], startedType: string): string[] {
  return types.filter((type) => type !== startedType);
}

// ===========================================================================
// ProviderRuntime events
// ===========================================================================

describe("Wave 02-D D2 QA: ProviderRuntime domain events", () => {
  it("uses the exact documented provider event names", () => {
    assert.deepEqual(ProviderEventTypes, {
      RequestStarted: "nexus.provider.request.started",
      RequestCompleted: "nexus.provider.request.completed",
      RequestFailed: "nexus.provider.request.failed",
    });
  });

  it("emits started -> completed on invoke with a shared requestId and metadata correlation", async () => {
    const publisher = new RecordingPublisher();
    const runtime = providerRuntime(
      providerAdapter("qa.one", {
        async invoke() {
          return { content: "ok", finishReason: "stop" };
        },
      }),
      publisher,
    );
    await runtime.createAdapter("qa.one");
    const response = await runtime.invoke(request(), { metadata: { correlationId: "corr-1", runId: "run-1" } });
    assert.equal(response.content, "ok");

    assert.deepEqual(publisher.types(), [ProviderEventTypes.RequestStarted, ProviderEventTypes.RequestCompleted]);
    const started = publisher.payload(0);
    const completed = publisher.payload(1);
    assert.equal(started.providerId, "qa.one");
    assert.equal(started.modelId, "m-one");
    assert.equal(started.method, "invoke");
    assert.equal(typeof started.requestId, "string");
    assert.ok((started.requestId as string).length > 0);
    assert.equal(completed.requestId, started.requestId, "requestId is shared by started and terminal events");
    assert.equal(started.correlationId, "corr-1");
    assert.equal(started.runId, "run-1");
    assert.equal(completed.correlationId, "corr-1");
    assert.equal(completed.runId, "run-1");
    assert.equal(typeof started.startedAt, "string");
    assert.equal(new Date(started.startedAt as string).toISOString(), started.startedAt, "startedAt must be ISO");
    assert.equal(completed.outcome, "success");
    assert.equal(typeof completed.durationMs, "number");
    assert.ok((completed.durationMs as number) >= 0);
    assert.equal("outcome" in started, false, "started payload must not carry an outcome");
    assert.equal("error" in completed, false);
    assert.equal(publisher.events[0]?.options?.correlationId, "corr-1");
    assert.equal(publisher.events[1]?.options?.correlationId, "corr-1");
  });

  it("emits started -> failed with outcome error, category and a serialized NexusError", async () => {
    const publisher = new RecordingPublisher();
    const runtime = providerRuntime(
      providerAdapter("qa.one", {
        async invoke() {
          throw new Error("adapter boom");
        },
      }),
      publisher,
    );
    await runtime.createAdapter("qa.one");
    await assert.rejects(runtime.invoke(request(), { metadata: { correlationId: "corr-fail" } }), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "provider-failed");
      assert.match(error.message, /adapter boom/);
      return true;
    });

    assert.deepEqual(publisher.types(), [ProviderEventTypes.RequestStarted, ProviderEventTypes.RequestFailed]);
    const started = publisher.payload(0);
    const failed = publisher.payload(1);
    assert.equal(failed.requestId, started.requestId);
    assert.equal(failed.outcome, "error");
    assert.equal(failed.category, "provider-failed");
    assert.equal(failed.correlationId, "corr-fail");
    assert.equal(publisher.events[1]?.options?.correlationId, "corr-fail");
    assert.equal(typeof failed.durationMs, "number");
    assert.ok((failed.durationMs as number) >= 0);
    const serialized = failed.error as Record<string, unknown>;
    assert.equal(serialized.name, "ProviderError");
    assert.equal(serialized.code, ErrorCodes.PROVIDER);
    assert.equal(serialized.message, "Provider invoke failed");
    assert.equal(typeof serialized.retryable, "boolean");
  });

  it("classifies a timeout as a failed event with category timeout", async () => {
    const publisher = new RecordingPublisher();
    const runtime = providerRuntime(
      providerAdapter("qa.one", {
        invoke() {
          return new Promise<ProviderResponse>(() => undefined);
        },
      }),
      publisher,
    );
    await runtime.createAdapter("qa.one");
    await assert.rejects(runtime.invoke(request(), { timeoutMs: 10 }), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "timeout");
      return true;
    });
    assert.deepEqual(publisher.types(), [ProviderEventTypes.RequestStarted, ProviderEventTypes.RequestFailed]);
    assert.equal(publisher.payload(1).outcome, "error");
    assert.equal(publisher.payload(1).category, "timeout");
  });

  it("emits exactly one started and one completed event for a fully consumed stream, and one failed for a stream error", async () => {
    const completing = new RecordingPublisher();
    const completingRuntime = providerRuntime(
      providerAdapter("qa.one", {
        async *stream() {
          yield { type: "start" };
          yield { type: "delta", text: "hi" };
          yield { type: "done", response: { content: "hi", finishReason: "stop" } };
        },
      }),
      completing,
    );
    await completingRuntime.createAdapter("qa.one");
    const seen: string[] = [];
    for await (const event of completingRuntime.stream(request(), { metadata: { runId: "run-s" } })) {
      seen.push(event.type);
    }
    assert.deepEqual(seen, ["start", "delta", "done"]);
    assert.deepEqual(completing.types(), [ProviderEventTypes.RequestStarted, ProviderEventTypes.RequestCompleted]);
    const streamStarted = completing.payload(0);
    const streamCompleted = completing.payload(1);
    assert.equal(streamStarted.method, "stream");
    assert.equal(streamStarted.runId, "run-s");
    assert.equal(streamCompleted.requestId, streamStarted.requestId);
    assert.equal(streamCompleted.method, "stream");
    assert.equal(streamCompleted.outcome, "success");

    const failing = new RecordingPublisher();
    const failingRuntime = providerRuntime(
      providerAdapter("qa.one", {
        async *stream() {
          yield { type: "start" };
          yield { type: "error", error: { message: "slow down", category: "rate-limit", retryable: true } };
        },
      }),
      failing,
    );
    await failingRuntime.createAdapter("qa.one");
    await assert.rejects(
      async () => {
        for await (const _event of failingRuntime.stream(request())) {
          // drain the stream
        }
      },
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "rate-limit");
        return true;
      },
    );
    assert.deepEqual(failing.types(), [ProviderEventTypes.RequestStarted, ProviderEventTypes.RequestFailed]);
    assert.equal(failing.payload(1).outcome, "error");
    assert.equal(failing.payload(1).category, "rate-limit");
    assert.equal(failing.payload(1).method, "stream");
  });

  it("emits no events when events is omitted (existing behaviour unchanged)", async () => {
    const runtime = providerRuntime(
      providerAdapter("qa.one", {
        async invoke() {
          return { content: "plain", finishReason: "stop" };
        },
      }),
    );
    await runtime.createAdapter("qa.one");
    const response = await runtime.invoke(request());
    assert.equal(response.content, "plain");
  });

  it("emits no events for pre-dispatch rejections (missing adapter / invalid request)", async () => {
    const publisher = new RecordingPublisher();
    const runtime = providerRuntime(
      providerAdapter("qa.one", {
        async invoke() {
          return { content: "never", finishReason: "stop" };
        },
      }),
      publisher,
    );
    await assert.rejects(runtime.invoke(request()), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "invalid-request");
      return true;
    });
    await runtime.createAdapter("qa.one");
    await assert.rejects(runtime.invoke({ model: { providerId: "qa.one", modelId: "" }, messages: [] }), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "invalid-request");
      return true;
    });
    assert.deepEqual(publisher.types(), [], "pre-dispatch rejections must not emit events");
  });

  it("omits correlation fields when metadata has none or only blank values", async () => {
    const publisher = new RecordingPublisher();
    const runtime = providerRuntime(
      providerAdapter("qa.one", {
        async invoke() {
          return { content: "ok", finishReason: "stop" };
        },
      }),
      publisher,
    );
    await runtime.createAdapter("qa.one");
    await runtime.invoke(request());
    await runtime.invoke(request(), { metadata: { correlationId: "", runId: "   " } });

    for (const index of [0, 2]) {
      const started = publisher.payload(index);
      assert.equal("correlationId" in started, false, "blank correlationId must be omitted");
      assert.equal("runId" in started, false, "blank runId must be omitted");
      assert.equal(publisher.events[index]?.options?.correlationId, undefined);
    }
  });

  it("isolates throwing EventBus handlers and rejecting publishers from invoke", async () => {
    const bus = new EventBus();
    const handled: string[] = [];
    bus.on(ProviderEventTypes.RequestStarted, () => {
      handled.push("started");
      throw new Error("handler boom");
    });
    bus.on(ProviderEventTypes.RequestCompleted, () => {
      handled.push("completed");
      throw new Error("handler boom");
    });
    const busRuntime = providerRuntime(
      providerAdapter("qa.one", {
        async invoke() {
          return { content: "bus-ok", finishReason: "stop" };
        },
      }),
      bus,
    );
    await busRuntime.createAdapter("qa.one");
    const busResponse = await busRuntime.invoke(request());
    assert.equal(busResponse.content, "bus-ok");
    assert.deepEqual(handled, ["started", "completed"]);

    const rejecting = new RecordingPublisher();
    rejecting.failAll = true;
    const rejectingRuntime = providerRuntime(
      providerAdapter("qa.one", {
        async invoke() {
          return { content: "publisher-ok", finishReason: "stop" };
        },
      }),
      rejecting,
    );
    await rejectingRuntime.createAdapter("qa.one");
    const response = await rejectingRuntime.invoke(request());
    assert.equal(response.content, "publisher-ok");
    assert.deepEqual(rejecting.types(), [ProviderEventTypes.RequestStarted, ProviderEventTypes.RequestCompleted]);
  });

  it("emits no terminal event when a stream is abandoned by its consumer", async () => {
    const publisher = new RecordingPublisher();
    const runtime = providerRuntime(
      providerAdapter("qa.one", {
        async *stream() {
          yield { type: "start" };
          yield { type: "delta", text: "one" };
          yield { type: "delta", text: "two" };
          yield { type: "done", response: { content: "one two", finishReason: "stop" } };
        },
      }),
      publisher,
    );
    await runtime.createAdapter("qa.one");
    for await (const event of runtime.stream(request())) {
      if (event.type === "delta") break;
    }
    assert.deepEqual(publisher.types(), [ProviderEventTypes.RequestStarted], "abandoned stream emits no terminal event");
  });
});

// ===========================================================================
// AgentRuntime events
// ===========================================================================

describe("Wave 02-D D2 QA: AgentRuntime domain events", () => {
  it("emits started -> succeeded with runId, agentId, sessionId, finishReason and metadata correlation", async () => {
    const publisher = new RecordingPublisher();
    const runtime = new AgentRuntime({
      registry: agentRegistry(() => ({ output: "done", finishReason: "stop" })),
      events: publisher,
    });
    const handle = await runtime.run(
      "qa.agent",
      { task: "hello" },
      { sessionId: "session-1", context: { metadata: { correlationId: "corr-agent" } } },
    );
    assert.deepEqual(publisher.types(), [], "no event before the run begins");
    const response = await handle.result();
    assert.equal(response.output, "done");

    assert.deepEqual(publisher.types(), [AgentEventTypes.RunStarted, AgentEventTypes.RunSucceeded]);
    const started = publisher.payload(0);
    const succeeded = publisher.payload(1);
    assert.equal(started.runId, handle.runId);
    assert.equal(succeeded.runId, handle.runId);
    assert.equal(started.agentId, "qa.agent");
    assert.equal(started.sessionId, "session-1");
    assert.equal(started.correlationId, "corr-agent");
    assert.equal(typeof started.startedAt, "string");
    assert.equal(new Date(started.startedAt as string).toISOString(), started.startedAt);
    assert.equal(succeeded.outcome, "succeeded");
    assert.equal(succeeded.finishReason, "stop");
    assert.equal(typeof succeeded.durationMs, "number");
    assert.ok((succeeded.durationMs as number) >= 0);
    assert.equal("outcome" in started, false);
    assert.equal(publisher.events[0]?.options?.correlationId, "corr-agent");
    assert.equal(publisher.events[1]?.options?.correlationId, "corr-agent");
  });

  it("falls back to runId for the envelope correlationId when metadata has no correlationId", async () => {
    const publisher = new RecordingPublisher();
    const runtime = new AgentRuntime({
      registry: agentRegistry(() => ({ output: "ok", finishReason: "length" })),
      events: publisher,
    });
    const handle = await runtime.run("qa.agent", { task: "hello" });
    await handle.result();
    const started = publisher.payload(0);
    assert.equal("correlationId" in started, false, "payload correlationId is omitted without metadata");
    assert.equal("sessionId" in started, false, "sessionId is omitted when not supplied");
    assert.equal(publisher.events[0]?.options?.correlationId, handle.runId);
    assert.equal(publisher.events[1]?.options?.correlationId, handle.runId);
    assert.equal(publisher.payload(1).finishReason, "length");
  });

  it("emits started -> failed exactly once when the adapter throws", async () => {
    const publisher = new RecordingPublisher();
    const runtime = new AgentRuntime({
      registry: agentRegistry(() => {
        throw new Error("adapter exploded");
      }),
      events: publisher,
    });
    const handle = await runtime.run("qa.agent", { task: "hello" });
    await assert.rejects(handle.result(), (error: unknown) => {
      assert.ok(error instanceof AgentError);
      assert.equal(error.details?.category, "agent-failed");
      return true;
    });
    assert.deepEqual(publisher.types(), [AgentEventTypes.RunStarted, AgentEventTypes.RunFailed]);
    const failed = publisher.payload(1);
    assert.equal(failed.runId, handle.runId);
    assert.equal(failed.outcome, "failed");
    assert.equal(failed.category, "agent-failed");
    assert.match(String(failed.message), /adapter exploded/);
    assert.equal(typeof failed.durationMs, "number");
  });

  it("emits only cancelled (never started) when cancelled before the run starts", async () => {
    const publisher = new RecordingPublisher();
    let adapterCalls = 0;
    const runtime = new AgentRuntime({
      registry: agentRegistry(() => {
        adapterCalls += 1;
        return { output: "never", finishReason: "stop" };
      }),
      events: publisher,
    });
    const handle = await runtime.run("qa.agent", { task: "hello" });
    handle.cancel("stop-now");
    await assert.rejects(handle.result(), isAgentErrorWith("cancelled", "stop-now"));
    assert.equal(adapterCalls, 0, "a cancelled-before-start run must not invoke the adapter");
    assert.deepEqual(publisher.types(), [AgentEventTypes.RunCancelled]);
    const cancelled = publisher.payload(0);
    assert.equal(cancelled.outcome, "cancelled");
    assert.equal(cancelled.category, "cancelled");
    assert.equal(cancelled.reason, "stop-now");
    assert.equal(cancelled.runId, handle.runId);
    assert.equal(publisher.events[0]?.options?.correlationId, handle.runId);
  });

  it("emits only cancelled when the external signal is already aborted", async () => {
    const publisher = new RecordingPublisher();
    const runtime = new AgentRuntime({
      registry: agentRegistry(() => ({ output: "never", finishReason: "stop" })),
      events: publisher,
    });
    const controller = new AbortController();
    controller.abort();
    const handle = await runtime.run("qa.agent", { task: "hello" }, { signal: controller.signal });
    await assert.rejects(handle.result(), isAgentErrorWith("cancelled"));
    assert.deepEqual(publisher.types(), [AgentEventTypes.RunCancelled]);
    assert.equal(publisher.payload(0).outcome, "cancelled");
  });

  it("emits started -> cancelled exactly once when cancelled during a run", async () => {
    const publisher = new RecordingPublisher();
    let notifyStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const registry = new AgentRegistry();
    registry.registerFactory({
      agentId: "qa.agent",
      create: () => ({
        descriptor: { id: "qa.agent", name: "QA Agent", version: "1.0.0", capabilities: [] },
        run: (_request, options) => {
          notifyStarted?.();
          return new Promise<AgentResponse>((_resolve, reject) => {
            options?.signal?.addEventListener("abort", () => reject(new Error("aborted by signal")));
          });
        },
      }),
    });
    const runtime = new AgentRuntime({ registry, events: publisher });
    const handle = await runtime.run("qa.agent", { task: "hello" });
    const result = handle.result();
    await started;
    handle.cancel("user-stop");
    await assert.rejects(result, isAgentErrorWith("cancelled", "user-stop"));
    assert.deepEqual(publisher.types(), [AgentEventTypes.RunStarted, AgentEventTypes.RunCancelled]);
    const cancelled = publisher.payload(1);
    assert.equal(cancelled.outcome, "cancelled");
    assert.equal(cancelled.category, "cancelled");
    assert.equal(cancelled.reason, "user-stop");
    assert.equal(terminalEvents(publisher.types(), AgentEventTypes.RunStarted).length, 1);
  });

  it("emits started -> cancelled with category timeout when the run times out", async () => {
    const publisher = new RecordingPublisher();
    const registry = new AgentRegistry();
    registry.registerFactory({
      agentId: "qa.agent",
      create: () => ({
        descriptor: { id: "qa.agent", name: "QA Agent", version: "1.0.0", capabilities: [] },
        run: () => new Promise<AgentResponse>(() => undefined),
      }),
    });
    const runtime = new AgentRuntime({ registry, events: publisher });
    const handle = await runtime.run("qa.agent", { task: "hello" }, { timeoutMs: 15 });
    await assert.rejects(handle.result(), isAgentErrorWith("timeout"));
    assert.deepEqual(publisher.types(), [AgentEventTypes.RunStarted, AgentEventTypes.RunCancelled]);
    const cancelled = publisher.payload(1);
    assert.equal(cancelled.outcome, "cancelled");
    assert.equal(cancelled.category, "timeout");
    assert.equal("reason" in cancelled, false);
  });

  it("emits exactly one terminal event across duplicate and concurrent result() calls", async () => {
    const publisher = new RecordingPublisher();
    const runtime = new AgentRuntime({
      registry: agentRegistry(async () => ({ output: "done", finishReason: "stop" })),
      events: publisher,
    });
    const handle = await runtime.run("qa.agent", { task: "hello" });
    const first = handle.result();
    const second = handle.result();
    assert.equal(first, second);
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.output, "done");
    assert.equal(b.output, "done");
    await handle.result();
    assert.deepEqual(publisher.types(), [AgentEventTypes.RunStarted, AgentEventTypes.RunSucceeded]);
  });

  it("isolates throwing EventBus handlers and rejecting publishers from agent runs", async () => {
    const bus = new EventBus();
    const handled: string[] = [];
    bus.on("nexus.agent.**", (event: NexusEvent) => {
      handled.push(event.type);
      throw new Error("agent handler boom");
    });
    const busRuntime = new AgentRuntime({
      registry: agentRegistry(() => ({ output: "bus-ok", finishReason: "stop" })),
      events: bus,
    });
    const busHandle = await busRuntime.run("qa.agent", { task: "hello" });
    assert.equal((await busHandle.result()).output, "bus-ok");
    assert.equal(busHandle.state(), "succeeded");
    assert.deepEqual(handled, [AgentEventTypes.RunStarted, AgentEventTypes.RunSucceeded]);

    const rejecting = new RecordingPublisher();
    rejecting.failAll = true;
    const rejectingRuntime = new AgentRuntime({
      registry: agentRegistry(() => ({ output: "publisher-ok", finishReason: "stop" })),
      events: rejecting,
    });
    const handle = await rejectingRuntime.run("qa.agent", { task: "hello" });
    assert.equal((await handle.result()).output, "publisher-ok");
    assert.equal(handle.state(), "succeeded");
    assert.deepEqual(rejecting.types(), [AgentEventTypes.RunStarted, AgentEventTypes.RunSucceeded]);
  });

  it("emits nothing and keeps working when no events publisher is configured", async () => {
    const runtime = new AgentRuntime({ registry: agentRegistry(() => ({ output: "quiet", finishReason: "stop" })) });
    const handle = await runtime.run("qa.agent", { task: "hello" });
    assert.equal((await handle.result()).output, "quiet");
    assert.equal(handle.state(), "succeeded");
  });
});

// ===========================================================================
// AgentSessionBridge
// ===========================================================================

function minimalStore(inner: InMemorySessionStore): SessionStore {
  return {
    create: (input) => inner.create(input),
    get: (id) => inner.get(id),
    list: () => inner.list(),
    appendMessage: (sessionId, input) => inner.appendMessage(sessionId, input),
    messages: (sessionId) => inner.messages(sessionId),
    delete: (id) => inner.delete(id),
  };
}

function isSessionErrorWith(category: string, messagePattern?: RegExp): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert.ok(error instanceof SessionError, "expected SessionError, got " + String(error));
    assert.equal(error.code, ErrorCodes.SESSION);
    assert.equal(error.details?.category, category);
    if (messagePattern !== undefined) assert.match(error.message, messagePattern);
    return true;
  };
}

describe("Wave 02-D D2 QA: AgentSessionBridge events and store hand-off", () => {
  it("beginRun appends a message with runId/correlationId and emits nexus.session.message.appended", async () => {
    const store = new InMemorySessionStore({ now: clock() });
    await store.create({ id: "s-1" });
    const publisher = new RecordingPublisher();
    const bridge = new AgentSessionBridge({ store, events: publisher });

    const message = await bridge.beginRun("s-1", { runId: "run-1", content: "hello" });
    assert.equal(message.sessionId, "s-1");
    assert.equal(message.role, "user");
    assert.equal(message.content, "hello");
    assert.equal(message.sequence, 1);
    assert.equal(message.runId, "run-1");
    assert.equal(message.correlationId, "run-1", "correlationId defaults to runId");

    assert.deepEqual(publisher.types(), [SessionEventTypes.MessageAppended]);
    const payload = publisher.payload(0);
    assert.equal(payload.sessionId, "s-1");
    assert.equal(payload.messageId, message.id);
    assert.equal(payload.role, "user");
    assert.equal(payload.content, "hello");
    assert.equal(payload.sequence, 1);
    assert.equal(payload.runId, "run-1");
    assert.equal(payload.correlationId, "run-1");
    assert.equal(payload.createdAt, message.createdAt);
    assert.equal(publisher.events[0]?.options?.correlationId, "run-1");

    const stored = await store.messages("s-1");
    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.runId, "run-1");
    assert.equal(stored[0]?.correlationId, "run-1");
  });

  it("beginRun honours explicit role, correlationId, metadata, causationId and eventId", async () => {
    const store = new InMemorySessionStore({ now: clock() });
    await store.create({ id: "s-2" });
    const publisher = new RecordingPublisher();
    const bridge = new AgentSessionBridge({ store, events: publisher });

    const message = await bridge.beginRun("s-2", {
      runId: "run-2",
      correlationId: "corr-x",
      content: "answer",
      role: "assistant" as SessionRole,
      metadata: { model: "m-1" },
      causationId: "cause-1",
      eventId: "event-1",
    });
    assert.equal(message.role, "assistant");
    assert.equal(message.runId, "run-2");
    assert.equal(message.correlationId, "corr-x");
    assert.deepEqual(message.metadata, { model: "m-1" });
    assert.equal(message.causationId, "cause-1");
    assert.equal(message.eventId, "event-1");
    assert.equal(publisher.payload(0).correlationId, "corr-x");
    assert.equal(publisher.payload(0).role, "assistant");
    assert.equal(publisher.events[0]?.options?.correlationId, "corr-x");
  });

  it("checkpoint saves at the last message sequence and emits nexus.session.checkpoint.saved", async () => {
    const now = clock();
    const store = new InMemorySessionStore({ now });
    await store.create({ id: "s-3" });
    const publisher = new RecordingPublisher();
    const bridgeNow = () => "2026-03-03T00:00:00.000Z";
    const bridge = new AgentSessionBridge({ store, events: publisher, now: bridgeNow });
    await bridge.beginRun("s-3", { runId: "run-1", content: "one" });
    await bridge.beginRun("s-3", { runId: "run-1", content: "two" });

    const saved = await bridge.checkpoint("s-3", { turn: 2 }, { note: "mid" });
    assert.equal(saved.sessionId, "s-3");
    assert.equal(saved.sequence, 2);
    assert.match(saved.id, /^ckpt_/);
    assert.deepEqual(saved.state, { turn: 2 });
    assert.deepEqual(saved.metadata, { note: "mid" });
    assert.equal(saved.createdAt, "2026-03-03T00:00:00.000Z", "checkpoint timestamp comes from the bridge clock");

    assert.deepEqual(publisher.types(), [
      SessionEventTypes.MessageAppended,
      SessionEventTypes.MessageAppended,
      SessionEventTypes.CheckpointSaved,
    ]);
    const payload = publisher.lastPayload();
    assert.equal(payload.sessionId, "s-3");
    assert.equal(payload.checkpointId, saved.id);
    assert.equal(payload.sequence, 2);
    assert.equal(payload.createdAt, saved.createdAt);
    const listed = await store.listCheckpoints("s-3");
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.id, saved.id);

    const emptyStore = new InMemorySessionStore({ now });
    await emptyStore.create({ id: "s-empty" });
    const emptyPublisher = new RecordingPublisher();
    const emptyBridge = new AgentSessionBridge({ store: emptyStore, events: emptyPublisher });
    const emptyCheckpoint = await emptyBridge.checkpoint("s-empty", { empty: true });
    assert.equal(emptyCheckpoint.sequence, 0, "empty session checkpoint uses sequence 0");
    assert.equal(emptyPublisher.payload(0).sequence, 0);
    assert.equal(emptyPublisher.payload(0).checkpointId, emptyCheckpoint.id);
  });

  it("resume emits nexus.session.resumed and returns the window", async () => {
    const store = new InMemorySessionStore({ now: clock() });
    await store.create({ id: "s-4" });
    const publisher = new RecordingPublisher();
    const bridge = new AgentSessionBridge({ store, events: publisher });
    await bridge.beginRun("s-4", { runId: "run-1", content: "one" });
    await bridge.beginRun("s-4", { runId: "run-1", content: "two" });
    const checkpoint = await bridge.checkpoint("s-4", { turn: 2 });
    await bridge.beginRun("s-4", { runId: "run-1", content: "three" });

    const resumed = await bridge.resume("s-4");
    assert.equal(resumed.session.id, "s-4");
    assert.equal(resumed.checkpoint?.id, checkpoint.id);
    assert.equal(resumed.nextSequence, 4);
    assert.deepEqual(resumed.messages.map((message) => message.content), ["three"]);
    assert.equal(publisher.types().at(-1), SessionEventTypes.Resumed);
    const payload = publisher.lastPayload();
    assert.equal(payload.sessionId, "s-4");
    assert.equal(payload.checkpointId, checkpoint.id);
    assert.equal(payload.nextSequence, 4);
    assert.equal(payload.messageCount, 1);
    assert.equal("fromSequence" in payload, false);

    const explicit = await bridge.resume("s-4", { fromSequence: 1 });
    assert.deepEqual(explicit.messages.map((message) => message.content), ["two", "three"]);
    const explicitPayload = publisher.lastPayload();
    assert.equal(explicitPayload.fromSequence, 1);
    assert.equal(explicitPayload.messageCount, 2);
    assert.equal(explicitPayload.nextSequence, 4);
  });

  it("archive emits nexus.session.archived and restore emits no event", async () => {
    const store = new InMemorySessionStore({ now: clock() });
    await store.create({ id: "s-5" });
    const publisher = new RecordingPublisher();
    const bridge = new AgentSessionBridge({ store, events: publisher });

    const archived = await bridge.archive("s-5");
    assert.equal(archived.status, "archived");
    assert.deepEqual(publisher.types(), [SessionEventTypes.Archived]);
    const payload = publisher.payload(0);
    assert.equal(payload.sessionId, "s-5");
    assert.equal(payload.status, "archived");
    assert.equal(payload.updatedAt, archived.updatedAt);

    const restored = await bridge.restore("s-5");
    assert.equal(restored.status, "active");
    assert.deepEqual(publisher.types(), [SessionEventTypes.Archived], "restore emits no event");
  });

  it("isolates rejecting publishers and throwing EventBus handlers from store operations", async () => {
    const store = new InMemorySessionStore({ now: clock() });
    await store.create({ id: "s-6" });
    const rejecting = new RecordingPublisher();
    rejecting.failAll = true;
    const bridge = new AgentSessionBridge({ store, events: rejecting });

    const message = await bridge.beginRun("s-6", { runId: "run-1", content: "kept" });
    assert.equal(message.sequence, 1);
    const checkpoint = await bridge.checkpoint("s-6", { turn: 1 });
    assert.equal(checkpoint.sequence, 1);
    const resumed = await bridge.resume("s-6");
    assert.equal(resumed.nextSequence, 2);
    const archived = await bridge.archive("s-6");
    assert.equal(archived.status, "archived");
    assert.deepEqual(
      rejecting.types(),
      [
        SessionEventTypes.MessageAppended,
        SessionEventTypes.CheckpointSaved,
        SessionEventTypes.Resumed,
        SessionEventTypes.Archived,
      ],
      "bridge keeps emitting even when the publisher rejects",
    );
    const stored = await store.messages("s-6");
    assert.deepEqual(stored.map((entry) => entry.content), ["kept"]);
    assert.equal((await store.listCheckpoints("s-6")).length, 1);

    const busStore = new InMemorySessionStore({ now: clock() });
    await busStore.create({ id: "s-7" });
    const bus = new EventBus();
    let handled = 0;
    bus.on(SessionEventTypes.MessageAppended, () => {
      handled += 1;
      throw new Error("session handler boom");
    });
    const busBridge = new AgentSessionBridge({ store: busStore, events: bus });
    const viaBus = await busBridge.beginRun("s-7", { runId: "run-2", content: "bus" });
    assert.equal(viaBus.sequence, 1);
    assert.equal(handled, 1);
  });

  it("rejects missing optional store capabilities with a clear SessionError", async () => {
    const inner = new InMemorySessionStore({ now: clock() });
    await inner.create({ id: "s-8" });
    const store = minimalStore(inner);
    assert.equal(store.saveCheckpoint, undefined);
    const bridge = new AgentSessionBridge({ store, events: new RecordingPublisher() });

    await assert.rejects(bridge.checkpoint("s-8", { turn: 1 }), isSessionErrorWith("invalid-options", /saveCheckpoint/));
    await assert.rejects(bridge.resume("s-8"), isSessionErrorWith("invalid-options", /resume/));
    await assert.rejects(bridge.archive("s-8"), isSessionErrorWith("invalid-options", /archive/));
    await assert.rejects(bridge.restore("s-8"), isSessionErrorWith("invalid-options", /restore/));
    for (const operation of ["checkpoint", "resume", "archive", "restore"]) {
      try {
        await (bridge as unknown as Record<string, (id: string) => Promise<unknown>>)[operation]?.("s-8");
        assert.fail("expected " + operation + " to reject");
      } catch (error) {
        assert.ok(error instanceof SessionError);
        assert.ok(error instanceof Error);
        assert.equal(error.details?.sessionId, "s-8");
        assert.equal(error.details?.category, "invalid-options");
      }
    }
    // The minimal store itself still works through the bridge.
    const message = await bridge.beginRun("s-8", { runId: "run-1", content: "still works" });
    assert.equal(message.sequence, 1);
  });

  it("rejects invalid constructor options, invalid run ids and propagates store errors as SessionError", async () => {
    assert.throws(
      () => new AgentSessionBridge(null as unknown as { store: SessionStore }),
      isSessionErrorWith("invalid-options"),
    );
    assert.throws(
      () => new AgentSessionBridge({} as unknown as { store: SessionStore }),
      isSessionErrorWith("invalid-options"),
    );

    const store = new InMemorySessionStore({ now: clock() });
    await store.create({ id: "s-9" });
    const bridge = new AgentSessionBridge({ store, events: new RecordingPublisher() });
    await assert.rejects(bridge.beginRun("s-9", { runId: " ", content: "x" }), isSessionErrorWith("invalid-options"));
    await assert.rejects(bridge.beginRun("missing", { runId: "run-1", content: "x" }), isSessionErrorWith("not-found"));
    await assert.rejects(bridge.resume("missing"), isSessionErrorWith("not-found"));
    await assert.rejects(bridge.checkpoint("missing", { turn: 1 }), isSessionErrorWith("not-found"));
  });

  it("works without an events publisher", async () => {
    const store = new InMemorySessionStore({ now: clock() });
    await store.create({ id: "s-10" });
    const bridge = new AgentSessionBridge({ store });
    const message = await bridge.beginRun("s-10", { runId: "run-1", content: "quiet" });
    assert.equal(message.sequence, 1);
    const checkpoint = await bridge.checkpoint("s-10", { turn: 1 });
    assert.equal(checkpoint.sequence, 1);
    assert.equal((await bridge.resume("s-10")).nextSequence, 2);
  });
});
