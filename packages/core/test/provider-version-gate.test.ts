import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CONTRACT_VERSION,
  ContractError,
  ContractRegistry,
  CoreEventTypes,
  ErrorCodes,
  type NexusEvent,
  type ProviderAdapter,
} from "@nexus/contracts";
import { NexusKernel } from "@nexus/core";
import { createLogger } from "@nexus/infrastructure";

function silentLogger() {
  return createLogger({ level: "fatal", sinks: [() => undefined] });
}

function adapterWithContract(
  id: string,
  contractVersion: unknown,
  hooks: { onDispose?: () => void } = {},
): ProviderAdapter {
  return {
    descriptor: {
      id,
      name: "Gate Provider",
      version: "1.0.0",
      contractVersion: contractVersion as ProviderAdapter["descriptor"]["contractVersion"],
      capabilities: [{ id: "chat.completion", version: "1.0.0" }],
    },
    dispose() {
      hooks.onDispose?.();
    },
  };
}

describe("ProviderRegistry domain contract version gate", () => {
  it("accepts adapters declaring 1.0.0 and the additive 1.1.0 provider minor", async () => {
    assert.equal(CONTRACT_VERSION, "1.0.0", "global CONTRACT_VERSION must not be bumped");
    assert.equal(ContractRegistry.provider, "1.1.0", "provider domain contract must be 1.1.0");

    const kernel = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
    const events: string[] = [];
    kernel.events.on("nexus.core.provider.**", (event: NexusEvent) => {
      events.push(event.type);
    });

    kernel.providers.register({
      providerId: "provider-base",
      create: () => adapterWithContract("provider-base", "1.0.0"),
    });
    let minorDisposed = 0;
    kernel.providers.register({
      providerId: "provider-minor",
      create: () =>
        adapterWithContract("provider-minor", "1.1.0", {
          onDispose: () => {
            minorDisposed += 1;
          },
        }),
    });

    const base = await kernel.providers.create("provider-base");
    assert.equal(base.descriptor.contractVersion, "1.0.0");
    const minor = await kernel.providers.create("provider-minor");
    assert.equal(minor.descriptor.contractVersion, "1.1.0");
    assert.equal(minorDisposed, 0, "accepted adapters must not be disposed");

    assert.equal(events.filter((type) => type === CoreEventTypes.ProviderCreated).length, 2);
    assert.equal(events.filter((type) => type === CoreEventTypes.ProviderRegistered).length, 2);
  });

  it("rejects incompatible contract versions with domain details and disposes every rejected adapter", async () => {
    const kernel = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
    const events: string[] = [];
    kernel.events.on("nexus.core.provider.**", (event: NexusEvent) => {
      events.push(event.type);
    });

    const cases: Array<[string | undefined, string, string]> = [
      ["2.0.0", "major-mismatch", "2.0.0"],
      ["1.2.0", "consumer-ahead", "1.2.0"],
      ["0.9.0", "provider-behind", "0.9.0"],
      ["1.0.5", "unsupported", "1.0.5"],
      ["1.0", "invalid-version", "1.0"],
      ["", "invalid-version", ""],
      [undefined, "invalid-version", "<missing>"],
    ];

    for (const [index, [provided, reason, providedLabel]] of cases.entries()) {
      const providerId = "provider-gate-" + index;
      let disposed = 0;
      kernel.providers.register({
        providerId,
        create: () =>
          adapterWithContract(providerId, provided, {
            onDispose: () => {
              disposed += 1;
            },
          }),
      });
      await assert.rejects(
        () => kernel.providers.create(providerId),
        (error: unknown) => {
          if (!(error instanceof ContractError)) return false;
          assert.equal(error.code, ErrorCodes.CONTRACT);
          assert.equal(error.name, "ContractError");
          assert.deepEqual(error.details, {
            domain: "provider",
            compatible: false,
            reason,
            providedVersion: providedLabel,
            hostVersion: "1.1.0",
            minSupportedVersion: "1.0.0",
          });
          assert.match(error.message, /provider/);
          assert.match(error.message, /1\.1\.0/);
          assert.match(error.message, new RegExp(reason));
          if (providedLabel.length > 0) {
            assert.match(error.message, new RegExp(providedLabel.replace(/\./g, "\\.")));
          }
          return true;
        },
      );
      assert.equal(disposed, 1, "rejected adapter must be disposed exactly once (" + providedLabel + ")");
    }

    assert.equal(
      events.filter((type) => type === CoreEventTypes.ProviderCreated).length,
      0,
      "ProviderCreated must never be emitted for rejected adapters",
    );
    assert.equal(events.filter((type) => type === CoreEventTypes.ProviderRegistered).length, cases.length);
  });

  it("does not leak adapters or events when accepted and rejected providers are mixed", async () => {
    const kernel = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
    const events: string[] = [];
    kernel.events.on("nexus.core.provider.**", (event: NexusEvent) => {
      events.push(event.type);
    });

    const disposed: string[] = [];
    for (const [providerId, contractVersion] of [
      ["accepted-old", "1.0.0"],
      ["accepted-new", "1.1.0"],
      ["rejected-major", "2.0.0"],
      ["rejected-ahead", "1.2.0"],
      ["rejected-behind", "0.9.0"],
    ] as Array<[string, string]>) {
      kernel.providers.register({
        providerId,
        create: () =>
          adapterWithContract(providerId, contractVersion, {
            onDispose: () => {
              disposed.push(providerId);
            },
          }),
      });
    }

    assert.equal((await kernel.providers.create("accepted-old")).descriptor.id, "accepted-old");
    assert.equal((await kernel.providers.create("accepted-new")).descriptor.id, "accepted-new");
    for (const providerId of ["rejected-major", "rejected-ahead", "rejected-behind"]) {
      await assert.rejects(() => kernel.providers.create(providerId), ContractError);
    }

    assert.deepEqual(disposed, ["rejected-major", "rejected-ahead", "rejected-behind"]);
    assert.equal(
      events.filter((type) => type === CoreEventTypes.ProviderCreated).length,
      2,
      "only the two accepted providers may emit ProviderCreated",
    );
    assert.equal(
      events.filter((type) => type === CoreEventTypes.ProviderRegistered).length,
      5,
    );
  });

  it("keeps the contract rejection when disposing a rejected adapter throws", async () => {
    const kernel = new NexusKernel({ logger: silentLogger(), configOptions: { env: {} } });
    kernel.providers.register({
      providerId: "provider-bad-dispose",
      create: () => ({
        ...adapterWithContract("provider-bad-dispose", "2.0.0"),
        dispose() {
          throw new Error("dispose failed");
        },
      }),
    });
    await assert.rejects(
      () => kernel.providers.create("provider-bad-dispose"),
      (error: unknown) =>
        error instanceof ContractError &&
        error.details?.domain === "provider" &&
        error.details?.reason === "major-mismatch",
    );
  });
});
