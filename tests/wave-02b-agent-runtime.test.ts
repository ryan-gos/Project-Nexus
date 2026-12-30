import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AgentError,
  ConflictError,
  ContractError,
  ErrorCodes,
  NotFoundError,
  ValidationError,
  type AgentAdapter,
  type AgentContext,
  type AgentDescriptor,
  type AgentFactory,
  type AgentProviderPort,
  type AgentRequest,
  type AgentResponse,
  type AgentRunOptions,
  type AgentToolSpec,
  type EventPublisher,
  type Logger,
  type ProviderAdapter,
  type ProviderDescriptor,
  type ProviderRequest,
  type ProviderResponse,
  type ReadonlyConfig,
} from "@nexus/contracts";
import {
  AGENT_ID_PATTERN,
  AgentRegistry,
  AgentRuntime,
  DefaultAgentToolPolicy,
  ProviderRegistry,
  ProviderRuntime,
  assertToolAllowed,
  evaluateToolPermission,
} from "@nexus/core";

// ---------------------------------------------------------------------------
// Minimal independent test doubles (public contract types only)
// ---------------------------------------------------------------------------

function silentLogger(): Logger {
  const logger: Logger = {
    level: "fatal",
    child: () => logger,
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    fatal: () => undefined,
  };
  return logger;
}

interface LogEntry {
  level: string;
  message: string;
  fields?: Record<string, unknown>;
}

function recordingLogger(): { logger: Logger; entries: LogEntry[]; childCalls: Array<Record<string, unknown>> } {
  const entries: LogEntry[] = [];
  const childCalls: Array<Record<string, unknown>> = [];
  const record =
    (level: LogEntry["level"]) =>
    (message: string, fields?: Record<string, unknown>): void => {
      const entry: LogEntry = { level, message };
      if (fields !== undefined) entry.fields = fields;
      entries.push(entry);
    };
  const logger: Logger = {
    level: "trace",
    child(bindings, module) {
      childCalls.push({ bindings, ...(module !== undefined ? { module } : {}) });
      return logger;
    },
    trace: record("trace"),
    debug: record("debug"),
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
    fatal: record("fatal"),
  };
  return { logger, entries, childCalls };
}

function stubConfig(): ReadonlyConfig {
  return {
    get: <T = unknown>() => undefined as T | undefined,
    require: <T = unknown>() => {
      throw new Error("stub config has no values");
    },
    has: () => false,
    snapshot: () => ({
      schemaVersion: "1.0.0",
      loadedAt: "2026-01-01T00:00:00.000Z",
      sources: [],
      values: {},
    }),
  };
}

function recordingEvents(): { events: EventPublisher; types: string[] } {
  const types: string[] = [];
  const events: EventPublisher = {
    async emit(type, payload) {
      types.push(type);
      return {
        id: "00000000-0000-4000-8000-000000000000",
        type,
        source: "test",
        timestamp: "2026-01-01T00:00:00.000Z",
        contractVersion: "1.0.0",
        payload,
      };
    },
  };
  return { events, types };
}

const DEFAULT_PROVIDER_CAPABILITIES: ProviderDescriptor["capabilities"] = [
  { id: "chat.completion", version: "1.0.0" },
];

function providerDescriptor(id: string): ProviderDescriptor {
  return {
    id,
    name: "QA Provider " + id,
    version: "1.0.0",
    contractVersion: "1.1.0",
    capabilities: DEFAULT_PROVIDER_CAPABILITIES,
  };
}

function providerAdapter(
  id: string,
  methods: Partial<ProviderAdapter> = {},
  contractVersion = "1.1.0",
): ProviderAdapter {
  const descriptor: ProviderDescriptor = {
    ...providerDescriptor(id),
    contractVersion: contractVersion as ProviderDescriptor["contractVersion"],
  };
  return { descriptor, ...methods };
}

const DEFAULT_AGENT_CAPABILITIES: AgentDescriptor["capabilities"] = [
  { id: "chat.completion", version: "1.0.0" },
];

function agentDescriptor(id: string, overrides: Partial<AgentDescriptor> = {}): AgentDescriptor {
  return {
    id,
    name: "QA Agent " + id,
    version: "1.0.0",
    capabilities: DEFAULT_AGENT_CAPABILITIES,
    ...overrides,
  };
}

function agentAdapter(
  id: string,
  run: AgentAdapter["run"],
  options: {
    descriptor?: Partial<AgentDescriptor>;
    onDispose?: () => void;
    disposeError?: unknown;
  } = {},
): AgentAdapter {
  return {
    descriptor: agentDescriptor(id, options.descriptor),
    run,
    dispose() {
      options.onDispose?.();
      if (options.disposeError !== undefined) throw options.disposeError;
    },
  };
}

function factoryOf(agentId: string, create: AgentFactory["create"]): AgentFactory {
  return { agentId, create };
}

function expectAgentError(error: unknown, category: string): AgentError {
  assert.ok(error instanceof AgentError, "expected AgentError, got " + String(error));
  assert.equal(error.name, "AgentError");
  assert.equal(error.code, ErrorCodes.AGENT);
  assert.equal(error.code, "NEXUS_AGENT");
  assert.equal(error.details?.category, category);
  return error;
}

interface AgentRuntimeFixture {
  registry: AgentRegistry;
  runtime: AgentRuntime;
  counters: { create: number; dispose: number };
}

function makeAgentRuntime(
  agentId: string,
  run: AgentAdapter["run"],
  options: { provider?: AgentProviderPort; logger?: Logger } = {},
): AgentRuntimeFixture {
  const registry = new AgentRegistry();
  const counters = { create: 0, dispose: 0 };
  registry.registerFactory({
    agentId,
    create() {
      counters.create += 1;
      return agentAdapter(agentId, run, {
        onDispose: () => {
          counters.dispose += 1;
        },
      });
    },
  });
  const runtimeOptions: { registry: AgentRegistry; provider?: AgentProviderPort; logger?: Logger } = { registry };
  if (options.provider !== undefined) runtimeOptions.provider = options.provider;
  if (options.logger !== undefined) runtimeOptions.logger = options.logger;
  const runtime = new AgentRuntime(runtimeOptions);
  return { registry, runtime, counters };
}

const OK_RUN: AgentAdapter["run"] = () =>
  Promise.resolve({ output: "ok", finishReason: "stop" });

// ===========================================================================
// AgentRegistry
// ===========================================================================

describe("Wave 02-B B2: AgentRegistry registration", () => {
  it("registers, lists, checks, gets and unregisters factories", () => {
    const registry = new AgentRegistry();
    const first = factoryOf("planner", () => agentAdapter("planner", OK_RUN));
    const second = factoryOf("agent.echo", () => agentAdapter("agent.echo", OK_RUN));
    assert.deepEqual(registry.list(), []);
    registry.registerFactory(first);
    registry.registerFactory(second);
    assert.deepEqual(registry.list(), ["planner", "agent.echo"]);
    assert.equal(registry.has("planner"), true);
    assert.equal(registry.has("missing"), false);
    assert.equal(registry.get("planner"), first);
    assert.equal(registry.get("missing"), undefined);
    assert.equal(registry.unregister("planner"), true);
    assert.equal(registry.unregister("planner"), false);
    assert.deepEqual(registry.list(), ["agent.echo"]);
    assert.equal(registry.has("planner"), false);
    assert.equal(registry.get("planner"), undefined);
  });

  it("validates agent ids with AGENT_ID_PATTERN and rejects invalid factory ids", () => {
    for (const valid of ["planner", "agent.echo", "a1-b.c2-d", "x"]) {
      assert.equal(AGENT_ID_PATTERN.test(valid), true, valid + " must be a valid agent id");
    }
    for (const invalid of ["Planner", "1abc", "", "a..b", "a.", ".a", "a_b", "a b", "agent.Echo", ".agent"]) {
      assert.equal(AGENT_ID_PATTERN.test(invalid), false, invalid + " must be an invalid agent id");
    }
    const registry = new AgentRegistry();
    for (const invalid of ["Planner", "1abc", "", "a..b", "a.", ".a", "a_b", "a b", "agent.Echo"]) {
      assert.throws(
        () => registry.registerFactory(factoryOf(invalid, () => agentAdapter(invalid, OK_RUN))),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError, "expected ValidationError for " + JSON.stringify(invalid));
          assert.equal(error.name, "ValidationError");
          assert.equal(error.code, ErrorCodes.VALIDATION);
          assert.equal(error.details?.agentId, invalid);
          return true;
        },
      );
    }
    assert.throws(
      () => registry.registerFactory(factoryOf(undefined as unknown as string, () => agentAdapter("x", OK_RUN))),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.details?.agentId, undefined);
        return true;
      },
    );
    assert.throws(
      () => registry.registerFactory({ agentId: "agent.no-create", create: undefined as never }),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.details?.agentId, "agent.no-create");
        assert.match(error.message, /create\(\)/);
        return true;
      },
    );
    assert.deepEqual(registry.list(), []);
  });

  it("rejects duplicate registrations with ConflictError unless replace is true", () => {
    const registry = new AgentRegistry();
    const first = factoryOf("planner", () => agentAdapter("planner", OK_RUN));
    const second = factoryOf("planner", () => agentAdapter("planner", OK_RUN));
    registry.registerFactory(first);
    assert.throws(
      () => registry.registerFactory(second),
      (error: unknown) => {
        assert.ok(error instanceof ConflictError);
        assert.equal(error.name, "ConflictError");
        assert.equal(error.code, ErrorCodes.CONFLICT);
        assert.equal(error.details?.agentId, "planner");
        return true;
      },
    );
    assert.equal(registry.get("planner"), first);
    assert.deepEqual(registry.list(), ["planner"]);
    registry.registerFactory(second, { replace: true });
    assert.equal(registry.get("planner"), second);
    assert.deepEqual(registry.list(), ["planner"]);
    assert.throws(
      () => registry.registerFactory(second, { replace: false }),
      (error: unknown) => {
        assert.ok(error instanceof ConflictError);
        assert.equal(error.details?.agentId, "planner");
        return true;
      },
    );
    assert.equal(registry.get("planner"), second);
  });

  it("creates adapters with AgentContext (agentId, child logger, provider descriptor)", async () => {
    const logs = recordingLogger();
    const registry = new AgentRegistry({ logger: logs.logger });
    let seenConfig: Record<string, unknown> | undefined;
    let seenContext: AgentContext | undefined;
    const providerDesc = providerDescriptor("acme");
    registry.registerFactory(
      factoryOf("agent.echo", (config, context) => {
        seenConfig = config;
        seenContext = context;
        return agentAdapter("agent.echo", OK_RUN);
      }),
    );
    const adapter = await registry.create("agent.echo", { model: "m-1" }, { provider: providerDesc });
    assert.equal(adapter.descriptor.id, "agent.echo");
    assert.deepEqual(seenConfig, { model: "m-1" });
    assert.equal(seenContext?.agentId, "agent.echo");
    assert.equal(seenContext?.provider, providerDesc);
    assert.equal(typeof seenContext?.logger.info, "function");
    assert.ok(
      logs.childCalls.some(
        (call) => (call.bindings as { agentId?: string }).agentId === "agent.echo",
      ),
    );
    assert.ok(
      logs.entries.some(
        (entry) =>
          entry.level === "info" &&
          entry.message === "agent factory registered" &&
          entry.fields?.agentId === "agent.echo",
      ),
    );
    assert.ok(
      logs.entries.some(
        (entry) =>
          entry.level === "info" &&
          entry.message === "agent created" &&
          entry.fields?.agentId === "agent.echo",
      ),
    );
  });

  it("rejects create for an unregistered agent with NotFoundError", async () => {
    const registry = new AgentRegistry();
    await assert.rejects(registry.create("agent.missing"), (error: unknown) => {
      assert.ok(error instanceof NotFoundError);
      assert.equal(error.name, "NotFoundError");
      assert.equal(error.code, ErrorCodes.NOT_FOUND);
      assert.equal(error.details?.agentId, "agent.missing");
      return true;
    });
  });
});

describe("Wave 02-B B2: AgentRegistry create validation and contract gate", () => {
  it("validates adapter descriptor id, name, version, capabilities and run(), disposing rejected adapters", async () => {
    const cases: Array<{
      label: string;
      create: (trackDispose: () => void) => unknown;
      expectDisposed: boolean;
      adapterId?: string;
    }> = [
      {
        label: "descriptor id mismatch",
        create: (track) => agentAdapter("other", OK_RUN, { onDispose: track }),
        expectDisposed: true,
        adapterId: "other",
      },
      {
        label: "missing run()",
        create: (track) => ({ descriptor: agentDescriptor("agent.bad"), dispose: track }),
        expectDisposed: true,
      },
      {
        label: "missing name",
        create: (track) =>
          agentAdapter("agent.bad", OK_RUN, { descriptor: { name: "   " }, onDispose: track }),
        expectDisposed: true,
      },
      {
        label: "missing version",
        create: (track) =>
          agentAdapter("agent.bad", OK_RUN, { descriptor: { version: "" }, onDispose: track }),
        expectDisposed: true,
      },
      {
        label: "capabilities not an array",
        create: (track) =>
          agentAdapter("agent.bad", OK_RUN, {
            descriptor: { capabilities: undefined as never },
            onDispose: track,
          }),
        expectDisposed: true,
      },
      {
        label: "missing descriptor",
        create: (track) => ({ descriptor: undefined as never, run: OK_RUN, dispose: track }),
        expectDisposed: true,
      },
      { label: "no adapter", create: () => undefined, expectDisposed: false },
      { label: "null adapter", create: () => null, expectDisposed: false },
    ];
    for (const testCase of cases) {
      const registry = new AgentRegistry();
      let disposeCount = 0;
      registry.registerFactory(
        factoryOf(
          "agent.bad",
          () =>
            testCase.create(() => {
              disposeCount += 1;
            }) as AgentAdapter,
        ),
      );
      await assert.rejects(
        registry.create("agent.bad"),
        (error: unknown) => {
          const agentError = expectAgentError(error, "agent-failed");
          assert.equal(agentError.details?.agentId, "agent.bad", testCase.label);
          if (testCase.adapterId !== undefined) {
            assert.equal(agentError.details?.adapterId, testCase.adapterId, testCase.label);
          }
          return true;
        },
      );
      assert.equal(disposeCount, testCase.expectDisposed ? 1 : 0, testCase.label + " dispose count");
    }
  });

  it("accepts descriptors without contractVersion and 1.0.0/1.1.0, rejects 1.2.0 with consumer-ahead and disposes", async () => {
    const cases: Array<{ version: string | undefined; accepted: boolean; reason?: string }> = [
      { version: undefined, accepted: true },
      { version: "1.0.0", accepted: true },
      { version: "1.1.0", accepted: true },
      { version: "1.2.0", accepted: false, reason: "consumer-ahead" },
      { version: "2.0.0", accepted: false, reason: "major-mismatch" },
      { version: "0.9.0", accepted: false, reason: "provider-behind" },
      { version: "1.0.5", accepted: false, reason: "unsupported" },
    ];
    for (let index = 0; index < cases.length; index += 1) {
      const testCase = cases[index]!;
      const agentId = "agent.v" + String(index);
      const registry = new AgentRegistry();
      let disposeCount = 0;
      registry.registerFactory(
        factoryOf(agentId, () =>
          agentAdapter(agentId, OK_RUN, {
            descriptor:
              testCase.version === undefined
                ? {}
                : { contractVersion: testCase.version as AgentDescriptor["contractVersion"] },
            onDispose: () => {
              disposeCount += 1;
            },
          }),
        ),
      );
      if (testCase.accepted) {
        const adapter = await registry.create(agentId);
        assert.equal(adapter.descriptor.id, agentId);
        assert.equal(adapter.descriptor.contractVersion, testCase.version);
        assert.equal(disposeCount, 0, agentId + " accepted adapter must not be disposed");
      } else {
        await assert.rejects(registry.create(agentId), (error: unknown) => {
          assert.ok(error instanceof ContractError, agentId + " must reject with ContractError");
          assert.equal(error.name, "ContractError");
          assert.equal(error.code, ErrorCodes.CONTRACT);
          assert.equal(error.code, "NEXUS_CONTRACT");
          assert.equal(error.details?.domain, "agent");
          assert.equal(error.details?.reason, testCase.reason);
          assert.equal(error.details?.providedVersion, testCase.version);
          assert.equal(error.details?.hostVersion, "1.1.0");
          assert.equal(error.details?.minSupportedVersion, "1.0.0");
          assert.equal(error.details?.compatible, false);
          return true;
        });
        assert.equal(disposeCount, 1, agentId + " rejected adapter must be disposed");
      }
    }
  });
});

describe("Wave 02-B B2: AgentRegistry factory failures and ownership", () => {
  it("wraps factory sync/async failures in AgentError agent-failed with cause preserved", async () => {
    const root = new Error("factory exploded");
    const syncRegistry = new AgentRegistry();
    syncRegistry.registerFactory(
      factoryOf("agent.sync", () => {
        throw root;
      }),
    );
    await assert.rejects(syncRegistry.create("agent.sync"), (error: unknown) => {
      const agentError = expectAgentError(error, "agent-failed");
      assert.equal(agentError.details?.agentId, "agent.sync");
      assert.equal(agentError.cause, root);
      assert.match(agentError.message, /factory exploded/);
      return true;
    });

    const asyncRoot = new Error("async factory exploded");
    const asyncRegistry = new AgentRegistry();
    asyncRegistry.registerFactory(
      factoryOf("agent.async", async () => {
        throw asyncRoot;
      }),
    );
    await assert.rejects(asyncRegistry.create("agent.async"), (error: unknown) => {
      const agentError = expectAgentError(error, "agent-failed");
      assert.equal(agentError.cause, asyncRoot);
      return true;
    });

    const stringRegistry = new AgentRegistry();
    stringRegistry.registerFactory(
      factoryOf("agent.string", () => {
        throw "string failure";
      }),
    );
    await assert.rejects(stringRegistry.create("agent.string"), (error: unknown) => {
      const agentError = expectAgentError(error, "agent-failed");
      assert.equal(agentError.cause, "string failure");
      assert.match(agentError.message, /string failure/);
      return true;
    });
  });

  it("swallows dispose failures after a rejected create and still throws the validation error", async () => {
    const logs = recordingLogger();
    const registry = new AgentRegistry({ logger: logs.logger });
    let disposeAttempts = 0;
    registry.registerFactory(
      factoryOf("agent.bad", () =>
        agentAdapter("agent.other", OK_RUN, {
          onDispose: () => {
            disposeAttempts += 1;
          },
          disposeError: new Error("dispose after reject failed"),
        }),
      ),
    );
    await assert.rejects(registry.create("agent.bad"), (error: unknown) => {
      const agentError = expectAgentError(error, "agent-failed");
      assert.equal(agentError.details?.adapterId, "agent.other");
      assert.equal(agentError.message.includes("dispose after reject failed"), false);
      return true;
    });
    assert.equal(disposeAttempts, 1);
    assert.ok(
      logs.entries.some(
        (entry) =>
          entry.level === "warn" && entry.message === "agent adapter dispose failed after rejected create",
      ),
    );
  });

  it("unregister removes only the factory and never disposes created adapters", async () => {
    const registry = new AgentRegistry();
    let disposed = 0;
    registry.registerFactory(
      factoryOf("agent.live", () =>
        agentAdapter("agent.live", OK_RUN, {
          onDispose: () => {
            disposed += 1;
          },
        }),
      ),
    );
    const adapter = await registry.create("agent.live");
    assert.equal(disposed, 0);
    assert.equal(registry.unregister("agent.live"), true);
    assert.equal(disposed, 0, "unregister must not dispose adapters");
    await adapter.dispose?.();
    assert.equal(disposed, 1);
  });
});

// ===========================================================================
// Tool permissions
// ===========================================================================

describe("Wave 02-B B2: tool permissions", () => {
  it("maps allow/deny/ask to allowed/denied/needs-approval and DefaultAgentToolPolicy matches", () => {
    assert.equal(evaluateToolPermission({ name: "read", permission: "allow" }), "allowed");
    assert.equal(evaluateToolPermission({ name: "shell", permission: "deny" }), "denied");
    assert.equal(evaluateToolPermission({ name: "write", permission: "ask" }), "needs-approval");
    assert.equal(DefaultAgentToolPolicy.evaluate({ name: "read", permission: "allow" }), "allowed");
    assert.equal(DefaultAgentToolPolicy.evaluate({ name: "shell", permission: "deny" }), "denied");
    assert.equal(DefaultAgentToolPolicy.evaluate({ name: "write", permission: "ask" }), "needs-approval");
    for (const bad of ["maybe", "", undefined]) {
      assert.throws(
        () => evaluateToolPermission({ name: "tool", permission: bad as never }),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError);
          assert.equal(error.details?.tool, "tool");
          return true;
        },
      );
    }
  });

  it("assertToolAllowed allows allow and throws AgentError tool-denied for deny/ask", () => {
    assert.doesNotThrow(() => assertToolAllowed({ name: "read", permission: "allow" }));
    const expectations: Array<[AgentToolSpec["permission"], string]> = [
      ["deny", "denied"],
      ["ask", "needs-approval"],
    ];
    for (const [permission, decision] of expectations) {
      assert.throws(
        () => assertToolAllowed({ name: "shell", permission }),
        (error: unknown) => {
          const agentError = expectAgentError(error, "tool-denied");
          assert.equal(agentError.details?.tool, "shell");
          assert.equal(agentError.details?.decision, decision);
          assert.match(agentError.message, /shell/);
          return true;
        },
      );
    }
    assert.throws(
      () => assertToolAllowed({ name: "weird", permission: "bogus" as never }),
      (error: unknown) => error instanceof ValidationError,
    );
  });
});

// ===========================================================================
// AgentRuntime request, context and provider port
// ===========================================================================

describe("Wave 02-B B2: AgentRuntime run construction", () => {
  it("passes request, context, provider port and validated tools to adapter run options", async () => {
    const captures: Array<{ request: AgentRequest; options: AgentRunOptions | undefined }> = [];
    const providerPort: AgentProviderPort = {
      async invoke() {
        return { content: "provider", finishReason: "stop" };
      },
    };
    const fixture = makeAgentRuntime(
      "agent.echo",
      (request, options) => {
        captures.push({ request, options });
        return Promise.resolve({ output: "echo:" + request.input, finishReason: "stop" });
      },
      { provider: providerPort },
    );
    const tools: AgentToolSpec[] = [
      { name: "read", permission: "allow" },
      { name: "search", permission: "allow", description: "Search" },
    ];
    const handle = await fixture.runtime.run(
      "agent.echo",
      { task: "hello", variables: { tone: "calm" }, tools },
      {
        sessionId: "session-1",
        timeoutMs: 500,
        context: { metadata: { origin: "qa" }, services: { extra: "yes" } },
      },
    );
    assert.equal(handle.state(), "created");
    assert.match(handle.runId, /^run_/);
    const response = await handle.result();
    assert.deepEqual(response, { output: "echo:hello", finishReason: "stop" });
    assert.equal(handle.state(), "succeeded");

    assert.equal(captures.length, 1);
    const captured = captures[0]!;
    assert.equal(captured.request.input, "hello");
    assert.equal(captured.request.sessionId, "session-1");
    assert.deepEqual(captured.request.variables, { tone: "calm" });
    assert.deepEqual(captured.request.options, {
      tools: [
        { name: "read", permission: "allow" },
        { name: "search", permission: "allow", description: "Search" },
      ],
    });
    assert.notEqual(
      (captured.request.options?.tools as AgentToolSpec[])[0],
      tools[0],
      "tool specs are copied into the request",
    );

    const options = captured.options;
    assert.ok(options !== undefined);
    assert.equal(options.timeoutMs, 500);
    assert.equal(options.signal instanceof AbortSignal, true);
    assert.equal(options.signal?.aborted, false);
    assert.equal(options.provider, providerPort);
    const context = options.context;
    assert.ok(context !== undefined);
    assert.equal(context.runId, handle.runId);
    assert.equal(context.agentId, "agent.echo");
    assert.equal(context.sessionId, "session-1");
    assert.equal(context.signal, options.signal);
    assert.deepEqual(context.metadata, { origin: "qa" });
    assert.equal(context.services?.provider, providerPort);
    assert.equal(context.services?.extra, "yes");
  });

  it("builds minimal defaults without provider, session or context", async () => {
    const captures: Array<{ request: AgentRequest; options: AgentRunOptions | undefined }> = [];
    const fixture = makeAgentRuntime("agent.plain", (request, options) => {
      captures.push({ request, options });
      return Promise.resolve({ output: "plain", finishReason: "stop" });
    });
    const handle = await fixture.runtime.run("agent.plain", { task: "minimal" });
    assert.equal((await handle.result()).output, "plain");
    const captured = captures[0]!;
    assert.equal(captured.request.input, "minimal");
    assert.equal(captured.request.sessionId, undefined);
    assert.equal(captured.request.variables, undefined);
    assert.deepEqual(captured.request.options, { tools: [] });
    const options = captured.options;
    assert.ok(options !== undefined);
    assert.equal(options.provider, undefined);
    assert.equal(options.timeoutMs, undefined);
    const context = options.context;
    assert.ok(context !== undefined);
    assert.equal(context.agentId, "agent.plain");
    assert.equal(context.sessionId, undefined);
    assert.equal(context.services, undefined);
    assert.equal(context.metadata, undefined);
    assert.equal(context.runId, handle.runId);
    assert.equal(context.signal, options.signal);
  });

  it("derives sessionId from options.context.sessionId and lets options.sessionId win", async () => {
    const captures: Array<{ request: AgentRequest; options: AgentRunOptions | undefined }> = [];
    const fixture = makeAgentRuntime("agent.session", (request, options) => {
      captures.push({ request, options });
      return Promise.resolve({ output: "ok", finishReason: "stop" });
    });
    const fromContext = await fixture.runtime.run(
      "agent.session",
      { task: "one" },
      { context: { sessionId: "ctx-session" } },
    );
    await fromContext.result();
    assert.equal(captures[0]?.request.sessionId, "ctx-session");
    assert.equal(captures[0]?.options?.context?.sessionId, "ctx-session");

    const explicit = await fixture.runtime.run(
      "agent.session",
      { task: "two" },
      { sessionId: "top-session", context: { sessionId: "ctx-session" } },
    );
    await explicit.result();
    assert.equal(captures[1]?.request.sessionId, "top-session");
    assert.equal(captures[1]?.options?.context?.sessionId, "top-session");
  });
});

describe("Wave 02-B B2: AgentRuntime tools, validation and failures", () => {
  it("rejects denied and needs-approval tools before creating the adapter", async () => {
    const fixture = makeAgentRuntime("agent.echo", () =>
      Promise.resolve({ output: "never", finishReason: "stop" }),
    );
    for (const permission of ["deny", "ask"] as const) {
      await assert.rejects(
        fixture.runtime.run("agent.echo", {
          task: "hi",
          tools: [{ name: "shell", permission }],
        }),
        (error: unknown) => {
          const agentError = expectAgentError(error, "tool-denied");
          assert.equal(agentError.details?.tool, "shell");
          assert.equal(
            agentError.details?.decision,
            permission === "deny" ? "denied" : "needs-approval",
          );
          return true;
        },
      );
    }
    await assert.rejects(
      fixture.runtime.run("agent.echo", {
        task: "hi",
        tools: [
          { name: "read", permission: "allow" },
          { name: "shell", permission: "deny" },
        ],
      }),
      (error: unknown) => {
        const agentError = expectAgentError(error, "tool-denied");
        assert.equal(agentError.details?.tool, "shell");
        return true;
      },
    );
    // Tool policy is validated before the agent lookup.
    await assert.rejects(
      fixture.runtime.run("agent.missing", {
        task: "hi",
        tools: [{ name: "shell", permission: "deny" }],
      }),
      (error: unknown) => {
        expectAgentError(error, "tool-denied");
        return true;
      },
    );
    assert.equal(fixture.counters.create, 0, "no adapter may be created when a tool is not allowed");
  });

  it("validates task shape and tool specs with ValidationError before adapter creation", async () => {
    const fixture = makeAgentRuntime("agent.echo", () =>
      Promise.resolve({ output: "never", finishReason: "stop" }),
    );
    const invalidTasks: Array<[string, unknown]> = [
      ["null task", null],
      ["string task", "hi"],
      ["missing task string", {}],
      ["empty task string", { task: "" }],
      ["whitespace task string", { task: "   " }],
      ["numeric task", { task: 42 }],
      ["tools not array", { task: "hi", tools: "nope" }],
      ["tool spec not object", { task: "hi", tools: [null] }],
      ["tool spec missing name", { task: "hi", tools: [{}] }],
      ["tool spec empty name", { task: "hi", tools: [{ name: " ", permission: "allow" }] }],
      ["unknown permission", { task: "hi", tools: [{ name: "x", permission: "bogus" }] }],
    ];
    for (const [label, task] of invalidTasks) {
      await assert.rejects(
        fixture.runtime.run("agent.echo", task as never),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError, label + " must reject with ValidationError");
          assert.equal(error.code, ErrorCodes.VALIDATION, label);
          return true;
        },
      );
    }
    assert.equal(fixture.counters.create, 0);
  });

  it("propagates unregistered NotFoundError and wraps factory failures in AgentError", async () => {
    const empty = makeAgentRuntime("agent.unused", OK_RUN);
    await assert.rejects(empty.runtime.run("agent.missing", { task: "hi" }), (error: unknown) => {
      assert.ok(error instanceof NotFoundError);
      assert.equal(error.code, ErrorCodes.NOT_FOUND);
      assert.equal(error.details?.agentId, "agent.missing");
      return true;
    });

    const registry = new AgentRegistry();
    const root = new Error("agent factory failed");
    registry.registerFactory(
      factoryOf("agent.fail", () => {
        throw root;
      }),
    );
    const runtime = new AgentRuntime({ registry });
    await assert.rejects(runtime.run("agent.fail", { task: "hi" }), (error: unknown) => {
      const agentError = expectAgentError(error, "agent-failed");
      assert.equal(agentError.cause, root);
      assert.equal(agentError.details?.agentId, "agent.fail");
      return true;
    });
  });

  it("passes the provider port through without calling it and emits the run lifecycle events (Wave 02-D)", async () => {
    let providerCalls = 0;
    const port: AgentProviderPort = {
      async invoke() {
        providerCalls += 1;
        return { content: "unused", finishReason: "stop" };
      },
    };
    const emitted: string[] = [];
    const events: EventPublisher = {
      async emit(type, payload) {
        emitted.push(type);
        return {
          id: "00000000-0000-4000-8000-000000000000",
          type,
          source: "test",
          timestamp: "2026-01-01T00:00:00.000Z",
          contractVersion: "1.0.0",
          payload,
        };
      },
    };
    const registry = new AgentRegistry();
    let seenProvider: AgentProviderPort | undefined;
    registry.registerFactory(
      factoryOf("agent.echo", () =>
        agentAdapter("agent.echo", (_request, options) => {
          seenProvider = options?.provider;
          return Promise.resolve({ output: "ok", finishReason: "stop" });
        }),
      ),
    );
    const runtime = new AgentRuntime({ registry, provider: port, events });
    const handle = await runtime.run("agent.echo", { task: "hi" });
    assert.equal((await handle.result()).output, "ok");
    assert.equal(seenProvider, port);
    assert.equal(providerCalls, 0, "AgentRuntime must not call the provider port itself");
    assert.deepEqual(emitted, ["nexus.agent.run.started", "nexus.agent.run.succeeded"]);
  });
});

// ===========================================================================
// Cancel, timeout and failure semantics
// ===========================================================================

describe("Wave 02-B B2: AgentRuntime cancel, timeout and failure semantics", () => {
  it("cancel before start moves created -> cancelled and never invokes the adapter", async () => {
    let invoked = 0;
    const fixture = makeAgentRuntime("agent.hang", () => {
      invoked += 1;
      return new Promise<AgentResponse>(() => undefined);
    });
    const handle = await fixture.runtime.run("agent.hang", { task: "wait" });
    assert.equal(handle.state(), "created");
    handle.cancel("not needed");
    assert.equal(handle.state(), "cancelled");
    await assert.rejects(handle.result(), (error: unknown) => {
      const agentError = expectAgentError(error, "cancelled");
      assert.equal(agentError.details?.runId, handle.runId);
      assert.equal(agentError.details?.reason, "not needed");
      return true;
    });
    assert.equal(invoked, 0);
    assert.equal(handle.state(), "cancelled");
  });

  it("cancel during a run aborts the run signal and rejects with cancelled", async () => {
    let observedSignal: AbortSignal | undefined;
    const fixture = makeAgentRuntime("agent.hang", (_request, options) => {
      observedSignal = options?.signal;
      return new Promise<AgentResponse>(() => undefined);
    });
    const handle = await fixture.runtime.run("agent.hang", { task: "wait" });
    const pending = handle.result();
    assert.equal(handle.state(), "running");
    handle.cancel("stop now");
    assert.equal(handle.state(), "cancelled");
    assert.equal(observedSignal?.aborted, true);
    await assert.rejects(pending, (error: unknown) => {
      const agentError = expectAgentError(error, "cancelled");
      assert.equal(agentError.details?.runId, handle.runId);
      return true;
    });
  });

  it("external abort cancels a run and a pre-aborted signal rejects without invoking the adapter", async () => {
    const controller = new AbortController();
    let observedSignal: AbortSignal | undefined;
    const fixture = makeAgentRuntime("agent.hang", (_request, options) => {
      observedSignal = options?.signal;
      return new Promise<AgentResponse>(() => undefined);
    });
    const handle = await fixture.runtime.run(
      "agent.hang",
      { task: "wait" },
      { signal: controller.signal },
    );
    const pending = handle.result();
    controller.abort();
    await assert.rejects(pending, (error: unknown) => {
      expectAgentError(error, "cancelled");
      return true;
    });
    assert.equal(handle.state(), "cancelled");
    assert.equal(observedSignal?.aborted, true);

    const preAborted = new AbortController();
    preAborted.abort();
    let invoked = 0;
    const pre = makeAgentRuntime("agent.pre", () => {
      invoked += 1;
      return Promise.resolve({ output: "late", finishReason: "stop" });
    });
    const preHandle = await pre.runtime.run(
      "agent.pre",
      { task: "hi" },
      { signal: preAborted.signal },
    );
    await assert.rejects(preHandle.result(), (error: unknown) => {
      expectAgentError(error, "cancelled");
      return true;
    });
    assert.equal(preHandle.state(), "cancelled");
    assert.equal(invoked, 0, "pre-aborted runs must not invoke the adapter");
  });

  it("enforces timeoutMs with AgentError category timeout and cancels the run", async () => {
    let observedSignal: AbortSignal | undefined;
    const fixture = makeAgentRuntime("agent.hang", (_request, options) => {
      observedSignal = options?.signal;
      return new Promise<AgentResponse>(() => undefined);
    });
    const handle = await fixture.runtime.run("agent.hang", { task: "wait" }, { timeoutMs: 20 });
    await assert.rejects(handle.result(), (error: unknown) => {
      const agentError = expectAgentError(error, "timeout");
      assert.equal(agentError.details?.runId, handle.runId);
      return true;
    });
    assert.equal(handle.state(), "cancelled");
    assert.equal(observedSignal?.aborted, true);
  });

  it("maps adapter failures and invalid responses to agent-failed", async () => {
    const root = new Error("adapter exploded");
    const failed = makeAgentRuntime("agent.fail", () => Promise.reject(root));
    const failedHandle = await failed.runtime.run("agent.fail", { task: "boom" });
    await assert.rejects(failedHandle.result(), (error: unknown) => {
      const agentError = expectAgentError(error, "agent-failed");
      assert.equal(agentError.cause, root);
      assert.equal(agentError.details?.runId, failedHandle.runId);
      return true;
    });
    assert.equal(failedHandle.state(), "failed");

    const syncRoot = new Error("sync adapter exploded");
    const syncFailed = makeAgentRuntime("agent.sync-fail", () => {
      throw syncRoot;
    });
    const syncHandle = await syncFailed.runtime.run("agent.sync-fail", { task: "boom" });
    await assert.rejects(syncHandle.result(), (error: unknown) => {
      const agentError = expectAgentError(error, "agent-failed");
      assert.equal(agentError.cause, syncRoot);
      return true;
    });
    assert.equal(syncHandle.state(), "failed");

    const invalid = makeAgentRuntime("agent.invalid", () =>
      Promise.resolve({ output: "missing finish reason" } as unknown as AgentResponse),
    );
    const invalidHandle = await invalid.runtime.run("agent.invalid", { task: "hi" });
    await assert.rejects(invalidHandle.result(), (error: unknown) => {
      const agentError = expectAgentError(error, "agent-failed");
      assert.equal(agentError.details?.runId, invalidHandle.runId);
      assert.match(agentError.message, /invalid AgentResponse/);
      return true;
    });
    assert.equal(invalidHandle.state(), "failed");

    const remoteError = makeAgentRuntime("agent.remote-error", () =>
      Promise.resolve({
        output: "remote failure",
        finishReason: "error",
        metadata: { isError: true, tool: "omniroute_test" },
      }),
    );
    const remoteErrorHandle = await remoteError.runtime.run("agent.remote-error", { task: "run" });
    await assert.rejects(remoteErrorHandle.result(), (error: unknown) => {
      const agentError = expectAgentError(error, "agent-failed");
      assert.equal(agentError.details?.runId, remoteErrorHandle.runId);
      assert.equal(agentError.details?.finishReason, "error");
      assert.equal(agentError.details?.isError, true);
      return true;
    });
    assert.equal(remoteErrorHandle.state(), "failed");
  });
});

// ===========================================================================
// Composition with ProviderRuntime and structural provider port
// ===========================================================================

describe("Wave 02-B B2: composition with ProviderRuntime as AgentProviderPort", () => {
  it("runs agents that invoke and stream through a real ProviderRuntime without disposing provider adapters", async () => {
    const { events } = recordingEvents();
    const providerRegistry = new ProviderRegistry({
      logger: silentLogger(),
      config: stubConfig(),
      events,
    });
    let providerDisposeCount = 0;
    providerRegistry.register({
      providerId: "acme",
      create() {
        return providerAdapter("acme", {
          async listModels() {
            return [{ providerId: "acme", modelId: "m1", displayName: "Model One" }];
          },
          async invoke(request) {
            return { content: "pong:" + request.messages.length, finishReason: "stop" };
          },
          async *stream() {
            yield { type: "start" };
            yield { type: "delta", text: "p" };
            yield { type: "done", response: { content: "p", finishReason: "stop" } };
          },
          dispose() {
            providerDisposeCount += 1;
          },
        });
      },
    });
    const providerRuntime = new ProviderRuntime({ registry: providerRegistry });
    const port: AgentProviderPort = providerRuntime;
    await providerRuntime.createAdapter("acme");
    await providerRuntime.refreshModels("acme");

    const agentRegistry = new AgentRegistry();
    let seenProvider: AgentProviderPort | undefined;
    agentRegistry.registerFactory(
      factoryOf("agent.chat", () =>
        agentAdapter("agent.chat", async (request, options) => {
          seenProvider = options?.provider;
          const provider = options?.provider;
          assert.ok(provider !== undefined, "agent must receive the provider port");
          const response = await provider.invoke({
            model: { providerId: "acme", modelId: "m1" },
            messages: [{ role: "user", content: request.input }],
          });
          return { output: response.content, finishReason: "stop" };
        }),
      ),
    );
    const streamed: string[] = [];
    agentRegistry.registerFactory(
      factoryOf("agent.stream", () =>
        agentAdapter("agent.stream", async (_request, options) => {
          const provider = options?.provider;
          assert.ok(provider !== undefined);
          const stream = provider.stream;
          assert.ok(stream !== undefined, "ProviderRuntime exposes stream() on the port");
          let output = "";
          for await (const event of stream.call(provider, {
            model: { providerId: "acme", modelId: "m1" },
            messages: [{ role: "user", content: "stream" }],
          })) {
            streamed.push(event.type);
            if (event.type === "done") output = event.response.content;
          }
          return { output, finishReason: "stop" };
        }),
      ),
    );

    const agentRuntime = new AgentRuntime({ registry: agentRegistry, provider: port });
    const handle = await agentRuntime.run("agent.chat", { task: "ping" });
    assert.equal((await handle.result()).output, "pong:1");
    assert.equal(seenProvider, port);
    assert.equal(providerDisposeCount, 0, "agent runtime must never dispose provider adapters");
    assert.equal(providerRuntime.hasAdapter("acme"), true);

    const streamHandle = await agentRuntime.run("agent.stream", { task: "ping" });
    assert.equal((await streamHandle.result()).output, "p");
    assert.deepEqual(streamed, ["start", "delta", "done"]);
    assert.equal(providerDisposeCount, 0);

    // The provider remains usable after agent runs finish.
    const direct = await providerRuntime.invoke({
      model: { providerId: "acme", modelId: "m1" },
      messages: [{ role: "user", content: "again" }],
    });
    assert.equal(direct.content, "pong:1");
    assert.equal(providerDisposeCount, 0);

    // Only explicit provider disposal disposes the provider adapter.
    assert.equal(await providerRuntime.disposeAdapter("acme"), true);
    assert.equal(providerDisposeCount, 1);
  });

  it("accepts a plain structural port object with only invoke()", async () => {
    const seenRequests: ProviderRequest[] = [];
    const port: AgentProviderPort = {
      async invoke(request) {
        seenRequests.push(request);
        return { content: "structural:" + request.messages.length, finishReason: "stop" };
      },
    };
    let seenProvider: AgentProviderPort | undefined;
    const fixture = makeAgentRuntime(
      "agent.structural",
      async (request, options) => {
        seenProvider = options?.provider;
        const response = await options?.provider?.invoke({
          model: { providerId: "p", modelId: "m" },
          messages: [{ role: "user", content: request.input }],
        });
        return { output: response?.content ?? "none", finishReason: "stop" };
      },
      { provider: port },
    );
    const handle = await fixture.runtime.run("agent.structural", { task: "hi" });
    assert.equal((await handle.result()).output, "structural:1");
    assert.equal(seenProvider, port);
    assert.equal(seenRequests.length, 1);
    assert.equal(seenRequests[0]?.messages[0]?.content, "hi");
  });
});
