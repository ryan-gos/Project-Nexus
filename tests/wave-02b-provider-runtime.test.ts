import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ErrorCodes,
  ProviderError,
  ProviderErrorCategories,
  type DiagnosticEntryInput,
  type DiagnosticSink,
  type EventPublisher,
  type Logger,
  type MetricsRecorder,
  type ModelMetadata,
  type ProviderAdapter,
  type ProviderDescriptor,
  type ProviderErrorCategory,
  type ProviderFactory,
  type ProviderInvokeOptions,
  type ProviderRequest,
  type ProviderResponse,
  type ProviderStreamEvent,
  type ReadonlyConfig,
} from "@nexus/contracts";
import {
  NexusKernel,
  PROVIDER_RUNTIME_MODULE_ID,
  PROVIDER_RUNTIME_SERVICE_KEY,
  ProviderRegistry,
  ProviderRuntime,
  createProviderRuntimeModule,
  type ProviderRuntimeOptions,
  type ProviderRuntimeRegistry,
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

function recordingLogger(): { logger: Logger; entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  const record =
    (level: LogEntry["level"]) =>
    (message: string, fields?: Record<string, unknown>): void => {
      const entry: LogEntry = { level, message };
      if (fields !== undefined) entry.fields = fields;
      entries.push(entry);
    };
  const logger: Logger = {
    level: "trace",
    child: () => logger,
    trace: record("trace"),
    debug: record("debug"),
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
    fatal: record("fatal"),
  };
  return { logger, entries };
}

interface Observation {
  name: string;
  value: number;
  labels?: Record<string, string>;
}

function recordingMetrics(): {
  metrics: MetricsRecorder;
  observations: Observation[];
  counts: { increment: number; gauge: number };
} {
  const observations: Observation[] = [];
  const counts = { increment: 0, gauge: 0 };
  const metrics: MetricsRecorder = {
    increment: () => {
      counts.increment += 1;
    },
    gauge: () => {
      counts.gauge += 1;
    },
    observe(name, value, labels) {
      const entry: Observation = { name, value };
      if (labels !== undefined) entry.labels = labels;
      observations.push(entry);
    },
  };
  return { metrics, observations, counts };
}

function recordingDiagnostics(): { diagnostics: DiagnosticSink; entries: DiagnosticEntryInput[] } {
  const entries: DiagnosticEntryInput[] = [];
  const diagnostics: DiagnosticSink = {
    record(entry) {
      entries.push(entry);
      return {
        ...entry,
        id: "diag-" + String(entries.length),
        timestamp: "2026-01-01T00:00:00.000Z",
      };
    },
  };
  return { diagnostics, entries };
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

interface DescriptorOptions {
  contractVersion?: string;
  capabilities?: ProviderDescriptor["capabilities"];
}

const DEFAULT_CAPABILITIES: ProviderDescriptor["capabilities"] = [
  { id: "chat.completion", version: "1.0.0" },
];

function providerDescriptor(id: string, options: DescriptorOptions = {}): ProviderDescriptor {
  return {
    id,
    name: "QA Provider " + id,
    version: "1.0.0",
    contractVersion: (options.contractVersion ?? "1.1.0") as ProviderDescriptor["contractVersion"],
    capabilities: options.capabilities ?? DEFAULT_CAPABILITIES,
  };
}

function providerAdapter(
  id: string,
  methods: Partial<ProviderAdapter> = {},
  options: DescriptorOptions = {},
): ProviderAdapter {
  return { descriptor: providerDescriptor(id, options), ...methods };
}

function request(providerId: string, modelId: string): ProviderRequest {
  return { model: { providerId, modelId }, messages: [{ role: "user", content: "hello" }] };
}

function expectProviderError(error: unknown, category: ProviderErrorCategory): ProviderError {
  assert.ok(error instanceof ProviderError, "expected ProviderError, got " + String(error));
  assert.equal(error.name, "ProviderError");
  assert.equal(error.code, ErrorCodes.PROVIDER);
  assert.equal(error.code, "NEXUS_PROVIDER");
  assert.equal(error.details?.category, category);
  assert.ok(
    ProviderErrorCategories.includes(error.details?.category as ProviderErrorCategory),
    "category " + String(error.details?.category) + " must be in ProviderErrorCategories",
  );
  return error;
}

type CreateFn = (
  providerId: string,
  config: Record<string, unknown> | undefined,
) => ProviderAdapter | Promise<ProviderAdapter>;

function runtimeFixture(create?: CreateFn) {
  let factory: CreateFn = create ?? ((providerId) => providerAdapter(providerId));
  const calls: Array<{ providerId: string; config: Record<string, unknown> | undefined }> = [];
  const tracked = new Map<string, ProviderAdapter>();
  const registry: ProviderRuntimeRegistry = {
    has: (providerId) => tracked.has(providerId),
    list: () => [...tracked.keys()],
    async create(providerId, config) {
      calls.push({ providerId, config });
      const adapter = await factory(providerId, config);
      tracked.set(providerId, adapter);
      return adapter;
    },
  };
  const logs = recordingLogger();
  const diags = recordingDiagnostics();
  const metrics = recordingMetrics();
  const runtime = new ProviderRuntime({
    registry,
    logger: logs.logger,
    diagnostics: diags.diagnostics,
    metrics: metrics.metrics,
  });
  return {
    runtime,
    registry,
    calls,
    tracked,
    logs: logs.entries,
    diagnostics: diags.entries,
    observations: metrics.observations,
    setFactory(next: CreateFn) {
      factory = next;
    },
  };
}

// ===========================================================================
// Model catalog and construction
// ===========================================================================

describe("Wave 02-B B1: ProviderRuntime construction and model catalog", () => {
  it("requires a registry and accepts a minimal structural registry", () => {
    assert.throws(
      () => new ProviderRuntime({} as ProviderRuntimeOptions),
      (error: unknown) => {
        expectProviderError(error, "invalid-request");
        return true;
      },
    );
    assert.throws(
      () => new ProviderRuntime(undefined as unknown as ProviderRuntimeOptions),
      (error: unknown) => {
        expectProviderError(error, "invalid-request");
        return true;
      },
    );
    const fixture = runtimeFixture();
    assert.equal(fixture.runtime.hasAdapter("none"), false);
    assert.deepEqual(fixture.runtime.listModels(), []);
    assert.deepEqual(fixture.runtime.listModels("none"), []);
    assert.deepEqual(fixture.runtime.modelsForProvider("none"), []);
    assert.equal(fixture.runtime.resolveModel({ providerId: "none", modelId: "m" }), undefined);
  });

  it("refreshes, validates, dedupes and copies model metadata per provider", async () => {
    const fixture = runtimeFixture();
    let pOneListing: unknown[] = [
      null,
      "not-an-object",
      42,
      { providerId: "other", modelId: "wrong-provider" },
      { providerId: "p-one", modelId: "" },
      { providerId: "p-one", modelId: "   " },
      { providerId: "p-one", modelId: "m-1", displayName: "First" },
      { providerId: "p-one", modelId: "m-1", displayName: "Second" },
      { providerId: "p-one", modelId: "m-2", contextWindow: 4096 },
    ];
    const pTwoListing: unknown[] = [{ providerId: "p-two", modelId: "t-1", displayName: "Two" }];
    fixture.setFactory((providerId) => {
      if (providerId === "p-one") {
        return providerAdapter(providerId, {
          async listModels() {
            return pOneListing as unknown as readonly ModelMetadata[];
          },
        });
      }
      if (providerId === "p-two") {
        return providerAdapter(providerId, {
          async listModels() {
            return pTwoListing as unknown as readonly ModelMetadata[];
          },
        });
      }
      return providerAdapter(providerId);
    });
    await fixture.runtime.createAdapter("p-one");
    await fixture.runtime.createAdapter("p-two");
    await fixture.runtime.createAdapter("p-three");

    const refreshed = await fixture.runtime.refreshModels();
    assert.deepEqual(
      refreshed.map((model) => model.providerId + "/" + model.modelId),
      ["p-one/m-1", "p-one/m-2", "p-two/t-1"],
    );
    assert.equal(refreshed[0]?.displayName, "First", "dedupe keeps the first entry");
    assert.deepEqual(
      fixture.runtime.listModels("p-one").map((model) => model.modelId),
      ["m-1", "m-2"],
    );
    assert.deepEqual(
      fixture.runtime.modelsForProvider("p-two").map((model) => model.modelId),
      ["t-1"],
    );
    assert.deepEqual(fixture.runtime.listModels("p-three"), []);
    assert.deepEqual(
      fixture.runtime.listModels().map((model) => model.providerId + "/" + model.modelId),
      ["p-one/m-1", "p-one/m-2", "p-two/t-1"],
    );

    // Returned arrays/entries are copies of the cached metadata.
    const listed = fixture.runtime.listModels("p-one");
    listed[0]!.displayName = "Mutated";
    listed.push({ providerId: "p-one", modelId: "injected" });
    assert.equal(fixture.runtime.listModels("p-one")[0]?.displayName, "First");
    assert.equal(fixture.runtime.listModels("p-one").length, 2);
    const resolved = fixture.runtime.resolveModel({ providerId: "p-one", modelId: "m-1" });
    assert.ok(resolved !== undefined);
    resolved.displayName = "MutatedAgain";
    assert.equal(fixture.runtime.resolveModel({ providerId: "p-one", modelId: "m-1" })?.displayName, "First");

    const required = fixture.runtime.requireModel({ providerId: "p-one", modelId: "m-2" });
    assert.equal(required.contextWindow, 4096);
    assert.throws(
      () => fixture.runtime.requireModel({ providerId: "p-one", modelId: "nope" }),
      (error: unknown) => {
        const providerError = expectProviderError(error, "invalid-request");
        assert.equal(providerError.details?.providerId, "p-one");
        assert.equal(providerError.details?.modelId, "nope");
        assert.match(providerError.message, /p-one\/nope/);
        return true;
      },
    );
    assert.equal(fixture.runtime.resolveModel({ providerId: "p-one", modelId: "nope" }), undefined);

    // Re-refreshing replaces the cached catalog for that provider.
    pOneListing = [{ providerId: "p-one", modelId: "m-3", displayName: "Third" }];
    const refreshedOne = await fixture.runtime.refreshModels("p-one");
    assert.deepEqual(
      refreshedOne.map((model) => model.modelId),
      ["m-3"],
    );
    refreshedOne[0]!.displayName = "Changed";
    assert.deepEqual(
      fixture.runtime.listModels("p-one").map((model) => model.modelId),
      ["m-3"],
    );
    assert.equal(fixture.runtime.listModels("p-one")[0]?.displayName, "Third");
    assert.equal(fixture.runtime.resolveModel({ providerId: "p-one", modelId: "m-1" }), undefined);
  });

  it("requires a created adapter for targeted refresh, maps listModels failures and caches empty lists", async () => {
    const fixture = runtimeFixture();
    await assert.rejects(
      fixture.runtime.refreshModels("ghost"),
      (error: unknown) => {
        const providerError = expectProviderError(error, "invalid-request");
        assert.equal(providerError.details?.providerId, "ghost");
        assert.equal(providerError.details?.method, "listModels");
        return true;
      },
    );

    const root = new Error("catalog down");
    fixture.setFactory((providerId) =>
      providerAdapter(providerId, {
        async listModels() {
          throw root;
        },
      }),
    );
    await fixture.runtime.createAdapter("p-boom");
    assert.equal(fixture.diagnostics.length, 0);
    await assert.rejects(
      fixture.runtime.refreshModels("p-boom"),
      (error: unknown) => {
        const providerError = expectProviderError(error, "provider-failed");
        assert.equal(providerError.cause, root);
        assert.equal(providerError.details?.providerId, "p-boom");
        assert.equal(providerError.details?.method, "listModels");
        return true;
      },
    );
    assert.equal(fixture.diagnostics.length, 1);
    const diagnostic = fixture.diagnostics[0]!;
    assert.equal(diagnostic.severity, "error");
    assert.equal(diagnostic.code, "NEXUS_PROVIDER");
    assert.equal(diagnostic.moduleId, "nexus.provider-runtime");
    assert.equal(diagnostic.context?.providerId, "p-boom");
    assert.equal(diagnostic.context?.method, "listModels");
    assert.equal(diagnostic.context?.category, "provider-failed");
    assert.equal(diagnostic.error?.code, "NEXUS_PROVIDER");
    assert.ok(fixture.logs.some((entry) => entry.level === "warn"));

    // Adapters without listModels cache an empty list.
    fixture.setFactory((providerId) => providerAdapter(providerId));
    await fixture.runtime.createAdapter("p-plain");
    assert.deepEqual(await fixture.runtime.refreshModels("p-plain"), []);
    assert.deepEqual(fixture.runtime.listModels("p-plain"), []);
  });
});

// ===========================================================================
// Adapter lifecycle
// ===========================================================================

describe("Wave 02-B B1: ProviderRuntime adapter lifecycle", () => {
  it("createAdapter delegates to registry.create with config and tracks the adapter", async () => {
    const fixture = runtimeFixture();
    const adapter = await fixture.runtime.createAdapter("p-one", { apiKey: "k-1" });
    assert.equal(fixture.runtime.hasAdapter("p-one"), true);
    assert.deepEqual(fixture.calls, [{ providerId: "p-one", config: { apiKey: "k-1" } }]);
    assert.equal(adapter.descriptor.id, "p-one");
    assert.ok(
      fixture.logs.some(
        (entry) =>
          entry.level === "info" &&
          entry.message === "provider adapter created" &&
          entry.fields?.providerId === "p-one",
      ),
    );
    await fixture.runtime.createAdapter("p-two");
    assert.deepEqual(fixture.calls[1], { providerId: "p-two", config: {} });
  });

  it("serializes concurrent creation for the same provider and disposes the replaced adapter", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let created = 0;
    let disposed = 0;
    const fixture = runtimeFixture();
    fixture.setFactory(async (providerId) => {
      created += 1;
      const sequence = created;
      if (sequence === 1) await firstGate;
      return providerAdapter(providerId, {
        dispose() {
          disposed += 1;
        },
      });
    });

    const first = fixture.runtime.createAdapter("p-one");
    const second = fixture.runtime.createAdapter("p-one");
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(created, 1, "the second factory call must wait for the first");
    releaseFirst();
    const [firstAdapter, secondAdapter] = await Promise.all([first, second]);

    assert.notEqual(firstAdapter, secondAdapter);
    assert.equal(created, 2);
    assert.equal(disposed, 1, "the replaced adapter must be disposed exactly once");
    assert.equal(fixture.runtime.hasAdapter("p-one"), true);
  });

  it("waits for an active invoke to settle before disposing its adapter", async () => {
    let finishInvoke!: (response: ProviderResponse) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let disposed = false;
    const fixture = runtimeFixture();
    fixture.setFactory((providerId) =>
      providerAdapter(providerId, {
        invoke() {
          markStarted();
          return new Promise<ProviderResponse>((resolve) => {
            finishInvoke = resolve;
          });
        },
        dispose() {
          disposed = true;
        },
      }),
    );
    await fixture.runtime.createAdapter("p-one");

    const invocation = fixture.runtime.invoke(request("p-one", "m-1"));
    await started;
    const disposal = fixture.runtime.disposeAdapter("p-one");
    await Promise.resolve();
    assert.equal(disposed, false, "adapter must remain alive while invoke is pending");

    finishInvoke({ content: "ok", finishReason: "stop", model: request("p-one", "m-1").model });
    await invocation;
    assert.equal(await disposal, true);
    assert.equal(disposed, true);
  });

  it("waits for an active stream to finish before disposeAll releases its adapter", async () => {
    let finishStream!: () => void;
    let disposed = false;
    const streamGate = new Promise<void>((resolve) => {
      finishStream = resolve;
    });
    const fixture = runtimeFixture();
    fixture.setFactory((providerId) =>
      providerAdapter(providerId, {
        async *stream(req) {
          yield { type: "start", model: req.model };
          await streamGate;
          yield { type: "done", response: { content: "ok", finishReason: "stop" } };
        },
        dispose() {
          disposed = true;
        },
      }),
    );
    await fixture.runtime.createAdapter("p-one");

    const iterator = fixture.runtime.stream(request("p-one", "m-1"))[Symbol.asyncIterator]();
    assert.equal((await iterator.next()).value?.type, "start");
    const disposal = fixture.runtime.disposeAll();
    await Promise.resolve();
    assert.equal(disposed, false, "adapter must remain alive while stream is active");

    finishStream();
    assert.equal((await iterator.next()).value?.type, "done");
    assert.equal((await iterator.next()).done, true);
    await disposal;
    assert.equal(disposed, true);
  });

  it("re-creation creates the replacement first, disposes the previous adapter and clears the catalog", async () => {
    const order: string[] = [];
    let sequence = 0;
    const fixture = runtimeFixture();
    fixture.setFactory((providerId) => {
      sequence += 1;
      const n = sequence;
      order.push("create:" + String(n));
      return providerAdapter(providerId, {
        async listModels() {
          return [{ providerId, modelId: "m-" + String(n) }];
        },
        dispose() {
          order.push("dispose:" + String(n));
        },
      });
    });
    await fixture.runtime.createAdapter("p-one");
    assert.deepEqual(order, ["create:1"]);
    await fixture.runtime.refreshModels("p-one");
    assert.deepEqual(
      fixture.runtime.listModels("p-one").map((model) => model.modelId),
      ["m-1"],
    );

    const replacement = await fixture.runtime.createAdapter("p-one");
    assert.deepEqual(order, ["create:1", "create:2", "dispose:1"]);
    assert.equal(replacement.descriptor.id, "p-one");
    assert.deepEqual(fixture.runtime.listModels("p-one"), []);
  });

  it("disposes the replacement best-effort and throws when the previous adapter dispose fails", async () => {
    const root = new Error("old dispose failed");
    let replacementDisposed = 0;
    let sequence = 0;
    const fixture = runtimeFixture();
    fixture.setFactory((providerId) => {
      sequence += 1;
      const n = sequence;
      return providerAdapter(providerId, {
        dispose() {
          if (n === 1) throw root;
          replacementDisposed += 1;
        },
      });
    });
    await fixture.runtime.createAdapter("p-one");
    await assert.rejects(
      fixture.runtime.createAdapter("p-one"),
      (error: unknown) => {
        const providerError = expectProviderError(error, "provider-failed");
        assert.equal(providerError.cause, root);
        assert.equal(providerError.details?.providerId, "p-one");
        assert.equal(providerError.details?.method, "dispose");
        return true;
      },
    );
    assert.equal(replacementDisposed, 1, "replacement adapter must be disposed best-effort");
    assert.equal(fixture.runtime.hasAdapter("p-one"), false, "a failed-dispose previous adapter must not stay dispatchable");
    assert.ok(fixture.diagnostics.some((entry) => entry.context?.method === "dispose"));
  });

  it("disposeAdapter forgets adapter and catalog, returns false when absent and wraps dispose failures", async () => {
    const fixture = runtimeFixture();
    assert.equal(await fixture.runtime.disposeAdapter("missing"), false);
    let disposed = 0;
    fixture.setFactory((providerId) =>
      providerAdapter(providerId, {
        async listModels() {
          return [{ providerId, modelId: "m" }];
        },
        dispose() {
          disposed += 1;
        },
      }),
    );
    await fixture.runtime.createAdapter("p-one");
    await fixture.runtime.refreshModels("p-one");
    assert.equal(await fixture.runtime.disposeAdapter("p-one"), true);
    assert.equal(disposed, 1);
    assert.equal(fixture.runtime.hasAdapter("p-one"), false);
    assert.deepEqual(fixture.runtime.listModels("p-one"), []);
    assert.equal(await fixture.runtime.disposeAdapter("p-one"), false);

    const root = new Error("dispose boom");
    const failing = runtimeFixture();
    failing.setFactory((providerId) =>
      providerAdapter(providerId, {
        async listModels() {
          return [{ providerId, modelId: "m" }];
        },
        dispose() {
          throw root;
        },
      }),
    );
    await failing.runtime.createAdapter("p-fail");
    await failing.runtime.refreshModels("p-fail");
    await assert.rejects(
      failing.runtime.disposeAdapter("p-fail"),
      (error: unknown) => {
        const providerError = expectProviderError(error, "provider-failed");
        assert.equal(providerError.cause, root);
        assert.equal(providerError.details?.providerId, "p-fail");
        assert.equal(providerError.details?.method, "dispose");
        return true;
      },
    );
    assert.equal(failing.runtime.hasAdapter("p-fail"), false, "adapter is forgotten even when dispose fails");
    assert.deepEqual(failing.runtime.listModels("p-fail"), []);
    assert.equal(failing.diagnostics.length, 1);
    assert.equal(failing.diagnostics[0]?.context?.method, "dispose");
  });

  it("disposeAll attempts every adapter, clears state and aggregates failures", async () => {
    const ok = runtimeFixture();
    const disposed: string[] = [];
    ok.setFactory((providerId) =>
      providerAdapter(providerId, {
        dispose() {
          disposed.push(providerId);
        },
      }),
    );
    await ok.runtime.createAdapter("p-b");
    await ok.runtime.createAdapter("p-a");
    await ok.runtime.disposeAll();
    assert.deepEqual(disposed, ["p-b", "p-a"]);
    assert.equal(ok.runtime.hasAdapter("p-b"), false);
    assert.equal(ok.runtime.hasAdapter("p-a"), false);
    await ok.runtime.disposeAll();
    assert.deepEqual(disposed, ["p-b", "p-a"], "disposeAll is idempotent once adapters are forgotten");

    const failing = runtimeFixture();
    const rootB = new Error("b dispose failed");
    let attempts = 0;
    failing.setFactory((providerId) =>
      providerAdapter(providerId, {
        dispose() {
          attempts += 1;
          if (providerId === "p-b") throw rootB;
          if (providerId === "p-c") throw "c dispose failed";
        },
      }),
    );
    await failing.runtime.createAdapter("p-a");
    await failing.runtime.createAdapter("p-b");
    await failing.runtime.createAdapter("p-c");
    await assert.rejects(
      failing.runtime.disposeAll(),
      (error: unknown) => {
        const providerError = expectProviderError(error, "provider-failed");
        assert.equal(providerError.details?.method, "disposeAll");
        const failures = providerError.details?.failures as
          | Array<{ providerId: string; message: string }>
          | undefined;
        assert.ok(Array.isArray(failures));
        assert.deepEqual(
          failures.map((failure) => failure.providerId),
          ["p-b", "p-c"],
        );
        assert.equal(failures[0]?.message.includes("b dispose failed"), true);
        assert.equal(failures[1]?.message.includes("c dispose failed"), true);
        assert.equal(providerError.cause instanceof ProviderError, true);
        assert.equal((providerError.cause as ProviderError).cause, rootB);
        return true;
      },
    );
    assert.equal(attempts, 3, "every adapter dispose must be attempted");
    assert.equal(failing.runtime.hasAdapter("p-a"), false);
    assert.equal(failing.runtime.hasAdapter("p-b"), false);
    assert.equal(failing.runtime.hasAdapter("p-c"), false);
    assert.equal(failing.diagnostics.length, 2);
    assert.deepEqual(
      failing.diagnostics.map((entry) => entry.context?.providerId),
      ["p-b", "p-c"],
    );
  });
});

// ===========================================================================
// Dispatch preconditions and success paths
// ===========================================================================

describe("Wave 02-B B1: ProviderRuntime dispatch", () => {
  it("invokes the adapter, forwards options and records metrics, logs and no diagnostics on success", async () => {
    const fixture = runtimeFixture();
    const seen: { request?: ProviderRequest; options?: ProviderInvokeOptions } = {};
    fixture.setFactory((providerId) =>
      providerAdapter(providerId, {
        async invoke(req, options) {
          seen.request = req;
          seen.options = options;
          return {
            content: "hello back",
            finishReason: "stop",
            model: req.model,
            usage: { totalTokens: 3 },
          };
        },
      }),
    );
    await fixture.runtime.createAdapter("p-one");
    const req: ProviderRequest = {
      model: { providerId: "p-one", modelId: "m-1" },
      messages: [{ role: "user", content: "hello" }],
      metadata: { trace: "t-1" },
    };
    const response = await fixture.runtime.invoke(req, { metadata: { hint: 1 } });
    assert.equal(response.content, "hello back");
    assert.equal(seen.request, req);
    assert.equal(seen.options?.signal instanceof AbortSignal, true);
    assert.deepEqual(seen.options?.metadata, { hint: 1 });

    assert.equal(fixture.observations.length, 1);
    const observation = fixture.observations[0]!;
    assert.equal(observation.name, "nexus.provider.invoke.duration");
    assert.equal(observation.labels?.providerId, "p-one");
    assert.equal(observation.labels?.modelId, "m-1");
    assert.equal(observation.labels?.outcome, "success");
    assert.equal(typeof observation.value, "number");
    assert.ok(observation.value >= 0);
    assert.ok(
      fixture.logs.some(
        (entry) =>
          entry.level === "info" &&
          entry.message === "provider invoke completed" &&
          entry.fields?.providerId === "p-one" &&
          entry.fields?.modelId === "m-1",
      ),
    );
    assert.equal(fixture.diagnostics.length, 0);
  });

  it("streams events in adapter order and records stream metrics and logs", async () => {
    const fixture = runtimeFixture();
    const seen: { request?: ProviderRequest; options?: ProviderInvokeOptions } = {};
    fixture.setFactory((providerId) =>
      providerAdapter(providerId, {
        async *stream(req, options) {
          seen.request = req;
          seen.options = options;
          yield { type: "start", model: req.model };
          yield { type: "delta", text: "Hel" };
          yield { type: "tool-call", toolCall: { id: "call-1", name: "lookup", arguments: { id: 1 } } };
          yield { type: "done", response: { content: "Hello", finishReason: "stop" } };
        },
      }),
    );
    await fixture.runtime.createAdapter("p-one");
    const req = request("p-one", "m-1");
    const events: ProviderStreamEvent[] = [];
    for await (const event of fixture.runtime.stream(req, { metadata: { stream: true } })) {
      events.push(event);
    }
    assert.deepEqual(
      events.map((event) => event.type),
      ["start", "delta", "tool-call", "done"],
    );
    assert.equal(seen.request, req);
    assert.equal(seen.options?.signal instanceof AbortSignal, true);
    assert.deepEqual(seen.options?.metadata, { stream: true });

    assert.equal(fixture.observations.length, 1);
    assert.equal(fixture.observations[0]?.name, "nexus.provider.stream.duration");
    assert.equal(fixture.observations[0]?.labels?.providerId, "p-one");
    assert.equal(fixture.observations[0]?.labels?.modelId, "m-1");
    assert.equal(fixture.observations[0]?.labels?.outcome, "success");
    assert.ok(
      fixture.logs.some(
        (entry) =>
          entry.level === "info" &&
          entry.message === "provider stream completed" &&
          entry.fields?.providerId === "p-one",
      ),
    );
    assert.equal(fixture.diagnostics.length, 0);
  });

  it("requires an adapter created via createAdapter and validates requests before dispatch", async () => {
    const fixture = runtimeFixture();
    const req = request("p-missing", "m-1");
    await assert.rejects(
      fixture.runtime.invoke(req),
      (error: unknown) => {
        const providerError = expectProviderError(error, "invalid-request");
        assert.equal(providerError.details?.providerId, "p-missing");
        assert.equal(providerError.details?.method, "invoke");
        assert.match(providerError.message, /createAdapter/);
        return true;
      },
    );
    assert.equal(fixture.calls.length, 0, "dispatch must not auto-create adapters");
    await assert.rejects(
      async () => {
        for await (const _event of fixture.runtime.stream(req)) {
          // unreachable
        }
      },
      (error: unknown) => {
        const providerError = expectProviderError(error, "invalid-request");
        assert.equal(providerError.details?.providerId, "p-missing");
        assert.equal(providerError.details?.method, "stream");
        assert.match(providerError.message, /createAdapter/);
        return true;
      },
    );
    assert.equal(fixture.calls.length, 0);

    await assert.rejects(
      fixture.runtime.invoke({
        model: { providerId: "p-missing", modelId: "m-1" },
        messages: [],
      }),
      (error: unknown) => {
        const providerError = expectProviderError(error, "invalid-request");
        assert.ok(
          Array.isArray(providerError.details?.issues) &&
            (providerError.details?.issues as unknown[]).length > 0,
        );
        return true;
      },
    );
    assert.equal(fixture.observations.length, 0, "precondition failures are not observed");
    assert.equal(fixture.diagnostics.length, 0, "precondition failures are not recorded");
    assert.equal(fixture.logs.length, 0, "precondition failures are not logged");
  });

  it("requires chat.completion only when the adapter declares capabilities", async () => {
    const plain = runtimeFixture();
    plain.setFactory((providerId) =>
      providerAdapter(
        providerId,
        {
          async invoke() {
            return { content: "plain ok", finishReason: "stop" };
          },
        },
        { capabilities: [] },
      ),
    );
    await plain.runtime.createAdapter("p-plain");
    assert.equal((await plain.runtime.invoke(request("p-plain", "any-model"))).content, "plain ok");
    assert.equal(plain.observations[0]?.labels?.outcome, "success");

    const restricted = runtimeFixture();
    let adapterCalls = 0;
    restricted.setFactory((providerId) =>
      providerAdapter(
        providerId,
        {
          async invoke() {
            adapterCalls += 1;
            return { content: "never", finishReason: "stop" };
          },
          async *stream() {
            adapterCalls += 1;
            yield { type: "start" };
          },
        },
        {
          capabilities: [
            { id: "tools", version: "1.0.0" },
            { id: "embed", version: "1.0.0" },
          ],
        },
      ),
    );
    await restricted.runtime.createAdapter("p-tools");
    const logsBefore = restricted.logs.length;
    for (const isInvoke of [true, false]) {
      const action: Promise<unknown> = isInvoke
        ? restricted.runtime.invoke(request("p-tools", "m"))
        : (async () => {
            for await (const _event of restricted.runtime.stream(request("p-tools", "m"))) {
              // unreachable
            }
          })();
      await assert.rejects(action, (error: unknown) => {
        const providerError = expectProviderError(error, "invalid-request");
        assert.equal(providerError.message, 'Missing capability "chat.completion"');
        assert.equal(providerError.details?.capability, "chat.completion");
        assert.equal(providerError.details?.providerId, "p-tools");
        assert.equal(providerError.details?.method, isInvoke ? "invoke" : "stream");
        assert.deepEqual(providerError.details?.available, ["tools", "embed"]);
        return true;
      });
    }
    assert.equal(adapterCalls, 0);
    assert.equal(restricted.observations.length, 0);
    assert.equal(restricted.diagnostics.length, 0);
    assert.equal(restricted.logs.length, logsBefore, "capability precondition must not log");
  });

  it("rejects unlisted models only once the provider catalog is non-empty and allows models after re-creation", async () => {
    const fixture = runtimeFixture();
    let invokeCount = 0;
    fixture.setFactory((providerId) =>
      providerAdapter(providerId, {
        async listModels() {
          return [{ providerId, modelId: "listed" }];
        },
        async invoke(req) {
          invokeCount += 1;
          return { content: "ok:" + req.model.modelId, finishReason: "stop" };
        },
      }),
    );
    await fixture.runtime.createAdapter("p-one");
    assert.equal((await fixture.runtime.invoke(request("p-one", "unlisted"))).content, "ok:unlisted");
    await fixture.runtime.refreshModels("p-one");
    assert.equal((await fixture.runtime.invoke(request("p-one", "listed"))).content, "ok:listed");
    await assert.rejects(
      fixture.runtime.invoke(request("p-one", "unlisted")),
      (error: unknown) => {
        const providerError = expectProviderError(error, "invalid-request");
        assert.equal(providerError.details?.providerId, "p-one");
        assert.equal(providerError.details?.modelId, "unlisted");
        assert.match(providerError.message, /not listed/);
        return true;
      },
    );
    assert.equal(invokeCount, 2, "unlisted model must not reach the adapter");

    fixture.setFactory((providerId) =>
      providerAdapter(providerId, {
        async invoke(req) {
          invokeCount += 1;
          return { content: "fresh:" + req.model.modelId, finishReason: "stop" };
        },
      }),
    );
    await fixture.runtime.createAdapter("p-one");
    assert.equal((await fixture.runtime.invoke(request("p-one", "unlisted"))).content, "fresh:unlisted");
  });
});

// ===========================================================================
// Dispatch error mapping
// ===========================================================================

describe("Wave 02-B B1: ProviderRuntime error mapping", () => {
  it("rejects missing optional adapter methods as invalid-request dispatch failures", async () => {
    const fixture = runtimeFixture();
    fixture.setFactory((providerId) => providerAdapter(providerId));
    await fixture.runtime.createAdapter("p-empty");
    await assert.rejects(
      fixture.runtime.invoke(request("p-empty", "m")),
      (error: unknown) => {
        const providerError = expectProviderError(error, "invalid-request");
        assert.match(providerError.message, /does not support invoke\(\)/);
        assert.equal(providerError.details?.method, "invoke");
        return true;
      },
    );
    await assert.rejects(
      async () => {
        for await (const _event of fixture.runtime.stream(request("p-empty", "m"))) {
          // unreachable
        }
      },
      (error: unknown) => {
        const providerError = expectProviderError(error, "invalid-request");
        assert.match(providerError.message, /does not support stream\(\)/);
        assert.equal(providerError.details?.method, "stream");
        return true;
      },
    );
    assert.equal(fixture.observations.length, 2);
    assert.deepEqual(
      fixture.observations.map((observation) => observation.labels?.outcome),
      ["error", "error"],
    );
    assert.equal(fixture.diagnostics.length, 2);
  });

  it("maps invoke timeout to timeout (retryable) and records error metrics, diagnostics and a warning", async () => {
    const fixture = runtimeFixture();
    fixture.setFactory((providerId) =>
      providerAdapter(providerId, {
        invoke() {
          return new Promise<ProviderResponse>(() => undefined);
        },
      }),
    );
    await fixture.runtime.createAdapter("p-hang");
    await assert.rejects(
      fixture.runtime.invoke(request("p-hang", "m-hang"), { timeoutMs: 20 }),
      (error: unknown) => {
        const providerError = expectProviderError(error, "timeout");
        assert.equal(providerError.retryable, true);
        assert.equal(providerError.details?.providerId, "p-hang");
        assert.equal(providerError.details?.modelId, "m-hang");
        assert.equal(providerError.details?.method, "invoke");
        return true;
      },
    );
    assert.equal(fixture.observations.length, 1);
    assert.equal(fixture.observations[0]?.labels?.outcome, "error");
    assert.equal(fixture.diagnostics.length, 1);
    const diagnostic = fixture.diagnostics[0]!;
    assert.equal(diagnostic.severity, "error");
    assert.equal(diagnostic.code, "NEXUS_PROVIDER");
    assert.equal(diagnostic.moduleId, "nexus.provider-runtime");
    assert.equal(diagnostic.context?.providerId, "p-hang");
    assert.equal(diagnostic.context?.modelId, "m-hang");
    assert.equal(diagnostic.context?.method, "invoke");
    assert.equal(diagnostic.context?.category, "timeout");
    assert.equal(diagnostic.error?.code, "NEXUS_PROVIDER");
    assert.ok(
      fixture.logs.some(
        (entry) =>
          entry.level === "warn" &&
          entry.message === "provider invoke failed" &&
          entry.fields?.category === "timeout",
      ),
    );
  });

  it("maps caller abort to cancelled and skips already-aborted calls", async () => {
    const fixture = runtimeFixture();
    fixture.setFactory((providerId) =>
      providerAdapter(providerId, {
        invoke() {
          return new Promise<ProviderResponse>(() => undefined);
        },
      }),
    );
    await fixture.runtime.createAdapter("p-hang");
    const controller = new AbortController();
    const pending = fixture.runtime.invoke(request("p-hang", "m"), { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, (error: unknown) => {
      const providerError = expectProviderError(error, "cancelled");
      assert.equal(providerError.retryable, false);
      return true;
    });
    assert.equal(fixture.observations[0]?.labels?.outcome, "error");
    assert.equal(fixture.diagnostics[0]?.context?.category, "cancelled");

    let called = 0;
    const pre = runtimeFixture();
    pre.setFactory((providerId) =>
      providerAdapter(providerId, {
        async invoke() {
          called += 1;
          return { content: "", finishReason: "stop" };
        },
      }),
    );
    await pre.runtime.createAdapter("p-pre");
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(
      pre.runtime.invoke(request("p-pre", "m"), { signal: aborted.signal }),
      (error: unknown) => {
        const providerError = expectProviderError(error, "cancelled");
        assert.equal(providerError.retryable, false);
        return true;
      },
    );
    assert.equal(called, 0, "already-aborted calls must not reach the adapter");
  });

  it("maps adapter failures to provider-failed with cause and keeps classified ProviderError instances", async () => {
    const root = new Error("socket closed");
    const fixture = runtimeFixture();
    fixture.setFactory((providerId) =>
      providerAdapter(providerId, {
        async invoke() {
          throw root;
        },
      }),
    );
    await fixture.runtime.createAdapter("p-fail");
    await assert.rejects(
      fixture.runtime.invoke(request("p-fail", "m-fail")),
      (error: unknown) => {
        const providerError = expectProviderError(error, "provider-failed");
        assert.equal(providerError.cause, root);
        assert.equal(providerError.retryable, false);
        return true;
      },
    );
    assert.equal(fixture.diagnostics[0]?.context?.category, "provider-failed");
    assert.equal(fixture.diagnostics[0]?.context?.modelId, "m-fail");
    assert.equal(fixture.observations[0]?.labels?.outcome, "error");

    const classified = new ProviderError("rate limited", {
      retryable: true,
      details: { category: "rate-limit" },
    });
    const classifiedFixture = runtimeFixture();
    classifiedFixture.setFactory((providerId) =>
      providerAdapter(providerId, {
        async invoke() {
          throw classified;
        },
      }),
    );
    await classifiedFixture.runtime.createAdapter("p-rate");
    await assert.rejects(
      classifiedFixture.runtime.invoke(request("p-rate", "m")),
      (error: unknown) => {
        assert.equal(error, classified, "classified ProviderError passes through unchanged");
        const providerError = expectProviderError(error, "rate-limit");
        assert.equal(providerError.retryable, true);
        return true;
      },
    );
    assert.equal(classifiedFixture.diagnostics[0]?.context?.category, "rate-limit");
  });

  it("maps stream timeout, cancellation and terminal stream errors", async () => {
    const timeoutFixture = runtimeFixture();
    timeoutFixture.setFactory((providerId) =>
      providerAdapter(providerId, {
        async *stream() {
          yield { type: "start" };
          await new Promise<void>(() => undefined);
        },
      }),
    );
    await timeoutFixture.runtime.createAdapter("p-stream-hang");
    const seenOnTimeout: string[] = [];
    await assert.rejects(
      async () => {
        for await (const event of timeoutFixture.runtime.stream(request("p-stream-hang", "m"), {
          timeoutMs: 20,
        })) {
          seenOnTimeout.push(event.type);
        }
      },
      (error: unknown) => {
        const providerError = expectProviderError(error, "timeout");
        assert.equal(providerError.retryable, true);
        assert.equal(providerError.details?.method, "stream");
        return true;
      },
    );
    assert.deepEqual(seenOnTimeout, ["start"]);
    assert.equal(timeoutFixture.observations[0]?.name, "nexus.provider.stream.duration");
    assert.equal(timeoutFixture.observations[0]?.labels?.outcome, "error");
    assert.equal(timeoutFixture.diagnostics[0]?.context?.method, "stream");

    const cancelFixture = runtimeFixture();
    cancelFixture.setFactory((providerId) =>
      providerAdapter(providerId, {
        async *stream() {
          yield { type: "start" };
          await new Promise<void>(() => undefined);
        },
      }),
    );
    await cancelFixture.runtime.createAdapter("p-stream-hang");
    const controller = new AbortController();
    const seenOnCancel: string[] = [];
    await assert.rejects(
      async () => {
        for await (const event of cancelFixture.runtime.stream(request("p-stream-hang", "m"), {
          signal: controller.signal,
        })) {
          seenOnCancel.push(event.type);
          if (event.type === "start") controller.abort();
        }
      },
      (error: unknown) => {
        const providerError = expectProviderError(error, "cancelled");
        assert.equal(providerError.retryable, false);
        assert.equal(providerError.details?.method, "stream");
        return true;
      },
    );
    assert.deepEqual(seenOnCancel, ["start"]);
    assert.equal(cancelFixture.diagnostics[0]?.context?.category, "cancelled");

    const streamErrorFixture = runtimeFixture();
    streamErrorFixture.setFactory((providerId) =>
      providerAdapter(providerId, {
        async *stream() {
          yield { type: "start" };
          yield { type: "error", error: { message: "busy", category: "unavailable" } };
        },
      }),
    );
    await streamErrorFixture.runtime.createAdapter("p-stream-err");
    const seenOnError: string[] = [];
    await assert.rejects(
      async () => {
        for await (const event of streamErrorFixture.runtime.stream(request("p-stream-err", "m"))) {
          seenOnError.push(event.type);
        }
      },
      (error: unknown) => {
        const providerError = expectProviderError(error, "unavailable");
        assert.equal(providerError.retryable, true);
        assert.equal(providerError.message, "busy");
        return true;
      },
    );
    assert.deepEqual(seenOnError, ["start"]);
    assert.equal(streamErrorFixture.observations[0]?.labels?.outcome, "error");
    assert.equal(streamErrorFixture.diagnostics[0]?.context?.category, "unavailable");
  });
});

// ===========================================================================
// Real registry integration and kernel module wrapper
// ===========================================================================

describe("Wave 02-B B1: real ProviderRegistry and kernel module wrapper", () => {
  it("works end-to-end over a real ProviderRegistry with a real adapter factory", async () => {
    const { events, types } = recordingEvents();
    const registry = new ProviderRegistry({ logger: silentLogger(), config: stubConfig(), events });
    const runtimeRegistry: ProviderRuntimeRegistry = registry;
    const createdConfigs: Array<Record<string, unknown>> = [];
    const createdContextIds: string[] = [];
    let disposeCount = 0;
    const factory: ProviderFactory = {
      providerId: "acme",
      create(config, context) {
        createdConfigs.push(config);
        createdContextIds.push(context.providerId);
        return providerAdapter("acme", {
          async listModels() {
            return [{ providerId: "acme", modelId: "m1", displayName: "Model One" }];
          },
          async invoke(req) {
            return { content: "pong:" + req.model.modelId, finishReason: "stop" };
          },
          async *stream() {
            yield { type: "start" };
            yield { type: "delta", text: "hi" };
            yield { type: "done", response: { content: "hi", finishReason: "stop" } };
          },
          dispose() {
            disposeCount += 1;
          },
        });
      },
    };
    const rejectingFactory: ProviderFactory = {
      providerId: "ahead",
      create() {
        return providerAdapter(
          "ahead",
          {
            dispose() {
              disposeCount += 1;
            },
          },
          { contractVersion: "1.2.0" },
        );
      },
    };
    registry.register(factory);
    registry.register(rejectingFactory);

    const runtime = new ProviderRuntime({ registry: runtimeRegistry });
    const adapter = await runtime.createAdapter("acme", { apiKey: "test" });
    assert.equal(adapter.descriptor.id, "acme");
    assert.deepEqual(createdConfigs, [{ apiKey: "test" }]);
    assert.deepEqual(createdContextIds, ["acme"]);
    assert.ok(types.includes("nexus.core.provider.created"));

    const models = await runtime.refreshModels("acme");
    assert.deepEqual(
      models.map((model) => model.modelId),
      ["m1"],
    );
    assert.equal((await runtime.invoke(request("acme", "m1"))).content, "pong:m1");
    await assert.rejects(
      runtime.invoke(request("acme", "not-listed")),
      (error: unknown) => {
        expectProviderError(error, "invalid-request");
        return true;
      },
    );
    const streamed: string[] = [];
    for await (const event of runtime.stream(request("acme", "m1"))) {
      streamed.push(event.type);
    }
    assert.deepEqual(streamed, ["start", "delta", "done"]);

    // The real ProviderRegistry contract gate still applies through ProviderRuntime.
    await assert.rejects(
      runtime.createAdapter("ahead"),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.name, "ContractError");
        assert.equal((error as { code?: string }).code, "NEXUS_CONTRACT");
        return true;
      },
    );
    assert.equal(runtime.hasAdapter("ahead"), false);
    assert.equal(disposeCount, 1, "the adapter rejected by the registry contract gate is disposed");

    assert.equal(await runtime.disposeAdapter("acme"), true);
    assert.equal(disposeCount, 2);
    assert.equal(runtime.hasAdapter("acme"), false);
    assert.equal(await runtime.disposeAdapter("acme"), false);
  });

  it("createProviderRuntimeModule registers the service on a real kernel and disposes adapters on stop", async () => {
    const kernel = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
    let disposed = 0;
    kernel.providers.register({
      providerId: "acme",
      create() {
        return providerAdapter("acme", {
          dispose() {
            disposed += 1;
          },
        });
      },
    });
    const runtime = new ProviderRuntime({ registry: kernel.providers });
    const module = createProviderRuntimeModule(runtime);
    assert.equal(PROVIDER_RUNTIME_MODULE_ID, "nexus.core.provider-runtime");
    assert.equal(PROVIDER_RUNTIME_SERVICE_KEY, "nexus.core.providerRuntime");
    assert.equal(module.descriptor.id, PROVIDER_RUNTIME_MODULE_ID);
    assert.equal(module.descriptor.version, "1.0.0");
    assert.deepEqual(module.descriptor.provides, [PROVIDER_RUNTIME_SERVICE_KEY]);
    assert.equal(kernel.services.has(PROVIDER_RUNTIME_SERVICE_KEY), false);

    kernel.register(module);
    await kernel.initialize();
    await kernel.start();
    assert.equal(kernel.services.has(PROVIDER_RUNTIME_SERVICE_KEY), true);
    assert.equal(kernel.services.get<ProviderRuntime>(PROVIDER_RUNTIME_SERVICE_KEY), runtime);
    assert.equal(kernel.moduleState(PROVIDER_RUNTIME_MODULE_ID), "active");
    assert.equal(kernel.state, "running");

    await runtime.createAdapter("acme");
    assert.equal(runtime.hasAdapter("acme"), true);
    await kernel.stop();
    assert.equal(disposed, 1, "kernel stop must call runtime.disposeAll()");
    assert.equal(runtime.hasAdapter("acme"), false);
    assert.equal(kernel.moduleState(PROVIDER_RUNTIME_MODULE_ID), "stopped");
    assert.equal(kernel.state, "stopped");
  });

  it("does not overwrite an existing nexus.core.providerRuntime service key on init", async () => {
    const kernel = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
    const sentinel = { sentinel: true };
    kernel.services.register(PROVIDER_RUNTIME_SERVICE_KEY, sentinel);
    const runtime = new ProviderRuntime({
      registry: {
        has: () => false,
        list: () => [],
        async create() {
          throw new Error("unused");
        },
      },
    });
    kernel.register(createProviderRuntimeModule(runtime));
    await kernel.initialize();
    assert.equal(kernel.services.get(PROVIDER_RUNTIME_SERVICE_KEY), sentinel);
    await kernel.stop();
    assert.equal(kernel.state, "stopped");
  });
});
