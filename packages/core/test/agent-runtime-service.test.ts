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
  type AgentDescriptor,
  type AgentFactory,
  type AgentRequest,
  type AgentResponse,
  type AgentRunOptions,
  type AgentToolSpec,
  type Logger,
  type ProviderInvokeOptions,
  type ProviderRequest,
  type ProviderResponse,
} from "@nexus/contracts";
import {
  AGENT_ID_PATTERN,
  AgentRegistry,
  AgentRuntime,
  DefaultAgentToolPolicy,
  assertToolAllowed,
  evaluateToolPermission,
} from "@nexus/core";

function descriptor(overrides: Partial<AgentDescriptor> = {}): AgentDescriptor {
  return {
    id: "agent.echo",
    name: "Echo Agent",
    version: "1.0.0",
    capabilities: [],
    ...overrides,
  };
}

function adapterOf(
  handler: (request: AgentRequest, options?: AgentRunOptions) => Promise<AgentResponse> | AgentResponse,
  descriptorOverrides: Partial<AgentDescriptor> = {},
  dispose?: () => void,
): AgentAdapter {
  const adapter: AgentAdapter = {
    descriptor: descriptor(descriptorOverrides),
    run(request, options) {
      return Promise.resolve(handler(request, options));
    },
  };
  if (dispose !== undefined) adapter.dispose = dispose;
  return adapter;
}

function factoryOf(agentId: string, create: () => AgentAdapter | Promise<AgentAdapter>): AgentFactory {
  return { agentId, create: () => create() };
}

function silentLogger(): Logger {
  const logger: Logger = {
    level: "fatal",
    child() {
      return logger;
    },
    trace() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
    fatal() {},
  };
  return logger;
}

function isAgentErrorWith(category: string): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert.ok(error instanceof AgentError, "expected AgentError, got " + String(error));
    assert.equal(error.code, ErrorCodes.AGENT);
    assert.equal(error.details?.category, category);
    return true;
  };
}

describe("AgentRegistry", () => {
  it("registers, lists, checks, gets and unregisters factories", () => {
    const registry = new AgentRegistry();
    const factory = factoryOf("agent.echo", () => adapterOf(() => ({ output: "ok", finishReason: "stop" })));
    registry.registerFactory(factory);
    assert.equal(registry.has("agent.echo"), true);
    assert.equal(registry.get("agent.echo"), factory);
    assert.deepEqual(registry.list(), ["agent.echo"]);
    assert.equal(registry.has("agent.missing"), false);
    assert.equal(registry.get("agent.missing"), undefined);
    assert.equal(registry.unregister("agent.echo"), true);
    assert.equal(registry.unregister("agent.echo"), false);
    assert.equal(registry.has("agent.echo"), false);
    assert.deepEqual(registry.list(), []);
  });

  it("validates agent ids against AGENT_ID_PATTERN", () => {
    assert.match("agent.echo", AGENT_ID_PATTERN);
    assert.match("planner", AGENT_ID_PATTERN);
    assert.match("agent.echo-2.v1", AGENT_ID_PATTERN);
    const registry = new AgentRegistry();
    for (const bad of ["", "Agent", "1agent", ".agent", "agent.", "agent..echo", "agent_echo", "agent echo"]) {
      assert.throws(
        () => registry.registerFactory(factoryOf(bad, () => adapterOf(() => ({ output: "x", finishReason: "stop" })))),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError, "expected ValidationError for " + JSON.stringify(bad));
          assert.equal(error.code, ErrorCodes.VALIDATION);
          return true;
        },
        "id " + JSON.stringify(bad) + " must be rejected",
      );
    }
    assert.deepEqual(registry.list(), []);
  });

  it("rejects duplicate registrations with ConflictError unless replace is true", () => {
    const registry = new AgentRegistry();
    const first = factoryOf("agent.echo", () => adapterOf(() => ({ output: "first", finishReason: "stop" })));
    const second = factoryOf("agent.echo", () => adapterOf(() => ({ output: "second", finishReason: "stop" })));
    registry.registerFactory(first);
    assert.throws(
      () => registry.registerFactory(second),
      (error: unknown) => {
        assert.ok(error instanceof ConflictError);
        assert.equal(error.details?.agentId, "agent.echo");
        return true;
      },
    );
    assert.equal(registry.get("agent.echo"), first);
    registry.registerFactory(second, { replace: true });
    assert.equal(registry.get("agent.echo"), second);
  });

  it("rejects create for an unregistered agent with NotFoundError", async () => {
    const registry = new AgentRegistry();
    await assert.rejects(registry.create("agent.missing"), (error: unknown) => {
      assert.ok(error instanceof NotFoundError);
      assert.equal(error.details?.agentId, "agent.missing");
      return true;
    });
  });

  it("creates adapters and passes an AgentContext with agentId and child logger", async () => {
    const registry = new AgentRegistry({ logger: silentLogger() });
    let seenAgentId: string | undefined;
    let seenLoggerLevel: string | undefined;
    const factory: AgentFactory = {
      agentId: "agent.echo",
      create(_config, context) {
        seenAgentId = context.agentId;
        seenLoggerLevel = context.logger.level;
        return adapterOf(() => ({ output: "ok", finishReason: "stop" }));
      },
    };
    registry.registerFactory(factory);
    const adapter = await registry.create("agent.echo", { model: "x" });
    assert.equal(adapter.descriptor.id, "agent.echo");
    assert.equal(seenAgentId, "agent.echo");
    assert.equal(seenLoggerLevel, "fatal");
  });

  it("wraps factory failures in AgentError category agent-failed with cause preserved", async () => {
    const rootCause = new Error("boom");
    const registry = new AgentRegistry();
    registry.registerFactory(
      factoryOf("agent.echo", () => {
        throw rootCause;
      }),
    );
    await assert.rejects(registry.create("agent.echo"), (error: unknown) => {
      if (!isAgentErrorWith("agent-failed")(error)) return false;
      assert.equal((error as AgentError).cause, rootCause);
      assert.match((error as AgentError).message, /boom/);
      return true;
    });
  });

  it("rejects a descriptor id mismatch and disposes the adapter", async () => {
    let disposed = 0;
    const registry = new AgentRegistry();
    registry.registerFactory(
      factoryOf("agent.echo", () => adapterOf(() => ({ output: "x", finishReason: "stop" }), { id: "agent.other" }, () => {
        disposed += 1;
      })),
    );
    await assert.rejects(registry.create("agent.echo"), (error: unknown) => {
      if (!isAgentErrorWith("agent-failed")(error)) return false;
      assert.equal((error as AgentError).details?.agentId, "agent.echo");
      assert.equal((error as AgentError).details?.adapterId, "agent.other");
      return true;
    });
    assert.equal(disposed, 1);
  });

  it("accepts descriptors without contractVersion (1.0.0 compatible) and with 1.0.0/1.1.0", async () => {
    const registry = new AgentRegistry();
    const make = (id: string, version: string | undefined) =>
      factoryOf(id, () =>
        adapterOf(
          () => ({ output: "ok", finishReason: "stop" }),
          version === undefined ? { id } : { id, contractVersion: version as AgentDescriptor["contractVersion"] },
        ),
      );
    registry.registerFactory(make("agent.absent", undefined));
    registry.registerFactory(make("agent.v100", "1.0.0"));
    registry.registerFactory(make("agent.v110", "1.1.0"));
    assert.equal((await registry.create("agent.absent")).descriptor.id, "agent.absent");
    assert.equal((await registry.create("agent.v100")).descriptor.contractVersion, "1.0.0");
    assert.equal((await registry.create("agent.v110")).descriptor.contractVersion, "1.1.0");
  });

  it("rejects an incompatible contractVersion (1.2.0) with ContractError and disposes the adapter", async () => {
    let disposed = 0;
    const registry = new AgentRegistry();
    registry.registerFactory(
      factoryOf("agent.future", () =>
        adapterOf(
          () => ({ output: "x", finishReason: "stop" }),
          { id: "agent.future", contractVersion: "1.2.0" },
          () => {
            disposed += 1;
          },
        ),
      ),
    );
    await assert.rejects(registry.create("agent.future"), (error: unknown) => {
      assert.ok(error instanceof ContractError, "expected ContractError, got " + String(error));
      assert.equal(error.code, ErrorCodes.CONTRACT);
      assert.equal(error.details?.domain, "agent");
      assert.equal(error.details?.providedVersion, "1.2.0");
      assert.equal(error.details?.reason, "consumer-ahead");
      return true;
    });
    assert.equal(disposed, 1);
  });

  it("swallows dispose failures after a rejected create", async () => {
    const registry = new AgentRegistry({ logger: silentLogger() });
    registry.registerFactory(
      factoryOf("agent.future", () =>
        adapterOf(
          () => ({ output: "x", finishReason: "stop" }),
          { id: "agent.future", contractVersion: "2.0.0" },
          () => {
            throw new Error("dispose failed");
          },
        ),
      ),
    );
    await assert.rejects(registry.create("agent.future"), (error: unknown) => error instanceof ContractError);
  });
});

describe("Agent tool permissions", () => {
  const spec = (permission: AgentToolSpec["permission"]): AgentToolSpec => ({ name: "shell", permission });

  it("maps allow/deny/ask to allowed/denied/needs-approval", () => {
    assert.equal(evaluateToolPermission(spec("allow")), "allowed");
    assert.equal(evaluateToolPermission(spec("deny")), "denied");
    assert.equal(evaluateToolPermission(spec("ask")), "needs-approval");
    assert.equal(DefaultAgentToolPolicy.evaluate(spec("allow")), "allowed");
    assert.equal(DefaultAgentToolPolicy.evaluate(spec("ask")), "needs-approval");
  });

  it("rejects unknown permissions with ValidationError", () => {
    assert.throws(
      () => evaluateToolPermission({ name: "shell", permission: "maybe" as unknown as AgentToolSpec["permission"] }),
      (error: unknown) => error instanceof ValidationError,
    );
  });

  it("assertToolAllowed allows allowed specs and throws tool-denied for denied/needs-approval", () => {
    assert.doesNotThrow(() => assertToolAllowed(spec("allow")));
    for (const [permission, decision] of [
      ["deny", "denied"],
      ["ask", "needs-approval"],
    ] as const) {
      assert.throws(
        () => assertToolAllowed(spec(permission)),
        (error: unknown) => {
          if (!isAgentErrorWith("tool-denied")(error)) return false;
          assert.equal((error as AgentError).details?.tool, "shell");
          assert.equal((error as AgentError).details?.decision, decision);
          return true;
        },
      );
    }
  });
});

describe("AgentRuntime", () => {
  const providerPort = {
    invoke(request: ProviderRequest, _options?: ProviderInvokeOptions): Promise<ProviderResponse> {
      return Promise.resolve({ content: request.messages.length.toString(), finishReason: "stop" });
    },
  };

  it("runs an adapter end to end with request, context and provider port passed through", async () => {
    const registry = new AgentRegistry();
    let seenRequest: AgentRequest | undefined;
    let seenOptions: AgentRunOptions | undefined;
    registry.registerFactory(
      factoryOf("agent.echo", () =>
        adapterOf((request, options) => {
          seenRequest = request;
          seenOptions = options;
          return { output: "done:" + request.input, finishReason: "stop" };
        }),
      ),
    );
    const runtime = new AgentRuntime({ registry, provider: providerPort, logger: silentLogger() });
    const handle = await runtime.run(
      "agent.echo",
      {
        task: "hello",
        variables: { tone: "calm" },
        tools: [
          { name: "read", permission: "allow" },
          { name: "search", permission: "allow", description: "Search" },
        ],
      },
      { sessionId: "session-1", timeoutMs: 500, context: { metadata: { origin: "test" } } },
    );
    assert.equal(handle.state(), "created");
    const response = await handle.result();
    assert.equal(response.output, "done:hello");
    assert.equal(handle.state(), "succeeded");

    assert.ok(seenRequest !== undefined);
    assert.equal(seenRequest.input, "hello");
    assert.equal(seenRequest.sessionId, "session-1");
    assert.deepEqual(seenRequest.variables, { tone: "calm" });
    assert.deepEqual(seenRequest.options, {
      tools: [
        { name: "read", permission: "allow" },
        { name: "search", permission: "allow", description: "Search" },
      ],
    });

    assert.ok(seenOptions !== undefined);
    assert.equal(seenOptions.timeoutMs, 500);
    assert.equal(seenOptions.signal instanceof AbortSignal, true);
    assert.equal(seenOptions.signal?.aborted, false);
    assert.equal(seenOptions.provider, providerPort);
    assert.equal(seenOptions.context?.runId, handle.runId);
    assert.equal(seenOptions.context?.agentId, "agent.echo");
    assert.equal(seenOptions.context?.sessionId, "session-1");
    assert.equal(seenOptions.context?.signal, seenOptions.signal);
    assert.deepEqual(seenOptions.context?.metadata, { origin: "test" });
    assert.equal(seenOptions.context?.services?.provider, providerPort);
  });

  it("rejects denied and needs-approval tools before creating the adapter", async () => {
    const registry = new AgentRegistry();
    let created = 0;
    registry.registerFactory(
      factoryOf("agent.echo", () => {
        created += 1;
        return adapterOf(() => ({ output: "x", finishReason: "stop" }));
      }),
    );
    const runtime = new AgentRuntime({ registry });

    for (const permission of ["deny", "ask"] as const) {
      await assert.rejects(
        runtime.run("agent.echo", { task: "hi", tools: [{ name: "shell", permission }] }),
        (error: unknown) => {
          if (!isAgentErrorWith("tool-denied")(error)) return false;
          assert.equal((error as AgentError).details?.tool, "shell");
          return true;
        },
      );
    }
    assert.equal(created, 0);
  });

  it("validates task shape and tool specs with ValidationError", async () => {
    const registry = new AgentRegistry();
    const runtime = new AgentRuntime({ registry });
    await assert.rejects(runtime.run("agent.echo", { task: "  " }), (error: unknown) => error instanceof ValidationError);
    await assert.rejects(
      runtime.run("agent.echo", { task: "hi", tools: [{ name: "", permission: "allow" }] }),
      (error: unknown) => error instanceof ValidationError,
    );
    await assert.rejects(
      runtime.run("agent.echo", { task: "hi", tools: [{ name: "x", permission: "bogus" as never }] }),
      (error: unknown) => error instanceof ValidationError,
    );
  });

  it("propagates registry create failures (unregistered agent)", async () => {
    const runtime = new AgentRuntime({ registry: new AgentRegistry() });
    await assert.rejects(runtime.run("agent.missing", { task: "hi" }), (error: unknown) => {
      assert.ok(error instanceof NotFoundError);
      return true;
    });
  });

  it("keeps cancelled, timeout and agent-failed semantics of createAgentRun", async () => {
    const registry = new AgentRegistry();
    registry.registerFactory(
      factoryOf("agent.hang", () =>
        adapterOf(
          (_request, options) =>
            new Promise<AgentResponse>((_resolve, reject) => {
              options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
            }),
          { id: "agent.hang" },
        ),
      ),
    );
    registry.registerFactory(
      factoryOf("agent.fail", () =>
        adapterOf(
          () => {
            throw new Error("adapter exploded");
          },
          { id: "agent.fail" },
        ),
      ),
    );
    const runtime = new AgentRuntime({ registry });

    // timeout
    const timed = await runtime.run("agent.hang", { task: "wait" }, { timeoutMs: 20 });
    await assert.rejects(timed.result(), (error: unknown) => {
      if (!isAgentErrorWith("timeout")(error)) return false;
      assert.equal((error as AgentError).details?.runId, timed.runId);
      return true;
    });
    assert.equal(timed.state(), "cancelled");

    // cancel before start
    const cancelled = await runtime.run("agent.hang", { task: "wait" });
    cancelled.cancel("not needed");
    assert.equal(cancelled.state(), "cancelled");
    await assert.rejects(cancelled.result(), (error: unknown) => {
      if (!isAgentErrorWith("cancelled")(error)) return false;
      assert.equal((error as AgentError).details?.reason, "not needed");
      return true;
    });

    // adapter failure
    const failed = await runtime.run("agent.fail", { task: "boom" });
    await assert.rejects(failed.result(), (error: unknown) => {
      if (!isAgentErrorWith("agent-failed")(error)) return false;
      assert.match((error as AgentError).message, /adapter exploded/);
      return true;
    });
    assert.equal(failed.state(), "failed");
  });

  it("does not call the provider port itself and works without a provider", async () => {
    let invokeCalls = 0;
    const port = {
      invoke(): Promise<ProviderResponse> {
        invokeCalls += 1;
        return Promise.resolve({ content: "provider", finishReason: "stop" });
      },
    };
    const registry = new AgentRegistry();
    let seenProvider: unknown;
    registry.registerFactory(
      factoryOf("agent.echo", () =>
        adapterOf((_request, options) => {
          seenProvider = options?.provider;
          return { output: "no-provider-needed", finishReason: "stop" };
        }),
      ),
    );
    const runtime = new AgentRuntime({ registry, provider: port });
    const handle = await runtime.run("agent.echo", { task: "hi" });
    assert.equal((await handle.result()).output, "no-provider-needed");
    assert.equal(seenProvider, port);
    assert.equal(invokeCalls, 0);

    const plain = new AgentRuntime({ registry });
    const plainHandle = await plain.run("agent.echo", { task: "hi" });
    assert.equal((await plainHandle.result()).output, "no-provider-needed");
    assert.equal(seenProvider, undefined);
  });
});
