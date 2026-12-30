import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AgentError,
  AgentEventTypes,
  CONTRACT_VERSION,
  SessionError,
  SessionEventTypes,
  ValidationError,
  type AgentAdapter,
  type AgentProviderPort,
  type AgentRequest,
  type AgentResponse,
  type AgentRunOptions,
  type EventOptions,
  type EventPublisher,
  type LogFields,
  type Logger,
  type NexusEvent,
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
} from "@nexus/core";

interface RecordedEvent {
  type: string;
  payload: Record<string, unknown>;
  options: EventOptions;
}

class RecordingPublisher implements EventPublisher {
  readonly events: RecordedEvent[] = [];

  async emit<T = unknown>(type: string, payload: T, options: EventOptions = {}): Promise<NexusEvent<T>> {
    this.events.push({ type, payload: payload as Record<string, unknown>, options });
    const event: NexusEvent<T> = {
      id: "evt-" + String(this.events.length),
      type,
      source: "qa.wave-02e",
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

type AgentRunFn = (request: AgentRequest, options: AgentRunOptions) => Promise<AgentResponse>;

const AGENT_ID = "qa.agent";
const SESSION_ID = "session-e4";
const FIXED_NOW = "2026-12-26T00:00:00.000Z";

interface EnvOptions {
  withSessions?: boolean;
  runtimeProvider?: AgentProviderPort;
  runnerProvider?: AgentProviderPort;
  logger?: Logger;
}

async function makeEnv(
  run: AgentRunFn,
  options: EnvOptions = {},
): Promise<{
  runner: AgentRunner;
  runtime: AgentRuntime;
  publisher: RecordingPublisher;
  store: InMemorySessionStore;
  bridge: AgentSessionBridge;
}> {
  const publisher = new RecordingPublisher();
  const registry = new AgentRegistry();
  const adapter: AgentAdapter = {
    descriptor: { id: AGENT_ID, name: "QA Agent", version: "1.0.0", capabilities: [] },
    run,
  };
  registry.registerFactory({ agentId: AGENT_ID, create: () => adapter });
  const runtime = new AgentRuntime({
    registry,
    events: publisher,
    ...(options.runtimeProvider !== undefined ? { provider: options.runtimeProvider } : {}),
  });
  const store = new InMemorySessionStore({ now: () => FIXED_NOW });
  await store.create({ id: SESSION_ID });
  const bridge = new AgentSessionBridge({ store, events: publisher, now: () => FIXED_NOW });
  const runner = new AgentRunner({
    runtime,
    ...(options.withSessions === false ? {} : { sessions: bridge }),
    ...(options.runnerProvider !== undefined ? { provider: options.runnerProvider } : {}),
    events: publisher,
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
  });
  return { runner, runtime, publisher, store, bridge };
}

function echoRun(request: AgentRequest): Promise<AgentResponse> {
  return Promise.resolve({ output: "reply:" + request.input, finishReason: "stop" });
}

async function caughtError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error;
  }
}

describe("Wave 02-E AgentRunner: error response handling", () => {
  it("marks an error-finished runtime run failed and emits only RunFailed", async () => {
    const env = await makeEnv(async () => ({
      output: "remote execution failed",
      finishReason: "error",
      metadata: { isError: true },
    }));
    const handle = await env.runtime.run(AGENT_ID, { task: "trigger remote failure" });

    await assert.rejects(
      handle.result(),
      (error: unknown) => {
        assert.ok(error instanceof AgentError);
        assert.equal(error.details?.category, "agent-failed");
        assert.equal(error.details?.finishReason, "error");
        assert.equal(error.details?.isError, true);
        return true;
      },
    );

    assert.equal(handle.state(), "failed");
    assert.equal(env.publisher.count(AgentEventTypes.RunFailed), 1);
    assert.equal(env.publisher.count(AgentEventTypes.RunSucceeded), 0);
  });

  it("treats an error-finished AgentResponse as a failed run", async () => {
    const env = await makeEnv(async () => ({
      output: "remote execution failed",
      finishReason: "error",
      metadata: { isError: true },
    }));
    await assert.rejects(
      env.runner.run(AGENT_ID, { sessionId: SESSION_ID, task: "trigger remote failure" }),
      (error: unknown) => {
        assert.ok(error instanceof AgentError);
        assert.equal(error.details?.category, "agent-failed");
        assert.equal(error.details?.finishReason, "error");
        assert.equal(error.details?.isError, true);
        return true;
      },
    );
    const checkpoints = await env.store.listCheckpoints(SESSION_ID);
    assert.equal(checkpoints[1]?.state?.status, "failed");
    assert.equal(env.publisher.count(AgentEventTypes.RunFailed), 1);
    assert.equal(env.publisher.count(AgentEventTypes.RunSucceeded), 0);
  });
});

describe("Wave 02-E AgentRunner: happy path orchestration", () => {
  it("records user before run and assistant after, saves start/end checkpoints and emits exact events", async () => {
    const env = await makeEnv(echoRun);
    const result = await env.runner.run(AGENT_ID, { sessionId: SESSION_ID, task: "hello" });

    assert.equal(result.status, "succeeded");
    assert.equal(result.agentId, AGENT_ID);
    assert.equal(result.sessionId, SESSION_ID);
    assert.equal(result.output, "reply:hello");
    assert.equal(result.finishReason, "stop");
    assert.equal(result.checkpointIds.length, 2);

    const messages = await env.store.messages(SESSION_ID);
    assert.deepEqual(
      messages.map((message) => ({ role: message.role, content: message.content, sequence: message.sequence })),
      [
        { role: "user", content: "hello", sequence: 1 },
        { role: "assistant", content: "reply:hello", sequence: 2 },
      ],
    );
    for (const message of messages) {
      assert.equal(message.runId, result.runId);
      assert.equal(message.correlationId, result.runId, "correlationId defaults to runId");
    }
    assert.deepEqual(messages[1]?.metadata, { finishReason: "stop" });

    const checkpoints = await env.store.listCheckpoints(SESSION_ID);
    assert.equal(checkpoints.length, 2);
    assert.deepEqual(
      checkpoints.map((checkpoint) => checkpoint.sequence),
      [1, 2],
    );
    assert.deepEqual(checkpoints[0]?.state, {
      runId: result.runId,
      agentId: AGENT_ID,
      status: "running",
      steps: 0,
    });
    assert.deepEqual(checkpoints[1]?.state, {
      runId: result.runId,
      agentId: AGENT_ID,
      status: "succeeded",
      steps: 1,
    });
    assert.deepEqual(checkpoints[0]?.metadata, { runId: result.runId });
    assert.deepEqual(checkpoints[1]?.metadata, { runId: result.runId });
    assert.deepEqual(result.checkpointIds, checkpoints.map((checkpoint) => checkpoint.id));

    assert.deepEqual(env.publisher.types(), [
      SessionEventTypes.MessageAppended,
      SessionEventTypes.CheckpointSaved,
      AgentEventTypes.RunStarted,
      AgentEventTypes.RunSucceeded,
      SessionEventTypes.MessageAppended,
      SessionEventTypes.CheckpointSaved,
    ]);
    assert.equal(env.publisher.count(SessionEventTypes.MessageAppended), 2);
    assert.equal(env.publisher.count(SessionEventTypes.CheckpointSaved), 2);
    assert.equal(env.publisher.count(AgentEventTypes.RunStarted), 1);
    assert.equal(env.publisher.count(AgentEventTypes.RunSucceeded), 1);
    assert.equal(env.publisher.count(AgentEventTypes.RunFailed), 0);
    assert.equal(env.publisher.count(AgentEventTypes.RunCancelled), 0);

    const events = env.publisher.events;
    assert.equal(events[0]?.options.correlationId, result.runId);
    assert.equal(events[1]?.options.correlationId, undefined);
    assert.equal(events[2]?.options.correlationId, result.runId);
    assert.equal(events[3]?.options.correlationId, result.runId);
    assert.equal(events[4]?.options.correlationId, result.runId);
    assert.equal(events[5]?.options.correlationId, undefined);
  });

  it("uses metadata.correlationId when provided and forwards metadata to the adapter", async () => {
    let seenRequest: AgentRequest | undefined;
    const env = await makeEnv(async (request) => {
      seenRequest = request;
      return { output: "ok", finishReason: "stop" };
    });
    const result = await env.runner.run(AGENT_ID, {
      sessionId: SESSION_ID,
      task: "correlated",
      metadata: { correlationId: "corr-e4", custom: 7 },
    });

    const requestMetadata = seenRequest?.options?.metadata;
    assert.deepEqual(requestMetadata, { correlationId: "corr-e4", custom: 7 });

    const messages = await env.store.messages(SESSION_ID);
    for (const message of messages) {
      assert.equal(message.correlationId, "corr-e4");
      assert.equal(message.runId, result.runId);
    }
    const agentEvents = env.publisher.events.filter((event) => event.type.startsWith("nexus.agent.run."));
    assert.equal(agentEvents.length, 2);
    for (const event of agentEvents) {
      assert.equal(event.options.correlationId, "corr-e4");
      assert.equal(event.payload.correlationId, "corr-e4");
    }
  });

  it("honours checkpointState and checkpointEvery cadence", async () => {
    const env = await makeEnv(echoRun);
    const runner = new AgentRunner({
      runtime: env.runtime,
      sessions: env.bridge,
      checkpointEvery: 2,
      events: env.publisher,
    });
    const result = await runner.run(
      AGENT_ID,
      { sessionId: SESSION_ID, task: "cadence" },
      { checkpointState: (step) => ({ customStep: step }) },
    );
    assert.equal(result.checkpointIds.length, 1, "checkpointEvery 2 saves only step 0");
    const checkpoints = await env.store.listCheckpoints(SESSION_ID);
    assert.equal(checkpoints.length, 1);
    assert.deepEqual(checkpoints[0]?.state, { customStep: 0 });
  });
});

describe("Wave 02-E AgentRunner: failure, cancel and timeout outcomes", () => {
  it("preserves the original failure, writes a system message and a failed checkpoint", async () => {
    const boom = new Error("boom");
    const env = await makeEnv(() => Promise.reject(boom));
    const caught = await caughtError(env.runner.run(AGENT_ID, { sessionId: SESSION_ID, task: "fail" }));
    assert.ok(caught instanceof AgentError);
    assert.equal(caught.details?.category, "agent-failed");
    assert.equal(caught.cause, boom, "cause is preserved");

    const messages = await env.store.messages(SESSION_ID);
    assert.deepEqual(
      messages.map((message) => message.role),
      ["user", "system"],
    );
    assert.match(messages[1]?.content ?? "", /^Agent run failed: .*boom/);
    assert.deepEqual(messages[1]?.metadata, {
      runId: messages[0]?.runId,
      status: "failed",
      category: "agent-failed",
    });

    const checkpoints = await env.store.listCheckpoints(SESSION_ID);
    assert.equal(checkpoints.length, 2);
    assert.equal((checkpoints[1]?.state as Record<string, unknown>).status, "failed");
    assert.equal((checkpoints[1]?.state as Record<string, unknown>).steps, 1);

    assert.deepEqual(env.publisher.types(), [
      SessionEventTypes.MessageAppended,
      SessionEventTypes.CheckpointSaved,
      AgentEventTypes.RunStarted,
      AgentEventTypes.RunFailed,
      SessionEventTypes.MessageAppended,
      SessionEventTypes.CheckpointSaved,
    ]);
    assert.equal(env.publisher.count(AgentEventTypes.RunFailed), 1);
    assert.equal(env.publisher.count(AgentEventTypes.RunSucceeded), 0);
    assert.equal(env.publisher.events[3]?.payload.outcome, "failed");
    assert.equal(env.publisher.events[3]?.payload.category, "agent-failed");
  });

  it("maps abort/cancel to a cancelled system message, checkpoint and run.cancelled event", async () => {
    const controller = new AbortController();
    const env = await makeEnv(async () => {
      controller.abort();
      return await new Promise<AgentResponse>(() => {});
    });
    const caught = await caughtError(
      env.runner.run(AGENT_ID, { sessionId: SESSION_ID, task: "cancel" }, { signal: controller.signal }),
    );
    assert.ok(caught instanceof AgentError);
    assert.equal(caught.details?.category, "cancelled");

    const messages = await env.store.messages(SESSION_ID);
    assert.deepEqual(
      messages.map((message) => message.role),
      ["user", "system"],
    );
    assert.match(messages[1]?.content ?? "", /^Agent run cancelled: /);
    assert.deepEqual(messages[1]?.metadata, {
      runId: messages[0]?.runId,
      status: "cancelled",
      category: "cancelled",
    });
    const checkpoints = await env.store.listCheckpoints(SESSION_ID);
    assert.equal((checkpoints[1]?.state as Record<string, unknown>).status, "cancelled");

    assert.deepEqual(env.publisher.types(), [
      SessionEventTypes.MessageAppended,
      SessionEventTypes.CheckpointSaved,
      AgentEventTypes.RunStarted,
      AgentEventTypes.RunCancelled,
      SessionEventTypes.MessageAppended,
      SessionEventTypes.CheckpointSaved,
    ]);
    assert.equal(env.publisher.count(AgentEventTypes.RunStarted), 1);
    assert.equal(env.publisher.count(AgentEventTypes.RunCancelled), 1);
    assert.equal(env.publisher.events[3]?.payload.category, "cancelled");
  });

  it("maps timeout to category timeout with a timeout system message and cancelled checkpoint", async () => {
    const env = await makeEnv(() => new Promise<AgentResponse>(() => {}));
    const caught = await caughtError(
      env.runner.run(AGENT_ID, { sessionId: SESSION_ID, task: "slow" }, { timeoutMs: 5 }),
    );
    assert.ok(caught instanceof AgentError);
    assert.equal(caught.details?.category, "timeout");

    const messages = await env.store.messages(SESSION_ID);
    assert.deepEqual(
      messages.map((message) => message.role),
      ["user", "system"],
    );
    assert.match(messages[1]?.content ?? "", /^Agent run cancelled \(timeout\): /);
    assert.deepEqual(messages[1]?.metadata, {
      runId: messages[0]?.runId,
      status: "cancelled",
      category: "timeout",
    });
    const checkpoints = await env.store.listCheckpoints(SESSION_ID);
    assert.equal((checkpoints[1]?.state as Record<string, unknown>).status, "cancelled");

    assert.equal(env.publisher.count(AgentEventTypes.RunStarted), 1);
    assert.equal(env.publisher.count(AgentEventTypes.RunCancelled), 1);
    assert.equal(env.publisher.events[3]?.payload.category, "timeout");
  });
});

describe("Wave 02-E AgentRunner: recording failure isolation and no-session mode", () => {
  function failingStore(base: InMemorySessionStore): SessionStore {
    return {
      create: (input) => base.create(input),
      get: (id) => base.get(id),
      list: () => base.list(),
      appendMessage: async () => {
        throw new SessionError("append failed", { details: { category: "persistence-failed" } });
      },
      messages: (id) => base.messages(id),
      delete: (id) => base.delete(id),
      saveCheckpoint: async () => {
        throw new SessionError("checkpoint failed", { details: { category: "persistence-failed" } });
      },
    };
  }

  it("keeps the original run error when the bridge/store throws and logs warnings", async () => {
    const publisher = new RecordingPublisher();
    const registry = new AgentRegistry();
    const boom = new Error("adapter exploded");
    registry.registerFactory({
      agentId: AGENT_ID,
      create: () => ({
        descriptor: { id: AGENT_ID, name: "QA Agent", version: "1.0.0", capabilities: [] },
        run: () => Promise.reject(boom),
      }),
    });
    const runtime = new AgentRuntime({ registry, events: publisher });
    const base = new InMemorySessionStore({ now: () => FIXED_NOW });
    await base.create({ id: SESSION_ID });
    const bridge = new AgentSessionBridge({
      store: failingStore(base),
      events: publisher,
      now: () => FIXED_NOW,
    });
    const { logger, logs } = capturingLogger();
    const runner = new AgentRunner({ runtime, sessions: bridge, logger, events: publisher });

    const caught = await caughtError(runner.run(AGENT_ID, { sessionId: SESSION_ID, task: "explode" }));
    assert.ok(caught instanceof AgentError);
    assert.equal(caught.cause, boom, "original failure is preserved despite recording failures");
    assert.match(caught.message, /adapter exploded/);

    const warnings = logs.filter((entry) => entry.level === "warn").map((entry) => entry.message);
    assert.equal(
      warnings.filter((message) => message === "agent runner session message failed").length,
      2,
    );
    assert.equal(
      warnings.filter((message) => message === "agent runner session checkpoint failed").length,
      2,
    );
    // Only runtime agent events reach the publisher (session recording failed before emitting).
    assert.deepEqual(publisher.types(), [AgentEventTypes.RunStarted, AgentEventTypes.RunFailed]);
  });

  it("returns success with empty checkpointIds when store recording fails on the success path", async () => {
    const publisher = new RecordingPublisher();
    const registry = new AgentRegistry();
    registry.registerFactory({
      agentId: AGENT_ID,
      create: () => ({
        descriptor: { id: AGENT_ID, name: "QA Agent", version: "1.0.0", capabilities: [] },
        run: async () => ({ output: "still fine", finishReason: "stop" }),
      }),
    });
    const runtime = new AgentRuntime({ registry, events: publisher });
    const base = new InMemorySessionStore({ now: () => FIXED_NOW });
    await base.create({ id: SESSION_ID });
    const bridge = new AgentSessionBridge({
      store: failingStore(base),
      events: publisher,
      now: () => FIXED_NOW,
    });
    const { logger, logs } = capturingLogger();
    const runner = new AgentRunner({ runtime, sessions: bridge, logger });

    const result = await runner.run(AGENT_ID, { sessionId: SESSION_ID, task: "ok" });
    assert.equal(result.status, "succeeded");
    assert.equal(result.output, "still fine");
    assert.deepEqual(result.checkpointIds, []);
    assert.ok(logs.some((entry) => entry.level === "warn" && entry.message === "agent runner session message failed"));
    assert.ok(
      logs.some((entry) => entry.level === "warn" && entry.message === "agent runner session checkpoint failed"),
    );
  });

  it("runs without a bridge or without a sessionId and emits only agent events", async () => {
    const noBridge = await makeEnv(echoRun, { withSessions: false });
    const result = await noBridge.runner.run(AGENT_ID, { sessionId: SESSION_ID, task: "no bridge" });
    assert.equal(result.output, "reply:no bridge");
    assert.deepEqual(result.checkpointIds, []);
    assert.deepEqual(noBridge.publisher.types(), [
      AgentEventTypes.RunStarted,
      AgentEventTypes.RunSucceeded,
    ]);
    assert.equal(noBridge.publisher.count(SessionEventTypes.MessageAppended), 0);
    assert.equal(noBridge.publisher.count(SessionEventTypes.CheckpointSaved), 0);

    const withBridge = await makeEnv(echoRun);
    const noSession = await withBridge.runner.run(AGENT_ID, { task: "no session id" });
    assert.equal(noSession.output, "reply:no session id");
    assert.deepEqual(noSession.checkpointIds, []);
    assert.deepEqual(await withBridge.store.messages(SESSION_ID), []);
    assert.deepEqual(withBridge.publisher.types(), [
      AgentEventTypes.RunStarted,
      AgentEventTypes.RunSucceeded,
    ]);
  });
});

describe("Wave 02-E AgentRunner: provider port and ownership", () => {
  it("forwards provider through context.services.provider and never disposes it", async () => {
    let observed: unknown;
    let disposed = 0;
    const providerBase = {
      invoke: async (_request: ProviderRequest): Promise<ProviderResponse> => ({
        content: "provider",
        finishReason: "stop",
      }),
      dispose: async (): Promise<void> => {
        disposed += 1;
      },
    };
    const provider = providerBase as unknown as AgentProviderPort;
    const env = await makeEnv(
      async (_request, options) => {
        observed = options.context?.services?.provider;
        return { output: "pong", finishReason: "stop" };
      },
      { runnerProvider: provider },
    );
    const result = await env.runner.run(AGENT_ID, { sessionId: SESSION_ID, task: "provider" });
    assert.equal(result.output, "pong");
    assert.equal(observed, provider, "runner provider reaches the adapter via context.services.provider");
    assert.equal(disposed, 0, "AgentRunner never disposes the provider port");
  });

  it("lets an AgentRuntime provider take precedence over the runner provider without disposing either", async () => {
    let observed: unknown;
    let runnerDisposed = 0;
    let runtimeDisposed = 0;
    const runtimeProviderBase = {
      invoke: async (): Promise<ProviderResponse> => ({ content: "runtime", finishReason: "stop" }),
      dispose: async (): Promise<void> => {
        runtimeDisposed += 1;
      },
    };
    const runnerProviderBase = {
      invoke: async (): Promise<ProviderResponse> => ({ content: "runner", finishReason: "stop" }),
      dispose: async (): Promise<void> => {
        runnerDisposed += 1;
      },
    };
    const runtimeProvider = runtimeProviderBase as unknown as AgentProviderPort;
    const runnerProvider = runnerProviderBase as unknown as AgentProviderPort;
    const env = await makeEnv(
      async (_request, options) => {
        observed = options.context?.services?.provider;
        return { output: "ok", finishReason: "stop" };
      },
      { runtimeProvider, runnerProvider },
    );
    await env.runner.run(AGENT_ID, { sessionId: SESSION_ID, task: "precedence" });
    assert.equal(observed, runtimeProvider);
    assert.equal(runnerDisposed, 0);
    assert.equal(runtimeDisposed, 0);
  });
});

describe("Wave 02-E AgentRunner: input validation", () => {
  it("rejects malformed construction options and blank agentId with ValidationError", async () => {
    const env = await makeEnv(echoRun);
    assert.throws(
      () => new AgentRunner({ runtime: undefined as unknown as AgentRuntime }),
      (error: unknown) => error instanceof ValidationError && /run\(\)/.test(error.message),
    );
    assert.throws(
      () => new AgentRunner({ runtime: env.runtime, checkpointEvery: 0 }),
      (error: unknown) => error instanceof ValidationError && /checkpointEvery/.test(error.message),
    );
    await assert.rejects(
      () => env.runner.run("   ", { task: "x" }),
      (error: unknown) => error instanceof ValidationError && /agentId/.test(error.message),
    );
  });
});
