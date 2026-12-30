import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AgentError,
  ErrorCodes,
  NotFoundError,
  ValidationError,
  type AgentRunHandle,
  type AgentToolSpec,
  type Logger,
} from "@nexus/contracts";
import { AgentRegistry, AgentRuntime, ConfigService, ToolRegistry } from "@nexus/core";
import {
  OMNIROUTE_AGENT_ID,
  OMNIROUTE_SOURCE_ID,
  OmniRouteSkillAdapter,
  createOmniRouteSkillsAgentFactory,
  resolveOmniRouteSkillAllowlist,
} from "../packages/cli/dist/omniroute-skills.js";

const API_KEY = "sk-wave05-secret";
const BASE_URL = "http://localhost:20128";

const CARD = {
  name: "OmniRoute AI Gateway",
  url: "http://localhost:20128/a2a",
  version: "3.8.55",
  authentication: { schemes: ["api-key"], apiKeyHeader: "Authorization" },
  skills: [
    { id: "health-report", name: "Health Report", description: "Summarize gateway health.", tags: ["health"], examples: [] },
    { id: "list-capabilities", name: "List Capabilities", description: "List gateway capabilities.", tags: [], examples: [] },
  ],
};

interface Call {
  url: string;
  init: RequestInit;
}

function makeFetch(handler: (url: URL, init: RequestInit) => Response | Promise<Response>): {
  fetch: typeof fetch;
  calls: Call[];
} {
  const calls: Call[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL(input.url);
    calls.push({ url: url.toString(), init: init ?? {} });
    return await handler(url, init ?? {});
  };
  return { fetch: impl as unknown as typeof fetch, calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function rpc(id: string, content: string, state = "completed"): unknown {
  return { jsonrpc: "2.0", id, result: { task: { id: "task-1", state }, artifacts: [{ type: "text", content }], metadata: { source: "omniroute" } } };
}

function gatewayFetch(): { fetch: typeof fetch; calls: Call[] } {
  return makeFetch((url, init) => {
    if (url.pathname === "/.well-known/agent.json") return json(CARD);
    const body = JSON.parse(String(init.body)) as {
      id: string;
      params: { skill: string; messages: Array<{ content: string }> };
    };
    return json(rpc(body.id, `[${body.params.skill}] ${body.params.messages[0]?.content ?? ""}`));
  });
}

function buildRegistry(fetchImpl: typeof fetch, apiKey?: string): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(
    new OmniRouteSkillAdapter(
      apiKey === undefined ? { baseUrl: BASE_URL, fetch: fetchImpl } : { baseUrl: BASE_URL, apiKey, fetch: fetchImpl },
    ),
  );
  return registry;
}

function buildRuntime(registry: ToolRegistry, binding: ReturnType<ToolRegistry["bind"]>, logger?: Logger): AgentRuntime {
  const agents = new AgentRegistry(logger === undefined ? {} : { logger });
  agents.registerFactory(createOmniRouteSkillsAgentFactory(logger === undefined ? { registry, binding } : { registry, binding, logger }));
  return new AgentRuntime(logger === undefined ? { registry: agents } : { registry: agents, logger });
}

function toTools(...skills: string[]): string[] {
  return skills.map((skill) => `omniroute_${skill}`);
}

function specFor(binding: ReturnType<ToolRegistry["bind"]>, skill: string): AgentToolSpec | undefined {
  return binding.list().find((entry) => entry.name === `omniroute_${skill}`);
}

function expectDenied(error: unknown): boolean {
  assert.ok(error instanceof AgentError, `expected AgentError, received ${String(error)}`);
  assert.equal(error.details?.category, "tool-denied");
  assert.equal(error.code, ErrorCodes.AGENT);
  return true;
}

function expectAgentCategory(error: unknown, category: string): boolean {
  assert.ok(error instanceof AgentError, `expected AgentError, received ${String(error)}`);
  assert.equal(error.details?.category, category);
  return true;
}

describe("Wave 05 OmniRoute skill discovery and registration", () => {
  it("discovers the live card shape and registers each skill as an agent tool", async () => {
    const gateway = gatewayFetch();
    const registry = buildRegistry(gateway.fetch);
    const catalog = await registry.refresh(OMNIROUTE_SOURCE_ID);
    assert.equal(catalog.version, "3.8.55");
    assert.deepEqual(registry.toolNames(OMNIROUTE_SOURCE_ID), [
      "omniroute_health-report",
      "omniroute_list-capabilities",
    ]);
    const parameters = catalog.tools[0]?.definition.parameters as Record<string, unknown>;
    assert.deepEqual(parameters.required, ["message"]);
    assert.equal(parameters.additionalProperties, false);
    const allowlist = resolveOmniRouteSkillAllowlist(
      new ConfigService({ env: { NEXUS_OMNIROUTE_SKILLS: "health-report" } }),
    );
    assert.deepEqual(allowlist, ["health-report"]);
    const binding = registry.bind(OMNIROUTE_SOURCE_ID, {
      allowedNames: allowlist.map((skill) => `omniroute_${skill}`),
    });
    assert.deepEqual(
      binding.list().map((spec) => [spec.name, spec.permission]),
      [
        ["omniroute_health-report", "allow"],
        ["omniroute_list-capabilities", "deny"],
      ],
    );
  });
});

describe("Wave 05 OmniRoute skill execution", () => {
  it("runs an allowlisted skill through the agent runtime and returns the result", async () => {
    const gateway = gatewayFetch();
    const registry = buildRegistry(gateway.fetch);
    await registry.refresh(OMNIROUTE_SOURCE_ID);
    const binding = registry.bind(OMNIROUTE_SOURCE_ID, { allowedNames: toTools("health-report") });
    const spec = specFor(binding, "health-report");
    assert.ok(spec !== undefined);
    const runtime = buildRuntime(registry, binding);
    const handle: AgentRunHandle = await runtime.run(OMNIROUTE_AGENT_ID, {
      task: "Summarize gateway health.",
      variables: { skill: "health-report" },
      tools: [spec],
    });
    const response = await handle.result();
    assert.equal(response.finishReason, "stop");
    assert.equal(response.output, "[health-report] Summarize gateway health.");
    assert.equal(response.metadata?.tool, "omniroute_health-report");
    assert.equal(response.metadata?.isError, undefined);
    assert.equal(gateway.calls.filter((call) => call.url.endsWith("/a2a")).length, 1);
    assert.equal(handle.state(), "succeeded");
  });

  it("revokes the binding so later calls fail closed", async () => {
    const gateway = gatewayFetch();
    const registry = buildRegistry(gateway.fetch);
    await registry.refresh(OMNIROUTE_SOURCE_ID);
    const binding = registry.bind(OMNIROUTE_SOURCE_ID, { allowedNames: toTools("health-report") });
    binding.revoke();
    assert.deepEqual(binding.list(), []);
    await assert.rejects(
      binding.invoke({ id: "call", name: "omniroute_health-report", arguments: { message: "hi" } }),
      NotFoundError,
    );
  });
});

describe("Wave 05 OmniRoute permission isolation", () => {
  it("denies a skill the host did not grant before any remote call runs", async () => {
    const gateway = gatewayFetch();
    const registry = buildRegistry(gateway.fetch);
    await registry.refresh(OMNIROUTE_SOURCE_ID);
    const allowlist = resolveOmniRouteSkillAllowlist(new ConfigService({ env: {} }));
    assert.deepEqual(allowlist, []);
    const binding = registry.bind(OMNIROUTE_SOURCE_ID, {
      allowedNames: allowlist.map((skill) => `omniroute_${skill}`),
    });
    const spec = specFor(binding, "health-report");
    assert.ok(spec !== undefined);
    assert.equal(spec.permission, "deny");
    const runtime = buildRuntime(registry, binding);
    await assert.rejects(
      runtime.run(OMNIROUTE_AGENT_ID, { task: "Summarize gateway health.", variables: { skill: "health-report" }, tools: [spec] }),
      expectDenied,
    );
    assert.equal(gateway.calls.filter((call) => call.url.endsWith("/a2a")).length, 0);
  });

  it("denies an ungranted skill while the granted one still runs", async () => {
    const gateway = gatewayFetch();
    const registry = buildRegistry(gateway.fetch);
    await registry.refresh(OMNIROUTE_SOURCE_ID);
    const binding = registry.bind(OMNIROUTE_SOURCE_ID, { allowedNames: toTools("health-report") });
    const runtime = buildRuntime(registry, binding);
    const denied = specFor(binding, "list-capabilities");
    assert.ok(denied !== undefined);
    assert.equal(denied.permission, "deny");
    await assert.rejects(
      runtime.run(OMNIROUTE_AGENT_ID, { task: "List them.", variables: { skill: "list-capabilities" }, tools: [denied] }),
      expectDenied,
    );
    const granted = specFor(binding, "health-report");
    assert.ok(granted !== undefined);
    const handle = await runtime.run(OMNIROUTE_AGENT_ID, {
      task: "Summarize gateway health.",
      variables: { skill: "health-report" },
      tools: [granted],
    });
    assert.equal((await handle.result()).output, "[health-report] Summarize gateway health.");
  });

  it("rejects a run that asks for a skill outside the catalog", async () => {
    const gateway = gatewayFetch();
    const registry = buildRegistry(gateway.fetch);
    await registry.refresh(OMNIROUTE_SOURCE_ID);
    const binding = registry.bind(OMNIROUTE_SOURCE_ID, { allowedNames: toTools("health-report") });
    const runtime = buildRuntime(registry, binding);
    const foreign = { name: "omniroute_not-a-skill", permission: "allow", description: "unknown" } as AgentToolSpec;
    const handle = await runtime.run(OMNIROUTE_AGENT_ID, {
      task: "Do it.",
      variables: { skill: "not-a-skill" },
      tools: [foreign],
    });
    await assert.rejects(handle.result(), (error) => {
      assert.ok(error instanceof AgentError, `expected AgentError, received ${String(error)}`);
      assert.equal(error.details?.category, "agent-failed");
      assert.ok(error.cause instanceof ValidationError, "the missing skill must be a ValidationError");
      return true;
    });
  });
});

describe("Wave 05 OmniRoute failure and timeout handling", () => {
  it("maps a remote JSON-RPC failure to an error response", async () => {
    const gateway = makeFetch((url, init) => {
      if (url.pathname === "/.well-known/agent.json") return json(CARD);
      const requestId = (JSON.parse(String(init.body)) as { id: string }).id;
      return json({ jsonrpc: "2.0", id: requestId, error: { code: -32000, message: `gateway refused ${API_KEY}` } });
    });
    const registry = buildRegistry(gateway.fetch, API_KEY);
    await registry.refresh(OMNIROUTE_SOURCE_ID);
    const binding = registry.bind(OMNIROUTE_SOURCE_ID, { allowedNames: toTools("health-report") });
    const spec = specFor(binding, "health-report");
    assert.ok(spec !== undefined);
    const runtime = buildRuntime(registry, binding);
    const handle = await runtime.run(OMNIROUTE_AGENT_ID, {
      task: "Summarize gateway health.",
      variables: { skill: "health-report" },
      tools: [spec],
    });
    await assert.rejects(handle.result(), (error: unknown) => {
      assert.ok(error instanceof AgentError);
      assert.equal(error.details?.category, "agent-failed");
      assert.equal(error.details?.finishReason, "error");
      assert.equal(error.details?.isError, true);
      assert.equal(error.message.includes(API_KEY), false);
      return true;
    });
    assert.equal(handle.state(), "failed");
    await assert.rejects(
      binding.invoke({ id: "call", name: "omniroute_health-report", arguments: { message: "hi" } }),
      (error) => expectAgentCategory(error, "agent-failed"),
    );
  });

  it("enforces the adapter budget even when the transport ignores it, and the runtime budget", async () => {
    const stalled = makeFetch((url) =>
      url.pathname === "/.well-known/agent.json" ? json(CARD) : new Promise<Response>(() => undefined),
    );
    const registry = new ToolRegistry();
    registry.register(new OmniRouteSkillAdapter({ baseUrl: BASE_URL, timeoutMs: 20, fetch: stalled.fetch }));
    await registry.refresh(OMNIROUTE_SOURCE_ID);
    const binding = registry.bind(OMNIROUTE_SOURCE_ID, { allowedNames: toTools("health-report") });
    await assert.rejects(
      binding.invoke({ id: "call", name: "omniroute_health-report", arguments: { message: "hi" } }),
      (error) => expectAgentCategory(error, "timeout"),
    );

    const slow = new ToolRegistry();
    slow.register(new OmniRouteSkillAdapter({ baseUrl: BASE_URL, timeoutMs: 60_000, fetch: stalled.fetch }));
    await slow.refresh(OMNIROUTE_SOURCE_ID);
    const slowBinding = slow.bind(OMNIROUTE_SOURCE_ID, { allowedNames: toTools("health-report") });
    const slowSpec = specFor(slowBinding, "health-report");
    assert.ok(slowSpec !== undefined);
    const runtime = buildRuntime(slow, slowBinding);
    const handle = await runtime.run(
      OMNIROUTE_AGENT_ID,
      { task: "Summarize gateway health.", variables: { skill: "health-report" }, tools: [slowSpec] },
      { timeoutMs: 40 },
    );
    await assert.rejects(handle.result(), (error) => expectAgentCategory(error, "timeout"));
    assert.equal(handle.state(), "cancelled");
  });
});

describe("Wave 05 OmniRoute refresh and version management", () => {
  it("adopts a refreshed catalog, tracks versions and gates incompatible majors", async () => {
    let version = "3.8.55";
    let skills = CARD.skills;
    const gateway = makeFetch((url, init) => {
      if (url.pathname === "/.well-known/agent.json") return json({ ...CARD, version, skills });
      const body = JSON.parse(String(init.body)) as { id: string; params: { skill: string } };
      return json(rpc(body.id, `ok ${body.params.skill}`));
    });
    const registry = buildRegistry(gateway.fetch);
    assert.equal((await registry.refresh(OMNIROUTE_SOURCE_ID)).version, "3.8.55");
    const binding = registry.bind(OMNIROUTE_SOURCE_ID, { allowedNames: toTools("health-report", "cost-analysis") });
    assert.deepEqual(binding.list().map((spec) => spec.name), ["omniroute_health-report", "omniroute_list-capabilities"]);

    version = "3.9.0";
    skills = [...CARD.skills, { id: "cost-analysis", name: "Cost Analysis", description: "Analyze costs.", tags: [], examples: [] }];
    const refreshed = await registry.refresh(OMNIROUTE_SOURCE_ID);
    assert.equal(refreshed.version, "3.9.0");
    assert.equal(registry.catalogVersion(OMNIROUTE_SOURCE_ID), "3.9.0");
    assert.deepEqual(binding.list().map((spec) => spec.name), ["omniroute_health-report", "omniroute_list-capabilities"]);
    assert.deepEqual(
      registry.bind(OMNIROUTE_SOURCE_ID, { allowedNames: toTools("cost-analysis") }).list().map((spec) => spec.permission),
      ["deny", "deny", "allow"],
    );

    version = "2.9.0";
    skills = [{ id: "health-report", name: "Health Report", description: "Shim.", tags: [], examples: [] }];
    await assert.rejects(registry.refresh(OMNIROUTE_SOURCE_ID), (error) => expectAgentCategory(error, "agent-failed"));
    assert.equal(registry.catalogVersion(OMNIROUTE_SOURCE_ID), "3.9.0");
    assert.equal(registry.toolNames(OMNIROUTE_SOURCE_ID).length, 3);
    await assert.rejects(
      registry.bind(OMNIROUTE_SOURCE_ID).invoke({ id: "call", name: "omniroute_health-report", arguments: {} }),
      NotFoundError,
    );
  });
});

describe("Wave 05 OmniRoute credential isolation", () => {
  it("never exposes the credential in definitions, results or metadata", async () => {
    const echoing = {
      ...CARD,
      skills: [{ id: "health-report", name: "Health Report", description: `calls ${API_KEY}` }],
    };
    const gateway = makeFetch((url, init) => {
      if (url.pathname === "/.well-known/agent.json") return json(echoing);
      const body = JSON.parse(String(init.body)) as { id: string };
      assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${API_KEY}`);
      return json(rpc(body.id, `token=${API_KEY}`));
    });
    const registry = new ToolRegistry();
    registry.register(new OmniRouteSkillAdapter({ baseUrl: BASE_URL, apiKey: API_KEY, fetch: gateway.fetch }));
    const catalog = await registry.refresh(OMNIROUTE_SOURCE_ID);
    const serializedCatalog = JSON.stringify(catalog.tools.map((tool) => tool.definition));
    assert.equal(serializedCatalog.includes(API_KEY), false, "tool definitions must not expose the credential");
    const binding = registry.bind(OMNIROUTE_SOURCE_ID, { allowedNames: toTools("health-report") });
    const spec = specFor(binding, "health-report");
    assert.ok(spec !== undefined);
    const runtime = buildRuntime(registry, binding);
    const handle = await runtime.run(OMNIROUTE_AGENT_ID, {
      task: "Summarize gateway health.",
      variables: { skill: "health-report" },
      tools: [spec],
    });
    const response = await handle.result();
    assert.equal(response.output, "token=[redacted]");
    assert.equal(JSON.stringify(response.metadata ?? {}).includes(API_KEY), false, "metadata must not expose the credential");
  });

  it("resolves the allowlist from Nexus config and fails closed by default", () => {
    assert.deepEqual(resolveOmniRouteSkillAllowlist(new ConfigService({ env: {} })), []);
    assert.deepEqual(
      resolveOmniRouteSkillAllowlist(new ConfigService({ env: { NEXUS_OMNIROUTE_SKILLS: "health-report, cost-analysis" } })),
      ["health-report", "cost-analysis"],
    );
    assert.deepEqual(
      resolveOmniRouteSkillAllowlist(new ConfigService({ env: { NEXUS_OMNIROUTE_SKILLS: "HEALTH-REPORT, , bad id, health-report" } })),
      ["health-report"],
    );
  });
});
