import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AgentError,
  AgentEventTypes,
  CONTRACT_VERSION,
  ProviderError,
  ProviderEventTypes,
  type AgentAdapter,
  type AgentFactory,
  type AgentRequest,
  type AgentResponse,
  type AgentRunOptions,
  type EventOptions,
  type EventPublisher,
  type NexusEvent,
  type ProviderAdapter,
  type ProviderRequest,
  type ProviderResponse,
} from "@nexus/contracts";
import {
  AgentRegistry,
  AgentRuntime,
  EventBus,
  ProviderRuntime,
  type ProviderRuntimeRegistry,
} from "@nexus/core";

interface RecordedEvent {
  type: string;
  payload: unknown;
  options?: EventOptions;
}

class RecordingPublisher implements EventPublisher {
  readonly events: RecordedEvent[] = [];
  failOn: string | undefined;

  async emit<T = unknown>(
    type: string,
    payload: T,
    options: EventOptions = {},
  ): Promise<NexusEvent<T>> {
    this.events.push({ type, payload, options });
    if (this.failOn === type) throw new Error("publisher failed for " + type);
    const event: NexusEvent<T> = {
      id: "evt-" + String(this.events.length),
      type,
      source: "test",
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
}

function request(providerId = "p-one", modelId = "m-one"): ProviderRequest {
  return { model: { providerId, modelId }, messages: [{ role: "user", content: "hello" }] };
}

function providerAdapterFor(id: string, methods: Partial<ProviderAdapter> = {}): ProviderAdapter {
  return {
    descriptor: {
      id,
      name: "Provider " + id,
      version: "1.0.0",
      contractVersion: "1.1.0",
      capabilities: [{ id: "chat.completion", version: "1.0.0" }],
    },
    ...methods,
  };
}

function providerRuntimeWith(adapter: ProviderAdapter, publisher?: RecordingPublisher): ProviderRuntime {
  const registry: ProviderRuntimeRegistry = {
    has: () => true,
    list: () => [adapter.descriptor.id],
    create: async () => adapter,
  };
  return new ProviderRuntime(publisher === undefined ? { registry } : { registry, events: publisher });
}

function echoRegistry(
  handler: (request: AgentRequest, options?: AgentRunOptions) => Promise<AgentResponse> | AgentResponse,
): AgentRegistry {
  const registry = new AgentRegistry();
  const adapter: AgentAdapter = {
    descriptor: { id: "agent.echo", name: "Echo Agent", version: "1.0.0", capabilities: [] },
    run: (agentRequest, options) => Promise.resolve(handler(agentRequest, options)),
  };
  const factory: AgentFactory = { agentId: "agent.echo", create: () => adapter };
  registry.registerFactory(factory);
  return registry;
}

function isAgentErrorWith(category: string): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert.ok(error instanceof AgentError, "expected AgentError, got " + String(error));
    assert.equal(error.details?.category, category);
    return true;
  };
}

describe("ProviderRuntime domain events", () => {
  it("exposes the exact reserved provider event names", () => {
    assert.deepEqual(ProviderEventTypes, {
      RequestStarted: "nexus.provider.request.started",
      RequestCompleted: "nexus.provider.request.completed",
      RequestFailed: "nexus.provider.request.failed",
    });
  });

  it("emits started then completed with a shared requestId and metadata correlation", async () => {
    const publisher = new RecordingPublisher();
    const runtime = providerRuntimeWith(
      providerAdapterFor("p-one", {
        async invoke() {
          return { content: "ok", finishReason: "stop" };
        },
      }),
      publisher,
    );
    await runtime.createAdapter("p-one");
    const response = await runtime.invoke(request(), {
      metadata: { correlationId: "corr-1", runId: "run-1" },
    });
    assert.equal(response.content, "ok");
    assert.deepEqual(publisher.types(), [
      ProviderEventTypes.RequestStarted,
      ProviderEventTypes.RequestCompleted,
    ]);
    const started = publisher.payload(0);
    const completed = publisher.payload(1);
    assert.equal(typeof started.requestId, "string");
    assert.ok((started.requestId as string).length > 0);
    assert.equal(started.requestId, completed.requestId);
    assert.equal(started.providerId, "p-one");
    assert.equal(started.modelId, "m-one");
    assert.equal(started.method, "invoke");
    assert.equal(started.correlationId, "corr-1");
    assert.equal(started.runId, "run-1");
    assert.equal(typeof started.startedAt, "string");
    assert.equal(completed.outcome, "success");
    assert.equal(completed.correlationId, "corr-1");
    assert.equal(completed.runId, "run-1");
    assert.equal(typeof completed.durationMs, "number");
    assert.ok((completed.durationMs as number) >= 0);
    assert.equal(publisher.events[0]?.options?.correlationId, "corr-1");
    assert.equal(publisher.events[1]?.options?.correlationId, "corr-1");
  });

  it("omits correlation fields when options.metadata has none", async () => {
    const publisher = new RecordingPublisher();
    const runtime = providerRuntimeWith(
      providerAdapterFor("p-one", {
        async invoke() {
          return { content: "ok", finishReason: "stop" };
        },
      }),
      publisher,
    );
    await runtime.createAdapter("p-one");
    await runtime.invoke(request());
    const started = publisher.payload(0);
    assert.equal("correlationId" in started, false);
    assert.equal("runId" in started, false);
    assert.equal(publisher.events[0]?.options?.correlationId, undefined);
  });

  it("emits started then failed with serialized error, category and duration on adapter failure", async () => {
    const publisher = new RecordingPublisher();
    const runtime = providerRuntimeWith(
      providerAdapterFor("p-one", {
        async invoke() {
          throw new Error("boom");
        },
      }),
      publisher,
    );
    await runtime.createAdapter("p-one");
    await assert.rejects(runtime.invoke(request(), { metadata: { correlationId: "corr-fail" } }), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "provider-failed");
      return true;
    });
    assert.deepEqual(publisher.types(), [
      ProviderEventTypes.RequestStarted,
      ProviderEventTypes.RequestFailed,
    ]);
    const started = publisher.payload(0);
    const failed = publisher.payload(1);
    assert.equal(failed.requestId, started.requestId);
    assert.equal(failed.outcome, "error");
    assert.equal(failed.category, "provider-failed");
    assert.equal(failed.correlationId, "corr-fail");
    assert.equal(typeof failed.durationMs, "number");
    assert.ok((failed.durationMs as number) >= 0);
    const serialized = failed.error as Record<string, unknown>;
    assert.equal(serialized.name, "ProviderError");
    assert.equal(serialized.code, "NEXUS_PROVIDER");
    assert.equal(serialized.message, "Provider invoke failed");
    assert.equal(publisher.events[1]?.options?.correlationId, "corr-fail");
  });

  it("emits a failed event with category timeout when the request times out", async () => {
    const publisher = new RecordingPublisher();
    const runtime = providerRuntimeWith(
      providerAdapterFor("p-one", {
        invoke() {
          return new Promise<ProviderResponse>(() => undefined);
        },
      }),
      publisher,
    );
    await runtime.createAdapter("p-one");
    await assert.rejects(runtime.invoke(request(), { timeoutMs: 15 }), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "timeout");
      return true;
    });
    assert.deepEqual(publisher.types(), [
      ProviderEventTypes.RequestStarted,
      ProviderEventTypes.RequestFailed,
    ]);
    assert.equal(publisher.payload(1).category, "timeout");
    assert.equal(publisher.payload(1).outcome, "error");
  });

  it("keeps invoke working unchanged when no events publisher is configured", async () => {
    const runtime = providerRuntimeWith(
      providerAdapterFor("p-one", {
        async invoke() {
          return { content: "plain", finishReason: "stop" };
        },
      }),
    );
    await runtime.createAdapter("p-one");
    const response = await runtime.invoke(request());
    assert.equal(response.content, "plain");
  });

  it("isolates throwing EventBus handlers and rejecting publishers from invoke", async () => {
    const bus = new EventBus();
    let handled = 0;
    bus.on(ProviderEventTypes.RequestStarted, () => {
      handled += 1;
      throw new Error("handler boom");
    });
    const registry: ProviderRuntimeRegistry = {
      has: () => true,
      list: () => ["p-one"],
      create: async () =>
        providerAdapterFor("p-one", {
          async invoke() {
            return { content: "bus-ok", finishReason: "stop" };
          },
        }),
    };
    const busRuntime = new ProviderRuntime({ registry, events: bus });
    await busRuntime.createAdapter("p-one");
    const busResponse = await busRuntime.invoke(request());
    assert.equal(busResponse.content, "bus-ok");
    assert.equal(handled, 1);

    const failing = new RecordingPublisher();
    failing.failOn = ProviderEventTypes.RequestStarted;
    const failingRuntime = providerRuntimeWith(
      providerAdapterFor("p-one", {
        async invoke() {
          return { content: "publisher-ok", finishReason: "stop" };
        },
      }),
      failing,
    );
    await failingRuntime.createAdapter("p-one");
    const response = await failingRuntime.invoke(request());
    assert.equal(response.content, "publisher-ok");
    assert.deepEqual(failing.types(), [
      ProviderEventTypes.RequestStarted,
      ProviderEventTypes.RequestCompleted,
    ]);
  });

  it("emits exactly one started and one completed event for a fully consumed stream", async () => {
    const publisher = new RecordingPublisher();
    const runtime = providerRuntimeWith(
      providerAdapterFor("p-one", {
        async *stream() {
          yield { type: "start" };
          yield { type: "delta", text: "hi" };
          yield { type: "done", response: { content: "hi", finishReason: "stop" } };
        },
      }),
      publisher,
    );
    await runtime.createAdapter("p-one");
    const seen: string[] = [];
    for await (const event of runtime.stream(request(), { metadata: { runId: "run-s" } })) {
      seen.push(event.type);
    }
    assert.deepEqual(seen, ["start", "delta", "done"]);
    assert.deepEqual(publisher.types(), [
      ProviderEventTypes.RequestStarted,
      ProviderEventTypes.RequestCompleted,
    ]);
    const started = publisher.payload(0);
    const completed = publisher.payload(1);
    assert.equal(started.method, "stream");
    assert.equal(started.runId, "run-s");
    assert.equal(completed.requestId, started.requestId);
    assert.equal(completed.outcome, "success");
    assert.equal(completed.method, "stream");
  });

  it("emits one failed event when a stream reports a terminal error", async () => {
    const publisher = new RecordingPublisher();
    const runtime = providerRuntimeWith(
      providerAdapterFor("p-one", {
        async *stream() {
          yield { type: "start" };
          yield {
            type: "error",
            error: { message: "slow down", category: "rate-limit", retryable: true },
          };
        },
      }),
      publisher,
    );
    await runtime.createAdapter("p-one");
    await assert.rejects(
      async () => {
        for await (const _event of runtime.stream(request())) {
          // drain
        }
      },
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "rate-limit");
        return true;
      },
    );
    assert.deepEqual(publisher.types(), [
      ProviderEventTypes.RequestStarted,
      ProviderEventTypes.RequestFailed,
    ]);
    assert.equal(publisher.payload(1).category, "rate-limit");
    assert.equal(publisher.payload(1).outcome, "error");
  });
});

describe("AgentRuntime domain events", () => {
  it("exposes the exact reserved agent event names", () => {
    assert.deepEqual(AgentEventTypes, {
      RunStarted: "nexus.agent.run.started",
      RunSucceeded: "nexus.agent.run.succeeded",
      RunFailed: "nexus.agent.run.failed",
      RunCancelled: "nexus.agent.run.cancelled",
    });
  });

  it("emits started and exactly one succeeded terminal event across duplicate result() calls", async () => {
    const publisher = new RecordingPublisher();
    const runtime = new AgentRuntime({
      registry: echoRegistry(() => ({ output: "done", finishReason: "stop" })),
      events: publisher,
    });
    const handle = await runtime.run("agent.echo", { task: "hello" }, { sessionId: "session-1" });
    assert.equal(publisher.events.length, 0, "no event before the run begins");
    const first = handle.result();
    const second = handle.result();
    assert.equal(first, second);
    assert.equal((await first).output, "done");
    assert.equal((await second).output, "done");
    assert.deepEqual(publisher.types(), [
      AgentEventTypes.RunStarted,
      AgentEventTypes.RunSucceeded,
    ]);
    const started = publisher.payload(0);
    const succeeded = publisher.payload(1);
    assert.equal(started.runId, handle.runId);
    assert.equal(started.agentId, "agent.echo");
    assert.equal(started.sessionId, "session-1");
    assert.equal(succeeded.runId, handle.runId);
    assert.equal(succeeded.outcome, "succeeded");
    assert.equal(succeeded.finishReason, "stop");
    assert.equal(succeeded.startedAt, started.startedAt);
    assert.equal(typeof succeeded.durationMs, "number");
    assert.ok((succeeded.durationMs as number) >= 0);
    assert.equal(publisher.events[0]?.options?.correlationId, handle.runId);
    assert.equal(publisher.events.length, 2, "exactly one terminal event");
  });

  it("propagates metadata correlationId into payload and event envelope", async () => {
    const publisher = new RecordingPublisher();
    const runtime = new AgentRuntime({
      registry: echoRegistry(() => ({ output: "ok", finishReason: "stop" })),
      events: publisher,
    });
    const handle = await runtime.run("agent.echo", { task: "hi", metadata: { correlationId: "corr-9" } });
    await handle.result();
    assert.equal(publisher.payload(0).correlationId, "corr-9");
    assert.equal(publisher.payload(1).correlationId, "corr-9");
    assert.equal(publisher.events[0]?.options?.correlationId, "corr-9");
    assert.equal(publisher.events[1]?.options?.correlationId, "corr-9");
  });

  it("emits failed with category, message and run fields when the adapter fails", async () => {
    const publisher = new RecordingPublisher();
    const runtime = new AgentRuntime({
      registry: echoRegistry(() => {
        throw new Error("kaboom");
      }),
      events: publisher,
    });
    const handle = await runtime.run("agent.echo", { task: "hi" }, { sessionId: "session-fail" });
    await assert.rejects(handle.result(), isAgentErrorWith("agent-failed"));
    assert.deepEqual(publisher.types(), [AgentEventTypes.RunStarted, AgentEventTypes.RunFailed]);
    const failed = publisher.payload(1);
    assert.equal(failed.outcome, "failed");
    assert.equal(failed.category, "agent-failed");
    assert.equal(failed.runId, handle.runId);
    assert.equal(failed.agentId, "agent.echo");
    assert.equal(failed.sessionId, "session-fail");
    assert.match(String(failed.message), /kaboom/);
    assert.equal(typeof failed.durationMs, "number");
  });

  it("emits started then cancelled with reason when a running run is cancelled", async () => {
    const publisher = new RecordingPublisher();
    let signalStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const runtime = new AgentRuntime({
      registry: echoRegistry((_request, options) => {
        return new Promise<AgentResponse>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          signalStarted?.();
        });
      }),
      events: publisher,
    });
    const handle = await runtime.run("agent.echo", { task: "wait" });
    const pending = handle.result();
    await started;
    assert.equal(handle.state(), "running");
    handle.cancel("user stop");
    await assert.rejects(pending, isAgentErrorWith("cancelled"));
    assert.deepEqual(publisher.types(), [AgentEventTypes.RunStarted, AgentEventTypes.RunCancelled]);
    const cancelled = publisher.payload(1);
    assert.equal(cancelled.outcome, "cancelled");
    assert.equal(cancelled.category, "cancelled");
    assert.equal(cancelled.reason, "user stop");
    assert.equal(cancelled.runId, handle.runId);
    assert.match(String(cancelled.message), /cancelled/);
  });

  it("emits only the cancelled terminal event when cancelled before the run starts", async () => {
    const publisher = new RecordingPublisher();
    const runtime = new AgentRuntime({
      registry: echoRegistry(() => ({ output: "never", finishReason: "stop" })),
      events: publisher,
    });
    const handle = await runtime.run("agent.echo", { task: "never" });
    handle.cancel("early");
    await assert.rejects(handle.result(), isAgentErrorWith("cancelled"));
    assert.deepEqual(publisher.types(), [AgentEventTypes.RunCancelled]);
    const cancelled = publisher.payload(0);
    assert.equal(cancelled.outcome, "cancelled");
    assert.equal(cancelled.category, "cancelled");
    assert.equal(cancelled.reason, "early");
    assert.equal(cancelled.runId, handle.runId);
  });

  it("emits started then cancelled with category timeout when the run times out", async () => {
    const publisher = new RecordingPublisher();
    const runtime = new AgentRuntime({
      registry: echoRegistry(() => new Promise<AgentResponse>(() => undefined)),
      events: publisher,
    });
    const handle = await runtime.run("agent.echo", { task: "hang" }, { timeoutMs: 15 });
    await assert.rejects(handle.result(), isAgentErrorWith("timeout"));
    assert.deepEqual(publisher.types(), [AgentEventTypes.RunStarted, AgentEventTypes.RunCancelled]);
    const cancelled = publisher.payload(1);
    assert.equal(cancelled.outcome, "cancelled");
    assert.equal(cancelled.category, "timeout");
    assert.equal(cancelled.runId, handle.runId);
  });

  it("isolates failing event publishers from run success and failure outcomes", async () => {
    const successPublisher = new RecordingPublisher();
    successPublisher.failOn = AgentEventTypes.RunStarted;
    const okRuntime = new AgentRuntime({
      registry: echoRegistry(() => ({ output: "still ok", finishReason: "stop" })),
      events: successPublisher,
    });
    const okHandle = await okRuntime.run("agent.echo", { task: "hi" });
    assert.equal((await okHandle.result()).output, "still ok");
    assert.deepEqual(successPublisher.types(), [
      AgentEventTypes.RunStarted,
      AgentEventTypes.RunSucceeded,
    ]);

    const failurePublisher = new RecordingPublisher();
    failurePublisher.failOn = AgentEventTypes.RunFailed;
    const badRuntime = new AgentRuntime({
      registry: echoRegistry(() => {
        throw new Error("original failure");
      }),
      events: failurePublisher,
    });
    const badHandle = await badRuntime.run("agent.echo", { task: "hi" });
    await assert.rejects(badHandle.result(), (error: unknown) => {
      assert.ok(error instanceof AgentError);
      assert.equal(error.details?.category, "agent-failed");
      assert.match(error.message, /original failure/);
      return true;
    });
  });

  it("runs unchanged when no events publisher is configured", async () => {
    const runtime = new AgentRuntime({
      registry: echoRegistry(() => ({ output: "plain", finishReason: "stop" })),
    });
    const handle = await runtime.run("agent.echo", { task: "hi" });
    assert.equal((await handle.result()).output, "plain");
    assert.equal(handle.state(), "succeeded");
  });
});
