import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConflictError, NotFoundError, ValidationError, type ToolCall, type ToolDefinition } from "@nexus/contracts";
import {
  TOOL_SOURCE_ID_PATTERN,
  ToolRegistry,
  type ToolCatalog,
  type ToolSource,
  type ToolSourceTool,
} from "@nexus/core";

function executable(name: string, description?: string): ToolSourceTool {
  const definition: ToolDefinition = { name };
  if (description !== undefined) definition.description = description;
  return {
    definition,
    execute: async (args: Record<string, unknown>): Promise<string> =>
      `${name}:${typeof args.query === "string" ? args.query : ""}`,
  };
}

function catalog(version: string, ...names: string[]): ToolCatalog {
  return { version, tools: names.map((name) => executable(name, `${name} description`)) };
}

function staticSource(id: string, result: ToolCatalog): ToolSource {
  return { id, discover: async (): Promise<ToolCatalog> => result };
}

async function refreshWith(value: unknown): Promise<ToolCatalog> {
  const registry = new ToolRegistry();
  registry.register({ id: "src", discover: async () => value as ToolCatalog });
  return await registry.refresh("src");
}

describe("tool registry registration", () => {
  it("registers well-formed sources and validates ids plus discover()", () => {
    const registry = new ToolRegistry();
    registry.register(staticSource("omniroute", catalog("1.0.0", "omniroute_ping")));
    assert.deepEqual(registry.list(), ["omniroute"]);
    assert.equal(registry.has("omniroute"), true);
    assert.equal(registry.get("omniroute")?.id, "omniroute");
    assert.equal(registry.catalogVersion("omniroute"), undefined);
    assert.ok(TOOL_SOURCE_ID_PATTERN.test("omniroute"));
    assert.ok(TOOL_SOURCE_ID_PATTERN.test("vendor.skills"));
    assert.equal(TOOL_SOURCE_ID_PATTERN.test("OmniRoute"), false);
    assert.equal(TOOL_SOURCE_ID_PATTERN.test("-bad"), false);
    assert.throws(() => registry.register({ id: "Bad Id", discover: async () => catalog("1.0.0") }), ValidationError);
    assert.throws(() => registry.register({ id: "good.host", discover: undefined } as unknown as ToolSource), ValidationError);
  });

  it("rejects duplicates with ConflictError and honours replace plus unregister", async () => {
    const registry = new ToolRegistry();
    registry.register(staticSource("src", catalog("1.0.0", "a")));
    await registry.refresh("src");
    assert.equal(registry.catalogVersion("src"), "1.0.0");
    assert.throws(() => registry.register(staticSource("src", catalog("2.0.0", "b"))), ConflictError);
    registry.register(staticSource("src", catalog("2.0.0", "b")), { replace: true });
    assert.equal(registry.catalogVersion("src"), undefined);
    assert.equal(registry.unregister("src"), true);
    assert.equal(registry.unregister("src"), false);
    assert.equal(registry.has("src"), false);
  });
});

describe("tool registry refresh", () => {
  it("requires a registered source and validates the catalog shape", async () => {
    const registry = new ToolRegistry();
    await assert.rejects(registry.refresh("missing"), NotFoundError);
    await assert.rejects(refreshWith({ tools: [] }), ValidationError);
    await assert.rejects(refreshWith({ version: "", tools: [] }), ValidationError);
    await assert.rejects(refreshWith({ version: "1.0.0", tools: "nope" }), ValidationError);
    await assert.rejects(refreshWith({ version: "1.0.0", tools: [null] }), ValidationError);
    await assert.rejects(refreshWith({ version: "1.0.0", tools: [{ execute: () => "x" }] }), ValidationError);
    await assert.rejects(refreshWith({ version: "1.0.0", tools: [{ definition: {}, execute: () => "x" }] }), ValidationError);
    await assert.rejects(refreshWith({ version: "1.0.0", tools: [{ definition: { name: "a" } }] }), ValidationError);
    await assert.rejects(
      refreshWith({
        version: "1.0.0",
        tools: [
          { definition: { name: "a" }, execute: () => "x" },
          { definition: { name: "a" }, execute: () => "x" },
        ],
      }),
      ValidationError,
    );
  });

  it("returns the catalog and tracks version plus names", async () => {
    const registry = new ToolRegistry();
    registry.register(staticSource("src", catalog("1.2.3", "omniroute_a", "omniroute_b")));
    const refreshed = await registry.refresh("src");
    assert.equal(refreshed.version, "1.2.3");
    assert.equal(refreshed.tools.length, 2);
    assert.equal(registry.catalogVersion("src"), "1.2.3");
    assert.deepEqual(registry.toolNames("src"), ["omniroute_a", "omniroute_b"]);
    assert.equal(registry.resolve("src", "omniroute_a")?.definition.description, "omniroute_a description");
    assert.equal(registry.resolve("src", "ghost"), undefined);
    assert.equal(registry.resolve("other", "omniroute_a"), undefined);
    assert.deepEqual(registry.toolNames("other"), []);
  });

  it("does not store a catalog discovered after the source is unregistered", async () => {
    let finishDiscovery!: (value: ToolCatalog) => void;
    const discovery = new Promise<ToolCatalog>((resolve) => {
      finishDiscovery = resolve;
    });
    const registry = new ToolRegistry();
    registry.register({ id: "src", discover: async () => discovery });

    const refreshing = registry.refresh("src");
    assert.equal(registry.unregister("src"), true);
    finishDiscovery(catalog("1.0.0", "stale"));

    await assert.rejects(refreshing, NotFoundError);
    assert.equal(registry.catalogVersion("src"), undefined);
    assert.deepEqual(registry.toolNames("src"), []);
  });

  it("invalidates discovery when a source is unregistered and re-registered with the same id", async () => {
    let finishDiscovery!: (value: ToolCatalog) => void;
    const discovery = new Promise<ToolCatalog>((resolve) => {
      finishDiscovery = resolve;
    });
    const registry = new ToolRegistry();
    registry.register({ id: "src", discover: async () => discovery });

    const refreshing = registry.refresh("src");
    assert.equal(registry.unregister("src"), true);
    registry.register(staticSource("src", catalog("2.0.0", "current")));
    finishDiscovery(catalog("1.0.0", "stale"));

    await assert.rejects(refreshing, ConflictError);
    assert.equal(registry.catalogVersion("src"), undefined);
    assert.deepEqual(registry.toolNames("src"), []);
    assert.equal((await registry.refresh("src")).version, "2.0.0");
  });

  it("keeps the previous catalog when discovery fails", async () => {
    let attempt = 0;
    const registry = new ToolRegistry();
    registry.register({
      id: "src",
      discover: async () => {
        attempt += 1;
        if (attempt > 1) throw new Error("gateway down");
        return catalog("1.0.0", "a");
      },
    });
    await registry.refresh("src");
    await assert.rejects(registry.refresh("src"), /gateway down/);
    assert.equal(registry.catalogVersion("src"), "1.0.0");
    assert.deepEqual(registry.toolNames("src"), ["a"]);
  });

  it("allows concurrent refreshes and commits only the newest request", async () => {
    let finishFirst!: (value: ToolCatalog) => void;
    let finishSecond!: (value: ToolCatalog) => void;
    const firstDiscovery = new Promise<ToolCatalog>((resolve) => {
      finishFirst = resolve;
    });
    const secondDiscovery = new Promise<ToolCatalog>((resolve) => {
      finishSecond = resolve;
    });
    let attempts = 0;
    const registry = new ToolRegistry();
    registry.register({
      id: "src",
      discover: async () => {
        attempts += 1;
        return attempts === 1 ? firstDiscovery : secondDiscovery;
      },
    });

    const firstRefresh = registry.refresh("src");
    const secondRefresh = registry.refresh("src");
    assert.equal(attempts, 2);

    finishSecond(catalog("2.0.0", "second"));
    assert.equal((await secondRefresh).version, "2.0.0");
    finishFirst(catalog("1.0.0", "first"));
    assert.equal((await firstRefresh).version, "1.0.0");
    assert.equal(registry.catalogVersion("src"), "2.0.0");
    assert.deepEqual(registry.toolNames("src"), ["second"]);
  });

  it("refreshAll refreshes every registered source in insertion order", async () => {
    const registry = new ToolRegistry();
    registry.register(staticSource("a", catalog("1.0.0", "a1")));
    registry.register(staticSource("b", catalog("2.0.0", "b1")));
    const all = await registry.refreshAll();
    assert.deepEqual(all.map((entry) => entry.version), ["1.0.0", "2.0.0"]);
    assert.deepEqual(registry.list(), ["a", "b"]);
    registry.disposeAll();
    assert.deepEqual(registry.list(), []);
  });
});

describe("tool registry binding and permissions", () => {
  it("requires a refreshed catalog and maps listed tools to allow, the rest to deny", async () => {
    await assert.rejects(async () => new ToolRegistry().bind("src"), NotFoundError);
    const registry = new ToolRegistry();
    registry.register(staticSource("src", catalog("3.8.55", "omniroute_a", "omniroute_b")));
    await registry.refresh("src");
    const binding = registry.bind("src", { allowedNames: ["omniroute_a"] });
    assert.equal(binding.sourceId, "src");
    assert.equal(binding.catalogVersion, "3.8.55");
    assert.deepEqual(binding.list(), [
      { name: "omniroute_a", permission: "allow", description: "omniroute_a description" },
      { name: "omniroute_b", permission: "deny", description: "omniroute_b description" },
    ]);
    assert.deepEqual(
      registry.bind("src").list().map((spec) => spec.permission),
      ["deny", "deny"],
    );
    assert.throws(() => registry.bind("src", { allowedNames: [""] }), ValidationError);
  });

  it("executes an allowed tool and returns a ToolCallResult", async () => {
    const registry = new ToolRegistry();
    registry.register(staticSource("src", catalog("1.0.0", "omniroute_a", "omniroute_b")));
    await registry.refresh("src");
    const binding = registry.bind("src", { allowedNames: ["omniroute_a"] });
    const call: ToolCall = { id: "call-1", name: "omniroute_a", arguments: { query: "hi" } };
    const result = await binding.invoke(call);
    assert.deepEqual(result, { toolCallId: "call-1", name: "omniroute_a", content: "omniroute_a:hi" });
  });

  it("fails closed for unlisted, malformed and revoked calls", async () => {
    const registry = new ToolRegistry();
    registry.register(staticSource("src", catalog("1.0.0", "omniroute_a", "omniroute_b")));
    await registry.refresh("src");
    const binding = registry.bind("src", { allowedNames: ["omniroute_a"] });
    await assert.rejects(binding.invoke({ id: "c", name: "omniroute_b", arguments: {} }), NotFoundError);
    await assert.rejects(binding.invoke({ id: "c" } as ToolCall), ValidationError);
    await assert.rejects(binding.invoke({ id: "c", name: "", arguments: {} } as ToolCall), ValidationError);
    binding.revoke();
    assert.deepEqual(binding.list(), []);
    await assert.rejects(binding.invoke({ id: "c", name: "omniroute_a", arguments: {} }), NotFoundError);
  });

  it("adopts a refreshed catalog for execution while keeping the bound snapshot", async () => {
    const registry = new ToolRegistry();
    registry.register(staticSource("src", catalog("1.0.0", "a")));
    await registry.refresh("src");
    const binding = registry.bind("src", { allowedNames: ["a", "b"] });
    registry.register(staticSource("src", catalog("2.0.0", "b")), { replace: true });
    await registry.refresh("src");
    assert.equal(registry.catalogVersion("src"), "2.0.0");
    assert.deepEqual(binding.list().map((spec) => spec.name), ["a"]);
    await assert.rejects(binding.invoke({ id: "c", name: "a", arguments: {} }), NotFoundError);
    const fresh = registry.bind("src", { allowedNames: ["b"] });
    assert.deepEqual(fresh.list(), [{ name: "b", permission: "allow", description: "b description" }]);
    assert.equal((await fresh.invoke({ id: "c", name: "b", arguments: { query: "x" } })).content, "b:x");
  });
});
