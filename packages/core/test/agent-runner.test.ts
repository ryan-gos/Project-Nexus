import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AgentError,
  AgentEventTypes,
  CONTRACT_VERSION,
  ErrorCodes,
  SessionError,
  SessionEventTypes,
  ValidationError,
  type AgentAdapter,
  type AgentFactory,
  type AgentRequest,
  type AgentResponse,
  type AgentRunOptions,
  type EventOptions,
  type EventPublisher,
  type Logger,
  type LogFields,
  type NexusEvent,
  type ProviderInvokeOptions,
  type ProviderRequest,
  type ProviderResponse,
  type SessionStore,
} from "@nexus/contracts";
import {
  AgentRegistry,
  AgentRunner,
  AgentRuntime,
  AgentSessionBridge,
  InMemorySessionStore,
  type AgentRunnerOptions,
} from "@nexus/core";

interface RecordedEvent {
  type: string;
  payload: unknown;
  options?: EventOptions;
}

class RecordingPublisher implements EventPublisher {
  readonly events: RecordedEvent[] = [];

  async emit<T = unknown>(
    type: string,
    payload: T,
    options: EventOptions = {},
  ): Promise<NexusEvent<T>> {
    this.events.push({ type, payload, options });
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

  count(type: string): number {
    return this.types().filter((candidate) => candidate === type).length;
  }

  payload(index: number): Record<string, unknown> {
    const event = this.events[index];
    assert.ok(event !== undefined, "expected recorded event at index " + String(index));
    return event.payload as Record<string, unknown>;
  }
}

interface CapturedLog {
  level: string;
  message: string;
  fields?: LogFields;
}

function capturingLogger(): { logger: Logger; logs: CapturedLog[] } {
  const logs: CapturedLog[] = [];
  const record = (level: string, message: string, fields?: LogFields): void => {
    const entry: CapturedLog = { level, message };
    if (fields !== undefined) entry.fields = fields;
    logs.push(entry);
  };
  const logger: Logger = {
    level: "trace",
    child() {
      return logger;
    },
    trace(message, fields) {
      record("trace", message, fields);
    },
    debug(message, fields) {
      record("debug", message, fields);
    },
    info(message, fields) {
      record("info", message, fields);
    },
    warn(message, fields) {
      record("warn", message, fields);
    },
    error(message, fields) {
      record("error", message, fields);
    },
    fatal(message, fields) {
      record("fatal", message, fields);
    },
  };
  return { logger, logs };
}

function registryWith(
  handler: (request: AgentRequest, options?: AgentRunOptions) => Promise<AgentResponse> | AgentResponse,
): AgentRegistry {
  const registry = new AgentRegistry();
  const adapter: AgentAdapter = {
    descriptor: { id: "agent.echo", name: "Echo Agent", version: "1.0.0", capabilities: [] },
    run: (request, options) => Promise.resolve(handler(request, options)),
  };
  const factory: AgentFactory = { agentId: "agent.echo", create: () => adapter };
  registry.registerFactory(factory);
  return registry;
}

function pendingAdapterRegistry(): AgentRegistry {
  return registryWith((_request, options) => {
    return new Promise<AgentResponse>((resolve) => {
      const signal = options?.signal;
      if (signal === undefined) return;
      if (signal.aborted) {
        resolve({ output: "late", finishReason: "stop" });
        return;
      }
      signal.addEventListener("abort", () => resolve({ output: "late", finishReason: "stop" }), { once: true });
    });
  });
}

function isAgentErrorWith(category: string): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert.ok(error instanceof AgentError, "expected AgentError, got " + String(error));
    assert.equal(error.code, ErrorCodes.AGENT);
    assert.equal(error.details?.category, category);
    return true;
  };
}

function failingStore(): SessionStore {
  const deny = async (): Promise<never> => {
    throw new SessionError("store offline", { details: { category: "persistence-failed" } });
  };
  return {
    create: deny,
    get: deny,
    list: deny,
    appendMessage: deny,
    messages: deny,
    delete: deny,
    listCheckpoints: deny,
    saveCheckpoint: deny,
    resume: deny,
  };
}

async function sessionSetup(sessionIds: string[] = ["s-1"]): Promise<{
  store: InMemorySessionStore;
  publisher: RecordingPublisher;
  bridge: AgentSessionBridge;
}> {
  const store = new InMemorySessionStore();
  for (const id of sessionIds) await store.create({ id });
  const publisher = new RecordingPublisher();
  const bridge = new AgentSessionBridge({ store, events: publisher });
  return { store, publisher, bridge };
}

describe("AgentRunner construction validation", () => {
  it("requires an AgentRuntime with run()", () => {
    for (const options of [
      {},
      { runtime: undefined },
      { runtime: null },
      { runtime: { run: "not-a-function" } },
    ]) {
      assert.throws(
        () => new AgentRunner(options as unknown as AgentRunnerOptions),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError, "expected ValidationError");
          assert.equal(error.code, ErrorCodes.VALIDATION);
          assert.match(error.message, /AgentRuntime/);
          return true;
        },
      );
    }
  });

  it("validates sessions, provider, events and checkpointEvery", () => {
    const runtime = new AgentRuntime({ registry: registryWith(() => ({ output: "ok", finishReason: "stop" })) });
    const valid = { runtime };
    assert.doesNotThrow(() => new AgentRunner(valid));

    const badOptions: AgentRunnerOptions[] = [
      { runtime, sessions: { beginRun: "x" } as unknown as AgentSessionBridge },
      { runtime, provider: { invoke: "x" } as unknown as AgentRunnerOptions["provider"] },
      { runtime, events: { emit: "x" } as unknown as EventPublisher },
      { runtime, checkpointEvery: 0 },
      { runtime, checkpointEvery: -1 },
      { runtime, checkpointEvery: 1.5 },
      { runtime, checkpointEvery: Number.NaN },
    ];
    for (const options of badOptions) {
      assert.throws(
        () => new AgentRunner(options),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError, "expected ValidationError");
          return true;
        },
      );
    }
  });

  it("rejects a blank agentId at run time with ValidationError", async () => {
    const runtime = new AgentRuntime({ registry: registryWith(() => ({ output: "ok", finishReason: "stop" })) });
    const runner = new AgentRunner({ runtime });
    await assert.rejects(runner.run("  ", { task: "hello" }), (error: unknown) => {
      assert.ok(error instanceof ValidationError);
      return true;
    });
  });
});

describe("AgentRunner happy path with sessions", () => {
  it("records user then assistant messages, saves start/end checkpoints and emits bridged events", async () => {
    const { store, publisher, bridge } = await sessionSetup(["s-happy"]);
    const registry = registryWith(() => ({
      output: "hello world",
      finishReason: "stop",
      usage: { inputTokens: 3, outputTokens: 4 },
    }));
    const runtime = new AgentRuntime({ registry, events: publisher });
    const runner = new AgentRunner({ runtime, sessions: bridge, events: publisher });

    const result = await runner.run("agent.echo", { sessionId: "s-happy", task: "do the thing" });

    assert.match(result.runId, /^run_/);
    assert.equal(result.agentId, "agent.echo");
    assert.equal(result.sessionId, "s-happy");
    assert.equal(result.output, "hello world");
    assert.equal(result.finishReason, "stop");
    assert.deepEqual(result.usage, { inputTokens: 3, outputTokens: 4 });
    assert.equal(result.status, "succeeded");
    assert.equal(result.error, undefined);
    assert.equal(result.checkpointIds.length, 2);

    const messages = await store.messages("s-happy");
    assert.equal(messages.length, 2);
    assert.equal(messages[0]?.role, "user");
    assert.equal(messages[0]?.content, "do the thing");
    assert.equal(messages[0]?.runId, result.runId);
    assert.equal(messages[0]?.correlationId, result.runId);
    assert.equal(messages[1]?.role, "assistant");
    assert.equal(messages[1]?.content, "hello world");
    assert.equal(messages[1]?.runId, result.runId);
    assert.equal(messages[1]?.correlationId, result.runId);

    const checkpoints = await store.listCheckpoints("s-happy");
    assert.equal(checkpoints.length, 2);
    assert.deepEqual(result.checkpointIds, [checkpoints[0]?.id, checkpoints[1]?.id]);
    assert.equal(checkpoints[0]?.sequence, 1);
    assert.deepEqual(checkpoints[0]?.state, {
      runId: result.runId,
      agentId: "agent.echo",
      status: "running",
      steps: 0,
    });
    assert.deepEqual(checkpoints[0]?.metadata, { runId: result.runId });
    assert.equal(checkpoints[1]?.sequence, 2);
    assert.deepEqual(checkpoints[1]?.state, {
      runId: result.runId,
      agentId: "agent.echo",
      status: "succeeded",
      steps: 1,
    });
    assert.deepEqual(checkpoints[1]?.metadata, { runId: result.runId });

    const types = publisher.types();
    assert.equal(publisher.count(AgentEventTypes.RunStarted), 1);
    assert.equal(publisher.count(AgentEventTypes.RunSucceeded), 1);
    assert.equal(publisher.count(AgentEventTypes.RunFailed), 0);
    assert.equal(publisher.count(AgentEventTypes.RunCancelled), 0);
    assert.equal(publisher.count(SessionEventTypes.MessageAppended), 2);
    assert.equal(publisher.count(SessionEventTypes.CheckpointSaved), 2);
    assert.ok(types.indexOf(SessionEventTypes.MessageAppended) < types.indexOf(AgentEventTypes.RunStarted));

    for (const event of publisher.events) {
      // Agent run events and message.appended carry the run correlation; checkpoint.saved is
      // emitted by the bridge without a correlation envelope field (existing bridge behavior).
      if (
        event.type.startsWith("nexus.agent.run.") ||
        event.type === SessionEventTypes.MessageAppended
      ) {
        assert.equal(event.options?.correlationId, result.runId, "correlationId on " + event.type);
      }
    }
    const assistantEvent = publisher.events.find(
      (event) => event.type === SessionEventTypes.MessageAppended && (event.payload as Record<string, unknown>).role === "assistant",
    );
    assert.ok(assistantEvent !== undefined);
    assert.equal((assistantEvent.payload as Record<string, unknown>).content, "hello world");
  });

  it("uses metadata.correlationId for the session hand-off when provided", async () => {
    const { store, bridge } = await sessionSetup(["s-corr"]);
    const runtime = new AgentRuntime({ registry: registryWith(() => ({ output: "ok", finishReason: "stop" })) });
    const runner = new AgentRunner({ runtime, sessions: bridge });

    const result = await runner.run("agent.echo", {
      sessionId: "s-corr",
      task: "correlated",
      metadata: { correlationId: "corr-42" },
    });

    const messages = await store.messages("s-corr");
    assert.equal(messages[0]?.correlationId, "corr-42");
    assert.equal(messages[0]?.runId, result.runId);
    assert.equal(messages[1]?.correlationId, "corr-42");
    assert.equal(messages[1]?.runId, result.runId);
  });

  it("honours checkpointState and checkpointEvery cadence", async () => {
    const { store, publisher, bridge } = await sessionSetup(["s-steps", "s-cadence"]);
    const runtime = new AgentRuntime({ registry: registryWith(() => ({ output: "done", finishReason: "stop" })) });
    const runner = new AgentRunner({ runtime, sessions: bridge, checkpointEvery: 1 });

    const steps: number[] = [];
    const custom = await runner.run(
      "agent.echo",
      { sessionId: "s-steps", task: "custom state" },
      {
        checkpointState: (step) => {
          steps.push(step);
          return { custom: true, step };
        },
      },
    );
    assert.deepEqual(steps, [0, 1]);
    assert.equal(custom.checkpointIds.length, 2);
    const stored = await store.listCheckpoints("s-steps");
    assert.deepEqual(stored[0]?.state, { custom: true, step: 0 });
    assert.deepEqual(stored[1]?.state, { custom: true, step: 1 });
    assert.deepEqual(stored[0]?.metadata, { runId: custom.runId });

    const cadenceRunner = new AgentRunner({ runtime, sessions: bridge, checkpointEvery: 2 });
    const cadenceSteps: number[] = [];
    const cadence = await cadenceRunner.run(
      "agent.echo",
      { sessionId: "s-cadence", task: "cadence" },
      {
        checkpointState: (step) => {
          cadenceSteps.push(step);
          return { step };
        },
      },
    );
    assert.deepEqual(cadenceSteps, [0]);
    assert.equal(cadence.checkpointIds.length, 1);
    assert.equal((await store.listCheckpoints("s-cadence")).length, 1);
    assert.equal(publisher.count(SessionEventTypes.CheckpointSaved), 3);
  });
});

describe("AgentRunner failure, cancel and timeout paths", () => {
  it("propagates the AgentError, records a system message and failed end checkpoint", async () => {
    const rootCause = new Error("adapter exploded");
    const { store, publisher, bridge } = await sessionSetup(["s-fail"]);
    const registry = registryWith(() => {
      throw rootCause;
    });
    const runtime = new AgentRuntime({ registry, events: publisher });
    const runner = new AgentRunner({ runtime, sessions: bridge });

    await assert.rejects(
      runner.run("agent.echo", { sessionId: "s-fail", task: "explode" }),
      (error: unknown) => {
        assert.ok(error instanceof AgentError);
        assert.equal(error.code, ErrorCodes.AGENT);
        assert.equal(error.details?.category, "agent-failed");
        assert.equal(error.cause, rootCause);
        assert.match(error.message, /adapter exploded/);
        return true;
      },
    );

    const messages = await store.messages("s-fail");
    assert.equal(messages.length, 2);
    assert.equal(messages[0]?.role, "user");
    assert.equal(messages[0]?.content, "explode");
    assert.equal(messages[1]?.role, "system");
    assert.match(messages[1]?.content ?? "", /^Agent run failed: /);
    assert.match(messages[1]?.content ?? "", /adapter exploded/);
    assert.equal(messages[1]?.metadata?.status, "failed");
    assert.equal(messages[1]?.metadata?.category, "agent-failed");

    const checkpoints = await store.listCheckpoints("s-fail");
    assert.equal(checkpoints.length, 2);
    assert.deepEqual(checkpoints[1]?.state, {
      runId: messages[1]?.runId,
      agentId: "agent.echo",
      status: "failed",
      steps: 1,
    });
    assert.equal(checkpoints[1]?.metadata?.runId, messages[1]?.runId);

    assert.equal(publisher.count(AgentEventTypes.RunStarted), 1);
    assert.equal(publisher.count(AgentEventTypes.RunFailed), 1);
    assert.equal(publisher.count(SessionEventTypes.MessageAppended), 2);
    assert.equal(publisher.count(SessionEventTypes.CheckpointSaved), 2);
  });

  it("rejects a cancelled run when the signal is aborted before start", async () => {
    const { store, publisher, bridge } = await sessionSetup(["s-cancel-before"]);
    const runtime = new AgentRuntime({ registry: pendingAdapterRegistry(), events: publisher });
    const runner = new AgentRunner({ runtime, sessions: bridge });
    const controller = new AbortController();
    controller.abort();

    await assert.rejects(
      runner.run("agent.echo", { sessionId: "s-cancel-before", task: "never runs" }, { signal: controller.signal }),
      isAgentErrorWith("cancelled"),
    );

    const messages = await store.messages("s-cancel-before");
    assert.equal(messages.length, 2);
    assert.equal(messages[1]?.role, "system");
    assert.match(messages[1]?.content ?? "", /^Agent run cancelled: /);
    assert.equal(messages[1]?.metadata?.status, "cancelled");
    const checkpoints = await store.listCheckpoints("s-cancel-before");
    assert.equal(checkpoints[1]?.state?.status, "cancelled");
    assert.equal(publisher.count(AgentEventTypes.RunStarted), 0);
    assert.equal(publisher.count(AgentEventTypes.RunCancelled), 1);
  });

  it("rejects a cancelled run when the signal aborts after start", async () => {
    const { store, publisher, bridge } = await sessionSetup(["s-cancel-after"]);
    const runtime = new AgentRuntime({ registry: pendingAdapterRegistry(), events: publisher });
    const runner = new AgentRunner({ runtime, sessions: bridge });
    const controller = new AbortController();

    const promise = runner.run(
      "agent.echo",
      { sessionId: "s-cancel-after", task: "slow" },
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 10);

    await assert.rejects(promise, isAgentErrorWith("cancelled"));

    const messages = await store.messages("s-cancel-after");
    assert.equal(messages.length, 2);
    assert.equal(messages[1]?.role, "system");
    assert.match(messages[1]?.content ?? "", /^Agent run cancelled/);
    assert.equal((await store.listCheckpoints("s-cancel-after"))[1]?.state?.status, "cancelled");
    assert.equal(publisher.count(AgentEventTypes.RunCancelled), 1);
  });

  it("rejects on timeout with category timeout and records the outcome", async () => {
    const { store, publisher, bridge } = await sessionSetup(["s-timeout"]);
    const runtime = new AgentRuntime({ registry: pendingAdapterRegistry(), events: publisher });
    const runner = new AgentRunner({ runtime, sessions: bridge });

    await assert.rejects(
      runner.run("agent.echo", { sessionId: "s-timeout", task: "slow" }, { timeoutMs: 10 }),
      isAgentErrorWith("timeout"),
    );

    const messages = await store.messages("s-timeout");
    assert.equal(messages.length, 2);
    assert.equal(messages[1]?.role, "system");
    assert.match(messages[1]?.content ?? "", /^Agent run cancelled \(timeout\): /);
    assert.equal(messages[1]?.metadata?.status, "cancelled");
    assert.equal(messages[1]?.metadata?.category, "timeout");
    assert.equal((await store.listCheckpoints("s-timeout"))[1]?.state?.status, "cancelled");
    assert.equal(publisher.count(AgentEventTypes.RunCancelled), 1);
  });
});

describe("AgentRunner without sessions and with recording failures", () => {
  it("runs without a bridge and returns empty checkpointIds", async () => {
    const publisher = new RecordingPublisher();
    const runtime = new AgentRuntime({
      registry: registryWith(() => ({ output: "solo", finishReason: "length" })),
      events: publisher,
    });
    const runner = new AgentRunner({ runtime });

    const result = await runner.run("agent.echo", { task: "solo task" });
    assert.equal(result.output, "solo");
    assert.equal(result.finishReason, "length");
    assert.equal(result.status, "succeeded");
    assert.equal(result.sessionId, undefined);
    assert.deepEqual(result.checkpointIds, []);
    assert.equal(publisher.count(AgentEventTypes.RunStarted), 1);
    assert.equal(publisher.count(AgentEventTypes.RunSucceeded), 1);
    assert.equal(publisher.count(SessionEventTypes.MessageAppended), 0);
    assert.equal(publisher.count(SessionEventTypes.CheckpointSaved), 0);
  });

  it("skips session recording when no sessionId is given", async () => {
    const { store, publisher, bridge } = await sessionSetup(["s-unused"]);
    const runtime = new AgentRuntime({
      registry: registryWith(() => ({ output: "no session", finishReason: "stop" })),
      events: publisher,
    });
    const runner = new AgentRunner({ runtime, sessions: bridge });

    const result = await runner.run("agent.echo", { task: "no session id" });
    assert.deepEqual(result.checkpointIds, []);
    assert.equal(result.sessionId, undefined);
    assert.equal((await store.messages("s-unused")).length, 0);
    assert.equal((await store.listCheckpoints("s-unused")).length, 0);
    assert.equal(publisher.count(AgentEventTypes.RunSucceeded), 1);
    assert.equal(publisher.count(SessionEventTypes.MessageAppended), 0);
  });

  it("keeps the original failure when session recording throws and logs a warning", async () => {
    const rootCause = new Error("original failure");
    const { logger, logs } = capturingLogger();
    const bridge = new AgentSessionBridge({ store: failingStore() });
    const registry = registryWith(() => {
      throw rootCause;
    });
    const runner = new AgentRunner({
      runtime: new AgentRuntime({ registry }),
      sessions: bridge,
      logger,
    });

    await assert.rejects(
      runner.run("agent.echo", { sessionId: "s-broken", task: "fail" }),
      (error: unknown) => {
        assert.ok(error instanceof AgentError);
        assert.equal(error.details?.category, "agent-failed");
        assert.equal(error.cause, rootCause);
        return true;
      },
    );

    const warnings = logs.filter((entry) => entry.level === "warn");
    assert.ok(warnings.length >= 1, "expected at least one warning");
    assert.ok(warnings.some((entry) => /agent runner session message failed/.test(entry.message)));
    assert.ok(warnings.some((entry) => /agent runner session checkpoint failed/.test(entry.message)));
  });

  it("still returns a successful result when session recording throws", async () => {
    const { logger, logs } = capturingLogger();
    const bridge = new AgentSessionBridge({ store: failingStore() });
    const runtime = new AgentRuntime({ registry: registryWith(() => ({ output: "still works", finishReason: "stop" })) });
    const runner = new AgentRunner({ runtime, sessions: bridge, logger });

    const result = await runner.run("agent.echo", { sessionId: "s-broken-ok", task: "succeed" });
    assert.equal(result.status, "succeeded");
    assert.equal(result.output, "still works");
    assert.deepEqual(result.checkpointIds, []);
    assert.ok(logs.some((entry) => entry.level === "warn"));
  });
});

describe("AgentRunner provider port passthrough", () => {
  it("forwards the provider port through run context without owning its lifecycle", async () => {
    const calls: ProviderRequest[] = [];
    let disposed = 0;
    const provider = {
      async invoke(request: ProviderRequest, _options?: ProviderInvokeOptions): Promise<ProviderResponse> {
        calls.push(request);
        return { content: "from-provider", finishReason: "stop" };
      },
      dispose() {
        disposed += 1;
      },
    };
    const registry = registryWith(async (request, options) => {
      const services = options?.context?.services as Record<string, unknown> | undefined;
      const port = services?.provider as
        | { invoke(r: ProviderRequest, o?: ProviderInvokeOptions): Promise<ProviderResponse> }
        | undefined;
      assert.ok(port !== undefined, "provider port should be reachable via context.services.provider");
      const response = await port.invoke({
        model: { providerId: "p-one", modelId: "m-one" },
        messages: [{ role: "user", content: request.input }],
      });
      return { output: response.content, finishReason: "stop" };
    });
    const runtime = new AgentRuntime({ registry });
    const runner = new AgentRunner({ runtime, provider });

    const result = await runner.run("agent.echo", { task: "use provider" });
    assert.equal(result.output, "from-provider");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.messages[0]?.content, "use provider");
    assert.equal(disposed, 0, "runner must never dispose provider adapters");
  });

  it("lets a runtime-configured provider take precedence over the runner provider", async () => {
    let invocation = "";
    const runtimeProvider = {
      async invoke(): Promise<ProviderResponse> {
        invocation = "runtime";
        return { content: "runtime", finishReason: "stop" };
      },
    };
    const runnerProvider = {
      async invoke(): Promise<ProviderResponse> {
        invocation = "runner";
        return { content: "runner", finishReason: "stop" };
      },
    };
    const registry = registryWith(async (_request, options) => {
      const services = options?.context?.services as Record<string, unknown>;
      const port = services.provider as { invoke(): Promise<ProviderResponse> };
      const response = await port.invoke();
      return { output: response.content, finishReason: "stop" };
    });
    const runtime = new AgentRuntime({ registry, provider: runtimeProvider });
    const runner = new AgentRunner({ runtime, provider: runnerProvider });

    const result = await runner.run("agent.echo", { task: "precedence" });
    assert.equal(invocation, "runtime");
    assert.equal(result.output, "runtime");
  });
});
