import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CONTRACT_VERSION,
  ConflictError,
  ContractError,
  CoreEventTypes,
  NotFoundError,
  ProviderError,
  ValidationError,
  type NexusEvent,
  type ProviderAdapter,
  type ProviderContext,
  type ProviderDescriptor,
} from "@nexus/contracts";
import { CapabilitySet, NexusKernel } from "@nexus/core";
import { createLogger } from "@nexus/infrastructure";

function silentLogger() {
  return createLogger({ level: "fatal", sinks: [() => undefined] });
}

function adapterOf(id: string, overrides: Partial<ProviderDescriptor> = {}): ProviderAdapter {
  return {
    descriptor: {
      id,
      name: "Echo Provider",
      version: "1.0.0",
      contractVersion: CONTRACT_VERSION,
      capabilities: [
        { id: "chat.completion", version: "1.2.0" },
        { id: "embed", version: "1.0.0", optional: true },
      ],
      ...overrides,
    },
  };
}

describe("ProviderRegistry", () => {
  it("registers factories and creates adapters with an isolated context", async () => {
    const kernel = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
    const events: string[] = [];
    kernel.events.on("nexus.core.provider.**", (event: NexusEvent) => {
      events.push(event.type);
    });

    let capturedContext: ProviderContext | undefined;
    let capturedConfig: Record<string, unknown> | undefined;
    kernel.providers.register({
      providerId: "echo",
      create(config, context) {
        capturedConfig = config;
        capturedContext = context;
        return adapterOf("echo");
      },
    });

    assert.equal(kernel.providers.has("echo"), true);
    assert.deepEqual(kernel.providers.list(), ["echo"]);
    const adapter = await kernel.providers.create("echo", { model: "small" });
    assert.equal(adapter.descriptor.id, "echo");
    assert.deepEqual(capturedConfig, { model: "small" });
    assert.equal(capturedContext?.providerId, "echo");
    assert.equal(capturedContext?.events, kernel.events);
    assert.equal(capturedContext?.config, kernel.config);
    assert.equal(typeof capturedContext?.logger.info, "function");
    assert.deepEqual(events, [CoreEventTypes.ProviderRegistered, CoreEventTypes.ProviderCreated]);
  });

  it("rejects invalid, duplicate and unknown providers", async () => {
    const kernel = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
    kernel.providers.register({ providerId: "echo", create: () => adapterOf("echo") });
    assert.throws(() => kernel.providers.register({ providerId: "echo", create: () => adapterOf("echo") }), ConflictError);
    assert.throws(() => kernel.providers.register({ providerId: "Bad Id", create: () => adapterOf("x") }), ValidationError);
    await assert.rejects(() => kernel.providers.create("missing"), NotFoundError);
    assert.equal(kernel.providers.unregister("echo"), true);
    assert.equal(kernel.providers.unregister("echo"), false);
    assert.equal(kernel.providers.has("echo"), false);
  });

  it("validates the factory contract and adapter descriptor fields", async () => {
    const kernel = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
    assert.throws(
      () => kernel.providers.register({ providerId: "nocreate" } as never),
      ValidationError,
    );
    assert.equal(kernel.providers.has("nocreate"), false);

    kernel.providers.register({ providerId: "noname", create: () => adapterOf("noname", { name: "  " }) });
    await assert.rejects(
      () => kernel.providers.create("noname"),
      (error: unknown) => error instanceof ProviderError && /declare a name/.test(error.message),
    );

    kernel.providers.register({ providerId: "noversion", create: () => adapterOf("noversion", { version: "" }) });
    await assert.rejects(
      () => kernel.providers.create("noversion"),
      (error: unknown) => error instanceof ProviderError && /declare a version/.test(error.message),
    );
  });

  it("wraps factory failures and validates adapter descriptors", async () => {
    const kernel = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
    kernel.providers.register({
      providerId: "broken",
      create() {
        throw new Error("no credentials");
      },
    });
    await assert.rejects(
      () => kernel.providers.create("broken"),
      (error: unknown) => error instanceof ProviderError && /no credentials/.test(error.message),
    );

    kernel.providers.register({ providerId: "mismatch", create: () => adapterOf("other") });
    await assert.rejects(
      () => kernel.providers.create("mismatch"),
      (error: unknown) => error instanceof ProviderError && /adapter for/.test(error.message),
    );

    kernel.providers.register({
      providerId: "future",
      create: () => adapterOf("future", { contractVersion: "2.0.0" }),
    });
    await assert.rejects(() => kernel.providers.create("future"), ContractError);

    kernel.providers.register({
      providerId: "dupcap",
      create: () =>
        adapterOf("dupcap", {
          capabilities: [
            { id: "chat", version: "1.0.0" },
            { id: "chat", version: "1.0.0" },
          ],
        }),
    });
    await assert.rejects(
      () => kernel.providers.create("dupcap"),
      (error: unknown) => error instanceof ConflictError,
    );
  });

  it("rejects adapters without a capability array or with invalid capability entries", async () => {
    const kernel = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
    kernel.providers.register({
      providerId: "nocaps",
      create: () =>
        ({
          descriptor: {
            id: "nocaps",
            name: "No Caps",
            version: "1.0.0",
            contractVersion: CONTRACT_VERSION,
          },
        }) as unknown as ProviderAdapter,
    });
    await assert.rejects(
      () => kernel.providers.create("nocaps"),
      (error: unknown) => error instanceof ProviderError && /declare capabilities/.test(error.message),
    );

    kernel.providers.register({
      providerId: "badcap",
      create: () => adapterOf("badcap", { capabilities: [null as never] }),
    });
    await assert.rejects(
      () => kernel.providers.create("badcap"),
      (error: unknown) =>
        error instanceof ValidationError && /Capability descriptor must be an object/.test(error.message),
    );
  });

  it("disposes adapters that are rejected after creation", async () => {
    const kernel = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
    let disposed = 0;
    kernel.providers.register({
      providerId: "future",
      create: () => ({
        ...adapterOf("future", { contractVersion: "2.0.0" }),
        dispose() {
          disposed += 1;
        },
      }),
    });
    await assert.rejects(() => kernel.providers.create("future"), ContractError);
    assert.equal(disposed, 1);
  });
});

describe("CapabilitySet", () => {
  it("detects capabilities and enforces minimum versions", () => {
    const capabilities = new CapabilitySet([
      { id: "chat.completion", version: "1.2.0" },
      { id: "tools", version: "2.0.0" },
    ]);
    assert.equal(capabilities.capabilities.length, 2);
    assert.equal(capabilities.supports("chat.completion"), true);
    assert.equal(capabilities.supports("chat.completion", "1.2.0"), true);
    assert.equal(capabilities.supports("chat.completion", "1.3.0"), false);
    assert.equal(capabilities.supports("chat.completion", "2.0.0"), false);
    assert.equal(capabilities.supports("tools", "2.0.0"), true);
    assert.equal(capabilities.supports("missing"), false);
    assert.equal(capabilities.supports("chat.completion", "bad"), false);
    assert.doesNotThrow(() => capabilities.require("tools", "2.0.0"));
    assert.throws(() => capabilities.require("chat.completion", "1.3.0"), ProviderError);
    assert.throws(() => capabilities.require("missing"), ProviderError);
  });

  it("validates capability descriptors", () => {
    assert.throws(() => new CapabilitySet([{ id: "", version: "1.0.0" } as never]), ValidationError);
    assert.throws(() => new CapabilitySet("nope" as never), ValidationError);
    assert.throws(() => new CapabilitySet([null as never]), ValidationError);
    assert.throws(() => new CapabilitySet([{ id: "x", version: "1.0" as never }]), ValidationError);
    assert.throws(
      () =>
        new CapabilitySet([
          { id: "x", version: "1.0.0" },
          { id: "x", version: "1.0.0" },
        ]),
      ConflictError,
    );
  });
});
