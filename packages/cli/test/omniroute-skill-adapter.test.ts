import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AgentError, ValidationError } from "@nexus/contracts";
import { OmniRouteSkillAdapter, type OmniRouteSkillOptions } from "../dist/omniroute-skills.js";

const SECRET = "sk-live-test-12345";
const MAX_RESPONSE_BYTES = 1_048_576;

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

function streamedResponse(
  chunks: Uint8Array[],
  options: { status?: number; error?: Error; stall?: boolean; onCancel?: () => void } = {},
): Response {
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index];
      if (chunk !== undefined) {
        index += 1;
        controller.enqueue(chunk);
      } else if (options.stall === true) {
        return new Promise<void>(() => undefined);
      } else if (options.error !== undefined) {
        controller.error(options.error);
      } else {
        controller.close();
      }
    },
    cancel() {
      options.onCancel?.();
    },
  });
  return new Response(body, { status: options.status ?? 200 });
}

function chunksOf(bytes: Uint8Array, sizes: number[]): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  let offset = 0;
  for (const size of sizes) {
    chunks.push(bytes.slice(offset, offset + size));
    offset += size;
  }
  if (offset < bytes.byteLength) chunks.push(bytes.slice(offset));
  return chunks;
}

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

function rpc(id: string, content: unknown): unknown {
  return { jsonrpc: "2.0", id, result: { task: { id: "task-1", state: "completed" }, artifacts: content, metadata: {} } };
}

function expectAgentError(error: unknown, category: string, reason?: string): boolean {
  assert.ok(error instanceof AgentError, `expected AgentError, received ${String(error)}`);
  assert.equal(error.details?.category, category, `category must be ${category}`);
  if (reason !== undefined) assert.equal(error.details?.reason, reason);
  return true;
}

describe("OmniRouteSkillAdapter configuration", () => {
  it("rejects unsafe origins, protocols and option values", () => {
    assert.throws(() => new OmniRouteSkillAdapter({ baseUrl: "http://example.com" }), ValidationError);
    assert.throws(() => new OmniRouteSkillAdapter({ baseUrl: "ftp://localhost" }), ValidationError);
    assert.throws(() => new OmniRouteSkillAdapter({ baseUrl: "not a url" }), ValidationError);
    assert.throws(() => new OmniRouteSkillAdapter({ timeoutMs: 0 }), ValidationError);
    assert.throws(() => new OmniRouteSkillAdapter({ timeoutMs: 1.5 }), ValidationError);
    assert.throws(() => new OmniRouteSkillAdapter({ apiKey: 42 } as unknown as OmniRouteSkillOptions), ValidationError);
    assert.ok(new OmniRouteSkillAdapter({ baseUrl: "https://gateway.example.com" }));
    assert.ok(new OmniRouteSkillAdapter({ baseUrl: "http://127.0.0.1:20128" }));
  });

  it("refuses redirects and only calls the configured origin", async () => {
    const gateway = makeFetch((url) => {
      assert.equal(url.origin, "https://gateway.example.com");
      return json(CARD);
    });
    const adapter = new OmniRouteSkillAdapter({ baseUrl: "https://gateway.example.com", fetch: gateway.fetch });
    const catalog = await adapter.discover();
    assert.equal(catalog.version, "3.8.55");
    assert.equal(gateway.calls.length, 1);
    assert.equal(gateway.calls[0]?.url, "https://gateway.example.com/.well-known/agent.json");
    assert.equal(gateway.calls[0]?.init.method, "GET");
    assert.equal(gateway.calls[0]?.init.redirect, "error");
  });
});

describe("OmniRouteSkillAdapter discovery", () => {
  it("maps advertised skills to message-only tool definitions", async () => {
    const gateway = makeFetch(() => json(CARD));
    const adapter = new OmniRouteSkillAdapter({ baseUrl: "http://localhost:20128", fetch: gateway.fetch });
    const catalog = await adapter.discover();
    assert.deepEqual(
      catalog.tools.map((tool) => tool.definition.name),
      ["omniroute_health-report", "omniroute_list-capabilities"],
    );
    for (const tool of catalog.tools) {
      const parameters = tool.definition.parameters as Record<string, unknown>;
      assert.deepEqual(parameters.required, ["message"]);
      assert.equal(parameters.additionalProperties, false);
      assert.deepEqual(parameters.properties, {
        message: { type: "string", description: "Request content forwarded to the OmniRoute skill." },
      });
    }
    assert.match(catalog.tools[0]?.definition.description ?? "", /Summarize gateway health\./);
  });

  it("gates on a compatible 3.x semver and required card fields", async () => {
    const cardFor = (card: unknown) => {
      const gateway = makeFetch(() => json(card));
      return new OmniRouteSkillAdapter({ baseUrl: "http://localhost:20128", fetch: gateway.fetch });
    };
    await assert.rejects(cardFor({ ...CARD, version: "4.0.0" }).discover(), (e) => expectAgentError(e, "agent-failed", "protocol"));
    await assert.rejects(cardFor({ ...CARD, version: "2.1.0" }).discover(), (e) => expectAgentError(e, "agent-failed", "protocol"));
    await assert.rejects(cardFor({ ...CARD, version: "latest" }).discover(), (e) => expectAgentError(e, "agent-failed", "protocol"));
    await assert.rejects(cardFor({ ...CARD, name: "" }).discover(), (e) => expectAgentError(e, "agent-failed", "protocol"));
    await assert.rejects(cardFor({ ...CARD, skills: "nope" }).discover(), (e) => expectAgentError(e, "agent-failed", "protocol"));
    await assert.rejects(cardFor({ ...CARD, skills: [{ id: "x" }] }).discover(), (e) => expectAgentError(e, "agent-failed", "protocol"));
  });

  it("skips unsafe or duplicate skill ids instead of exposing them as tools", async () => {
    const gateway = makeFetch(() =>
      json({
        ...CARD,
        skills: [
          { id: "Good Skill", name: "Spaced", description: "" },
          { id: "health-report", name: "Health Report", description: "one" },
          { id: "health-report", name: "Duplicate", description: "two" },
          { id: "list-capabilities", name: "List Capabilities", description: "three" },
        ],
      }),
    );
    const catalog = await new OmniRouteSkillAdapter({ baseUrl: "http://localhost:20128", fetch: gateway.fetch }).discover();
    assert.deepEqual(
      catalog.tools.map((tool) => tool.definition.name),
      ["omniroute_health-report", "omniroute_list-capabilities"],
    );
  });
});

describe("OmniRouteSkillAdapter execution", () => {
  it("posts a JSON-RPC message/send and joins text artifacts", async () => {
    const gateway = makeFetch((url, init) => {
      if (url.pathname === "/.well-known/agent.json") return json(CARD);
      const body = JSON.parse(String(init.body)) as {
        id: string;
        method: string;
        params: { skill: string; messages: Array<{ role: string; content: string }> };
      };
      assert.equal(body.method, "message/send");
      assert.equal(body.params.skill, "health-report");
      assert.deepEqual(body.params.messages, [{ role: "user", content: "Summarize gateway health." }]);
      assert.equal(init.method, "POST");
      return json(
        rpc(body.id, [
          { type: "text", content: "healthy" },
          { type: "text", content: "quota ok" },
        ]),
      );
    });
    const adapter = new OmniRouteSkillAdapter({ baseUrl: "http://localhost:20128", fetch: gateway.fetch });
    const catalog = await adapter.discover();
    const tool = catalog.tools.find((entry) => entry.definition.name === "omniroute_health-report");
    assert.ok(tool !== undefined);
    const output = await tool.execute({ message: "Summarize gateway health." }, new AbortController().signal);
    assert.equal(output, "healthy\nquota ok");
    assert.equal(gateway.calls[1]?.url, "http://localhost:20128/a2a");
  });

  it("validates skill arguments strictly", async () => {
    const gateway = makeFetch((url) => (url.pathname === "/.well-known/agent.json" ? json(CARD) : json({})));
    const adapter = new OmniRouteSkillAdapter({ baseUrl: "http://localhost:20128", fetch: gateway.fetch });
    const tool = (await adapter.discover()).tools[0];
    assert.ok(tool !== undefined);
    const signal = new AbortController().signal;
    await assert.rejects(tool.execute({ message: "" }, signal), ValidationError);
    await assert.rejects(tool.execute({ message: "hi", extra: true }, signal), ValidationError);
    await assert.rejects(tool.execute({ message: "hi", skill: "other" }, signal), ValidationError);
    await assert.rejects(tool.execute("nope" as unknown as Record<string, unknown>, signal), ValidationError);
  });

  it("maps protocol, task and remote failures onto AgentError categories", async () => {
    const executeWith = async (
      build: (requestId: string) => unknown,
      status?: number,
    ): Promise<void> => {
      const gateway = makeFetch((url, init) => {
        if (url.pathname === "/.well-known/agent.json") return json(CARD);
        const requestId = (JSON.parse(String(init.body)) as { id: string }).id;
        return json(build(requestId), status);
      });
      const adapter = new OmniRouteSkillAdapter({ baseUrl: "http://localhost:20128", fetch: gateway.fetch });
      const tool = (await adapter.discover()).tools[0];
      assert.ok(tool !== undefined);
      await tool.execute({ message: "hello" }, new AbortController().signal);
    };
    await assert.rejects(executeWith((id) => ({ jsonrpc: "2.0", id: `${id}-other`, result: {} })), (e) =>
      expectAgentError(e, "agent-failed", "protocol"),
    );
    await assert.rejects(executeWith(() => ({ jsonrpc: "1.0", id: "x", result: {} })), (e) =>
      expectAgentError(e, "agent-failed", "protocol"),
    );
    await assert.rejects(executeWith(() => "not json"), (e) => expectAgentError(e, "agent-failed", "protocol"));
    await assert.rejects(
      executeWith((id) => ({ jsonrpc: "2.0", id, result: { task: { id: "t", state: "failed" }, artifacts: [] } })),
      (e) => expectAgentError(e, "agent-failed", "remote"),
    );
    await assert.rejects(executeWith((id) => ({ jsonrpc: "2.0", id, result: {} })), (e) =>
      expectAgentError(e, "agent-failed", "protocol"),
    );
    await assert.rejects(
      executeWith((id) => ({ jsonrpc: "2.0", id, result: { task: { id: "t", state: "completed" }, artifacts: [{ type: "image", content: "x" }] } })),
      (e) => expectAgentError(e, "agent-failed", "protocol"),
    );
    await assert.rejects(
      executeWith((id) => ({ jsonrpc: "2.0", id, result: { task: { id: "t", state: "completed" }, artifacts: [{ type: "text", content: "  " }] } })),
      (e) => expectAgentError(e, "agent-failed", "protocol"),
    );
    await assert.rejects(
      executeWith((id) => ({ jsonrpc: "2.0", id, error: { code: -32000, message: `bad gateway ${SECRET}` } })),
      (e) => expectAgentError(e, "agent-failed", "remote"),
    );
    const httpError = await executeWith(() => ({ error: "boom" }), 500).then(
      () => undefined,
      (error: unknown) => error,
    );
    expectAgentError(httpError, "agent-failed", "remote");
    assert.equal((httpError as AgentError).details?.status, 500);
    const rawGateway = makeFetch((url) =>
      url.pathname === "/.well-known/agent.json" ? json(CARD) : new Response("not json", { status: 200 }),
    );
    const rawAdapter = new OmniRouteSkillAdapter({ baseUrl: "http://localhost:20128", fetch: rawGateway.fetch });
    const rawTool = (await rawAdapter.discover()).tools[0];
    assert.ok(rawTool !== undefined);
    await assert.rejects(rawTool.execute({ message: "hello" }, new AbortController().signal), (e) =>
      expectAgentError(e, "agent-failed", "protocol"),
    );
  });
});

describe("OmniRouteSkillAdapter streamed response bodies", () => {
  const adapterFor = (response: Response, options: OmniRouteSkillOptions = {}): OmniRouteSkillAdapter =>
    new OmniRouteSkillAdapter({
      baseUrl: "http://localhost:20128",
      fetch: makeFetch(() => response).fetch,
      ...options,
    });

  const paddedCard = (size: number): Uint8Array => {
    const base = JSON.stringify({ ...CARD, padding: "" });
    const paddingLength = size - new TextEncoder().encode(base).byteLength;
    assert.ok(paddingLength >= 0);
    return new TextEncoder().encode(JSON.stringify({ ...CARD, padding: "x".repeat(paddingLength) }));
  };

  it("reads and parses a normal streamed response", async () => {
    const body = new TextEncoder().encode(JSON.stringify(CARD));
    const catalog = await adapterFor(streamedResponse([body])).discover();
    assert.equal(catalog.version, "3.8.55");
  });

  it("accepts a response exactly at the byte limit", async () => {
    const body = paddedCard(MAX_RESPONSE_BYTES);
    assert.equal(body.byteLength, MAX_RESPONSE_BYTES);
    const catalog = await adapterFor(streamedResponse([body])).discover();
    assert.equal(catalog.version, "3.8.55");
  });

  it("cancels the reader as soon as the response exceeds the byte limit", async () => {
    let cancelled = false;
    const body = paddedCard(MAX_RESPONSE_BYTES + 1);
    assert.equal(body.byteLength, MAX_RESPONSE_BYTES + 1);
    const response = streamedResponse([body], { stall: true, onCancel: () => (cancelled = true) });
    await assert.rejects(adapterFor(response).discover(), (error) => expectAgentError(error, "agent-failed", "protocol"));
    assert.equal(cancelled, true);
  });

  it("assembles multiple chunks before parsing", async () => {
    const bytes = new TextEncoder().encode(JSON.stringify(CARD));
    const catalog = await adapterFor(streamedResponse(chunksOf(bytes, [4, 3, 11, 7]))).discover();
    assert.equal(catalog.version, "3.8.55");
  });

  it("decodes UTF-8 characters split across chunk boundaries", async () => {
    const card = { ...CARD, skills: [{ id: "utf8", name: "Gateway", description: "Ready 🚀 now." }] };
    const bytes = new TextEncoder().encode(JSON.stringify(card));
    const rocketOffset = new TextEncoder().encode(JSON.stringify(card)).findIndex((byte, index, all) =>
      byte === 0xf0 && all[index + 1] === 0x9f,
    );
    const catalog = await adapterFor(streamedResponse(chunksOf(bytes, [rocketOffset + 2]))).discover();
    assert.match(catalog.tools[0]?.definition.description ?? "", /Ready 🚀 now\./);
  });

  it("maps external cancellation while reading and cancels the reader", async () => {
    let cancelled = false;
    const response = streamedResponse([], { stall: true, onCancel: () => (cancelled = true) });
    const adapter = adapterFor(response, { timeoutMs: 5_000 });
    const controller = new AbortController();
    const pending = adapter.discover(controller.signal);
    setTimeout(() => controller.abort(), 5);
    await assert.rejects(pending, (error) => expectAgentError(error, "cancelled"));
    assert.equal(cancelled, true);
  });

  it("maps body read failures to transport errors", async () => {
    const response = streamedResponse([new TextEncoder().encode("{")], { error: new Error("stream broke") });
    await assert.rejects(adapterFor(response).discover(), (error) => expectAgentError(error, "agent-failed", "transport"));
  });

  it("treats an empty body as a protocol error", async () => {
    await assert.rejects(adapterFor(streamedResponse([])).discover(), (error) =>
      expectAgentError(error, "agent-failed", "protocol"),
    );
  });

  it("limits and redacts streamed HTTP error bodies", async () => {
    const errorBody = new TextEncoder().encode(`gateway rejected ${SECRET}`);
    const error = await adapterFor(streamedResponse([errorBody], { status: 502 }), { apiKey: SECRET })
      .discover()
      .then(() => undefined, (cause: unknown) => cause);
    expectAgentError(error, "agent-failed", "remote");
    assert.equal((error as AgentError).details?.status, 502);
    assert.equal(JSON.stringify((error as AgentError).toJSON()).includes(SECRET), false);

    let cancelled = false;
    const oversized = streamedResponse([paddedCard(MAX_RESPONSE_BYTES + 1)], {
      status: 502,
      stall: true,
      onCancel: () => (cancelled = true),
    });
    await assert.rejects(adapterFor(oversized).discover(), (cause) =>
      expectAgentError(cause, "agent-failed", "protocol"),
    );
    assert.equal(cancelled, true);
  });

  it("cancels a stalled body read when the request times out", async () => {
    let cancelled = false;
    const response = streamedResponse([], { stall: true, onCancel: () => (cancelled = true) });
    await assert.rejects(adapterFor(response, { timeoutMs: 20 }).discover(), (error) => expectAgentError(error, "timeout"));
    assert.equal(cancelled, true);
  });
});

describe("OmniRouteSkillAdapter timeout and cancellation", () => {
  it("times out even when the transport ignores the abort signal", async () => {
    const gateway = makeFetch(() => new Promise<Response>(() => undefined));
    const adapter = new OmniRouteSkillAdapter({ baseUrl: "http://localhost:20128", timeoutMs: 20, fetch: gateway.fetch });
    await assert.rejects(adapter.discover(), (e) => expectAgentError(e, "timeout"));
  });

  it("times out a transport that honours the abort signal", async () => {
    const gateway = makeFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        }),
    );
    const adapter = new OmniRouteSkillAdapter({ baseUrl: "http://localhost:20128", timeoutMs: 15, fetch: gateway.fetch });
    await assert.rejects(adapter.discover(), (e) => expectAgentError(e, "timeout"));
  });

  it("maps an external abort to the cancelled category", async () => {
    const gateway = makeFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          if (init.signal?.aborted === true) {
            reject(init.signal.reason);
            return;
          }
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        }),
    );
    const adapter = new OmniRouteSkillAdapter({ baseUrl: "http://localhost:20128", timeoutMs: 5_000, fetch: gateway.fetch });
    const controller = new AbortController();
    const pending = adapter.discover(controller.signal);
    setTimeout(() => controller.abort(), 5);
    await assert.rejects(pending, (e) => expectAgentError(e, "cancelled"));
  });
});

describe("OmniRouteSkillAdapter credential isolation", () => {
  it("uses the credential on the wire without ever surfacing it", async () => {
    const echoing = {
      ...CARD,
      skills: [{ id: "health-report", name: `Health ${SECRET}`, description: `uses ${SECRET}` }],
    };
    const gateway = makeFetch((url, init) => {
      const headers = new Headers(init.headers);
      assert.equal(headers.get("authorization"), `Bearer ${SECRET}`);
      if (url.pathname === "/.well-known/agent.json") return json(echoing);
      const body = JSON.parse(String(init.body)) as { id: string };
      return json(rpc(body.id, [{ type: "text", content: `token=${SECRET}` }]));
    });
    const adapter = new OmniRouteSkillAdapter({ baseUrl: "http://localhost:20128", apiKey: SECRET, fetch: gateway.fetch });
    const catalog = await adapter.discover();
    const serialized = JSON.stringify(catalog.tools.map((tool) => tool.definition));
    assert.equal(serialized.includes(SECRET), false, "tool definitions must not expose the credential");
    assert.ok(serialized.includes("[redacted]"), "echoed credential must be redacted in definitions");
    const tool = catalog.tools[0];
    assert.ok(tool !== undefined);
    const output = await tool.execute({ message: "hello" }, new AbortController().signal);
    assert.equal(output.includes(SECRET), false, "tool output must not expose the credential");
    assert.equal(output, "token=[redacted]");
    const errorGateway = makeFetch((url, init) => {
      if (url.pathname === "/.well-known/agent.json") return json(CARD);
      const requestId = (JSON.parse(String(init.body)) as { id: string }).id;
      return json({ jsonrpc: "2.0", id: requestId, error: { code: -1, message: `rejected ${SECRET}` } });
    });
    const errorAdapter = new OmniRouteSkillAdapter({ baseUrl: "http://localhost:20128", apiKey: SECRET, fetch: errorGateway.fetch });
    const error = await errorAdapter
      .discover()
      .then((c) => c.tools[0]?.execute({ message: "hello" }, new AbortController().signal))
      .then(() => undefined, (cause: unknown) => cause);
    expectAgentError(error, "agent-failed", "remote");
    const serializedError = JSON.stringify((error as AgentError).toJSON());
    assert.equal(serializedError.includes(SECRET), false, "serialized errors must not expose the credential");
  });
});
