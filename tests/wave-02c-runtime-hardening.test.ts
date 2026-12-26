import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  AgentError,
  AgentErrorCategories,
  ErrorCodes,
  ProviderError,
  ProviderErrorCategories,
  type AgentAdapter,
  type AgentDescriptor,
  type AgentErrorCategory,
  type AgentRequest,
  type AgentResponse,
  type AgentRunOptions,
  type LogFields,
  type Logger,
  type ProviderAdapter,
  type ProviderDescriptor,
  type ProviderRequest,
} from "@nexus/contracts";
import {
  AgentRegistry,
  AgentRuntime,
  ProviderRuntime,
  assertAgentTransition,
  assertToolAllowed,
} from "@nexus/core";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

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
    id: "agent.qa",
    name: "QA Agent",
    version: "1.0.0",
    capabilities: [],
    ...overrides,
  };
}

function trackedAgent(
  id: string,
  handler: (request: AgentRequest, options?: AgentRunOptions) => Promise<AgentResponse> | AgentResponse,
  disposeImpl?: () => void | Promise<void>,
): {
  factory: { agentId: string; create(): AgentAdapter };
  log: string[];
  counts(): { created: number; disposed: number };
} {
  let created = 0;
  let disposed = 0;
  const log: string[] = [];
  return {
    log,
    factory: {
      agentId: id,
      create(): AgentAdapter {
        created += 1;
        return {
          descriptor: agentDescriptor({ id }),
          async run(request: AgentRequest, options?: AgentRunOptions): Promise<AgentResponse> {
            log.push("run");
            return await handler(request, options);
          },
          async dispose(): Promise<void> {
            log.push("dispose:start");
            await Promise.resolve();
            disposed += 1;
            if (disposeImpl !== undefined) await disposeImpl();
            log.push("dispose:end");
          },
        };
      },
    },
    counts: () => ({ created, disposed }),
  };
}

function isInvalidRequest(error: unknown): boolean {
  assert.ok(error instanceof ProviderError, "expected ProviderError, got " + String(error));
  assert.equal(error.name, "ProviderError");
  assert.equal(error.code, ErrorCodes.PROVIDER);
  assert.equal(error.details?.category, "invalid-request");
  return true;
}

function isAgentCategory(category: AgentErrorCategory): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert.ok(error instanceof AgentError, "expected AgentError, got " + String(error));
    assert.equal(error.name, "AgentError");
    assert.equal(error.code, ErrorCodes.AGENT);
    assert.equal(error.details?.category, category);
    return true;
  };
}

describe("Wave 02-C C3 QA: D-B3 ProviderRuntime registry validation", () => {
  it("rejects undefined, null, empty options and incomplete registries with ProviderError invalid-request", () => {
    const validCreate = (): Promise<ProviderAdapter> => Promise.reject(new Error("unused"));
    const badCases: Array<[string, unknown]> = [
      ["undefined options", undefined],
      ["null options", null],
      ["empty options object", {}],
      ["null registry", { registry: null }],
      ["undefined registry", { registry: undefined }],
      ["string registry", { registry: "registry" }],
      ["number registry", { registry: 7 }],
      ["array registry", { registry: [] }],
      ["registry missing list", { registry: { has: () => false, create: validCreate } }],
      ["registry missing create", { registry: { has: () => false, list: () => [] } }],
      ["registry missing has", { registry: { list: () => [], create: validCreate } }],
      ["registry with non-function has", { registry: { has: true, list: () => [], create: validCreate } }],
      ["registry with non-function list", { registry: { has: () => false, list: "no", create: validCreate } }],
      ["registry with non-function create", { registry: { has: () => false, list: () => [], create: 123 } }],
    ];
    for (const [label, options] of badCases) {
      assert.throws(
        () => new ProviderRuntime(options as never),
        (error: unknown) => {
          assert.notEqual(error instanceof TypeError, true, label + " must not throw a raw TypeError");
          return isInvalidRequest(error);
        },
        label + " must be rejected with ProviderError invalid-request",
      );
    }
  });

  it("accepts a structural has/list/create registry and keeps later failures typed", async () => {
    const registry = {
      has: (providerId: string) => providerId === "qa.present",
      list: () => ["qa.present"],
      async create(providerId: string): Promise<ProviderAdapter> {
        if (providerId !== "qa.present") {
          throw new ProviderError("Provider not registered", {
            details: { category: "invalid-request", providerId },
          });
        }
        return {
          descriptor: {
            id: "qa.present",
            name: "QA Present",
            version: "1.0.0",
            contractVersion: "1.1.0",
            capabilities: [{ id: "chat.completion", version: "1.0.0" }],
          },
          async invoke() {
            return { content: "hello", finishReason: "stop" };
          },
          dispose() {
            throw new Error("dispose boom");
          },
        };
      },
    };
    const runtime = new ProviderRuntime({ registry });
    assert.equal(runtime.hasAdapter("qa.present"), false);
    assert.deepEqual(runtime.listModels(), []);
    const adapter = await runtime.createAdapter("qa.present");
    assert.equal(adapter.descriptor.id, "qa.present");
    await assert.rejects(runtime.createAdapter("qa.missing"), (error: unknown) => error instanceof ProviderError);
    await assert.rejects(
      runtime.disposeAll(),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "provider-failed");
        return true;
      },
    );
    assert.equal(runtime.hasAdapter("qa.present"), false);
  });
});

describe("Wave 02-C C3 QA: D-B4 per-run adapter disposal", () => {
  it("disposes the per-run adapter exactly once on success and after disposal before result() resolves", async () => {
    const registry = new AgentRegistry();
    const tracked = trackedAgent("agent.qa", () => ({ output: "ok", finishReason: "stop" }));
    registry.registerFactory(tracked.factory);
    const runtime = new AgentRuntime({ registry });

    const handle = await runtime.run("agent.qa", { task: "hi" });
    assert.deepEqual(tracked.counts(), { created: 1, disposed: 0 });

    const first = handle.result();
    const second = handle.result();
    assert.equal(first, second, "result() must return one shared promise");
    const [a, b] = await Promise.all([first, second]);
    tracked.log.push("settled");

    assert.equal(a.output, "ok");
    assert.equal(b.output, "ok");
    assert.equal(handle.state(), "succeeded");
    assert.deepEqual(tracked.counts(), { created: 1, disposed: 1 });
    assert.deepEqual(tracked.log, ["run", "dispose:start", "dispose:end", "settled"]);

    assert.equal((await handle.result()).output, "ok");
    handle.cancel("too late");
    tracked.log.push("after");
    assert.deepEqual(tracked.counts(), { created: 1, disposed: 1 });
    assert.equal(tracked.log.filter((entry) => entry === "dispose:start").length, 1);
  });

  it("disposes the adapter once on adapter failure and preserves AgentError agent-failed", async () => {
    const registry = new AgentRegistry();
    const cause = new Error("adapter exploded");
    const tracked = trackedAgent("agent.qa", () => {
      throw cause;
    });
    registry.registerFactory(tracked.factory);
    const runtime = new AgentRuntime({ registry });

    const handle = await runtime.run("agent.qa", { task: "hi" });
    await assert.rejects(handle.result(), (error: unknown) => {
      if (!isAgentCategory("agent-failed")(error)) return false;
      assert.equal((error as AgentError).cause, cause);
      assert.match((error as AgentError).message, /adapter exploded/);
      return true;
    });
    tracked.log.push("settled");
    assert.deepEqual(tracked.counts(), { created: 1, disposed: 1 });
    assert.deepEqual(tracked.log, ["run", "dispose:start", "dispose:end", "settled"]);
    assert.equal(handle.state(), "failed");
  });

  it("disposes the adapter once on cancel before start without invoking the adapter", async () => {
    const registry = new AgentRegistry();
    let invoked = 0;
    const tracked = trackedAgent("agent.qa", () => {
      invoked += 1;
      return { output: "unreachable", finishReason: "stop" };
    });
    registry.registerFactory(tracked.factory);
    const runtime = new AgentRuntime({ registry });

    const handle = await runtime.run("agent.qa", { task: "hi" });
    handle.cancel("not needed");
    await assert.rejects(handle.result(), (error: unknown) => {
      if (!isAgentCategory("cancelled")(error)) return false;
      assert.equal((error as AgentError).details?.reason, "not needed");
      return true;
    });
    tracked.log.push("settled");
    assert.equal(invoked, 0, "cancel before start must not invoke the adapter");
    assert.deepEqual(tracked.counts(), { created: 1, disposed: 1 });
    assert.deepEqual(tracked.log, ["dispose:start", "dispose:end", "settled"]);
    assert.equal(handle.state(), "cancelled");
  });

  it("disposes the adapter once on cancel during a run", async () => {
    const registry = new AgentRegistry();
    const tracked = trackedAgent(
      "agent.qa",
      (_request, options) =>
        new Promise<AgentResponse>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    );
    registry.registerFactory(tracked.factory);
    const runtime = new AgentRuntime({ registry });

    const handle = await runtime.run("agent.qa", { task: "hi" });
    const pending = handle.result();
    handle.cancel("stop now");
    await assert.rejects(pending, (error: unknown) => {
      if (!isAgentCategory("cancelled")(error)) return false;
      assert.equal((error as AgentError).details?.reason, "stop now");
      return true;
    });
    tracked.log.push("settled");
    assert.deepEqual(tracked.counts(), { created: 1, disposed: 1 });
    assert.deepEqual(tracked.log, ["run", "dispose:start", "dispose:end", "settled"]);
    assert.equal(handle.state(), "cancelled");
  });

  it("disposes the adapter once on timeout", async () => {
    const registry = new AgentRegistry();
    const tracked = trackedAgent("agent.qa", () => new Promise<AgentResponse>(() => undefined));
    registry.registerFactory(tracked.factory);
    const runtime = new AgentRuntime({ registry });

    const handle = await runtime.run("agent.qa", { task: "hi" }, { timeoutMs: 20 });
    await assert.rejects(handle.result(), isAgentCategory("timeout"));
    tracked.log.push("settled");
    assert.deepEqual(tracked.counts(), { created: 1, disposed: 1 });
    assert.deepEqual(tracked.log, ["run", "dispose:start", "dispose:end", "settled"]);
    assert.equal(handle.state(), "cancelled");
  });

  it("logs a warning when dispose throws without masking a successful result", async () => {
    const registry = new AgentRegistry();
    const logger = new RecordingLogger();
    const tracked = trackedAgent(
      "agent.qa",
      () => ({ output: "kept", finishReason: "stop" }),
      () => {
        throw new Error("dispose boom");
      },
    );
    registry.registerFactory(tracked.factory);
    const runtime = new AgentRuntime({ registry, logger });

    const handle = await runtime.run("agent.qa", { task: "hi" });
    const response = await handle.result();
    assert.equal(response.output, "kept");
    assert.equal(handle.state(), "succeeded");
    assert.deepEqual(tracked.counts(), { created: 1, disposed: 1 });
    assert.equal(logger.warnings.length, 1);
    const warning = logger.warnings[0];
    assert.ok(warning !== undefined);
    assert.equal(warning.fields?.agentId, "agent.qa");
    assert.equal(warning.fields?.runId, handle.runId);
    assert.match(String(warning.fields?.error ?? ""), /dispose boom/);
  });

  it("logs a warning when dispose throws without masking the original run error", async () => {
    const registry = new AgentRegistry();
    const logger = new RecordingLogger();
    const cause = new Error("run boom");
    const tracked = trackedAgent(
      "agent.qa",
      () => {
        throw cause;
      },
      async () => {
        throw new Error("dispose also boom");
      },
    );
    registry.registerFactory(tracked.factory);
    const runtime = new AgentRuntime({ registry, logger });

    const handle = await runtime.run("agent.qa", { task: "hi" });
    await assert.rejects(handle.result(), (error: unknown) => {
      if (!isAgentCategory("agent-failed")(error)) return false;
      assert.equal((error as AgentError).cause, cause);
      return true;
    });
    assert.deepEqual(tracked.counts(), { created: 1, disposed: 1 });
    assert.equal(logger.warnings.length, 1);
    const warning = logger.warnings[0];
    assert.equal(warning?.fields?.agentId, "agent.qa");
    assert.equal(warning?.fields?.runId, handle.runId);
    assert.match(String(warning?.fields?.error ?? ""), /dispose also boom/);
  });

  it("tolerates adapters without dispose and never disposes provider adapters", async () => {
    const registry = new AgentRegistry();
    registry.registerFactory({
      agentId: "agent.nodispose",
      create(): AgentAdapter {
        return {
          descriptor: agentDescriptor({ id: "agent.nodispose" }),
          run: () => Promise.resolve({ output: "ok", finishReason: "stop" }),
        };
      },
    });
    const runtime = new AgentRuntime({ registry });
    const plain = await runtime.run("agent.nodispose", { task: "hi" });
    assert.equal((await plain.result()).output, "ok");
    assert.equal(plain.state(), "succeeded");

    let providerDisposed = 0;
    let agentDisposed = 0;
    const providerAdapter: ProviderAdapter = {
      descriptor: {
        id: "qa.provider",
        name: "QA Provider",
        version: "1.0.0",
        contractVersion: "1.1.0",
        capabilities: [{ id: "chat.completion", version: "1.0.0" }],
      },
      async invoke(_request: ProviderRequest) {
        return { content: "provider-ok", finishReason: "stop" };
      },
      dispose() {
        providerDisposed += 1;
      },
    };
    const providerRuntime = new ProviderRuntime({
      registry: {
        has: (providerId: string) => providerId === "qa.provider",
        list: () => ["qa.provider"],
        async create() {
          return providerAdapter;
        },
      },
    });
    await providerRuntime.createAdapter("qa.provider");

    let providerFromOptions: unknown;
    let providerFromContext: unknown;
    const agentRegistry = new AgentRegistry();
    agentRegistry.registerFactory({
      agentId: "agent.uses-provider",
      create(): AgentAdapter {
        return {
          descriptor: agentDescriptor({ id: "agent.uses-provider" }),
          async run(_request: AgentRequest, options?: AgentRunOptions): Promise<AgentResponse> {
            providerFromOptions = options?.provider;
            providerFromContext = options?.context?.services?.provider;
            const response = await options?.provider?.invoke({
              model: { providerId: "qa.provider", modelId: "m" },
              messages: [{ role: "user", content: "hi" }],
            });
            return { output: response?.content ?? "missing", finishReason: "stop" };
          },
          dispose() {
            agentDisposed += 1;
          },
        };
      },
    });
    const agentRuntime = new AgentRuntime({ registry: agentRegistry, provider: providerRuntime });
    const handle = await agentRuntime.run("agent.uses-provider", { task: "hi" });
    const response = await handle.result();
    assert.equal(response.output, "provider-ok");
    assert.equal(providerFromOptions, providerRuntime);
    assert.equal(providerFromContext, providerRuntime);
    assert.equal(agentDisposed, 1);
    assert.equal(providerDisposed, 0, "AgentRuntime must never dispose provider adapters");
    assert.equal(providerRuntime.hasAdapter("qa.provider"), true);

    await providerRuntime.disposeAll();
    assert.equal(providerDisposed, 1);
  });
});

describe("Wave 02-C C3 QA: D-B5 metadata propagation", () => {
  async function captureRun(
    task: Parameters<AgentRuntime["run"]>[1],
    options?: Parameters<AgentRuntime["run"]>[2],
  ): Promise<{ request?: AgentRequest; runOptions?: AgentRunOptions }> {
    const registry = new AgentRegistry();
    let seenRequest: AgentRequest | undefined;
    let seenOptions: AgentRunOptions | undefined;
    registry.registerFactory({
      agentId: "agent.capture",
      create(): AgentAdapter {
        return {
          descriptor: agentDescriptor({ id: "agent.capture" }),
          run(request: AgentRequest, adapterOptions?: AgentRunOptions): Promise<AgentResponse> {
            seenRequest = request;
            seenOptions = adapterOptions;
            return Promise.resolve({ output: "ok", finishReason: "stop" });
          },
        };
      },
    });
    const runtime = new AgentRuntime({ registry });
    const handle = await runtime.run("agent.capture", task, options);
    await handle.result();
    return { request: seenRequest, runOptions: seenOptions };
  }

  it("merges task metadata with explicit context metadata (context wins) into context.metadata and mirrors task metadata on request options", async () => {
    const taskMetadata = { trace: "task", keep: "from-task" };
    const { request, runOptions } = await captureRun(
      { task: "hi", metadata: taskMetadata, tools: [{ name: "search", permission: "allow" }] },
      { context: { metadata: { trace: "context", extra: 1 } } },
    );
    assert.deepEqual(runOptions?.context?.metadata, { trace: "context", keep: "from-task", extra: 1 });
    assert.deepEqual(request?.options, {
      tools: [{ name: "search", permission: "allow" }],
      metadata: { trace: "task", keep: "from-task" },
    });
  });

  it("propagates task-only metadata to both context.metadata and request.options.metadata", async () => {
    const { request, runOptions } = await captureRun({ task: "hi", metadata: { trace: "only-task" } });
    assert.deepEqual(runOptions?.context?.metadata, { trace: "only-task" });
    assert.deepEqual(request?.options, { tools: [], metadata: { trace: "only-task" } });
  });

  it("propagates context-only metadata to context.metadata while request.options stays tool-only", async () => {
    const { request, runOptions } = await captureRun(
      { task: "hi" },
      { context: { metadata: { trace: "only-context" } } },
    );
    assert.deepEqual(runOptions?.context?.metadata, { trace: "only-context" });
    assert.deepEqual(request?.options, { tools: [] });
    assert.equal(Object.prototype.hasOwnProperty.call(request?.options ?? {}, "metadata"), false);
  });

  it("keeps context.metadata undefined and request.options unchanged when no metadata is supplied", async () => {
    const { request, runOptions } = await captureRun({ task: "hi" });
    assert.equal(runOptions?.context?.metadata, undefined);
    assert.deepEqual(request?.options, { tools: [] });
  });
});

describe("Wave 02-C C3 QA: D-B6 AgentErrorCategories", () => {
  it("exports the exact unique AgentError category tuple and type", () => {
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
    for (const category of ProviderErrorCategories) {
      if (category === "cancelled" || category === "timeout") continue;
      assert.equal((AgentErrorCategories as readonly string[]).includes(category), false);
    }
    assert.equal(ErrorCodes.AGENT, "NEXUS_AGENT");
    assert.notEqual(ErrorCodes.AGENT, ErrorCodes.PROVIDER);
    assert.notEqual(ErrorCodes.AGENT, ErrorCodes.SESSION);
  });

  it("keeps every AgentError category literal in agent-runtime.ts inside the union", async () => {
    const source = await readFile(join(repoRoot, "packages", "core", "src", "agent-runtime.ts"), "utf8");
    const literals = [...source.matchAll(/category:\s*"([a-z-]+)"/g)].map((match) => match[1] ?? "");
    assert.ok(literals.length >= 5, "expected literal AgentError categories in agent-runtime.ts");
    const allowed = new Set<string>(AgentErrorCategories);
    for (const category of literals) {
      assert.ok(allowed.has(category), "agent-runtime.ts AgentError category " + category + " must be in AgentErrorCategories");
    }
    assert.ok(literals.includes("invalid-transition"));
    assert.ok(literals.includes("agent-failed"));
    assert.ok(literals.includes("tool-denied"));
  });

  it("keeps AgentErrorCategories in errors.ts and the documented categories aligned", async () => {
    const errorsSource = await readFile(join(repoRoot, "packages", "contracts", "src", "errors.ts"), "utf8");
    const declaration = /AgentErrorCategories\s*=\s*\[([\s\S]*?)\]\s*as const/.exec(errorsSource);
    assert.ok(declaration !== null, "errors.ts must declare AgentErrorCategories as a const tuple");
    const literals = [...(declaration[1] ?? "").matchAll(/"([a-z-]+)"/g)].map((match) => match[1] ?? "");
    assert.deepEqual(literals, [...AgentErrorCategories]);

    const contractsDoc = await readFile(join(repoRoot, "docs", "architecture", "contracts.md"), "utf8");
    const agentRow = contractsDoc
      .split(/\r?\n/)
      .find((line) => line.includes("| `AgentError` |"));
    assert.ok(agentRow !== undefined, "contracts.md must document AgentError");
    for (const category of AgentErrorCategories) {
      assert.ok(agentRow.includes(category), "contracts.md AgentError row must document category " + category);
    }
    assert.ok(contractsDoc.includes("AgentErrorCategories"), "contracts.md must mention AgentErrorCategories");
  });

  it("emits every documented category from a real runtime path and nothing outside the union", async () => {
    const seen = new Set<string>();
    const capture = (error: unknown): boolean => {
      assert.ok(error instanceof AgentError, "expected AgentError");
      assert.equal(error.code, ErrorCodes.AGENT);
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
    assert.throws(() => assertToolAllowed({ name: "shell", permission: "deny" }), capture);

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
