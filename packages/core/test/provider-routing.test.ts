import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CONTRACT_VERSION,
  ProviderError,
  ProviderEventTypes,
  type LogFields,
  type Logger,
  type NexusEvent,
  type ProviderAdapter,
  type ProviderContext,
  type ProviderDescriptor,
  type ProviderFactory,
  type ProviderRequest,
  type ProviderResponse,
} from "@nexus/contracts";
import {
  ProviderRuntime,
  createKernelComposition,
  getProviderRuntime,
  type ProviderRuntimeRegistry,
} from "@nexus/core";
import { createLogger } from "@nexus/infrastructure";

function silentLogger(): Logger {
  return createLogger({ level: "fatal", sinks: [() => undefined] });
}

interface WarnCall {
  message: string;
  fields?: LogFields;
}

class WarnLogger implements Logger {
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

class FakeRegistry implements ProviderRuntimeRegistry {
  readonly factories = new Map<string, ProviderFactory>();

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
    return await factory.create(config, context);
  }
}

const chatCapabilities: ProviderDescriptor["capabilities"] = [
  { id: "chat.completion", version: "1.0.0" },
  { id: "streaming", version: "1.0.0" },
];

function descriptor(id: string): ProviderDescriptor {
  return {
    id,
    name: "Provider " + id,
    version: "1.0.0",
    contractVersion: CONTRACT_VERSION,
    capabilities: chatCapabilities,
  };
}

interface ProviderSpec {
  models?: readonly string[];
  listFails?: () => boolean;
  invoke?: (request: ProviderRequest) => Promise<ProviderResponse>;
}

function registerProvider(registry: FakeRegistry, id: string, spec: ProviderSpec = {}): void {
  registry.register({
    providerId: id,
    create() {
      const adapter: ProviderAdapter = { descriptor: descriptor(id) };
      if (spec.models !== undefined || spec.listFails !== undefined) {
        adapter.listModels = async () => {
          if (spec.listFails?.() === true) throw new Error("catalog down for " + id);
          return (spec.models ?? []).map((modelId) => ({ providerId: id, modelId }));
        };
      }
      if (spec.invoke !== undefined) {
        adapter.invoke = spec.invoke;
      } else {
        adapter.invoke = async () => ({ content: "ok:" + id, finishReason: "stop" });
      }
      return adapter;
    },
  });
}

function isInvalidRequest(details?: Record<string, unknown>): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert.ok(error instanceof ProviderError, "expected ProviderError");
    assert.equal(error.code, "NEXUS_PROVIDER");
    assert.equal(error.details?.category, "invalid-request");
    if (details !== undefined) {
      for (const [key, value] of Object.entries(details)) {
        assert.deepEqual(error.details?.[key], value);
      }
    }
    return true;
  };
}

function makeRuntime(options: { defaultProvider?: string; logger?: Logger } = {}): {
  runtime: ProviderRuntime;
  registry: FakeRegistry;
} {
  const registry = new FakeRegistry();
  const runtime = new ProviderRuntime({ ...options, registry });
  return { runtime, registry };
}

function request(providerId: string, modelId: string): ProviderRequest {
  return { model: { providerId, modelId }, messages: [{ role: "user", content: "hello" }] };
}

describe("ProviderRuntime default provider selection", () => {
  it("applies a registered defaultProvider option and ignores an unknown one with a warning", () => {
    const registry = new FakeRegistry();
    registerProvider(registry, "acme");
    const configured = new ProviderRuntime({ registry, defaultProvider: "acme" });
    assert.equal(configured.defaultProvider(), "acme");

    const logger = new WarnLogger();
    const ignored = new ProviderRuntime({ registry, defaultProvider: "ghost", logger });
    assert.equal(ignored.defaultProvider(), undefined);
    assert.equal(logger.warnings.length, 1);
    assert.match(logger.warnings[0]?.message ?? "", /not registered/);
    assert.equal(logger.warnings[0]?.fields?.providerId, "ghost");
  });

  it("sets, clears and validates the default provider", () => {
    const { runtime, registry } = makeRuntime();
    registerProvider(registry, "acme");
    assert.equal(runtime.defaultProvider(), undefined);

    runtime.setDefaultProvider("acme");
    assert.equal(runtime.defaultProvider(), "acme");

    assert.throws(
      () => runtime.setDefaultProvider("ghost"),
      isInvalidRequest({ providerId: "ghost" }),
    );
    assert.throws(() => runtime.setDefaultProvider(""), isInvalidRequest({ providerId: "" }));
    assert.equal(runtime.defaultProvider(), "acme", "a rejected set leaves the previous default");

    runtime.setDefaultProvider(null);
    assert.equal(runtime.defaultProvider(), undefined);
    runtime.setDefaultProvider("acme");
    runtime.setDefaultProvider(undefined);
    assert.equal(runtime.defaultProvider(), undefined);
  });
});

describe("ProviderRuntime route resolution", () => {
  it("resolves undefined to the default provider's first listed model and rejects empty catalogs", async () => {
    const registry = new FakeRegistry();
    registerProvider(registry, "acme", { models: ["chat-small", "chat-large"] });
    const runtime = new ProviderRuntime({ registry, defaultProvider: "acme" });
    await runtime.createAdapter("acme");

    assert.throws(
      () => runtime.resolveRoute(),
      isInvalidRequest({ providerId: "acme" }),
      "an unrefreshed catalog must not resolve to an empty model id",
    );

    await runtime.refreshModels("acme");
    assert.deepEqual(runtime.resolveRoute(), { providerId: "acme", modelId: "chat-small" });

    const noDefault = makeRuntime();
    registerProvider(noDefault.registry, "acme", { models: ["chat-small"] });
    await noDefault.runtime.createAdapter("acme");
    await noDefault.runtime.refreshModels();
    assert.throws(
      () => noDefault.runtime.resolveRoute(),
      isInvalidRequest(),
      "no default provider configured",
    );
  });

  it("parses provider/model and provider/model@variant strings and ModelRef objects", async () => {
    const { runtime, registry } = makeRuntime();
    registerProvider(registry, "acme", { models: ["chat-small", "chat-large"] });
    await runtime.createAdapter("acme");
    await runtime.refreshModels("acme");

    assert.deepEqual(runtime.resolveRoute("acme/chat-large"), { providerId: "acme", modelId: "chat-large" });
    assert.deepEqual(runtime.resolveRoute("acme/chat-large@thinking"), {
      providerId: "acme",
      modelId: "chat-large",
      variant: "thinking",
    });
    assert.deepEqual(runtime.resolveRoute({ providerId: "acme", modelId: "chat-small", variant: "fast" }), {
      providerId: "acme",
      modelId: "chat-small",
      variant: "fast",
    });
    assert.deepEqual(runtime.resolveRoute({ providerId: "acme", modelId: "chat-small" }), {
      providerId: "acme",
      modelId: "chat-small",
    });

    for (const bad of ["", " ", "acme", "/chat-large", "acme/", "acme/chat@", "@acme/chat", "acme//chat", " acme/chat"]) {
      assert.throws(() => runtime.resolveRoute(bad), isInvalidRequest({ route: bad }), "route: " + JSON.stringify(bad));
    }
    assert.throws(() => runtime.resolveRoute("acme/chat large"), isInvalidRequest());
    assert.throws(() => runtime.resolveRoute(42 as unknown as string), isInvalidRequest());
    assert.throws(
      () => runtime.resolveRoute({ providerId: "acme", modelId: "chat-small", variant: "" }),
      isInvalidRequest(),
    );
    assert.throws(() => runtime.resolveRoute({ providerId: "", modelId: "chat-small" }), isInvalidRequest());
    assert.throws(() => runtime.resolveRoute({ providerId: "acme", modelId: "" }), isInvalidRequest());
  });

  it("validates registry membership and enforces the catalog only when it is non-empty", async () => {
    const { runtime, registry } = makeRuntime();
    registerProvider(registry, "acme", { models: ["chat-small"] });
    await runtime.createAdapter("acme");

    // Before refresh the provider catalog is empty: any non-empty model id is accepted.
    assert.deepEqual(runtime.resolveRoute("acme/anything"), { providerId: "acme", modelId: "anything" });

    await runtime.refreshModels("acme");
    assert.deepEqual(runtime.resolveRoute("acme/chat-small"), { providerId: "acme", modelId: "chat-small" });
    assert.throws(
      () => runtime.resolveRoute("acme/chat-large"),
      isInvalidRequest({ providerId: "acme", modelId: "chat-large", available: ["chat-small"] }),
    );

    assert.throws(
      () => runtime.resolveRoute("ghost/model"),
      isInvalidRequest({ providerId: "ghost", modelId: "model" }),
    );
    assert.throws(
      () => runtime.resolveRoute({ providerId: "ghost", modelId: "model" }),
      isInvalidRequest({ providerId: "ghost" }),
    );
  });

  it("keeps dispatch semantics: routing never bypasses the created-adapter requirement", async () => {
    const { runtime, registry } = makeRuntime({ defaultProvider: "acme" });
    registerProvider(registry, "acme");

    const route = runtime.resolveRoute("acme/m1");
    assert.deepEqual(route, { providerId: "acme", modelId: "m1" });
    await assert.rejects(
      () => runtime.invoke({ model: route, messages: [{ role: "user", content: "hello" }] }),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "invalid-request");
        assert.match(error.message, /createAdapter\("acme"\)/);
        return true;
      },
    );

    await runtime.createAdapter("acme");
    const response = await runtime.invoke({ model: route, messages: [{ role: "user", content: "hello" }] });
    assert.equal(response.content, "ok:acme");
  });
});

describe("ProviderRuntime routes and bulk refresh", () => {
  it("aggregates cached catalogs for providers with created adapters and returns copies", async () => {
    const { runtime, registry } = makeRuntime();
    registerProvider(registry, "acme", { models: ["chat-small", "chat-large"] });
    registerProvider(registry, "beta", { models: ["beta-one"] });
    registerProvider(registry, "unused", { models: ["never"] });

    assert.deepEqual(runtime.routes(), []);

    await runtime.createAdapter("acme");
    await runtime.refreshModels("acme");
    assert.deepEqual(runtime.routes(), [
      {
        providerId: "acme",
        models: [
          { providerId: "acme", modelId: "chat-small" },
          { providerId: "acme", modelId: "chat-large" },
        ],
      },
    ]);

    await runtime.createAdapter("beta");
    const aggregated = runtime.routes();
    assert.deepEqual(
      aggregated.map((route) => route.providerId),
      ["acme", "beta"],
      "registry order, only providers with created adapters",
    );
    assert.deepEqual(aggregated[1], { providerId: "beta", models: [] });
    await runtime.refreshModels("beta");
    assert.deepEqual(runtime.routes()[1], {
      providerId: "beta",
      models: [{ providerId: "beta", modelId: "beta-one" }],
    });

    const first = runtime.routes()[0];
    assert.ok(first !== undefined);
    (first.models as unknown as unknown[])[0] = { providerId: "acme", modelId: "tampered" };
    assert.equal(runtime.routes()[0]?.models[0]?.modelId, "chat-small");

    await runtime.disposeAdapter("acme");
    assert.deepEqual(runtime.routes().map((route) => route.providerId), ["beta"]);
  });

  it("refreshes every created adapter, counting successes and collecting failures", async () => {
    const { runtime, registry } = makeRuntime();
    let badFails = true;
    registerProvider(registry, "ok", { models: ["ok-model"] });
    registerProvider(registry, "bad", { models: ["bad-model"], listFails: () => badFails });
    registerProvider(registry, "plain", {});
    await runtime.createAdapter("ok");
    await runtime.createAdapter("bad");
    await runtime.createAdapter("plain");

    const refreshed = await runtime.refreshAllModels();
    assert.equal(refreshed, 2, "ok and plain count as refreshed; bad is collected");
    assert.deepEqual(runtime.listModels("ok"), [{ providerId: "ok", modelId: "ok-model" }]);
    assert.deepEqual(runtime.listModels("bad"), []);
    const errors = runtime.refreshErrors();
    assert.equal(errors.length, 1);
    assert.equal(errors[0]?.providerId, "bad");
    assert.ok(errors[0]?.error instanceof ProviderError);
    assert.equal(errors[0]?.error.details?.category, "provider-failed");
    assert.match(errors[0]?.error.message ?? "", /catalog down for bad/);

    // Errors are copies of the last sweep and reset on the next sweep.
    badFails = false;
    const second = await runtime.refreshAllModels();
    assert.equal(second, 3);
    assert.deepEqual(runtime.refreshErrors(), []);
    assert.deepEqual(runtime.listModels("bad"), [{ providerId: "bad", modelId: "bad-model" }]);
  });
});

describe("Wave 02-E composition provider event wiring", () => {
  function providerWithInvoke(id: string): ProviderFactory {
    return {
      providerId: id,
      create() {
        const adapter: ProviderAdapter = {
          descriptor: {
            id,
            name: "Provider " + id,
            version: "1.0.0",
            contractVersion: "1.1.0",
            capabilities: [{ id: "chat.completion", version: "1.0.0" }],
          },
          async invoke() {
            return { content: "ok:" + id, finishReason: "stop" };
          },
        };
        return adapter;
      },
    };
  }

  function captureProviderEvents(kernel: ReturnType<typeof createKernelComposition>): string[] {
    const seen: string[] = [];
    kernel.events.on(ProviderEventTypes.RequestStarted, (event: NexusEvent) => {
      seen.push(event.type);
    });
    kernel.events.on(ProviderEventTypes.RequestCompleted, (event: NexusEvent) => {
      seen.push(event.type);
    });
    return seen;
  }

  it("emits nexus.provider.request.started/completed on the kernel-owned runtime by default", async () => {
    const kernel = createKernelComposition({ logger: silentLogger(), configOptions: { env: {} } });
    assert.equal(getProviderRuntime(kernel), kernel.providerRuntime);
    const seen = captureProviderEvents(kernel);
    kernel.providers.register(providerWithInvoke("echo.events"));
    await kernel.providerRuntime.createAdapter("echo.events");

    const response = await kernel.providerRuntime.invoke(request("echo.events", "m1"));
    assert.equal(response.content, "ok:echo.events");
    assert.deepEqual(seen, [ProviderEventTypes.RequestStarted, ProviderEventTypes.RequestCompleted]);
    assert.equal(getProviderRuntime(kernel), kernel.providerRuntime);
    await kernel.stop();
  });

  it("emits nothing when providerEvents is disabled", async () => {
    const kernel = createKernelComposition({
      logger: silentLogger(),
      configOptions: { env: {} },
      providerEvents: false,
    });
    const seen = captureProviderEvents(kernel);
    kernel.providers.register(providerWithInvoke("echo.quiet"));
    await kernel.providerRuntime.createAdapter("echo.quiet");

    const response = await kernel.providerRuntime.invoke(request("echo.quiet", "m1"));
    assert.equal(response.content, "ok:echo.quiet");
    assert.deepEqual(seen, []);
    await kernel.stop();
  });
});
