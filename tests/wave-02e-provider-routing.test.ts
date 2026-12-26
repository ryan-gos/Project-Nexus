import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ProviderError,
  type LogFields,
  type Logger,
  type ProviderAdapter,
  type ProviderContext,
  type ProviderDescriptor,
  type ProviderFactory,
  type ProviderRequest,
  type ProviderResponse,
  type ProviderStreamEvent,
} from "@nexus/contracts";
import { ProviderRuntime, type ProviderRuntimeRegistry } from "@nexus/core";

class WarnLogger implements Logger {
  readonly level = "trace" as const;
  readonly warnings: { message: string; fields?: LogFields }[] = [];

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

interface ProviderSpec {
  models?: readonly string[];
  listFails?: () => boolean;
  invoke?: (request: ProviderRequest) => Promise<ProviderResponse>;
  stream?: (request: ProviderRequest) => AsyncIterable<ProviderStreamEvent>;
}

class FakeRegistry implements ProviderRuntimeRegistry {
  readonly factories = new Map<string, ProviderFactory>();
  private readonly specs = new Map<string, ProviderSpec>();

  register(id: string, spec: ProviderSpec = {}): void {
    this.specs.set(id, spec);
    const factory: ProviderFactory = {
      providerId: id,
      create: () => this.createAdapter(id),
    };
    this.factories.set(id, factory);
  }

  unregister(id: string): boolean {
    this.specs.delete(id);
    return this.factories.delete(id);
  }

  private createAdapter(id: string): ProviderAdapter {
    const spec = this.specs.get(id) ?? {};
    const descriptor: ProviderDescriptor = {
      id,
      name: "Provider " + id,
      version: "1.0.0",
      contractVersion: "1.1.0",
      capabilities: [{ id: "chat.completion", version: "1.0.0" }],
    };
    const adapter: ProviderAdapter = {
      descriptor,
      invoke:
        spec.invoke ??
        (async () => ({ content: "ok:" + id, finishReason: "stop" })),
    };
    if (spec.models !== undefined || spec.listFails !== undefined) {
      adapter.listModels = async () => {
        if (spec.listFails?.() === true) throw new Error("catalog down for " + id);
        return (spec.models ?? []).map((modelId) => ({ providerId: id, modelId }));
      };
    }
    if (spec.stream !== undefined) {
      adapter.stream = spec.stream;
    } else {
      adapter.stream = async function* (request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
        yield { type: "start", model: { ...request.model } };
        yield { type: "done", response: { content: "ok:" + id, finishReason: "stop" } };
      };
    }
    return adapter;
  }

  has(providerId: string): boolean {
    return this.factories.has(providerId);
  }

  list(): string[] {
    return [...this.factories.keys()];
  }

  async create(providerId: string, _config: Record<string, unknown> = {}): Promise<ProviderAdapter> {
    const factory = this.factories.get(providerId);
    if (factory === undefined) {
      throw new ProviderError('Provider "' + providerId + '" is not registered', {
        details: { category: "invalid-request", providerId },
      });
    }
    return await factory.create({}, {} as ProviderContext);
  }
}

function expectInvalidRequest(details: Record<string, unknown> = {}): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert.ok(error instanceof ProviderError, "expected ProviderError");
    assert.equal(error.code, "NEXUS_PROVIDER");
    assert.equal(error.details?.category, "invalid-request");
    for (const [key, value] of Object.entries(details)) {
      assert.deepEqual(error.details?.[key], value, "details." + key);
    }
    return true;
  };
}

function request(providerId: string, modelId: string): ProviderRequest {
  return { model: { providerId, modelId }, messages: [{ role: "user", content: "hello" }] };
}

function makeRuntime(options: { defaultProvider?: string; logger?: Logger } = {}): {
  runtime: ProviderRuntime;
  registry: FakeRegistry;
} {
  const registry = new FakeRegistry();
  const runtime = new ProviderRuntime({ ...options, registry });
  return { runtime, registry };
}

describe("Wave 02-E provider routing: default provider", () => {
  it("applies a registered defaultProvider option and ignores an unknown id with a warning", () => {
    const registry = new FakeRegistry();
    registry.register("acme");
    const configured = new ProviderRuntime({ registry, defaultProvider: "acme" });
    assert.equal(configured.defaultProvider(), "acme");

    const logger = new WarnLogger();
    const ignored = new ProviderRuntime({ registry, defaultProvider: "ghost", logger });
    assert.equal(ignored.defaultProvider(), undefined);
    assert.equal(logger.warnings.length, 1);
    assert.equal(logger.warnings[0]?.fields?.providerId, "ghost");
    assert.match(logger.warnings[0]?.message ?? "", /not registered/);

    const emptyLogger = new WarnLogger();
    const empty = new ProviderRuntime({ registry, defaultProvider: "  ", logger: emptyLogger });
    assert.equal(empty.defaultProvider(), undefined);
    assert.equal(emptyLogger.warnings.length, 1);
  });

  it("sets, clears and validates the default provider", () => {
    const { runtime, registry } = makeRuntime();
    registry.register("acme");
    assert.equal(runtime.defaultProvider(), undefined);

    runtime.setDefaultProvider("acme");
    assert.equal(runtime.defaultProvider(), "acme");

    assert.throws(() => runtime.setDefaultProvider("ghost"), expectInvalidRequest({ providerId: "ghost" }));
    assert.throws(() => runtime.setDefaultProvider(""), expectInvalidRequest({ providerId: "" }));
    assert.throws(() => runtime.setDefaultProvider("   "), expectInvalidRequest({ providerId: "   " }));
    assert.equal(runtime.defaultProvider(), "acme", "a rejected set leaves the previous default");

    runtime.setDefaultProvider(null);
    assert.equal(runtime.defaultProvider(), undefined);
    runtime.setDefaultProvider("acme");
    runtime.setDefaultProvider(undefined);
    assert.equal(runtime.defaultProvider(), undefined);
  });
});

describe("Wave 02-E provider routing: resolveRoute", () => {
  it("resolves undefined only with a default provider and a non-empty catalog", async () => {
    const { runtime, registry } = makeRuntime();
    registry.register("acme", { models: ["chat-small", "chat-large"] });
    await runtime.createAdapter("acme");
    await runtime.refreshModels("acme");

    assert.throws(() => runtime.resolveRoute(), expectInvalidRequest(), "no default provider");

    runtime.setDefaultProvider("acme");
    assert.deepEqual(runtime.resolveRoute(), { providerId: "acme", modelId: "chat-small" });

    const emptyRegistry = new FakeRegistry();
    emptyRegistry.register("acme", { models: ["chat-small"] });
    const emptyCatalog = new ProviderRuntime({ registry: emptyRegistry, defaultProvider: "acme" });
    assert.equal(emptyCatalog.defaultProvider(), "acme");
    await emptyCatalog.createAdapter("acme");
    assert.throws(
      () => emptyCatalog.resolveRoute(),
      expectInvalidRequest({ providerId: "acme" }),
      "an unrefreshed catalog must not synthesize an empty model id",
    );
    await emptyCatalog.refreshModels("acme");
    assert.deepEqual(emptyCatalog.resolveRoute(), { providerId: "acme", modelId: "chat-small" });
  });

  it("parses provider/model, provider/model@variant and ModelRef routes", async () => {
    const { runtime, registry } = makeRuntime();
    registry.register("acme", { models: ["chat-small", "chat-large"] });
    await runtime.createAdapter("acme");
    await runtime.refreshModels("acme");

    assert.deepEqual(runtime.resolveRoute("acme/chat-large"), {
      providerId: "acme",
      modelId: "chat-large",
    });
    assert.deepEqual(runtime.resolveRoute("acme/chat-large@thinking"), {
      providerId: "acme",
      modelId: "chat-large",
      variant: "thinking",
    });
    assert.deepEqual(runtime.resolveRoute({ providerId: "acme", modelId: "chat-small" }), {
      providerId: "acme",
      modelId: "chat-small",
    });
    assert.deepEqual(
      runtime.resolveRoute({ providerId: "acme", modelId: "chat-small", variant: "fast" }),
      { providerId: "acme", modelId: "chat-small", variant: "fast" },
    );

    // With an empty catalog the last "@" in the model segment is the variant split.
    const unlisted = makeRuntime();
    unlisted.registry.register("acme");
    assert.deepEqual(unlisted.runtime.resolveRoute("acme/model@v1@v2"), {
      providerId: "acme",
      modelId: "model@v1",
      variant: "v2",
    });
  });

  it("rejects malformed route strings, empty/whitespace segments and invalid ModelRefs", async () => {
    const { runtime, registry } = makeRuntime();
    registry.register("acme", { models: ["chat-small"] });
    await runtime.createAdapter("acme");
    await runtime.refreshModels("acme");

    const malformed = [
      "",
      " ",
      "acme",
      "/chat-small",
      "acme/",
      "acme/chat@",
      "@acme/chat",
      "acme//chat",
      " acme/chat-small",
      "acme/chat-small ",
      "acme/chat small",
      "acme /chat-small",
      "acme/chat-small/extra",
    ];
    for (const route of malformed) {
      assert.throws(
        () => runtime.resolveRoute(route),
        expectInvalidRequest({ route }),
        "malformed route: " + JSON.stringify(route),
      );
    }
    assert.throws(() => runtime.resolveRoute(42 as unknown as string), expectInvalidRequest());
    assert.throws(() => runtime.resolveRoute(null as unknown as string), expectInvalidRequest());

    for (const bad of [
      { providerId: "", modelId: "chat-small" },
      { providerId: "  ", modelId: "chat-small" },
      { providerId: "acme", modelId: "" },
      { providerId: "acme", modelId: "  " },
      { providerId: "acme", modelId: "chat-small", variant: "" },
      { providerId: "acme", modelId: "chat-small", variant: "  " },
    ]) {
      assert.throws(() => runtime.resolveRoute(bad), expectInvalidRequest(), "bad ModelRef " + JSON.stringify(bad));
    }
  });

  it("requires registry membership and enforces the catalog only when non-empty", async () => {
    const { runtime, registry } = makeRuntime();
    registry.register("acme", { models: ["chat-small", "chat-large"] });
    await runtime.createAdapter("acme");

    // Before refresh the catalog is empty, so any non-empty model id is accepted.
    assert.deepEqual(runtime.resolveRoute("acme/anything"), {
      providerId: "acme",
      modelId: "anything",
    });

    await runtime.refreshModels("acme");
    assert.deepEqual(runtime.resolveRoute("acme/chat-large"), {
      providerId: "acme",
      modelId: "chat-large",
    });
    assert.throws(
      () => runtime.resolveRoute("acme/missing-model"),
      expectInvalidRequest({
        providerId: "acme",
        modelId: "missing-model",
        available: ["chat-small", "chat-large"],
      }),
    );

    assert.throws(
      () => runtime.resolveRoute("ghost/model"),
      expectInvalidRequest({ providerId: "ghost", modelId: "model" }),
    );
    assert.throws(
      () => runtime.resolveRoute({ providerId: "ghost", modelId: "model" }),
      expectInvalidRequest({ providerId: "ghost" }),
    );
  });

  it("does not bypass the created-adapter requirement for invoke and stream", async () => {
    const { runtime, registry } = makeRuntime({ defaultProvider: "acme" });
    registry.register("acme");
    const route = runtime.resolveRoute("acme/m1");
    assert.deepEqual(route, { providerId: "acme", modelId: "m1" });

    await assert.rejects(
      () => runtime.invoke({ model: route, messages: [{ role: "user", content: "hello" }] }),
      expectInvalidRequest({ providerId: "acme", method: "invoke" }),
    );
    await assert.rejects(async () => {
      for await (const _event of runtime.stream({ model: route, messages: [{ role: "user", content: "hello" }] })) {
        // no events expected
      }
    }, expectInvalidRequest({ providerId: "acme", method: "stream" }));

    await runtime.createAdapter("acme");
    const response = await runtime.invoke({ model: route, messages: [{ role: "user", content: "hello" }] });
    assert.equal(response.content, "ok:acme");
    const types: string[] = [];
    for await (const event of runtime.stream({
      model: route,
      messages: [{ role: "user", content: "hello" }],
    })) {
      types.push(event.type);
    }
    assert.deepEqual(types, ["start", "done"]);
  });
});

describe("Wave 02-E provider routing: routes and bulk refresh", () => {
  it("aggregates created adapters in registry order and returns defensive copies", async () => {
    const { runtime, registry } = makeRuntime();
    registry.register("alpha", { models: ["a-one", "a-two"] });
    registry.register("beta", { models: ["b-one"] });
    registry.register("unused", { models: ["never"] });
    registry.register("gamma");

    assert.deepEqual(runtime.routes(), []);

    await runtime.createAdapter("beta");
    await runtime.createAdapter("alpha");
    await runtime.refreshModels("alpha");

    const aggregated = runtime.routes();
    assert.deepEqual(
      aggregated.map((entry) => entry.providerId),
      ["alpha", "beta"],
      "registry order, only providers with created adapters",
    );
    assert.deepEqual(aggregated[0], {
      providerId: "alpha",
      models: [
        { providerId: "alpha", modelId: "a-one" },
        { providerId: "alpha", modelId: "a-two" },
      ],
    });
    assert.deepEqual(aggregated[1], { providerId: "beta", models: [] });

    (aggregated[0]?.models as unknown as unknown[])[0] = { providerId: "alpha", modelId: "tampered" };
    aggregated.push({ providerId: "injected", models: [] });
    assert.equal(runtime.routes()[0]?.models[0]?.modelId, "a-one", "returned models are copies");
    assert.deepEqual(runtime.routes().map((entry) => entry.providerId), ["alpha", "beta"]);

    await runtime.refreshModels("beta");
    assert.deepEqual(runtime.routes()[1], {
      providerId: "beta",
      models: [{ providerId: "beta", modelId: "b-one" }],
    });

    // Unregistering a provider hides it from routes() even though its adapter still exists.
    registry.unregister("beta");
    assert.deepEqual(runtime.routes().map((entry) => entry.providerId), ["alpha"]);
    await runtime.disposeAdapter("alpha");
    assert.deepEqual(runtime.routes(), []);
  });

  it("refreshAllModels counts successes, collects failures and resets refreshErrors per sweep", async () => {
    const { runtime, registry } = makeRuntime();
    let badFails = true;
    registry.register("good", { models: ["good-model"] });
    registry.register("bad", { models: ["bad-model"], listFails: () => badFails });
    registry.register("plain");
    registry.register("not-created", { models: ["ignored"] });

    await runtime.createAdapter("good");
    await runtime.createAdapter("bad");
    await runtime.createAdapter("plain");

    const first = await runtime.refreshAllModels();
    assert.equal(first, 2, "good and plain (no listModels) count as refreshed; bad is collected");
    assert.deepEqual(runtime.listModels("good"), [{ providerId: "good", modelId: "good-model" }]);
    assert.deepEqual(runtime.listModels("plain"), []);
    assert.deepEqual(runtime.listModels("bad"), [], "failed refresh leaves no models");
    assert.deepEqual(runtime.listModels("not-created"), [], "providers without adapters are not refreshed");

    const errors = runtime.refreshErrors();
    assert.equal(errors.length, 1);
    assert.equal(errors[0]?.providerId, "bad");
    assert.ok(errors[0]?.error instanceof ProviderError);
    assert.equal(errors[0]?.error.code, "NEXUS_PROVIDER");
    assert.equal(errors[0]?.error.details?.category, "provider-failed");
    assert.match(errors[0]?.error.message ?? "", /catalog down for bad/);

    // refreshErrors() returns copies; mutating them does not change the runtime state.
    errors.length = 0;
    assert.equal(runtime.refreshErrors().length, 1);

    badFails = false;
    const second = await runtime.refreshAllModels();
    assert.equal(second, 3);
    assert.deepEqual(runtime.refreshErrors(), []);
    assert.deepEqual(runtime.listModels("bad"), [{ providerId: "bad", modelId: "bad-model" }]);
  });
});
