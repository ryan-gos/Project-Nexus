import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CONTRACT_VERSION,
  ProviderError,
  type ProviderErrorCategory,
  ProviderEventTypes,
  type DiagnosticEntryInput,
  type DiagnosticRecord,
  type DiagnosticSink,
  type LogFields,
  type Logger,
  type MetricLabels,
  type MetricsRecorder,
  type ModelMetadata,
  type ProviderAdapter,
  type ProviderContext,
  type ProviderDescriptor,
  type ProviderFactory,
  type ProviderHealth,
  type ProviderRequest,
  type ProviderResponse,
  type ProviderStreamEvent,
} from "@nexus/contracts";
import {
  PROVIDER_RUNTIME_MODULE_ID,
  PROVIDER_RUNTIME_SERVICE_KEY,
  NexusKernel,
  ProviderRuntime,
  createProviderRuntimeModule,
  type ProviderRuntimeOptions,
  type ProviderRuntimeRegistry,
} from "@nexus/core";
import { createLogger } from "@nexus/infrastructure";

function silentLogger(): Logger {
  return createLogger({ level: "fatal", sinks: [() => undefined] });
}

interface LogCall {
  level: "info" | "warn";
  message: string;
  fields?: LogFields;
}

class RecordingLogger implements Logger {
  readonly level = "trace" as const;
  readonly calls: LogCall[] = [];

  child(): Logger {
    return this;
  }
  trace() {}
  debug() {}
  info(message: string, fields?: LogFields): void {
    this.calls.push({ level: "info", message, fields });
  }
  warn(message: string, fields?: LogFields): void {
    this.calls.push({ level: "warn", message, fields });
  }
  error() {}
  fatal() {}
}

interface Observation {
  name: string;
  value: number;
  labels?: MetricLabels;
}

class RecordingMetrics implements MetricsRecorder {
  readonly observations: Observation[] = [];
  increment() {}
  gauge() {}
  observe(name: string, value: number, labels?: MetricLabels): void {
    this.observations.push({ name, value, labels });
  }
}

class RecordingDiagnostics implements DiagnosticSink {
  readonly entries: DiagnosticEntryInput[] = [];
  private sequence = 0;
  record(entry: DiagnosticEntryInput): DiagnosticRecord {
    this.sequence += 1;
    this.entries.push(entry);
    return { ...entry, id: "diag-" + String(this.sequence), timestamp: new Date().toISOString() };
  }
}

class FakeRegistry implements ProviderRuntimeRegistry {
  readonly factories = new Map<string, ProviderFactory>();
  readonly createCalls: Array<{ providerId: string; config: Record<string, unknown>; context: ProviderContext }> = [];

  register(factory: ProviderFactory): void {
    this.factories.set(factory.providerId, factory);
  }

  has(providerId: string): boolean {
    return this.factories.has(providerId);
  }

  list(): string[] {
    return [...this.factories.keys()];
  }

  async create(providerId: string, config: Record<string, unknown> = {}): Promise<ProviderAdapter> {
    const factory = this.factories.get(providerId);
    if (factory === undefined) {
      throw new ProviderError('Provider "' + providerId + '" is not registered', {
        details: { category: "invalid-request", providerId },
      });
    }
    const context = {
      providerId,
      logger: silentLogger(),
      config: undefined,
      events: undefined,
    } as unknown as ProviderContext;
    this.createCalls.push({ providerId, config, context });
    return await factory.create(config, context);
  }
}

const chatCapabilities: ProviderDescriptor["capabilities"] = [
  { id: "chat.completion", version: "1.1.0" },
  { id: "streaming", version: "1.0.0" },
];

function descriptor(overrides: Partial<ProviderDescriptor> = {}): ProviderDescriptor {
  return {
    id: "acme",
    name: "Acme",
    version: "1.0.0",
    contractVersion: CONTRACT_VERSION,
    capabilities: chatCapabilities,
    ...overrides,
  };
}

function baseRequest(providerId = "acme", modelId = "chat-large"): ProviderRequest {
  return {
    model: { providerId, modelId },
    messages: [{ role: "user", content: "hello" }],
  };
}

function model(providerId: string, modelId: string, extra: Partial<ModelMetadata> = {}): ModelMetadata {
  return { providerId, modelId, ...extra };
}

function makeRuntime(options: Partial<ProviderRuntimeOptions> = {}): {
  runtime: ProviderRuntime;
  registry: FakeRegistry;
} {
  const registry = options.registry instanceof FakeRegistry ? options.registry : new FakeRegistry();
  const runtime = new ProviderRuntime({ ...options, registry });
  return { runtime, registry };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function isProviderError(category: string): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof ProviderError, "expected ProviderError");
    assert.equal(error.code, "NEXUS_PROVIDER");
    assert.equal(error.details?.category, category);
    return true;
  };
}

describe("ProviderRuntime health checks", () => {
  it("returns undefined for an adapter without healthCheck", async () => {
    const { runtime, registry } = makeRuntime();
    registry.register({ providerId: "plain", create: () => ({ descriptor: descriptor({ id: "plain" }) }) });
    await runtime.createAdapter("plain");
    const result = await runtime.checkHealth("plain");
    assert.equal(result.get("plain"), undefined);
  });

  it("preserves rejected probe cause, sanitizes diagnostics, and rejects malformed timestamps", async () => {
    const diagnostics = new RecordingDiagnostics();
    const { runtime, registry } = makeRuntime({ diagnostics });
    const secret = "UNIQUE_PROVIDER_SECRET_6f14b";
    const cause = new Error("provider failed with " + secret);
    registry.register({ providerId: "broken", create: () => ({ descriptor: descriptor({ id: "broken" }), healthCheck: () => Promise.reject(cause) }) });
    registry.register({ providerId: "malformed", create: () => ({ descriptor: descriptor({ id: "malformed" }), healthCheck: () => ({ status: "healthy", checkedAt: "not-a-date" } as ProviderHealth) }) });
    await runtime.createAdapter("broken");
    await runtime.createAdapter("malformed");
    await assert.rejects(() => runtime.checkHealth("broken"), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.cause, cause);
      assert.equal(error.details?.category, "provider-failed");
      assert.equal(error.details?.method, "healthCheck");
      assert.equal(error.message.includes(secret), false);
      return true;
    });
    assert.equal(diagnostics.entries.length, 1);
    assert.equal(diagnostics.entries[0]?.context?.providerId, "broken");
    assert.equal(diagnostics.entries[0]?.context?.method, "healthCheck");
    assert.equal(JSON.stringify(diagnostics.entries).includes(secret), false);
    await assert.rejects(() => runtime.checkHealth("malformed"), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.method, "healthCheck");
      return true;
    });
  });
  it("waits for an in-flight health probe before disposing its adapter", async () => {
    const { runtime, registry } = makeRuntime();
    const pending = deferred<ProviderHealth>();
    let disposed = false;
    registry.register({ providerId: "acme", create: () => ({ descriptor: descriptor(), healthCheck: () => pending.promise, dispose: () => { disposed = true; } }) });
    await runtime.createAdapter("acme");
    const probing = runtime.checkHealth("acme");
    const disposing = runtime.disposeAdapter("acme");
    await Promise.resolve();
    assert.equal(disposed, false);
    pending.resolve({ status: "healthy", checkedAt: "2027-01-01T00:00:00.000Z" });
    await Promise.all([probing, disposing]);
    assert.equal(disposed, true);
  });
  it("does not probe a later adapter disposed while an earlier batch probe is pending", async () => {
    const { runtime, registry } = makeRuntime();
    const pending = deferred<ProviderHealth>();
    const calls: string[] = [];
    let disposed = false;
    registry.register({ providerId: "a", create: () => ({ descriptor: descriptor({ id: "a" }), healthCheck: () => { calls.push("a"); return pending.promise; } }) });
    registry.register({ providerId: "b", create: () => ({ descriptor: descriptor({ id: "b" }), healthCheck: () => { calls.push("b"); return { status: "healthy", checkedAt: "2027-01-01T00:00:00.000Z" }; }, dispose: () => { disposed = true; } }) });
    await runtime.createAdapter("a");
    await runtime.createAdapter("b");
    const probing = runtime.checkHealth();
    await Promise.resolve();
    assert.deepEqual(calls, ["a"]);
    const disposing = runtime.disposeAdapter("b");
    await disposing;
    assert.equal(disposed, true);
    pending.resolve({ status: "healthy", checkedAt: "2027-01-01T00:00:00.000Z" });
    const result = await probing;
    assert.deepEqual(calls, ["a"]);
    assert.deepEqual([...result.keys()], ["a"]);
    assert.equal(await runtime.disposeAdapter("a"), true);
  });
  it("never probes the previous adapter while replacement disposes it", async () => {
    const { runtime, registry } = makeRuntime();
    const pending = deferred<ProviderHealth>();
    const probeOrder: string[] = [];
    let instance = 0;
    registry.register({
      providerId: "acme",
      create() {
        instance += 1;
        const current = instance;
        return {
          descriptor: descriptor(),
          healthCheck: () => {
            probeOrder.push("probe-" + String(current));
            return current === 1 ? pending.promise : { status: "degraded", checkedAt: "2027-01-01T00:00:00.000Z" };
          },
          dispose() {
            probeOrder.push("dispose-" + String(current));
          },
        };
      },
    });
    const firstAdapter = await runtime.createAdapter("acme");
    const probing = runtime.checkHealth("acme");
    await Promise.resolve();
    const replacing = runtime.createAdapter("acme");
    pending.resolve({ status: "healthy", checkedAt: "2027-01-01T00:00:00.000Z" });
    const result = await probing;
    const replacement = await replacing;
    assert.notEqual(firstAdapter, replacement);
    assert.deepEqual(probeOrder, ["probe-1", "dispose-1"], "old adapter is probed once, then disposed");
    assert.equal(result.get("acme")?.status, "healthy");
    assert.deepEqual([...result.keys()], ["acme"]);
    probeOrder.length = 0;
    await runtime.checkHealth("acme");
    assert.deepEqual(probeOrder, ["probe-2"], "only the replacement adapter is probed after replacement");
    await runtime.disposeAdapter("acme");
  });

  it("rejects healthCheck, refreshModels, invoke and stream on an adapter being disposed by replacement", async () => {
    const { runtime, registry } = makeRuntime();
    const pendingDispose = deferred<void>();
    let disposeEntered = false;
    let providerCalls = 0;
    registry.register({
      providerId: "acme",
      create() {
        return {
          descriptor: descriptor(),
          healthCheck: () => {
            providerCalls += 1;
            return { status: "healthy", checkedAt: "2027-01-01T00:00:00.000Z" };
          },
          async listModels() {
            providerCalls += 1;
            return [model("acme", "chat-large")];
          },
          async invoke(): Promise<ProviderResponse> {
            providerCalls += 1;
            return { content: "ok", finishReason: "stop" };
          },
          async *stream(): AsyncIterable<ProviderStreamEvent> {
            providerCalls += 1;
            yield { type: "done", response: { content: "ok", finishReason: "stop" } };
          },
          async dispose() {
            disposeEntered = true;
            await pendingDispose.promise;
          },
        };
      },
    });
    await runtime.createAdapter("acme");
    await runtime.refreshModels("acme");
    const replacing = runtime.createAdapter("acme");
    while (!disposeEntered) await Promise.resolve();
    for (const [method, run] of [
      ["healthCheck", () => runtime.checkHealth("acme")],
      ["listModels", () => runtime.refreshModels("acme")],
      ["invoke", () => runtime.invoke(baseRequest())],
      ["stream", async () => { for await (const _event of runtime.stream(baseRequest())) void _event; }],
    ] as const) {
      await assert.rejects(
        run,
        (error: unknown) => {
          assert.ok(error instanceof ProviderError);
          assert.equal(error.details?.category, "unavailable");
          assert.equal(error.details?.method, method);
          assert.equal(error.retryable, false);
          return true;
        },
        method + " must be rejected while its adapter is being disposed",
      );
    }
    assert.equal(providerCalls, 1, "no provider call happens after disposal started");
    pendingDispose.resolve();
    const replacement = await replacing;
    assert.ok(replacement);
    const response = await runtime.invoke(baseRequest());
    assert.equal(response.content, "ok");
    const events: ProviderStreamEvent[] = [];
    for await (const event of runtime.stream(baseRequest())) events.push(event);
    assert.equal(events.length, 1);
    await runtime.checkHealth("acme");
    await runtime.disposeAdapter("acme");
  });

  it("forgets an adapter whose replacement dispose failed instead of leaving it dispatchable", async () => {
    const cause = new Error("old adapter cannot release");
    const { runtime, registry } = makeRuntime();
    let instance = 0;
    registry.register({
      providerId: "acme",
      create() {
        instance += 1;
        const current = instance;
        return {
          descriptor: descriptor(),
          async invoke(): Promise<ProviderResponse> {
            return { content: "ok-" + String(current), finishReason: "stop" };
          },
          async listModels() {
            return [model("acme", "chat-large")];
          },
          async dispose() {
            if (current === 1) throw cause;
          },
        };
      },
    });
    await runtime.createAdapter("acme");
    await runtime.refreshModels("acme");
    assert.equal(runtime.listModels("acme").length, 1);
    await assert.rejects(
      () => runtime.createAdapter("acme"),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "provider-failed");
        assert.equal(error.details?.method, "dispose");
        assert.equal(error.cause, cause);
        return true;
      },
    );
    assert.equal(runtime.hasAdapter("acme"), false, "a failed-dispose adapter must not stay dispatchable");
    await assert.rejects(
      () => runtime.invoke(baseRequest()),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "invalid-request");
        return true;
      },
    );
    assert.deepEqual(runtime.listModels("acme"), []);
  });

  it("rejects a targeted unknown adapter with ProviderError", async () => {
    const { runtime } = makeRuntime();
    await assert.rejects(() => runtime.checkHealth("missing"), isProviderError("invalid-request"));
  });
});

describe("ProviderRuntime model catalog", () => {
  it("refreshes, validates, dedupes and caches models from adapter.listModels", async () => {
    let current: unknown[] = [
      model("acme", "chat-small", { displayName: "Small" }),
      model("acme", "chat-large", { displayName: "Large", contextWindow: 128000 }),
      model("acme", "chat-large", { displayName: "Duplicate" }),
      model("other", "chat-large"),
      { providerId: "acme", modelId: "   " },
      42,
      null,
    ];
    const { runtime, registry } = makeRuntime();
    registry.register({
      providerId: "acme",
      create() {
        return {
          descriptor: descriptor(),
          async listModels() {
            return current as unknown as readonly ModelMetadata[];
          },
        };
      },
    });
    await runtime.createAdapter("acme");

    const refreshed = await runtime.refreshModels("acme");
    assert.deepEqual(refreshed, [
      model("acme", "chat-small", { displayName: "Small" }),
      model("acme", "chat-large", { displayName: "Large", contextWindow: 128000 }),
    ]);
    assert.deepEqual(runtime.listModels("acme"), refreshed);
    assert.deepEqual(runtime.modelsForProvider("acme"), refreshed);
    assert.deepEqual(runtime.listModels(), refreshed);
    assert.deepEqual(runtime.listModels("unknown"), []);

    // Returned entries are copies: mutating them must not alter the cache.
    const listed = runtime.listModels("acme");
    listed[0] = model("acme", "tampered");
    (listed as ModelMetadata[])[1] = model("acme", "tampered");
    assert.equal(runtime.listModels("acme")[0]?.modelId, "chat-small");
    assert.equal(runtime.listModels("acme")[1]?.modelId, "chat-large");

    // A second refresh replaces the cache with the new adapter listing.
    current = [model("acme", "chat-mini")];
    assert.deepEqual(await runtime.refreshModels(), [model("acme", "chat-mini")]);
    assert.deepEqual(runtime.listModels("acme"), [model("acme", "chat-mini")]);
  });

  it("requires a created adapter for a targeted refresh and handles adapters without listModels", async () => {
    const { runtime, registry } = makeRuntime();
    registry.register({
      providerId: "acme",
      create() {
        return { descriptor: descriptor() };
      },
    });

    await assert.rejects(
      () => runtime.refreshModels("acme"),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "invalid-request");
        assert.match(error.message, /createAdapter\("acme"\)/);
        return true;
      },
    );

    await runtime.createAdapter("acme");
    assert.deepEqual(await runtime.refreshModels("acme"), []);
    assert.deepEqual(runtime.listModels("acme"), []);
    assert.deepEqual(runtime.listModels(), []);
  });

  it("maps listModels failures to ProviderError and captures diagnostics", async () => {
    const cause = new Error("catalog endpoint down");
    const diagnostics = new RecordingDiagnostics();
    const { runtime, registry } = makeRuntime({ diagnostics });
    registry.register({
      providerId: "acme",
      create() {
        return {
          descriptor: descriptor(),
          async listModels() {
            throw cause;
          },
        };
      },
    });
    await runtime.createAdapter("acme");

    await assert.rejects(
      () => runtime.refreshModels("acme"),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "provider-failed");
        assert.equal(error.cause, cause);
        assert.match(error.message, /catalog endpoint down/);
        return true;
      },
    );
    assert.equal(diagnostics.entries.length, 1);
    assert.equal(diagnostics.entries[0]?.code, "NEXUS_PROVIDER");
    assert.equal((diagnostics.entries[0]?.context as { method?: string }).method, "listModels");
  });

  it("resolves and requires cached models with a clear invalid-request error", async () => {
    const { runtime, registry } = makeRuntime();
    registry.register({
      providerId: "acme",
      create() {
        return {
          descriptor: descriptor(),
          async listModels() {
            return [model("acme", "chat-large", { contextWindow: 128000 })];
          },
        };
      },
    });
    await runtime.createAdapter("acme");
    await runtime.refreshModels("acme");

    const resolved = runtime.resolveModel({ providerId: "acme", modelId: "chat-large", variant: "fast" });
    assert.equal(resolved?.contextWindow, 128000);
    assert.equal(runtime.resolveModel({ providerId: "acme", modelId: "missing" }), undefined);
    assert.equal(runtime.resolveModel({ providerId: "nope", modelId: "chat-large" }), undefined);

    assert.equal(runtime.requireModel({ providerId: "acme", modelId: "chat-large" }).modelId, "chat-large");
    assert.throws(
      () => runtime.requireModel({ providerId: "acme", modelId: "missing" }),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "invalid-request");
        assert.equal(error.details?.providerId, "acme");
        assert.equal(error.details?.modelId, "missing");
        assert.match(error.message, /acme\/missing/);
        return true;
      },
    );
  });
});

describe("ProviderRuntime adapter lifecycle", () => {
  it("disposes an adapter created after disposeAll starts and does not track it", async () => {
    const { runtime, registry } = makeRuntime();
    const pendingAdapter = deferred<ProviderAdapter>();
    let disposed = 0;
    registry.register({
      providerId: "acme",
      create() {
        return pendingAdapter.promise;
      },
    });

    const creating = runtime.createAdapter("acme");
    const createFailure = assert.rejects(creating, isProviderError("invalid-request"));
    const disposing = runtime.disposeAll();
    await assert.rejects(() => runtime.createAdapter("acme"), isProviderError("invalid-request"));

    pendingAdapter.resolve({
      descriptor: descriptor(),
      dispose() {
        disposed += 1;
      },
    });
    await Promise.all([createFailure, disposing]);
    assert.equal(disposed, 1);
    assert.equal(runtime.hasAdapter("acme"), false);
  });

  it("waits for and ignores a factory failure while disposing", async () => {
    const { runtime, registry } = makeRuntime();
    const pendingAdapter = deferred<ProviderAdapter>();
    const cause = new Error("factory failed");
    registry.register({
      providerId: "acme",
      create() {
        return pendingAdapter.promise;
      },
    });

    const creating = runtime.createAdapter("acme");
    const createFailure = assert.rejects(creating, (error: unknown) => error === cause);
    const disposing = runtime.disposeAll();
    pendingAdapter.reject(cause);

    await Promise.all([createFailure, disposing]);
    assert.equal(runtime.hasAdapter("acme"), false);
  });

  it("waits for an in-flight disposeAdapter and aggregates its failure", async () => {
    const { runtime, registry } = makeRuntime();
    const pendingDispose = deferred<void>();
    const cause = new Error("adapter close failed");
    registry.register({
      providerId: "acme",
      create() {
        return {
          descriptor: descriptor(),
          async dispose() {
            await pendingDispose.promise;
            throw cause;
          },
        };
      },
    });
    await runtime.createAdapter("acme");

    const disposingAdapter = runtime.disposeAdapter("acme");
    const adapterFailure = assert.rejects(disposingAdapter, (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.cause, cause);
      return true;
    });
    let disposeAllSettled = false;
    const disposingAll = runtime.disposeAll().then(
      () => {
        disposeAllSettled = true;
      },
      (error: unknown) => {
        disposeAllSettled = true;
        throw error;
      },
    );
    await Promise.resolve();
    assert.equal(disposeAllSettled, false);

    pendingDispose.resolve();
    await adapterFailure;
    await assert.rejects(disposingAll, (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.method, "disposeAll");
      const failures = error.details?.failures as Array<{ providerId: string; message: string }>;
      assert.equal(failures.length, 1);
      assert.equal(failures[0]?.providerId, "acme");
      assert.match(failures[0]?.message ?? "", /adapter close failed/);
      return true;
    });
  });

  it("tracks concurrent adapter disposals and reports every failure at shutdown", async () => {
    const { runtime, registry } = makeRuntime();
    const pendingDisposals = [deferred<void>(), deferred<void>()];
    for (const [index, providerId] of ["acme", "beta"].entries()) {
      registry.register({
        providerId,
        create() {
          return {
            descriptor: descriptor({ id: providerId }),
            async dispose() {
              await pendingDisposals[index]?.promise;
              throw new Error(providerId + " close failed");
            },
          };
        },
      });
      await runtime.createAdapter(providerId);
    }

    const firstDisposal = runtime.disposeAdapter("acme");
    const secondDisposal = runtime.disposeAdapter("beta");
    const firstFailure = assert.rejects(firstDisposal, isProviderError("provider-failed"));
    const secondFailure = assert.rejects(secondDisposal, isProviderError("provider-failed"));
    const shutdown = runtime.disposeAll();
    pendingDisposals[0]?.resolve();
    pendingDisposals[1]?.resolve();

    await Promise.all([firstFailure, secondFailure]);
    await assert.rejects(shutdown, (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.method, "disposeAll");
      const failures = error.details?.failures as Array<{ providerId: string; message: string }>;
      assert.deepEqual(
        failures.map(({ providerId }) => providerId).sort(),
        ["acme", "beta"],
      );
      assert.ok(failures.every(({ message }) => message.includes("close failed")));
      return true;
    });
  });

  it("waits for refreshModels before disposing its adapter at shutdown", async () => {
    const { runtime, registry } = makeRuntime();
    const pendingModels = deferred<readonly ModelMetadata[]>();
    let disposeCalls = 0;
    registry.register({
      providerId: "acme",
      create() {
        return {
          descriptor: descriptor(),
          listModels() {
            return pendingModels.promise;
          },
          dispose() {
            disposeCalls += 1;
          },
        };
      },
    });
    await runtime.createAdapter("acme");

    const refreshing = runtime.refreshModels("acme");
    const disposingAdapter = runtime.disposeAdapter("acme");
    const duplicateDisposal = await runtime.disposeAdapter("acme");
    assert.equal(duplicateDisposal, false);
    const adapterDisposed = assert.doesNotReject(disposingAdapter);
    let shutdownSettled = false;
    const disposingAll = runtime.disposeAll().then(
      () => {
        shutdownSettled = true;
      },
      (error: unknown) => {
        shutdownSettled = true;
        throw error;
      },
    );

    await Promise.resolve();
    assert.equal(disposeCalls, 0);
    assert.equal(shutdownSettled, false);
    pendingModels.resolve([model("acme", "chat-mini")]);

    await Promise.all([refreshing, adapterDisposed, disposingAll]);
    assert.equal(disposeCalls, 1);
    assert.equal(runtime.hasAdapter("acme"), false);
  });

  it("aggregates cleanup failures from factories that finish after disposal begins", async () => {
    const { runtime, registry } = makeRuntime();
    const pendingAdapter = deferred<ProviderAdapter>();
    const cause = new Error("late adapter cleanup failed");
    registry.register({
      providerId: "acme",
      create() {
        return pendingAdapter.promise;
      },
    });

    const creating = runtime.createAdapter("acme");
    const createFailure = assert.rejects(creating, (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.cause, cause);
      return true;
    });
    const disposing = runtime.disposeAll();
    pendingAdapter.resolve({
      descriptor: descriptor(),
      async dispose() {
        throw cause;
      },
    });

    await createFailure;
    await assert.rejects(disposing, (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.method, "disposeAll");
      const failures = error.details?.failures as Array<{ providerId: string; message: string }>;
      assert.equal(failures.length, 1);
      assert.equal(failures[0]?.providerId, "acme");
      assert.match(failures[0]?.message ?? "", /late adapter cleanup failed/);
      return true;
    });
    assert.equal(runtime.hasAdapter("acme"), false);
  });

  it("shares concurrent disposeAll work and treats later calls as idempotent", async () => {
    const { runtime, registry } = makeRuntime();
    const pendingDispose = deferred<void>();
    let disposeCalls = 0;
    registry.register({
      providerId: "acme",
      create() {
        return {
          descriptor: descriptor(),
          dispose() {
            disposeCalls += 1;
            return pendingDispose.promise;
          },
        };
      },
    });
    await runtime.createAdapter("acme");

    const firstDispose = runtime.disposeAll();
    const concurrentDispose = runtime.disposeAll();
    assert.strictEqual(concurrentDispose, firstDispose);
    pendingDispose.resolve();
    await Promise.all([firstDispose, concurrentDispose]);
    await runtime.disposeAll();

    assert.equal(disposeCalls, 1);
    assert.equal(runtime.hasAdapter("acme"), false);
  });

  it("rejects adapter creation after the runtime is disposed", async () => {
    const { runtime, registry } = makeRuntime();
    registry.register({
      providerId: "acme",
      create() {
        return { descriptor: descriptor() };
      },
    });
    await runtime.disposeAll();

    await assert.rejects(() => runtime.createAdapter("acme"), isProviderError("invalid-request"));
    assert.equal(registry.createCalls.length, 0);
    assert.equal(runtime.hasAdapter("acme"), false);
  });

  it("creates adapters with config and context, replaces and disposes old adapters", async () => {
    const { runtime, registry } = makeRuntime();
    let created = 0;
    let disposed = 0;
    registry.register({
      providerId: "acme",
      create(_config, context) {
        created += 1;
        assert.equal(context.providerId, "acme");
        return {
          descriptor: descriptor(),
          dispose() {
            disposed += 1;
          },
        };
      },
    });

    const first = await runtime.createAdapter("acme", { apiKey: "secret" });
    assert.equal(runtime.hasAdapter("acme"), true);
    assert.deepEqual(registry.createCalls[0]?.config, { apiKey: "secret" });
    assert.equal(registry.createCalls[0]?.context.providerId, "acme");

    const second = await runtime.createAdapter("acme");
    assert.notEqual(first, second);
    assert.equal(created, 2);
    assert.equal(disposed, 1, "re-creation disposes the previous adapter");

    assert.equal(await runtime.disposeAdapter("acme"), true);
    assert.equal(disposed, 2);
    assert.equal(runtime.hasAdapter("acme"), false);
    assert.equal(await runtime.disposeAdapter("acme"), false);
    assert.equal(await runtime.disposeAdapter("never"), false);
  });

  it("disposes all adapters and aggregates dispose failures", async () => {
    const { runtime, registry } = makeRuntime();
    let healthyDisposed = 0;
    const cause = new Error("close failed");
    registry.register({
      providerId: "acme",
      create() {
        return {
          descriptor: descriptor({ id: "acme" }),
          dispose() {
            healthyDisposed += 1;
          },
        };
      },
    });
    registry.register({
      providerId: "broken",
      create() {
        return {
          descriptor: descriptor({ id: "broken", name: "Broken" }),
          async dispose() {
            throw cause;
          },
        };
      },
    });
    await runtime.createAdapter("acme");
    await runtime.createAdapter("broken");

    await assert.rejects(
      () => runtime.disposeAll(),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "provider-failed");
        const failures = error.details?.failures as Array<{ providerId: string; message: string }>;
        assert.equal(failures.length, 1);
        assert.equal(failures[0]?.providerId, "broken");
        assert.match(failures[0]?.message ?? "", /close failed/);
        return true;
      },
    );
    assert.equal(healthyDisposed, 1, "all adapters are attempted");
    assert.equal(runtime.hasAdapter("acme"), false);
    assert.equal(runtime.hasAdapter("broken"), false);
    assert.deepEqual(await runtime.disposeAll(), undefined);
  });

  it("surfaces a dispose error as ProviderError and forgets the adapter and its catalog", async () => {
    const cause = new Error("cannot release");
    const { runtime, registry } = makeRuntime();
    registry.register({
      providerId: "acme",
      create() {
        return {
          descriptor: descriptor(),
          async listModels() {
            return [model("acme", "chat-large")];
          },
          async dispose() {
            throw cause;
          },
        };
      },
    });
    await runtime.createAdapter("acme");
    await runtime.refreshModels("acme");
    assert.equal(runtime.listModels("acme").length, 1);

    await assert.rejects(
      () => runtime.disposeAdapter("acme"),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "provider-failed");
        assert.equal(error.details?.method, "dispose");
        assert.equal(error.cause, cause);
        assert.match(error.message, /cannot release/);
        return true;
      },
    );
    assert.equal(runtime.hasAdapter("acme"), false);
    assert.deepEqual(runtime.listModels("acme"), []);
  });

  it("requires a registry in the constructor", () => {
    assert.throws(
      () => new ProviderRuntime({} as unknown as ProviderRuntimeOptions),
      (error: unknown) => error instanceof ProviderError && error.details?.category === "invalid-request",
    );
  });
});

describe("ProviderRuntime invocation", () => {
  it("dispatches invoke and records metrics and logs", async () => {
    const logger = new RecordingLogger();
    const metrics = new RecordingMetrics();
    const diagnostics = new RecordingDiagnostics();
    const { runtime, registry } = makeRuntime({ logger, metrics, diagnostics });
    const seen: ProviderRequest[] = [];
    registry.register({
      providerId: "acme",
      create() {
        return {
          descriptor: descriptor(),
          async invoke(request: ProviderRequest): Promise<ProviderResponse> {
            seen.push(request);
            return { content: "hi there", finishReason: "stop" };
          },
        };
      },
    });
    await runtime.createAdapter("acme");

    const response = await runtime.invoke(baseRequest());
    assert.equal(response.content, "hi there");
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.model.modelId, "chat-large");

    assert.equal(metrics.observations.length, 1);
    assert.equal(metrics.observations[0]?.name, "nexus.provider.invoke.duration");
    assert.ok((metrics.observations[0]?.value ?? -1) >= 0);
    assert.deepEqual(metrics.observations[0]?.labels, {
      providerId: "acme",
      modelId: "chat-large",
      outcome: "success",
    });
    assert.equal(diagnostics.entries.length, 0);
    assert.ok(logger.calls.some((call) => call.level === "info" && call.message === "provider invoke completed"));
  });

  it("rejects missing adapters, missing chat.completion capability and unlisted models", async () => {
    let invoked = 0;
    const { runtime, registry } = makeRuntime();
    registry.register({
      providerId: "acme",
      create() {
        return {
          descriptor: descriptor(),
          async invoke() {
            invoked += 1;
            return { content: "ok", finishReason: "stop" };
          },
        };
      },
    });

    // Missing adapter: must be created first.
    await assert.rejects(
      () => runtime.invoke(baseRequest()),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "invalid-request");
        assert.equal(error.details?.method, "invoke");
        assert.match(error.message, /createAdapter\("acme"\)/);
        return true;
      },
    );

    // Declared capabilities without chat.completion are rejected before dispatch.
    registry.register({
      providerId: "tools-only",
      create() {
        return {
          descriptor: descriptor({
            id: "tools-only",
            name: "Tools Only",
            capabilities: [{ id: "tools", version: "1.0.0" }],
          }),
          async invoke() {
            invoked += 1;
            return { content: "never", finishReason: "stop" };
          },
        };
      },
    });
    await runtime.createAdapter("tools-only");
    await assert.rejects(
      () => runtime.invoke(baseRequest("tools-only")),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "invalid-request");
        assert.equal(error.details?.capability, "chat.completion");
        assert.match(error.message, /Missing capability "chat.completion"/);
        return true;
      },
    );
    assert.equal(invoked, 0);

    // Adapters that declare no capabilities stay unconstrained.
    registry.register({
      providerId: "plain",
      create() {
        return {
          descriptor: descriptor({ id: "plain", name: "Plain", capabilities: [] }),
          async invoke() {
            return { content: "plain ok", finishReason: "stop" };
          },
        };
      },
    });
    await runtime.createAdapter("plain");
    assert.equal((await runtime.invoke(baseRequest("plain", "any-model"))).content, "plain ok");

    // Before a catalog exists any model is allowed; once refreshed, unlisted models are rejected.
    await runtime.createAdapter("acme");
    assert.equal((await runtime.invoke(baseRequest("acme", "anything"))).content, "ok");
    registry.factories.set("acme", {
      providerId: "acme",
      create() {
        return {
          descriptor: descriptor(),
          async listModels() {
            return [model("acme", "chat-small")];
          },
          async invoke() {
            return { content: "small ok", finishReason: "stop" };
          },
        };
      },
    });
    await runtime.createAdapter("acme");
    await runtime.refreshModels("acme");
    await assert.rejects(
      () => runtime.invoke(baseRequest("acme", "chat-large")),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "invalid-request");
        assert.equal(error.details?.modelId, "chat-large");
        assert.match(error.message, /not listed by provider "acme"/);
        return true;
      },
    );
    assert.equal((await runtime.invoke(baseRequest("acme", "chat-small"))).content, "small ok");
  });

  it("redacts provider exception text and causes from logs, diagnostics and failure events", async () => {
    const secret = "UNIQUE_PROVIDER_FAILURE_SECRET_92c71";
    const logger = new RecordingLogger();
    const diagnostics = new RecordingDiagnostics();
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const events = {
      async emit<T>(type: string, payload: T) {
        emitted.push({ type, payload });
        return {} as never;
      },
    };
    const { runtime, registry } = makeRuntime({ logger, diagnostics, events });
    registry.register({
      providerId: "acme",
      create() {
        return {
          descriptor: descriptor(),
          async invoke(): Promise<ProviderResponse> {
            throw new ProviderError("upstream response included " + secret, {
              cause: new Error(secret),
              details: { category: "provider-failed", token: secret },
            });
          },
        };
      },
    });
    await runtime.createAdapter("acme");

    await assert.rejects(
      () => runtime.invoke(baseRequest()),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.match(error.message, new RegExp(secret));
        assert.ok(error.cause instanceof Error);
        return true;
      },
    );

    const failed = emitted.find((event) => event.type === ProviderEventTypes.RequestFailed);
    assert.ok(failed, "request.failed event must be emitted");
    const telemetry = JSON.stringify({ emitted, diagnostics: diagnostics.entries, logs: logger.calls });
    assert.equal(telemetry.includes(secret), false, "provider exception data must not enter telemetry");
    const payload = failed.payload as { error?: { message?: string; cause?: unknown; details?: unknown } };
    assert.equal(payload.error?.message, "Provider invoke failed");
    assert.equal(payload.error?.cause, undefined);
    assert.deepEqual(payload.error?.details, { category: "provider-failed" });
  });

  it("maps adapter failures, timeout and cancellation and captures diagnostics", async () => {
    const cause = new Error("socket closed");
    const diagnostics = new RecordingDiagnostics();
    const metrics = new RecordingMetrics();
    const { runtime, registry } = makeRuntime({ diagnostics, metrics });
    let mode: "fail" | "hang" | "abortable" = "fail";
    registry.register({
      providerId: "acme",
      create() {
        return {
          descriptor: descriptor(),
          invoke(_request, options) {
            if (mode === "fail") return Promise.reject(cause);
            if (mode === "hang") return new Promise<ProviderResponse>(() => undefined);
            return new Promise<ProviderResponse>((_resolve, reject) => {
              options?.signal?.addEventListener(
                "abort",
                () => {
                  reject(new Error("aborted"));
                },
                { once: true },
              );
            });
          },
        };
      },
    });
    await runtime.createAdapter("acme");

    await assert.rejects(
      () => runtime.invoke(baseRequest()),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "provider-failed");
        assert.equal(error.cause, cause);
        assert.match(error.message, /socket closed/);
        return true;
      },
    );
    assert.equal(diagnostics.entries.length, 1);
    assert.equal(diagnostics.entries[0]?.code, "NEXUS_PROVIDER");
    assert.equal((diagnostics.entries[0]?.context as { method?: string }).method, "invoke");
    assert.equal(metrics.observations[0]?.labels?.outcome, "error");

    mode = "hang";
    await assert.rejects(
      () => runtime.invoke(baseRequest(), { timeoutMs: 15 }),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "timeout");
        assert.equal(error.retryable, true);
        return true;
      },
    );

    mode = "abortable";
    const controller = new AbortController();
    const pending = runtime.invoke(baseRequest(), { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, isProviderError("cancelled"));

    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () => runtime.invoke(baseRequest(), { signal: preAborted.signal }),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "cancelled");
        assert.equal(error.retryable, false);
        return true;
      },
    );
    assert.equal(diagnostics.entries.length, 4, "every dispatch failure is captured");
  });
});

describe("ProviderRuntime streaming", () => {
  function streamingAdapter(events: readonly ProviderStreamEvent[]): ProviderAdapter {
    return {
      descriptor: descriptor(),
      async *stream() {
        for (const event of events) yield event;
      },
    };
  }

  it("streams events in order and records stream metrics", async () => {
    const logger = new RecordingLogger();
    const metrics = new RecordingMetrics();
    const { runtime, registry } = makeRuntime({ logger, metrics });
    const done: ProviderResponse = { content: "Hello", finishReason: "stop" };
    registry.register({
      providerId: "acme",
      create() {
        return streamingAdapter([
          { type: "start" },
          { type: "delta", text: "Hel" },
          { type: "delta", text: "lo" },
          { type: "done", response: done },
        ]);
      },
    });
    await runtime.createAdapter("acme");

    const types: string[] = [];
    const events: ProviderStreamEvent[] = [];
    for await (const event of runtime.stream(baseRequest())) {
      types.push(event.type);
      events.push(event);
    }
    assert.deepEqual(types, ["start", "delta", "delta", "done"]);
    assert.deepEqual(events[3], { type: "done", response: done });
    assert.equal(metrics.observations.length, 1);
    assert.equal(metrics.observations[0]?.name, "nexus.provider.stream.duration");
    assert.deepEqual(metrics.observations[0]?.labels, {
      providerId: "acme",
      modelId: "chat-large",
      outcome: "success",
    });
    assert.ok(logger.calls.some((call) => call.level === "info" && call.message === "provider stream completed"));
  });

  it("maps terminal stream errors and dispatches stream preconditions", async () => {
    const diagnostics = new RecordingDiagnostics();
    const { runtime, registry } = makeRuntime({ diagnostics });
    let mode: "error" | "timeout" = "error";
    registry.register({
      providerId: "acme",
      create() {
        return {
          descriptor: descriptor(),
          async *stream(): AsyncIterable<ProviderStreamEvent> {
            yield { type: "start" };
            if (mode === "error") {
              yield { type: "error", error: { message: "slow down", category: "rate-limit", retryable: true } };
              return;
            }
            await new Promise<void>(() => undefined);
          },
        };
      },
    });

    // Missing adapter.
    await assert.rejects(
      async () => {
        for await (const _event of runtime.stream(baseRequest())) {
          // unreachable
        }
      },
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "invalid-request");
        assert.match(error.message, /createAdapter\("acme"\)/);
        return true;
      },
    );

    await runtime.createAdapter("acme");

    await assert.rejects(
      async () => {
        for await (const _event of runtime.stream(baseRequest())) {
          // unreachable after the terminal error event
        }
      },
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "rate-limit");
        assert.equal(error.retryable, true);
        assert.equal(error.message, "slow down");
        return true;
      },
    );
    assert.equal(diagnostics.entries.length, 1);
    assert.equal((diagnostics.entries[0]?.context as { method?: string }).method, "stream");

    mode = "timeout";
    await assert.rejects(
      async () => {
        for await (const _event of runtime.stream(baseRequest(), { timeoutMs: 15 })) {
          // unreachable: the stream hangs after start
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
});

describe("ProviderRuntime module wrapper", () => {
  it("registers the runtime as a kernel service and disposes adapters on kernel stop", async () => {
    const kernel = new NexusKernel({ logger: createLogger({ level: "fatal", sinks: [() => undefined] }), configOptions: { env: {} } });
    let disposed = 0;
    kernel.providers.register({
      providerId: "acme",
      create() {
        return {
          descriptor: descriptor(),
          dispose() {
            disposed += 1;
          },
        };
      },
    });
    const runtime = new ProviderRuntime({ registry: kernel.providers });
    const module = createProviderRuntimeModule(runtime);
    assert.equal(module.descriptor.id, PROVIDER_RUNTIME_MODULE_ID);
    assert.deepEqual(module.descriptor.provides, [PROVIDER_RUNTIME_SERVICE_KEY]);

    kernel.register(module);
    await kernel.initialize();
    await kernel.start();
    assert.equal(kernel.services.get<ProviderRuntime>(PROVIDER_RUNTIME_SERVICE_KEY), runtime);

    await runtime.createAdapter("acme");
    assert.equal(runtime.hasAdapter("acme"), true);

    await kernel.stop();
    assert.equal(disposed, 1);
    assert.equal(runtime.hasAdapter("acme"), false);
  });
});

describe("P01-2 routing governance", () => {
  function provider(models: Array<ModelMetadata>) {
    return {
      descriptor: descriptor({ id: models[0]?.providerId ?? "unknown" }),
      async listModels() { return models; },
      async dispose() {},
    };
  }

  function eligible(providerId: string, modelId: string, extra: Partial<ModelMetadata> = {}): ModelMetadata {
    return model(providerId, modelId, { toolCalling: true, streaming: true, inputModalities: ["text"], outputModalities: ["text"], contextWindow: 1000, maxOutputTokens: 100, ...extra });
  }

  it("selects the first eligible provider when all hard requirements are satisfied", async () => {
    const { runtime, registry } = makeRuntime();
    registry.register({ providerId: "alpha", create: () => provider([eligible("alpha", "alpha-large")]) as unknown as ProviderAdapter });
    registry.register({ providerId: "beta", create: () => provider([eligible("beta", "beta-large")]) as unknown as ProviderAdapter });
    await runtime.createAdapter("alpha");
    await runtime.createAdapter("beta");
    await runtime.refreshModels("alpha");
    await runtime.refreshModels("beta");
    const decision = runtime.resolveRoutingDecision({
      requirements: { toolCalling: true, streaming: true, inputModalities: ["text"], outputModalities: ["text"], minContextWindow: 500, minMaxOutputTokens: 50 },
    });
    assert.equal(decision.decisionSource, "automatic");
    assert.equal(decision.selected?.providerId, "alpha");
    assert.equal(decision.selected?.modelId, "alpha-large");
    assert.equal(decision.reason, "first eligible provider in discovery order");
  });

  it("excludes models that miss a hard requirement and reports the reason", async () => {
    const { runtime, registry } = makeRuntime();
    registry.register({ providerId: "acme", create: () => provider([eligible("acme", "chat-large", { toolCalling: false })]) as unknown as ProviderAdapter });
    await runtime.createAdapter("acme");
    await runtime.refreshModels("acme");
    assert.throws(() => runtime.resolveRoutingDecision({ requirements: { toolCalling: true } }), /No provider satisfies routing requirements/);
    const decision = runtime.resolveRoutingDecision({ requirements: {} });
    assert.equal(decision.excluded.length, 0);
    assert.equal(decision.selected?.modelId, "chat-large");
  });

  it("treats unknown capability as not satisfying a hard requirement", async () => {
    const { runtime, registry } = makeRuntime();
    registry.register({ providerId: "acme", create: () => provider([eligible("acme", "chat-large", { streaming: undefined })]) as unknown as ProviderAdapter });
    await runtime.createAdapter("acme");
    await runtime.refreshModels("acme");
    assert.throws(() => runtime.resolveRoutingDecision({ requirements: { streaming: true } }), /No provider satisfies routing requirements/);
  });

  it("skips disabled providers and selects the remaining first eligible provider", async () => {
    const { runtime, registry } = makeRuntime();
    registry.register({ providerId: "alpha", create: () => provider([eligible("alpha", "alpha-large")]) as unknown as ProviderAdapter });
    registry.register({ providerId: "beta", create: () => provider([eligible("beta", "beta-large")]) as unknown as ProviderAdapter });
    await runtime.createAdapter("alpha");
    await runtime.createAdapter("beta");
    await runtime.refreshModels("alpha");
    await runtime.refreshModels("beta");
    runtime.disableProvider("alpha");
    const decision = runtime.resolveRoutingDecision({ requirements: { toolCalling: true } });
    assert.equal(decision.selected?.providerId, "beta");
    assert.ok(decision.excluded.some((entry) => entry.providerId === "alpha" && entry.reason === "provider disabled"));
    assert.equal(runtime.isProviderDisabled("alpha"), true);
  });

  it("preserves explicit provider selection and fails loudly when requirements are unmet", async () => {
    const { runtime, registry } = makeRuntime();
    registry.register({ providerId: "acme", create: () => provider([eligible("acme", "chat-large", { toolCalling: false })]) as unknown as ProviderAdapter });
    await runtime.createAdapter("acme");
    await runtime.refreshModels("acme");
    const decision = runtime.resolveRoutingDecision({ model: { providerId: "acme", modelId: "chat-large" }, requirements: {} });
    assert.equal(decision.decisionSource, "explicit");
    assert.equal(decision.selected?.providerId, "acme");
    assert.throws(() => runtime.resolveRoutingDecision({ model: { providerId: "acme", modelId: "chat-large" }, requirements: { toolCalling: true } }), /Explicit provider does not satisfy routing requirements/);
  });

  it("records the decision without secrets", async () => {
    const { runtime, registry } = makeRuntime();
    registry.register({ providerId: "acme", create: () => provider([eligible("acme", "chat-large")]) as unknown as ProviderAdapter });
    await runtime.createAdapter("acme");
    await runtime.refreshModels("acme");
    const decision = runtime.resolveRoutingDecision({ requirements: { toolCalling: true, streaming: true } });
    const serialized = JSON.stringify(decision);
    assert.ok(!serialized.includes("API_KEY"));
    assert.ok(!serialized.includes("sk-live-secret"));
    assert.ok(decision.timestamp > 0);
    assert.equal(decision.selected?.providerId, "acme");
  });
});

interface ReliabilityPlanStep {
  invoke?: () => Promise<ProviderResponse>;
  stream?: () => AsyncIterable<ProviderStreamEvent>;
}

function reliabilityError(category: ProviderErrorCategory, retryable: boolean, message = "reliability failure"): ProviderError {
  return new ProviderError(message, { retryable, details: { category } });
}

function scriptedReliabilityProvider(
  providerId: string,
  plan: readonly ReliabilityPlanStep[],
): { adapter: ProviderAdapter; counters: { invoke: number; stream: number } } {
  let index = 0;
  const counters = { invoke: 0, stream: 0 };
  const adapter: ProviderAdapter = {
    descriptor: descriptor({ id: providerId }),
    async listModels() {
      return [
        model(providerId, "chat-large", {
          toolCalling: true,
          streaming: true,
          inputModalities: ["text"],
          outputModalities: ["text"],
          contextWindow: 1000,
          maxOutputTokens: 100,
        }),
      ];
    },
    async invoke() {
      counters.invoke += 1;
      const step = plan[Math.min(index, plan.length - 1)];
      index += 1;
      if (step?.invoke === undefined) throw new Error("missing invoke plan step");
      return step.invoke();
    },
    async *stream() {
      counters.stream += 1;
      const step = plan[Math.min(index, plan.length - 1)];
      index += 1;
      if (step?.stream === undefined) throw new Error("missing stream plan step");
      yield* step.stream();
    },
    async dispose() {},
  };
  return { adapter, counters };
}

function registerReliabilityProvider(
  registry: FakeRegistry,
  providerId: string,
  plan: readonly ReliabilityPlanStep[],
): { counters: { invoke: number; stream: number } } {
  const { adapter, counters } = scriptedReliabilityProvider(providerId, plan);
  registry.register({ providerId, create: () => adapter as unknown as ProviderAdapter });
  return { counters };
}

describe("P01-3 reliability", () => {
  it("keeps single-attempt behavior when the policy is disabled", async () => {
    const { runtime, registry } = makeRuntime();
    const { counters } = registerReliabilityProvider(registry, "a", [
      { invoke: async () => { throw reliabilityError("rate-limit", true); } },
      { invoke: async () => ({ content: "ok", finishReason: "stop" }) },
    ]);
    await runtime.createAdapter("a");
    await runtime.refreshModels("a");
    await assert.rejects(() => runtime.invoke(baseRequest("a", "chat-large")), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "rate-limit");
      return true;
    });
    assert.equal(counters.invoke, 1);
  });

  it("retries retryable failures with jitter before succeeding", async () => {
    const { runtime, registry } = makeRuntime({
      reliability: { enabled: true, maxRetries: 2, backoffBaseMs: 1, backoffCapMs: 5 },
    });
    const { counters } = registerReliabilityProvider(registry, "a", [
      { invoke: async () => { throw reliabilityError("rate-limit", true); } },
      { invoke: async () => { throw reliabilityError("timeout", true); } },
      { invoke: async () => ({ content: "ok", finishReason: "stop" }) },
    ]);
    await runtime.createAdapter("a");
    await runtime.refreshModels("a");
    const response = await runtime.invoke(baseRequest("a", "chat-large"));
    assert.equal(response.content, "ok");
    assert.equal(counters.invoke, 3);
  });

  it("does not retry non-retryable failures", async () => {
    const { runtime, registry } = makeRuntime({
      reliability: { enabled: true, maxRetries: 2, backoffBaseMs: 1, backoffCapMs: 5 },
    });
    const { counters } = registerReliabilityProvider(registry, "a", [
      { invoke: async () => { throw reliabilityError("invalid-request", false); } },
      { invoke: async () => ({ content: "ok", finishReason: "stop" }) },
    ]);
    await runtime.createAdapter("a");
    await runtime.refreshModels("a");
    await assert.rejects(() => runtime.invoke(baseRequest("a", "chat-large")), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "invalid-request");
      return true;
    });
    assert.equal(counters.invoke, 1);
  });

  it("opens the circuit and fails fast without invoking the adapter", async () => {
    const { runtime, registry } = makeRuntime({
      reliability: {
        enabled: true,
        maxRetries: 0,
        breaker: { failureThreshold: 2, windowMs: 60_000, openMs: 60_000 },
      },
    });
    const { counters } = registerReliabilityProvider(registry, "a", [
      { invoke: async () => { throw reliabilityError("unavailable", true); } },
    ]);
    await runtime.createAdapter("a");
    await runtime.refreshModels("a");
    await assert.rejects(() => runtime.invoke(baseRequest("a", "chat-large")), /reliability failure/);
    await assert.rejects(() => runtime.invoke(baseRequest("a", "chat-large")), /reliability failure/);
    await assert.rejects(() => runtime.invoke(baseRequest("a", "chat-large")), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.breaker, "open");
      return true;
    });
    assert.equal(counters.invoke, 2);
  });

  it("recovers through a half-open probe and closes the circuit", async () => {
    const { runtime, registry } = makeRuntime({
      reliability: {
        enabled: true,
        maxRetries: 0,
        breaker: { failureThreshold: 1, windowMs: 60_000, openMs: 25 },
      },
    });
    const { counters } = registerReliabilityProvider(registry, "a", [
      { invoke: async () => { throw reliabilityError("unavailable", true); } },
      { invoke: async () => ({ content: "probe-ok", finishReason: "stop" }) },
      { invoke: async () => ({ content: "ok", finishReason: "stop" }) },
    ]);
    await runtime.createAdapter("a");
    await runtime.refreshModels("a");
    await assert.rejects(() => runtime.invoke(baseRequest("a", "chat-large")), /reliability failure/);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const probed = await runtime.invoke(baseRequest("a", "chat-large"));
    assert.equal(probed.content, "probe-ok");
    const after = await runtime.invoke(baseRequest("a", "chat-large"));
    assert.equal(after.content, "ok");
    assert.equal(counters.invoke, 3);
  });

  it("fails over to the next same-model provider with autoRoute", async () => {
    const { runtime, registry } = makeRuntime({
      reliability: {
        enabled: true,
        maxRetries: 0,
        failover: true,
        breaker: { failureThreshold: 10, windowMs: 60_000, openMs: 30_000 },
      },
    });
    const a = registerReliabilityProvider(registry, "a", [
      { invoke: async () => { throw reliabilityError("unavailable", true); } },
    ]);
    const b = registerReliabilityProvider(registry, "b", [
      { invoke: async () => ({ content: "from-b", finishReason: "stop" }) },
    ]);
    await runtime.createAdapter("a");
    await runtime.createAdapter("b");
    await runtime.refreshModels("a");
    await runtime.refreshModels("b");
    const response = await runtime.invoke(baseRequest("a", "chat-large"), { autoRoute: true });
    assert.equal(response.content, "from-b");
    assert.equal(a.counters.invoke, 1);
    assert.equal(b.counters.invoke, 1);
  });

  it("preserves explicit selection when autoRoute is false", async () => {
    const { runtime, registry } = makeRuntime({
      reliability: { enabled: true, maxRetries: 0, failover: true },
    });
    const a = registerReliabilityProvider(registry, "a", [
      { invoke: async () => { throw reliabilityError("unavailable", true); } },
    ]);
    const b = registerReliabilityProvider(registry, "b", [
      { invoke: async () => ({ content: "from-b", finishReason: "stop" }) },
    ]);
    await runtime.createAdapter("a");
    await runtime.createAdapter("b");
    await runtime.refreshModels("a");
    await runtime.refreshModels("b");
    await assert.rejects(() => runtime.invoke(baseRequest("a", "chat-large")), /reliability failure/);
    assert.equal(a.counters.invoke, 1);
    assert.equal(b.counters.invoke, 0);
  });

  it("does not retry a stream after the first token", async () => {
    const { runtime, registry } = makeRuntime({
      reliability: { enabled: true, maxRetries: 2, backoffBaseMs: 1, backoffCapMs: 5 },
    });
    const { counters } = registerReliabilityProvider(registry, "a", [
      {
        stream: async function* () {
          yield { type: "delta", text: "partial" };
          throw reliabilityError("rate-limit", true);
        },
      },
      {
        stream: async function* () {
          yield { type: "done", response: { content: "ok", finishReason: "stop" } };
        },
      },
    ]);
    await runtime.createAdapter("a");
    await runtime.refreshModels("a");
    const events: ProviderStreamEvent[] = [];
    await assert.rejects(
      async () => {
        for await (const event of runtime.stream(baseRequest("a", "chat-large"))) events.push(event);
      },
      /reliability failure/,
    );
    assert.equal(counters.stream, 1);
    assert.equal(events.length, 1);
  });

  it("retries a stream that fails before the first token", async () => {
    const { runtime, registry } = makeRuntime({
      reliability: { enabled: true, maxRetries: 2, backoffBaseMs: 1, backoffCapMs: 5 },
    });
    const { counters } = registerReliabilityProvider(registry, "a", [
      {
        stream: async function* () {
          throw reliabilityError("rate-limit", true);
        },
      },
      {
        stream: async function* () {
          yield { type: "done", response: { content: "ok", finishReason: "stop" } };
        },
      },
    ]);
    await runtime.createAdapter("a");
    await runtime.refreshModels("a");
    const events: ProviderStreamEvent[] = [];
    for await (const event of runtime.stream(baseRequest("a", "chat-large"))) events.push(event);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.type, "done");
    assert.equal(counters.stream, 2);
  });
});

describe("P01-3 reliability stream breaker accounting", () => {
  it("does not count a non-retryable post-first-token stream error as a breaker failure", async () => {
    const { runtime, registry } = makeRuntime({
      reliability: {
        enabled: true,
        maxRetries: 0,
        breaker: { failureThreshold: 1, windowMs: 60_000, openMs: 60_000 },
      },
    });
    const { counters } = registerReliabilityProvider(registry, "a", [
      {
        stream: async function* () {
          yield { type: "delta", text: "partial" };
          throw reliabilityError("provider-failed", false);
        },
      },
      {
        stream: async function* () {
          yield { type: "done", response: { content: "ok", finishReason: "stop" } };
        },
      },
    ]);
    await runtime.createAdapter("a");
    await runtime.refreshModels("a");
    await assert.rejects(
      async () => {
        for await (const _event of runtime.stream(baseRequest("a", "chat-large"))) void _event;
      },
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "provider-failed");
        return true;
      },
    );
    assert.equal(counters.stream, 1);
    const second = await runtime.stream(baseRequest("a", "chat-large"));
    const events: ProviderStreamEvent[] = [];
    for await (const event of second) events.push(event);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.type, "done");
    assert.equal(counters.stream, 2);
  });
});
