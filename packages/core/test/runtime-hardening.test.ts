import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  AgentError,
  AgentErrorCategories,
  CONTRACT_VERSION,
  ProviderError,
  ProviderErrorCategories,
  type AgentAdapter,
  type AgentDescriptor,
  type AgentErrorCategory,
  type AgentRequest,
  type AgentResponse,
  type AgentRunOptions,
  type AgentToolSpec,
  type LogFields,
  type Logger,
  type ProviderAdapter,
  type ProviderDescriptor,
  type ProviderRequest,
  type ProviderResponse,
} from "@nexus/contracts";
import {
  AgentRegistry,
  AgentRuntime,
  ProviderRuntime,
  assertAgentTransition,
  assertToolAllowed,
} from "@nexus/core";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

interface WarnCall {
  message: string;
  fields?: LogFields;
}

class RecordingLogger implements Logger {
  readonly level = "trace" as const;
  readonly warnings: WarnCall[] = [];

  child(): Logger {
    return this;
  }
  trace() {}
  debug() {}
  info() {}
  warn(message: string, fields?: LogFields): void {
    this.warnings.push({ message, fields });
  }
  error() {}
  fatal() {}
}

function agentDescriptor(overrides: Partial<AgentDescriptor> = {}): AgentDescriptor {
  return {
    id: "agent.echo",
    name: "Echo Agent",
    version: "1.0.0",
    capabilities: [],
    ...overrides,
  };
}

function agentAdapterOf(
  handler: (request: AgentRequest, options?: AgentRunOptions) => Promise<AgentResponse> | AgentResponse,
  dispose?: () => void | Promise<void>,
): AgentAdapter {
  const adapter: AgentAdapter = {
    descriptor: agentDescriptor(),
    run(request, options) {
      return Promise.resolve(handler(request, options));
    },
  };
  if (dispose !== undefined) adapter.dispose = dispose;
  return adapter;
}

function providerDescriptor(overrides: Partial<ProviderDescriptor> = {}): ProviderDescriptor {
  return {
    id: "acme",
    name: "Acme",
    version: "1.0.0",
    contractVersion: CONTRACT_VERSION,
    capabilities: [],
    ...overrides,
  };
}

function isInvalidRequest(error: unknown): boolean {
  assert.ok(error instanceof ProviderError, "expected ProviderError");
  assert.equal(error.code, "NEXUS_PROVIDER");
  assert.equal(error.details?.category, "invalid-request");
  return true;
}

describe("D-B3 ProviderRuntime registry validation", () => {
  it("rejects missing, null, non-object and incomplete registries with ProviderError invalid-request", () => {
    const badOptions: unknown[] = [
      undefined,
      null,
      {},
      { registry: null },
      { registry: undefined },
      { registry: "registry" },
      { registry: 42 },
      { registry: [] },
      { registry: { has: () => false, list: () => [] } },
      { registry: { has: () => false, create: () => Promise.reject(new Error("unused")) } },
      { registry: { list: () => [], create: () => Promise.reject(new Error("unused")) } },
      { registry: { has: "not-a-function", list: () => [], create: () => Promise.reject(new Error("unused")) } },
    ];
    for (const options of badOptions) {
      assert.throws(
        () => new ProviderRuntime(options as never),
        isInvalidRequest,
        "options " + JSON.stringify(options) + " must be rejected with invalid-request",
      );
    }
  });

  it("accepts a structural registry with has/list/create and never throws raw TypeError later", async () => {
    const registry = {
      has: () => false,
      list: () => [],
      create: () => Promise.reject(new ProviderError("missing", { details: { category: "invalid-request" } })),
    };
    const runtime = new ProviderRuntime({ registry });
    assert.equal(runtime.hasAdapter("acme"), false);
    assert.deepEqual(runtime.listModels(), []);
    assert.deepEqual(await runtime.disposeAll(), undefined);
    await assert.rejects(runtime.createAdapter("acme"), (error: unknown) => error instanceof ProviderError);
  });
});

describe("D-B4 per-run agent adapter ownership and disposal", () => {
  function trackedFactory(handler: (request: AgentRequest, options?: AgentRunOptions) => Promise<AgentResponse> | AgentResponse, disposeOverride?: () => void | Promise<void>) {
    let created = 0;
    let disposed = 0;
    const factory = {
      agentId: "agent.echo",
      create(): AgentAdapter {
        created += 1;
        return agentAdapterOf(handler, async () => {
          disposed += 1;
          if (disposeOverride !== undefined) await disposeOverride();
        });
      },
    };
    return {
      factory,
      counts: () => ({ created, disposed }),
    };
  }

  it("disposes the adapter exactly once after a successful run, before result() resolves", async () => {
    const registry = new AgentRegistry();
    const { factory, counts } = trackedFactory(() => ({ output: "ok", finishReason: "stop" }));
    registry.registerFactory(factory);
    const runtime = new AgentRuntime({ registry });
    const handle = await runtime.run("agent.echo", { task: "hi" });
    assert.deepEqual(counts(), { created: 1, disposed: 0 });
    const response = await handle.result();
    assert.equal(response.output, "ok");
    assert.equal(handle.state(), "succeeded");
    assert.deepEqual(counts(), { created: 1, disposed: 1 });

    // Repeated result() calls are the same promise and do not dispose again.
    assert.equal(handle.result(), handle.result());
    assert.equal((await handle.result()).output, "ok");
    handle.cancel("too late");
    assert.deepEqual(counts(), { created: 1, disposed: 1 });
  });

  it("disposes the adapter once when the adapter fails and preserves AgentError agent-failed", async () => {
    const registry = new AgentRegistry();
    const cause = new Error("adapter exploded");
    const { factory, counts } = trackedFactory(() => {
      throw cause;
    });
    registry.registerFactory(factory);
    const runtime = new AgentRuntime({ registry });
    const handle = await runtime.run("agent.echo", { task: "hi" });
    await assert.rejects(handle.result(), (error: unknown) => {
      assert.ok(error instanceof AgentError);
      assert.equal(error.details?.category, "agent-failed");
      assert.equal(error.cause, cause);
      assert.match(error.message, /adapter exploded/);
      return true;
    });
    assert.deepEqual(counts(), { created: 1, disposed: 1 });
  });

  it("disposes the adapter once on cancel before start and cancel during run", async () => {
    const registry = new AgentRegistry();
    const { factory, counts } = trackedFactory(
      (_request, options) =>
        new Promise<AgentResponse>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    registry.registerFactory(factory);
    const runtime = new AgentRuntime({ registry });

    const before = await runtime.run("agent.echo", { task: "hi" });
    before.cancel("not needed");
    await assert.rejects(before.result(), (error: unknown) => {
      assert.ok(error instanceof AgentError);
      assert.equal(error.details?.category, "cancelled");
      assert.equal(error.details?.reason, "not needed");
      return true;
    });
    assert.deepEqual(counts(), { created: 1, disposed: 1 });

    const during = await runtime.run("agent.echo", { task: "hi" });
    const pending = during.result();
    during.cancel("stop");
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof AgentError);
      assert.equal(error.details?.category, "cancelled");
      return true;
    });
    assert.deepEqual(counts(), { created: 2, disposed: 2 });
    assert.equal(await during.result().catch(() => "rejected"), "rejected");
    assert.deepEqual(counts(), { created: 2, disposed: 2 });
  });

  it("disposes the adapter once on timeout", async () => {
    const registry = new AgentRegistry();
    const { factory, counts } = trackedFactory(() => new Promise<AgentResponse>(() => undefined));
    registry.registerFactory(factory);
    const runtime = new AgentRuntime({ registry });
    const handle = await runtime.run("agent.echo", { task: "hi" }, { timeoutMs: 20 });
    await assert.rejects(handle.result(), (error: unknown) => {
      assert.ok(error instanceof AgentError);
      assert.equal(error.details?.category, "timeout");
      return true;
    });
    assert.deepEqual(counts(), { created: 1, disposed: 1 });
  });

  it("does not mask the run result when dispose throws and logs a warning", async () => {
    const registry = new AgentRegistry();
    const logger = new RecordingLogger();
    const { factory, counts } = trackedFactory(
      () => ({ output: "kept", finishReason: "stop" }),
      () => {
        throw new Error("dispose boom");
      },
    );
    registry.registerFactory(factory);
    const runtime = new AgentRuntime({ registry, logger });
    const handle = await runtime.run("agent.echo", { task: "hi" });
    const response = await handle.result();
    assert.equal(response.output, "kept");
    assert.equal(handle.state(), "succeeded");
    assert.deepEqual(counts(), { created: 1, disposed: 1 });
    const warning = logger.warnings.find((call) => call.message === "agent adapter dispose failed after run");
    assert.ok(warning !== undefined, "dispose failure must be logged");
    assert.equal(warning?.fields?.agentId, "agent.echo");
    assert.equal(warning?.fields?.runId, handle.runId);
    assert.equal(warning?.fields?.error, "dispose boom");
  });

  it("does not mask the original run error when dispose throws and logs a warning", async () => {
    const registry = new AgentRegistry();
    const logger = new RecordingLogger();
    const cause = new Error("run boom");
    const { factory, counts } = trackedFactory(
      () => {
        throw cause;
      },
      async () => {
        throw new Error("dispose also boom");
      },
    );
    registry.registerFactory(factory);
    const runtime = new AgentRuntime({ registry, logger });
    const handle = await runtime.run("agent.echo", { task: "hi" });
    await assert.rejects(handle.result(), (error: unknown) => {
      assert.ok(error instanceof AgentError);
      assert.equal(error.details?.category, "agent-failed");
      assert.equal(error.cause, cause);
      return true;
    });
    assert.deepEqual(counts(), { created: 1, disposed: 1 });
    assert.equal(
      logger.warnings.filter((call) => call.message === "agent adapter dispose failed after run").length,
      1,
    );
  });

  it("tolerates adapters without dispose and registry create failures", async () => {
    const registry = new AgentRegistry();
    registry.registerFactory({
      agentId: "agent.nodispose",
      create() {
        const adapter: AgentAdapter = {
          descriptor: agentDescriptor({ id: "agent.nodispose" }),
          run: () => Promise.resolve({ output: "ok", finishReason: "stop" }),
        };
        return adapter;
      },
    });
    registry.registerFactory({
      agentId: "agent.failcreate",
      create() {
        throw new Error("factory boom");
      },
    });
    const runtime = new AgentRuntime({ registry });
    const handle = await runtime.run("agent.nodispose", { task: "hi" });
    assert.equal((await handle.result()).output, "ok");
    await assert.rejects(runtime.run("agent.failcreate", { task: "hi" }), (error: unknown) => {
      assert.ok(error instanceof AgentError);
      assert.equal(error.details?.category, "agent-failed");
      return true;
    });
  });

  it("never disposes a provider adapter on agent run completion", async () => {
    let providerDisposed = 0;
    const providerRegistry = {
      has: (providerId: string) => providerId === "acme",
      list: () => ["acme"],
      async create(): Promise<ProviderAdapter> {
        return {
          descriptor: providerDescriptor(),
          async invoke(_request: ProviderRequest): Promise<ProviderResponse> {
            return { content: "provider ok", finishReason: "stop" };
          },
          dispose() {
            providerDisposed += 1;
          },
        };
      },
    };
    const providerRuntime = new ProviderRuntime({ registry: providerRegistry });
    await providerRuntime.createAdapter("acme");

    const registry = new AgentRegistry();
    let providerOutput: string | undefined;
    registry.registerFactory({
      agentId: "agent.echo",
      create() {
        return agentAdapterOf(async (_request, options) => {
          const response = await options?.provider?.invoke({
            model: { providerId: "acme", modelId: "m" },
            messages: [{ role: "user", content: "hi" }],
          });
          providerOutput = response?.content;
          return { output: "done", finishReason: "stop" };
        });
      },
    });
    const runtime = new AgentRuntime({ registry, provider: providerRuntime });
    const handle = await runtime.run("agent.echo", { task: "hi" });
    assert.equal((await handle.result()).output, "done");
    assert.equal(providerOutput, "provider ok");
    assert.equal(providerDisposed, 0, "AgentRuntime must not dispose provider adapters");
    await providerRuntime.disposeAll();
    assert.equal(providerDisposed, 1);
  });
});

describe("D-B5 AgentTaskInput.metadata propagation", () => {
  it("propagates task metadata into context.metadata and request.options.metadata", async () => {
    const registry = new AgentRegistry();
    let seenRequest: AgentRequest | undefined;
    let seenOptions: AgentRunOptions | undefined;
    registry.registerFactory({
      agentId: "agent.echo",
      create() {
        return agentAdapterOf((request, options) => {
          seenRequest = request;
          seenOptions = options;
          return { output: "ok", finishReason: "stop" };
        });
      },
    });
    const runtime = new AgentRuntime({ registry });
    const handle = await runtime.run("agent.echo", { task: "hi", metadata: { trace: "t-1" } });
    await handle.result();
    assert.deepEqual(seenOptions?.context?.metadata, { trace: "t-1" });
    assert.deepEqual(seenRequest?.options, { tools: [], metadata: { trace: "t-1" } });
  });

  it("lets explicit options.context.metadata override task metadata while keeping the other keys", async () => {
    const registry = new AgentRegistry();
    let seenRequest: AgentRequest | undefined;
    let seenOptions: AgentRunOptions | undefined;
    registry.registerFactory({
      agentId: "agent.echo",
      create() {
        return agentAdapterOf((request, options) => {
          seenRequest = request;
          seenOptions = options;
          return { output: "ok", finishReason: "stop" };
        });
      },
    });
    const runtime = new AgentRuntime({ registry });
    const handle = await runtime.run(
      "agent.echo",
      { task: "hi", metadata: { trace: "task", keep: "yes" } },
      { context: { metadata: { trace: "context", extra: 1 } } },
    );
    await handle.result();
    assert.deepEqual(seenOptions?.context?.metadata, { trace: "context", keep: "yes", extra: 1 });
    assert.deepEqual(seenRequest?.options, { tools: [], metadata: { trace: "task", keep: "yes" } });
  });

  it("keeps context.metadata undefined and request.options unchanged when no metadata is given", async () => {
    const registry = new AgentRegistry();
    let seenRequest: AgentRequest | undefined;
    let seenOptions: AgentRunOptions | undefined;
    registry.registerFactory({
      agentId: "agent.echo",
      create() {
        return agentAdapterOf((request, options) => {
          seenRequest = request;
          seenOptions = options;
          return { output: "ok", finishReason: "stop" };
        });
      },
    });
    const runtime = new AgentRuntime({ registry });
    const handle = await runtime.run("agent.echo", { task: "hi" });
    await handle.result();
    assert.equal(seenOptions?.context?.metadata, undefined);
    assert.deepEqual(seenRequest?.options, { tools: [] });
  });
});

describe("D-B6 AgentErrorCategories union", () => {
  it("exports the exact AgentError category tuple as a unique literal union", () => {
    assert.deepEqual([...AgentErrorCategories], [
      "invalid-transition",
      "cancelled",
      "timeout",
      "agent-failed",
      "tool-denied",
    ]);
    assert.equal(new Set(AgentErrorCategories).size, AgentErrorCategories.length);
    const typed: AgentErrorCategory = "agent-failed";
    assert.ok((AgentErrorCategories as readonly string[]).includes(typed));
    for (const providerCategory of ProviderErrorCategories) {
      if (providerCategory === "cancelled" || providerCategory === "timeout") continue;
      assert.equal(
        (AgentErrorCategories as readonly string[]).includes(providerCategory),
        false,
        "provider-only category " + providerCategory + " must not be an AgentError category",
      );
    }
  });

  it("keeps every AgentError literal category in agent-runtime.ts inside the union", async () => {
    const source = await readFile(join(repoRoot, "packages", "core", "src", "agent-runtime.ts"), "utf8");
    const categories = [...source.matchAll(/category:\s*"([a-z-]+)"/g)].map((match) => match[1] ?? "");
    assert.ok(categories.length >= 3, "expected literal AgentError categories in agent-runtime.ts");
    for (const category of categories) {
      assert.ok(
        (AgentErrorCategories as readonly string[]).includes(category),
        "AgentError category " + category + " must be in AgentErrorCategories",
      );
    }
  });

  it("emits every documented category from a real runtime path", async () => {
    const seen = new Set<string>();
    const capture = (error: unknown): boolean => {
      assert.ok(error instanceof AgentError, "expected AgentError");
      const category = error.details?.category;
      assert.equal(typeof category, "string");
      assert.ok(
        (AgentErrorCategories as readonly string[]).includes(category as string),
        "AgentError category " + String(category) + " must be in AgentErrorCategories",
      );
      seen.add(category as string);
      return true;
    };

    assert.throws(() => assertAgentTransition("succeeded", "running"), capture);
    assert.throws(() => assertToolAllowed({ name: "shell", permission: "deny" } satisfies AgentToolSpec), capture);

    const registry = new AgentRegistry();
    registry.registerFactory({
      agentId: "agent.fail",
      create() {
        throw new Error("factory boom");
      },
    });
    const hangAdapter: AgentAdapter = {
      descriptor: agentDescriptor({ id: "agent.hang" }),
      run: () => new Promise<AgentResponse>(() => undefined),
    };
    registry.registerFactory({
      agentId: "agent.hang",
      create() {
        return hangAdapter;
      },
    });
    const runtime = new AgentRuntime({ registry });

    await assert.rejects(runtime.run("agent.fail", { task: "hi" }), capture);
    const cancelled = await runtime.run("agent.hang", { task: "wait" });
    cancelled.cancel("stop");
    await assert.rejects(cancelled.result(), capture);
    const timed = await runtime.run("agent.hang", { task: "wait" }, { timeoutMs: 20 });
    await assert.rejects(timed.result(), capture);

    assert.deepEqual([...seen].sort(), [...AgentErrorCategories].sort());
  });
});
