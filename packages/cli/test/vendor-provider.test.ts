import assert from "node:assert/strict";
import { createServer } from "node:http";
import { describe, it } from "node:test";
import {
  ProviderError,
  ValidationError,
  type Logger,
  type ProviderContext,
  type ProviderRequest,
  type ProviderStreamEvent,
} from "@nexus/contracts";
import {
  ConfigService,
  EventBus,
  checkProviderAdapter,
  collectProviderStream,
  ProviderConformanceCheckIds,
  type ConformanceReport,
} from "@nexus/core";
import { createLogger } from "@nexus/infrastructure";
import { createVendorProviderFactory } from "../dist/providers/vendor-provider.js";

const VENDOR_ID = "vendor.openai-compatible";
const REQUEST: ProviderRequest = {
  model: { providerId: VENDOR_ID, modelId: "gpt-3.5-turbo" },
  messages: [{ role: "user", content: "test message" }],
};

type RecordedCall = { url: string; init?: RequestInit };
type FakeResponse = {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  json?: () => unknown;
  text?: () => string;
  body?: ReadableStream<Uint8Array>;
};

function makeFakeFetch(recorded: RecordedCall[], response: FakeResponse): typeof fetch {
  const fake = async (url: string | URL, init?: RequestInit): Promise<Response> => {
    recorded.push({ url: String(url), init });
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
        async text(): Promise<string> {
          return response.text?.() ?? "error body";
        },
        async json(): Promise<unknown> {
          return { error: { message: "boom" } };
        },
        get body() {
          return response.body ?? null;
        },
      } as unknown as Response;
    }
    return {
      ok: true,
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
      async json(): Promise<unknown> {
        return response.json?.() ?? {};
      },
      async text(): Promise<string> {
        return response.text?.() ?? "";
      },
      get body() {
        return response.body ?? null;
      },
    } as unknown as Response;
  };
  return fake as unknown as typeof fetch;
}

function sseBody(events: string[]): ReadableStream<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for (const event of events) {
    chunks.push(new TextEncoder().encode(`data: ${event}\n\n`));
  }
  chunks.push(new TextEncoder().encode("data: [DONE]\n\n"));
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function silentLogger(): Logger {
  return createLogger({ level: "fatal", sinks: [() => undefined] });
}

function makeContext(): ProviderContext {
  return {
    providerId: VENDOR_ID,
    logger: silentLogger(),
    config: new ConfigService({ env: {} }),
    events: new EventBus(),
  };
}

describe("vendor provider adapter", () => {
  it("exposes correct descriptor and capabilities", async () => {
    const factory = createVendorProviderFactory();
    assert.equal(factory.providerId, VENDOR_ID);
    const adapter = await factory.create({}, makeContext());
    assert.equal(adapter.descriptor.id, VENDOR_ID);
    assert.equal(adapter.descriptor.name, "Vendor OpenAI-compatible provider");
    assert.equal(adapter.descriptor.version, "1.0.0");
    assert.equal(adapter.descriptor.contractVersion, "1.1.0");
    const caps = adapter.descriptor.capabilities;
    const chat = caps.find((c) => c.id === "chat.completion");
    assert.ok(chat !== undefined, "chat.completion capability present");
    assert.equal(chat?.version, "1.0.0");
    assert.equal(chat?.optional, undefined);
    const tools = caps.find((c) => c.id === "tools");
    assert.ok(tools !== undefined && tools.optional === true);
    const streaming = caps.find((c) => c.id === "streaming");
    assert.ok(streaming !== undefined && streaming.optional === true);
  });

  describe("vendor provider base URL security", () => {
    function adapterFor(
      recorded: RecordedCall[],
      options: { baseUrl?: string; allowInsecureHttp?: boolean } = {},
    ) {
      const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
        recorded.push({ url: String(url), init });
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          headers: {},
          async json(): Promise<unknown> {
            return { data: [], choices: [{ message: { content: "ok" }, finish_reason: "stop" }] };
          },
          get body() {
            return sseBody([JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })]);
          },
        } as unknown as Response;
      };
      return createVendorProviderFactory({ ...options, apiKey: "secret-test-key", fetch }).create({}, makeContext());
    }

    async function runMethod(
      adapter: Awaited<ReturnType<typeof adapterFor>>,
      method: "listModels" | "invoke" | "stream",
    ): Promise<void> {
      if (method === "listModels") {
        await adapter.listModels!();
      } else if (method === "invoke") {
        await adapter.invoke!(REQUEST);
      } else {
        for await (const event of adapter.stream!(REQUEST)) assert.ok(event);
      }
    }

    const methods = ["listModels", "invoke", "stream"] as const;

    it("keeps the default and custom HTTPS base URLs and appends endpoint paths", async () => {
      const defaultCalls: RecordedCall[] = [];
      await runMethod(await adapterFor(defaultCalls), "listModels");
      assert.equal(defaultCalls[0]?.url, "https://api.openai.com/v1/models");

      const customCalls: RecordedCall[] = [];
      await runMethod(await adapterFor(customCalls, { baseUrl: "https://gateway.example/custom/v1///" }), "listModels");
      assert.equal(customCalls[0]?.url, "https://gateway.example/custom/v1/models");
    });

    it("rejects insecure, public, invalid, and credential-bearing URLs before any request", async () => {
      const rejected = [
        { baseUrl: "http://localhost/v1" },
        { baseUrl: "http://example.com/v1", allowInsecureHttp: true },
        { baseUrl: "http://8.8.8.8/v1", allowInsecureHttp: true },
        { baseUrl: "http://172.15.0.1/v1", allowInsecureHttp: true },
        { baseUrl: "http://172.32.0.1/v1", allowInsecureHttp: true },
        { baseUrl: "http://192.167.1.1/v1", allowInsecureHttp: true },
        { baseUrl: "http://169.254.1.1/v1", allowInsecureHttp: true },
        { baseUrl: "http://[2001:db8::1]/v1", allowInsecureHttp: true },
        { baseUrl: "http://user:password@localhost/v1", allowInsecureHttp: true },
        { baseUrl: "https://user:password@gateway.example/v1" },
        { baseUrl: "ftp://localhost/v1", allowInsecureHttp: true },
        { baseUrl: "not a URL" },
      ];

      for (const options of rejected) {
        for (const method of methods) {
          const recorded: RecordedCall[] = [];
          const adapter = await adapterFor(recorded, options);
          await assert.rejects(runMethod(adapter, method), ValidationError, `${method}: ${options.baseUrl}`);
          assert.equal(recorded.length, 0, `${method}: ${options.baseUrl}`);
        }
      }
    });

    it("allows only explicit opt-in for localhost, loopback, RFC1918 IPv4 and ULA IPv6 HTTP", async () => {
      const allowed = [
        "http://localhost/v1",
        "http://service.localhost/v1",
        "http://127.0.0.1/v1",
        "http://10.20.30.40/v1",
        "http://172.16.0.1/v1",
        "http://172.31.255.254/v1",
        "http://192.168.1.10/v1",
        "http://[::1]/v1",
        "http://[fc00::1]/v1",
        "http://[fdff::1]/v1",
      ];

      for (const baseUrl of allowed) {
        const recorded: RecordedCall[] = [];
        const adapter = await adapterFor(recorded, { baseUrl, allowInsecureHttp: true });
        await adapter.listModels!();
        assert.equal(recorded.length, 1, baseUrl);
        assert.equal(new URL(recorded[0]!.url).protocol, "http:", baseUrl);
      }
    });

    it("disables redirects on all authenticated request paths", async () => {
      for (const method of methods) {
        const recorded: RecordedCall[] = [];
        const adapter = await adapterFor(recorded, { baseUrl: "https://gateway.example/v1" });
        await runMethod(adapter, method);
        assert.equal(recorded.length, 1, method);
        assert.equal(recorded[0]?.init?.redirect, "error", method);
        const headers = recorded[0]?.init?.headers as Record<string, string>;
        assert.equal(headers.Authorization, "Bearer secret-test-key", method);
      }
    });

    it("does not follow redirect responses or make a second request", async () => {
      const requests: string[] = [];
      const server = createServer((request, response) => {
        requests.push(request.url ?? "");
        response.writeHead(302, { location: "/redirect-target" });
        response.end();
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });

      try {
        const address = server.address();
        assert.ok(address !== null && typeof address !== "string");
        const adapter = await createVendorProviderFactory({
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          allowInsecureHttp: true,
          apiKey: "secret-test-key",
        }).create({}, makeContext());

        await assert.rejects(adapter.listModels!(), ProviderError);
        assert.deepEqual(requests, ["/v1/models"]);
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      }
    });
  });

  it("injects auth header as bearer Authorization", async () => {
    const recorded: RecordedCall[] = [];
    const fetch = makeFakeFetch(recorded, {
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { "content-type": "application/json" },
      json: () => ({ data: [] }),
    });
    const factory = createVendorProviderFactory({ apiKey: "sk-test", fetch });
    const adapter = await factory.create({}, makeContext());
    await adapter.listModels!();
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].url, "https://api.openai.com/v1/models");
    const headers = recorded[0].init?.headers as Record<string, string>;
    assert.equal(headers.Authorization, "Bearer sk-test");
  });

  it("keeps auth, forwards tools and signal, and parses string arguments on POST", async () => {
    const recorded: RecordedCall[] = [];
    const toolCall = { id: "c1", type: "function", function: { name: "weather", arguments: '{"city":"sh"}' } };
    const fetch = makeFakeFetch(recorded, {
      ok: true,
      status: 200,
      statusText: "OK",
      headers: {},
      json: () => ({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [toolCall] } }] }),
      body: sseBody([]),
    });
    const adapter = await createVendorProviderFactory({ apiKey: "sk-test", fetch }).create({}, makeContext());
    const request: ProviderRequest = { ...REQUEST, tools: [{ name: "weather", parameters: { type: "object" } }] };
    const { signal } = new AbortController();
    const response = await adapter.invoke!(request, { signal });
    for await (const event of adapter.stream!(request, { signal })) assert.ok(event);
    assert.deepEqual(response.toolCalls?.[0]?.arguments, { city: "sh" });
    assert.equal(recorded.length, 2);
    for (const call of recorded) {
      const headers = call.init?.headers as Record<string, string>;
      assert.equal(headers.Authorization, "Bearer sk-test");
      assert.equal(headers["Content-Type"], "application/json");
      assert.equal(call.init?.signal, signal);
      assert.equal(JSON.parse(String(call.init?.body)).tools[0].function.name, "weather");
    }
  });

  it("uses header auth type with custom header name", async () => {
    const recorded: RecordedCall[] = [];
    const fetch = makeFakeFetch(recorded, {
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { "content-type": "application/json" },
      json: () => ({ data: [] }),
    });
    const factory = createVendorProviderFactory({
      apiKey: "my-key",
      auth: { type: "header", headerName: "X-Api-Key" },
      fetch,
    });
    const adapter = await factory.create({}, makeContext());
    await adapter.listModels!();
    const headers = recorded[0].init?.headers as Record<string, string>;
    assert.equal(headers["X-Api-Key"], "my-key");
  });

  it("sends no auth header for auth type none", async () => {
    const recorded: RecordedCall[] = [];
    const fetch = makeFakeFetch(recorded, {
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { "content-type": "application/json" },
      json: () => ({ data: [] }),
    });
    const factory = createVendorProviderFactory({ apiKey: "sk-test", auth: { type: "none" }, fetch });
    const adapter = await factory.create({}, makeContext());
    await adapter.listModels!();
    const headers = recorded[0].init?.headers as Record<string, string>;
    assert.equal(headers.Authorization, undefined);
  });

  it("lists models mapped from /models response", async () => {
    const recorded: RecordedCall[] = [];
    const fetch = makeFakeFetch(recorded, {
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { "content-type": "application/json" },
      json: () => ({
        data: [
          {
            id: "gpt-3.5-turbo",
            display_name: "GPT 3.5 Turbo",
            context_window: 4096,
            max_output_tokens: 1024,
            input_modalities: ["text"],
            output_modalities: ["text"],
            tool_calling: true,
            streaming: true,
          },
          { id: "gpt-4" },
        ],
      }),
    });
    const factory = createVendorProviderFactory({ fetch });
    const adapter = await factory.create({}, makeContext());
    const models = await adapter.listModels!();
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].url, "https://api.openai.com/v1/models");
    assert.equal(models.length, 2);
    assert.equal(models[0].providerId, VENDOR_ID);
    assert.equal(models[0].modelId, "gpt-3.5-turbo");
    assert.equal(models[0].displayName, "GPT 3.5 Turbo");
    assert.equal(models[0].contextWindow, 4096);
    assert.equal(models[0].maxOutputTokens, 1024);
    assert.equal(models[0].toolCalling, true);
    assert.equal(models[0].streaming, true);
    assert.equal(models[1].providerId, VENDOR_ID);
    assert.equal(models[1].modelId, "gpt-4");
  });

  it("invoke maps choices[0].message content, finishReason, toolCalls and usage", async () => {
    const recorded: RecordedCall[] = [];
    const fetch = makeFakeFetch(recorded, {
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { "content-type": "application/json" },
      json: () => ({
        id: "chatcmpl-123",
        model: "gpt-3.5-turbo",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: "hello world",
              tool_calls: [
                {
                  id: "call_1",
                  function: { name: "get_weather", arguments: { city: "NYC" } },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
      }),
    });
    const factory = createVendorProviderFactory({ fetch });
    const adapter = await factory.create({}, makeContext());
    const response = await adapter.invoke!(REQUEST);
    assert.equal(recorded[0].url, "https://api.openai.com/v1/chat/completions");
    const body = JSON.parse((recorded[0].init?.body as string) ?? "{}");
    assert.equal(body.model, "gpt-3.5-turbo");
    assert.equal(body.messages[0].role, "user");
    assert.equal(body.messages[0].content, "test message");
    assert.equal(body.stream, false);
    assert.equal(response.content, "hello world");
    assert.equal(response.finishReason, "tool-calls");
    assert.deepEqual(response.toolCalls, [{ id: "call_1", name: "get_weather", arguments: { city: "NYC" } }]);
    assert.deepEqual(response.usage, { inputTokens: 5, outputTokens: 7, totalTokens: 12 });
    assert.equal(response.model?.providerId, VENDOR_ID);
    assert.equal(response.model?.modelId, "gpt-3.5-turbo");
  });

  for (const [label, toolCall] of [
    ["missing id", { function: { name: "weather", arguments: "{}" } }],
    ["missing function name", { id: "c1", function: { arguments: "{}" } }],
    ["non-object tool call", null],
  ] as const) {
    it(`invoke rejects a tool call with ${label} instead of silently dropping it`, async () => {
      const fetch = makeFakeFetch([], {
        ok: true,
        status: 200,
        statusText: "OK",
        headers: {},
        json: () => ({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [toolCall] } }] }),
      });
      const adapter = await createVendorProviderFactory({ fetch }).create({}, makeContext());
      await assert.rejects(adapter.invoke!(REQUEST), (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "provider-failed");
        assert.equal(error.details?.providerId, VENDOR_ID);
        assert.equal(error.retryable, false);
        assert.match(error.message, /invalid tool call|missing an id or name/i);
        return true;
      });
    });
  }

  it("invoke usage fields are non-negative", async () => {
    const recorded: RecordedCall[] = [];
    const fetch = makeFakeFetch(recorded, {
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { "content-type": "application/json" },
      json: () => ({
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      }),
    });
    const factory = createVendorProviderFactory({ fetch });
    const adapter = await factory.create({}, makeContext());
    const response = await adapter.invoke!(REQUEST);
    assert.ok(response.usage!.inputTokens! >= 0);
    assert.ok(response.usage!.outputTokens! >= 0);
    assert.ok(response.usage!.totalTokens! >= 0);
  });

  it("stream maps start/delta/done events", async () => {
    const recorded: RecordedCall[] = [];
    const fetch = makeFakeFetch(recorded, {
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { "content-type": "text/event-stream" },
      body: sseBody([
        JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant" } }] }),
        JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "Hello" } }] }),
        JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: " world" } }] }),
        JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
      ]),
    });
    const factory = createVendorProviderFactory({ fetch });
    const adapter = await factory.create({}, makeContext());
    const events: ProviderStreamEvent[] = [];
    for await (const event of adapter.stream!(REQUEST)) {
      events.push(event);
    }
    assert.equal(recorded[0].url, "https://api.openai.com/v1/chat/completions");
    assert.equal(events[0]?.type, "start");
    const deltas = events.filter((e) => e.type === "delta");
    assert.equal(deltas.length, 2);
    assert.equal((deltas[0] as ProviderStreamEvent & { type: "delta" }).text, "Hello");
    assert.equal((deltas[1] as ProviderStreamEvent & { type: "delta" }).text, " world");
    const done = events.at(-1);
    assert.equal(done?.type, "done");
  });

  it("healthCheck returns healthy", async () => {
    const fetch = makeFakeFetch([], {
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { "content-type": "application/json" },
      json: () => ({ data: [] }),
    });
    const factory = createVendorProviderFactory({ fetch });
    const adapter = await factory.create({}, makeContext());
    const health = await adapter.healthCheck!();
    assert.equal(health.status, "healthy");
    assert.ok(health.checkedAt);
  });

  it("fetch throw maps to ProviderError provider-failed with cause", async () => {
    const throwingRecorded: RecordedCall[] = [];
    const throwingFetch = async (_url: string | URL, _init?: RequestInit): Promise<Response> => {
      throwingRecorded.push({ url: "throw", init: undefined });
      throw new Error("ECONNREFUSED");
    };
    const factory = createVendorProviderFactory({ fetch: throwingFetch as typeof fetch });
    const adapter = await factory.create({}, makeContext());
    await assert.rejects(
      adapter.listModels!(),
      (error: ProviderError) => {
        assert.equal(error.name, "ProviderError");
        assert.equal(error.details?.category, "provider-failed");
        assert.ok(error.cause instanceof Error);
        assert.equal((error.cause as Error).message, "ECONNREFUSED");
        return true;
      },
    );
    assert.equal(throwingRecorded.length, 1);
  });

  it("non-2xx maps to ProviderError provider-failed with details.status", async () => {
    const recorded: RecordedCall[] = [];
    const fetch = makeFakeFetch(recorded, {
      ok: false,
      status: 500,
      statusText: "Internal Server Error",
      headers: { "content-type": "application/json" },
    });
    const factory = createVendorProviderFactory({ fetch });
    const adapter = await factory.create({}, makeContext());
    await assert.rejects(
      adapter.listModels!(),
      (error: ProviderError) => {
        assert.equal(error.details?.category, "provider-failed");
        assert.equal(error.details?.status, 500);
        assert.ok(error.cause instanceof Error);
        return true;
      },
    );
    assert.equal(recorded.length, 1);
  });

  it("redacts API keys and bounds remote HTTP error details", async () => {
    const apiKey = "vendor-secret-test-key";
    const fetch = async (): Promise<Response> =>
      ({
        ok: false,
        status: 401,
        statusText: "Unauthorized",
        headers: {},
        async text(): Promise<string> {
          return `invalid credential ${apiKey}`;
        },
        get body() {
          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(`invalid credential ${apiKey}`));
              controller.close();
            },
          });
        },
      }) as unknown as Response;
    const factory = createVendorProviderFactory({ apiKey, fetch });
    const adapter = await factory.create({}, makeContext());
    await assert.rejects(adapter.listModels!(), (error: ProviderError) => {
      assert.equal(error.details?.status, 401);
      assert.equal(error.message.includes(apiKey), false);
      assert.equal((error.cause as Error).message.includes(apiKey), false);
      assert.ok(error.message.includes("[redacted]"));
      return true;
    });
  });

  it("bounds oversized HTTP error bodies and cancels the response reader", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(10_000)));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetch = makeFakeFetch([], {
      ok: false,
      status: 502,
      statusText: "Bad Gateway",
      headers: {},
      body,
    });
    const adapter = await createVendorProviderFactory({ fetch }).create({}, makeContext());
    await assert.rejects(adapter.listModels!(), (error: ProviderError) => {
      const detail = (error.cause as Error).message;
      assert.equal(new TextEncoder().encode(detail).byteLength, 8 * 1024);
      return true;
    });
    assert.equal(cancelled, true);
  });

  it("keeps HTTP error details within a UTF-8 byte boundary", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`${"a".repeat(8191)}€`));
        controller.close();
      },
    });
    const fetch = makeFakeFetch([], {
      ok: false,
      status: 500,
      statusText: "Internal Server Error",
      headers: {},
      body,
    });
    const adapter = await createVendorProviderFactory({ fetch }).create({}, makeContext());
    await assert.rejects(adapter.listModels!(), (error: ProviderError) => {
      const detail = (error.cause as Error).message;
      assert.equal(detail, "a".repeat(8191));
      assert.ok(new TextEncoder().encode(detail).byteLength <= 8 * 1024);
      return true;
    });
  });

  it("redacts API keys in JSON-escaped HTTP error text", async () => {
    const apiKey = 'vendor"secret';
    const escapedKey = JSON.stringify(apiKey).slice(1, -1);
    const fetch = makeFakeFetch([], {
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      headers: {},
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`invalid key: ${escapedKey}`));
          controller.close();
        },
      }),
    });
    const adapter = await createVendorProviderFactory({ apiKey, fetch }).create({}, makeContext());
    await assert.rejects(adapter.listModels!(), (error: ProviderError) => {
      assert.equal(error.message.includes(escapedKey), false);
      assert.equal(error.message.includes(apiKey), false);
      assert.ok(error.message.includes("[redacted]"));
      return true;
    });
  });

  it("redacts API keys with JSON-escaped slashes", async () => {
    const apiKey = "a/b";
    const escapedKey = "a\\/b";
    const fetch = makeFakeFetch([], {
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      headers: {},
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`invalid key: ${escapedKey}`));
          controller.close();
        },
      }),
    });
    const adapter = await createVendorProviderFactory({ apiKey, fetch }).create({}, makeContext());
    await assert.rejects(adapter.listModels!(), (error: ProviderError) => {
      assert.equal(error.message.includes(escapedKey), false);
      assert.equal(error.message.includes(apiKey), false);
      assert.ok(error.message.includes("[redacted]"));
      return true;
    });
  });

  it("does not call text() when an HTTP error response has no body", async () => {
    const apiKey = "vendor-secret";
    let textCalls = 0;
    const fetch = async (): Promise<Response> =>
      ({
        ok: false,
        status: 503,
        statusText: `unavailable ${apiKey}`,
        headers: {},
        async text(): Promise<string> {
          textCalls += 1;
          return apiKey;
        },
        get body() {
          return null;
        },
      }) as unknown as Response;
    const adapter = await createVendorProviderFactory({ apiKey, fetch }).create({}, makeContext());
    await assert.rejects(adapter.listModels!(), (error: ProviderError) => {
      assert.equal(error.message.includes(apiKey), false);
      assert.ok(error.message.includes("[redacted]"));
      return true;
    });
    assert.equal(textCalls, 0);
  });

  it("dispose is idempotent no-op", async () => {
    const factory = createVendorProviderFactory();
    const adapter = await factory.create({}, makeContext());
    await adapter.dispose!();
    await adapter.dispose!();
  });

  it("checkProviderAdapter returns ok=true", async () => {
    const recorded: RecordedCall[] = [];
    const fetch = makeFakeFetch(recorded, {
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { "content-type": "application/json" },
      json: () => ({
        choices: [{ index: 0, message: { role: "assistant", content: "conformance probe" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
        model: "conformance",
      }),
      body: sseBody([
        JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "conformance probe" } }] }),
        JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 }, model: "conformance" }),
      ]),
    });
    const factory = createVendorProviderFactory({ fetch });
    const adapter = await factory.create({}, makeContext());
    const report: ConformanceReport = await checkProviderAdapter(adapter, {
      request: REQUEST,
      probeTimeoutMs: 1000,
      expectStreaming: true,
      expectDeterministic: true,
    });
    assert.ok(report.ok, `Conformance failed with checks: ${report.checks.map((c) => `${c.id}:${c.detail}`).join(", ")}`);
    assert.equal(report.adapterId, VENDOR_ID);
    assert.deepEqual(report.checks.map((c) => c.id), [...ProviderConformanceCheckIds]);
    assert.equal(report.checks.every((c) => c.ok), true);
  });
});

describe("vendor provider multimodal request content", () => {
  async function adapterFor(recorded: RecordedCall[]) {
    const fetch = makeFakeFetch(recorded, {
      ok: true,
      status: 200,
      statusText: "OK",
      headers: {},
      json: () => ({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }),
      body: sseBody([]),
    });
    return await createVendorProviderFactory({ fetch }).create({}, makeContext());
  }

  const requestWithMessages = (messages: ProviderRequest["messages"]): ProviderRequest => ({
    ...REQUEST,
    messages,
  });

  for (const method of ["invoke", "stream"] as const) {
    it(`${method} preserves plain string content`, async () => {
      const recorded: RecordedCall[] = [];
      const adapter = await adapterFor(recorded);
      const request = requestWithMessages([{ role: "user", content: "plain text" }]);
      if (method === "invoke") await adapter.invoke!(request);
      else for await (const event of adapter.stream!(request)) assert.ok(event);
      const body = JSON.parse(String(recorded[0]?.init?.body));
      assert.deepEqual(body.messages, [{ role: "user", content: "plain text" }]);
    });

    it(`${method} maps image and mixed content consistently across message roles`, async () => {
      const recorded: RecordedCall[] = [];
      const adapter = await adapterFor(recorded);
      const messages: ProviderRequest["messages"] = [
        { role: "system", content: [{ type: "text", text: "system " }, { type: "text", text: "text" }] },
        {
          role: "assistant",
          content: [
            { type: "text", text: "look " },
            { type: "image", url: "https://example.test/assistant.png", mimeType: "image/png" },
            { type: "text", text: " here" },
          ],
        },
        {
          role: "user",
          content: [{ type: "image", url: "https://example.test/user.png" }],
        },
        {
          role: "tool",
          toolCallId: "call-1",
          content: [
            { type: "text", text: "result " },
            { type: "image", url: "https://example.test/tool.png" },
          ],
        },
      ];
      const request = requestWithMessages(messages);
      if (method === "invoke") await adapter.invoke!(request);
      else for await (const event of adapter.stream!(request)) assert.ok(event);

      const body = JSON.parse(String(recorded[0]?.init?.body));
      assert.deepEqual(body.messages, [
        { role: "system", content: "system text" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "look " },
            { type: "image_url", image_url: { url: "https://example.test/assistant.png" } },
            { type: "text", text: " here" },
          ],
        },
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: "https://example.test/user.png" } }],
        },
        {
          role: "tool",
          content: [
            { type: "text", text: "result " },
            { type: "image_url", image_url: { url: "https://example.test/tool.png" } },
          ],
          tool_call_id: "call-1",
        },
      ]);
    });

    it(`${method} rejects file content before making a request`, async () => {
      const recorded: RecordedCall[] = [];
      const adapter = await adapterFor(recorded);
      const request = requestWithMessages([
        { role: "user", content: [{ type: "text", text: "read this " }, { type: "file", uri: "file:///tmp/doc.txt" }] },
      ]);
      const operation = async (): Promise<void> => {
        if (method === "invoke") await adapter.invoke!(request);
        else for await (const event of adapter.stream!(request)) assert.ok(event);
      };
      await assert.rejects(operation(), (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.details?.category, "invalid-request");
        assert.equal(error.details?.providerId, VENDOR_ID);
        assert.equal(error.retryable, false);
        return true;
      });
      assert.equal(recorded.length, 0);
    });
  }
});

describe("vendor provider streaming tool calls", () => {
  const frame = (toolCalls: unknown[], finishReason: string | null = null): string =>
    JSON.stringify({ choices: [{ delta: { tool_calls: toolCalls }, finish_reason: finishReason }] });
  const finished = JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });

  async function collect(
    text: string,
    chunkSize = text.length,
    toolCallIdentity?: "incremental" | "repeated",
  ): Promise<ProviderStreamEvent[]> {
    const bytes = new TextEncoder().encode(text);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < bytes.length; at += chunkSize) controller.enqueue(bytes.slice(at, at + chunkSize));
        controller.close();
      },
    });
    const fetch = makeFakeFetch([], { ok: true, status: 200, statusText: "OK", headers: {}, body });
    const adapter = await createVendorProviderFactory({ fetch, toolCallIdentity }).create({}, makeContext());
    const events: ProviderStreamEvent[] = [];
    for await (const event of adapter.stream!(REQUEST)) events.push(event);
    return events;
  }

  const sse = (...frames: string[]): string => [...frames, "[DONE]"].map((data) => `data: ${data}\n\n`).join("");

  function assertCalls(events: ProviderStreamEvent[], expected: unknown[]): void {
    assert.deepEqual(
      events.flatMap((event) => (event.type === "tool-call" ? [event.toolCall] : [])),
      expected,
    );
    const done = events.filter((event) => event.type === "done");
    assert.equal(done.length, 1);
    assert.equal(events.at(-1), done[0]);
    assert.equal(done[0]?.type === "done" && done[0].response.finishReason, "tool-calls");
    assert.deepEqual(done[0]?.type === "done" && done[0].response.toolCalls, expected);
  }

  it("joins fragmented ids, names and arguments, including empty fragments", async () => {
    const events = await collect(
      sse(
        frame([{ index: 0, id: "call_", function: { name: "get_", arguments: "" } }]),
        frame([{ index: 0, id: "1", function: { name: "weather", arguments: '{"ci' } }]),
        frame([{ index: 0, id: "", function: { name: "", arguments: "" } }]),
        frame([{ index: 0, function: { arguments: 'ty":"上海"}' } }]),
        finished,
      ),
      7,
    );
    assertCalls(events, [{ id: "call_1", name: "get_weather", arguments: { city: "上海" } }]);
  });

  it("accepts a successful tool-call SSE frame larger than the error text limit", async () => {
    const text = "x".repeat(9_000);
    const argumentsValue = JSON.stringify({ text });
    const events = await collect(
      sse(
        frame([{ index: 0, id: "call-large", function: { name: "read", arguments: argumentsValue } }]),
        finished,
      ),
    );
    assertCalls(events, [{ id: "call-large", name: "read", arguments: { text } }]);
  });

  it("keeps interleaved parallel calls apart and emits them in index order", async () => {
    const events = await collect(
      sse(
        frame([{ index: 1, id: "b", function: { name: "second", arguments: '{"n":' } }]),
        frame([{ index: 0, id: "a", function: { name: "first", arguments: '{"n":' } }]),
        frame([
          { index: 1, function: { arguments: "2}" } },
          { index: 0, function: { arguments: "1}" } },
        ]),
        finished,
      ),
    );
    assertCalls(events, [
      { id: "a", name: "first", arguments: { n: 1 } },
      { id: "b", name: "second", arguments: { n: 2 } },
    ]);
  });

  it("handles a final line without a newline, with and without [DONE]", async () => {
    const call = frame([{ index: 0, id: "a", function: { name: "f", arguments: "{}" } }], "tool_calls");
    for (const text of [`data: ${call}`, `data: ${call}\n\ndata: [DONE]`]) {
      assertCalls(await collect(text, 5), [{ id: "a", name: "f", arguments: {} }]);
    }
  });

  it("defaults missing arguments to an empty object", async () => {
    const events = await collect(sse(frame([{ index: 0, id: "a", function: { name: "f" } }]), finished));
    assertCalls(events, [{ id: "a", name: "f", arguments: {} }]);
  });

  it("rejects explicit null arguments as a non-object", async () => {
    const text = sse(frame([{ index: 0, id: "a", function: { name: "f", arguments: null } }]), finished);
    await assert.rejects(collect(text), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "provider-failed");
      assert.equal(error.details?.providerId, VENDOR_ID);
      assert.equal(error.retryable, false);
      assert.match(error.message, /non-object arguments/);
      return true;
    });
  });

  it("preserves native object arguments", async () => {
    const events = await collect(
      sse(frame([{ index: 0, id: "a", function: { name: "f", arguments: { city: "Paris" } } }]), finished),
    );
    assertCalls(events, [{ id: "a", name: "f", arguments: { city: "Paris" } }]);
  });

  it("parses valid JSON string arguments", async () => {
    const events = await collect(
      sse(frame([{ index: 0, id: "a", function: { name: "f", arguments: '{"city":"Paris"}' } }]), finished),
    );
    assertCalls(events, [{ id: "a", name: "f", arguments: { city: "Paris" } }]);
  });

  for (const [label, args, message] of [
    ["invalid JSON", '{"city":', /invalid JSON arguments/],
    ["a non-object", "[1]", /non-object arguments/],
  ] as const) {
    it(`rejects ${label} arguments before emitting any call`, async () => {
      const text = sse(
        frame([
          { index: 0, id: "a", function: { name: "ok", arguments: "{}" } },
          { index: 1, id: "b", function: { name: "bad", arguments: args } },
        ]),
        finished,
      );
      await assert.rejects(collect(text), (error: unknown) => error instanceof ProviderError && message.test(error.message));
    });
  }

  it("rejects a call with no id and a stream cut off before the call completed", async () => {
    const noId = sse(frame([{ index: 0, function: { name: "f", arguments: "{}" } }]), finished);
    await assert.rejects(collect(noId), /missing an id or name/);
    const cut = `data: ${frame([{ index: 0, id: "a", function: { name: "f" } }])}\n\n`;
    await assert.rejects(collect(cut), /ended before its tool calls completed/);
  });

  it("rejects non-object entries in delta.tool_calls", async () => {
    const text = `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [null] } }] })}\n\n`;
    await assert.rejects(collect(text), /non-object tool call/);
  });

  it("keeps equal adjacent fragments by default", async () => {
    const part = frame([{ index: 0, id: "ha", function: { name: "ha" } }]);
    const events = await collect(sse(part, part, finished));
    assertCalls(events, [{ id: "haha", name: "haha", arguments: {} }]);
  });

  it("appends repeated full values by default and keeps one in repeated mode", async () => {
    const part = (args: string): string =>
      frame([{ index: 0, id: "call_1", function: { name: "weather", arguments: args } }]);
    const text = sse(part('{"n":'), part("1}"), finished);
    assertCalls(await collect(text), [{ id: "call_1call_1", name: "weatherweather", arguments: { n: 1 } }]);
    assertCalls(await collect(text, text.length, "repeated"), [
      { id: "call_1", name: "weather", arguments: { n: 1 } },
    ]);
  });

  it("rejects a changed id or name in repeated mode", async () => {
    for (const changed of [{ id: "b" }, { function: { name: "g" } }]) {
      const text = sse(
        frame([{ index: 0, id: "a", function: { name: "f" } }]),
        frame([{ index: 0, ...changed }]),
        finished,
      );
      await assert.rejects(collect(text, text.length, "repeated"), ProviderError);
    }
  });

  it("rejects an unknown toolCallIdentity option", () => {
    assert.throws(
      () => createVendorProviderFactory({ toolCallIdentity: "auto" as "repeated" }),
      /toolCallIdentity/,
    );
  });
});

describe("vendor provider invoke tool arguments", () => {
  for (const [label, args, message] of [
    ["invalid JSON", '{"city":', /invalid JSON arguments/],
    ["a JSON array", "[1]", /non-object arguments/],
    ["a JSON string", '"x"', /non-object arguments/],
    ["a JSON number", "1", /non-object arguments/],
    ["JSON null", "null", /non-object arguments/],
  ] as const) {
    it(`rejects ${label} with a ProviderError`, async () => {
      const toolCall = { id: "c1", type: "function", function: { name: "f", arguments: args } };
      const fetch = makeFakeFetch([], {
        ok: true,
        status: 200,
        statusText: "OK",
        headers: {},
        json: () => ({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [toolCall] } }] }),
      });
      const adapter = await createVendorProviderFactory({ fetch }).create({}, makeContext());
      await assert.rejects(adapter.invoke!(REQUEST), (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.code, "NEXUS_PROVIDER");
        assert.equal(error.retryable, false);
        assert.equal(error.details?.category, "provider-failed");
        assert.equal(error.details?.providerId, VENDOR_ID);
        assert.match(error.message, message);
        return true;
      });
    });
  }
});

describe("vendor provider stream integrity", () => {
  const encoder = new TextEncoder();
  const textFrame = (content: string, finishReason: string | null = null): string =>
    `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: finishReason }] })}\n\n`;
  const DONE = "data: [DONE]\n\n";

  interface Probe {
    body: ReadableStream<Uint8Array>;
    cancelled: () => boolean;
  }

  /** A body that serves `text`, then closes, errors or (with "open") stays pending forever. */
  function probe(text: string, ending: "close" | "open" | Error = "close"): Probe {
    let cancelled = false;
    let served = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (!served) {
            served = true;
            if (text !== "") {
              controller.enqueue(encoder.encode(text));
              return;
            }
          }
          if (ending === "close") controller.close();
          else if (ending === "open") return new Promise<void>(() => undefined);
          else controller.error(ending);
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    return { body, cancelled: () => cancelled };
  }

  function probeChunks(chunks: string[], ending: "close" | "open" = "close"): Probe {
    let cancelled = false;
    let index = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const text = chunks[index++];
          if (text !== undefined) {
            controller.enqueue(encoder.encode(text));
            return;
          }
          if (ending === "close") controller.close();
          else return new Promise<void>(() => undefined);
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    return { body, cancelled: () => cancelled };
  }

  async function adapterFor(
    body: ReadableStream<Uint8Array>,
    recorded: RecordedCall[] = [],
    apiKey?: string,
  ) {
    const fetch = makeFakeFetch(recorded, { ok: true, status: 200, statusText: "OK", headers: {}, body });
    return await createVendorProviderFactory({ fetch, ...(apiKey !== undefined ? { apiKey } : {}) }).create({}, makeContext());
  }

  /** Fails instead of hanging when a stream never settles. */
  async function within<T>(operation: Promise<T>, ms = 500): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("stream did not settle")), ms);
    });
    try {
      return await Promise.race([operation, expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function run(source: Probe, apiKey?: string): Promise<{ events: ProviderStreamEvent[]; error?: unknown }> {
    const adapter = await adapterFor(source.body, [], apiKey);
    const events: ProviderStreamEvent[] = [];
    try {
      await within(
        (async () => {
          for await (const event of adapter.stream!(REQUEST)) events.push(event);
        })(),
      );
    } catch (error) {
      return { events, error };
    }
    return { events };
  }

  function assertDone(result: { events: ProviderStreamEvent[]; error?: unknown }, content: string, reason = "stop"): void {
    assert.equal(result.error, undefined);
    const last = result.events.at(-1);
    assert.equal(last?.type, "done");
    assert.equal(last?.type === "done" && last.response.content, content);
    assert.equal(last?.type === "done" && last.response.finishReason, reason);
    assert.equal(result.events.filter((event) => event.type === "done").length, 1);
  }

  function assertFailed(
    result: { events: ProviderStreamEvent[]; error?: unknown },
    message: RegExp,
    category = "provider-failed",
  ): ProviderError {
    assert.equal(result.events.filter((event) => event.type === "done").length, 0, "done must not be emitted");
    const error = result.error;
    assert.ok(error instanceof ProviderError, `expected a ProviderError, got ${String(error)}`);
    assert.match(error.message, message);
    assert.equal(error.details?.category, category);
    assert.equal(error.details?.providerId, VENDOR_ID);
    assert.equal(error.retryable, false);
    return error;
  }

  it("streams normal text, tolerating comments, keep-alives, other fields and CRLF", async () => {
    const text =
      ": keep-alive\n\nevent: message\nid: 1\nretry: 100\ndata:\n\n" +
      textFrame("Hel") +
      ": ping\n\n" +
      textFrame("lo", "stop").replaceAll("\n", "\r\n") +
      DONE;
    assertDone(await run(probe(text)), "Hello");
  });

  it("accepts a finish_reason without [DONE]", async () => {
    assertDone(await run(probe(textFrame("abc", "length"))), "abc", "length");
  });

  it("accepts successful SSE content larger than the remote error text limit", async () => {
    const content = "x".repeat(9_000);
    assertDone(await run(probe(`event: message\n${textFrame(content, "stop")}${DONE}`)), content);
  });

  it("completes on finish_reason while the connection stays open, once, and cancels/releases the reader", async () => {
    const source = probe(textFrame("abc", "stop"), "open");
    const result = await run(source);
    assertDone(result, "abc");
    assert.equal(source.cancelled(), true);
    assert.equal(source.body.locked, false);
  });

  const usage = { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 };
  const usageFrame = `data: ${JSON.stringify({ choices: [], usage })}\n\n`;

  it("includes usage carried on the finish_reason frame", async () => {
    const frame = JSON.stringify({
      choices: [{ delta: { content: "abc" }, finish_reason: "stop" }],
      usage,
    });
    const result = await run(probe(`data: ${frame}\n\n`, "open"));
    assertDone(result, "abc");
    const done = result.events.find((event) => event.type === "done");
    assert.deepEqual(done?.type === "done" ? done.response.usage : undefined, {
      inputTokens: 2,
      outputTokens: 3,
      totalTokens: 5,
    });
  });

  it("includes usage from a separate SSE frame after finish_reason", async () => {
    const result = await run(probeChunks([textFrame("abc", "stop"), usageFrame], "open"));
    assertDone(result, "abc");
    const done = result.events.find((event) => event.type === "done");
    assert.deepEqual(done?.type === "done" ? done.response.usage : undefined, {
      inputTokens: 2,
      outputTokens: 3,
      totalTokens: 5,
    });
  });

  it("finishes after the usage grace period when no usage arrives and the connection stays open", async () => {
    const source = probe(textFrame("abc", "stop"), "open");
    const result = await run(source);
    assertDone(result, "abc");
    const done = result.events.find((event) => event.type === "done");
    assert.equal(done?.type === "done" ? done.response.usage : undefined, undefined);
    assert.equal(source.cancelled(), true);
    assert.equal(source.body.locked, false);
  });

  it("finishes and cancels an open connection after usage arrives", async () => {
    const source = probeChunks([textFrame("abc", "stop"), usageFrame], "open");
    const result = await run(source);
    assertDone(result, "abc");
    assert.deepEqual(
      result.events.find((event) => event.type === "done")?.type === "done"
        ? result.events.find((event) => event.type === "done")?.response.usage
        : undefined,
      { inputTokens: 2, outputTokens: 3, totalTokens: 5 },
    );
    assert.equal(source.cancelled(), true);
    assert.equal(source.body.locked, false);
  });

  it("cancels after finish_reason while waiting for usage without emitting done", async () => {
    const source = probe(textFrame("", "stop"), "open");
    const adapter = await adapterFor(source.body);
    const controller = new AbortController();
    const iterator = adapter.stream!(REQUEST, { signal: controller.signal })[Symbol.asyncIterator]();
    assert.equal((await iterator.next()).value?.type, "start");
    const pending = iterator.next();
    setImmediate(() => controller.abort());
    await assert.rejects(within(pending), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "cancelled");
      return true;
    });
    assert.equal(source.cancelled(), true);
    assert.equal(source.body.locked, false);
  });

  it("accepts [DONE] without a finish_reason", async () => {
    assertDone(await run(probe(textFrame("abc") + DONE)), "abc");
  });

  it("completes on [DONE] even if the connection stays open, and cancels the body", async () => {
    const source = probe(textFrame("abc") + DONE, "open");
    assertDone(await run(source), "abc");
    assert.equal(source.cancelled(), true);
  });

  it("rejects truncated text", async () => {
    const result = await run(probe(textFrame("Hel")));
    assertFailed(result, /ended before a completion signal/);
    assert.deepEqual(
      result.events.map((event) => event.type),
      ["start", "delta"],
    );
  });

  it("rejects a final frame cut off in the middle of its JSON", async () => {
    assertFailed(await run(probe(textFrame("Hel") + 'data: {"choices":[{"del')), /invalid JSON/);
  });

  for (const [label, text] of [
    ["an empty body", ""],
    ["only keep-alive comments", ": ping\n\n: ping\n\n"],
    ["a non-SSE body", '{"object":"chat.completion"}'],
  ] as const) {
    it(`rejects abnormal EOF: ${label}`, async () => {
      assertFailed(await run(probe(text)), /ended before a completion signal/);
    });
  }

  it("rejects corrupt SSE JSON even when finish_reason and [DONE] follow", async () => {
    const source = probe(textFrame("a") + "data: {not json}\n\n" + textFrame("b", "stop") + DONE, "open");
    assertFailed(await run(source), /invalid JSON/);
    assert.equal(source.cancelled(), true);
  });

  const errorFrame = 'data: {"error":{"message":"upstream overloaded"}}\n\n';
  for (const [label, text] of [
    ["before [DONE]", textFrame("a") + errorFrame + DONE],
    ["before EOF", textFrame("a") + errorFrame],
    ["after finish_reason", textFrame("a", "stop") + errorFrame + DONE],
  ] as const) {
    it(`rejects an in-band error payload ${label}`, async () => {
      assertFailed(await run(probe(text)), /upstream overloaded/);
    });
  }

  it("redacts API keys from SSE JSON error payloads", async () => {
    const apiKey = 'vendor"secret';
    const escapedKey = JSON.stringify(apiKey).slice(1, -1);
    const error = assertFailed(
      await run(probe(`data: ${JSON.stringify({ error: { message: `invalid ${escapedKey}` } })}\n\n`), apiKey),
      /invalid/,
    );
    assert.equal(error.message.includes(escapedKey), false);
    assert.equal(error.message.includes(apiKey), false);
    assert.ok(error.message.includes("[redacted]"));
    assert.equal((error.cause as Error).message.includes(apiKey), false);
  });

  it("bounds and cancels a named message event with an oversized in-band error", async () => {
    const message = `upstream ${"x".repeat(10_000)}`;
    const source = probe(
      `event: message\ndata: ${JSON.stringify({ error: { message } })}\n\n` + DONE,
    );
    const error = assertFailed(await run(source), /reported an error/);
    assert.ok(new TextEncoder().encode((error.cause as Error).message).byteLength <= 8 * 1024);
    assert.equal(source.cancelled(), true);
  });

  it("rejects an SSE event: error frame even when its payload has no error property", async () => {
    const source = probe(
      textFrame("a") + 'event: error\ndata: {"message":"upstream overloaded"}\n\n' + DONE,
    );
    assertFailed(await run(source), /error event.*upstream overloaded/i);
    assert.equal(source.cancelled(), true);
  });

  it("recognizes an SSE error event when event: appears before data:", async () => {
    const source = probe('event: error\ndata: {"message":"upstream overloaded"}\n\n' + DONE);
    assertFailed(await run(source), /error event.*upstream overloaded/i);
    assert.equal(source.cancelled(), true);
  });

  it("recognizes an SSE error event without a data field", async () => {
    const source = probe("event: error\n\n" + DONE);
    assertFailed(await run(source), /error event/i);
    assert.equal(source.cancelled(), true);
  });

  it("recognizes an SSE error event when event: appears after data:", async () => {
    const source = probe('data: {"message":"upstream overloaded"}\nevent: error\n\n' + DONE);
    assertFailed(await run(source), /error event.*upstream overloaded/i);
    assert.equal(source.cancelled(), true);
  });

  it("redacts and bounds SSE error event details", async () => {
    const apiKey = 'vendor"secret';
    const escapedKey = JSON.stringify(apiKey).slice(1, -1);
    const source = probe(`event: error\ndata: ${escapedKey}${"x".repeat(9_000)}\n\n` + DONE);
    const error = assertFailed(await run(source, apiKey), /error event/);
    assert.equal(error.message.includes(escapedKey), false);
    assert.equal(error.message.includes(apiKey), false);
    assert.ok(error.message.includes("[redacted]"));
    assert.ok(new TextEncoder().encode((error.cause as Error).message).byteLength <= 8 * 1024);
    assert.equal(source.cancelled(), true);
  });

  it("cancels a huge SSE error line without reading later chunks", async () => {
    const chunks = [
      encoder.encode("event: error\n"),
      encoder.encode(`data: ${"x".repeat(9_000)}\n\n`),
      encoder.encode("unread"),
    ];
    let nextChunk = 0;
    let pulls = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          const chunk = chunks[nextChunk++];
          if (chunk === undefined) controller.close();
          else controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    assertFailed(await run({ body, cancelled: () => cancelled }), /error event/);
    assert.equal(cancelled, true);
    assert.equal(pulls, 2);
  });

  it("bounds an unterminated SSE error line and cancels before another read", async () => {
    const chunks = [
      encoder.encode("event: error\n"),
      encoder.encode(`data: ${"x".repeat(9_000)}`),
      encoder.encode("unread"),
    ];
    let nextChunk = 0;
    let pulls = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          const chunk = chunks[nextChunk++];
          if (chunk === undefined) controller.close();
          else controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    assertFailed(await run({ body, cancelled: () => cancelled }), /error event/);
    assert.equal(cancelled, true);
    assert.equal(pulls, 2);
  });

  it("bounds data received before an SSE error event is identified", async () => {
    const chunks = [
      encoder.encode(`data: ${"x".repeat(16_000)}\n`),
      encoder.encode("event: error\n\n"),
      encoder.encode("unread"),
    ];
    let nextChunk = 0;
    let pulls = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          const chunk = chunks[nextChunk++];
          if (chunk === undefined) controller.close();
          else controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const error = assertFailed(await run({ body, cancelled: () => cancelled }), /error event/);
    assert.ok(new TextEncoder().encode((error.cause as Error).message).byteLength <= 8 * 1024);
    assert.equal(cancelled, true);
    assert.equal(pulls, 2);
  });

  it("recognizes an SSE error event split across chunks and clears reader resources", async () => {
    const source = probeChunks([
      "eve",
      "nt: err",
      'or\ndata: {"message":"up',
      'stream overloaded"}\n\n' + DONE,
    ]);
    assertFailed(await run(source), /error event.*stream overloaded/i);
    assert.equal(source.cancelled(), true);
    assert.equal(source.body.locked, false);
  });

  it("does not misclassify a normal event with data spread across fields", async () => {
    const text =
      'event: message\ndata: {"choices":[{"delta":{"content":"normal"}}]}\n\n' +
      'event: message\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n';
    assertDone(await run(probe(text)), "normal");
  });

  it('tolerates "error": null on an ordinary chunk', async () => {
    const chunk = JSON.stringify({ error: null, choices: [{ delta: { content: "a" }, finish_reason: "stop" }] });
    assertDone(await run(probe(`data: ${chunk}\n\n${DONE}`)), "a");
  });

  it("wraps a failed body read in a ProviderError and keeps the cause", async () => {
    const reset = new Error("ECONNRESET");
    const error = assertFailed(await run(probe(textFrame("a"), reset)), /stream read failed/);
    assert.equal(error.cause, reset);
  });

  it("cancels and releases the body when the consumer stops early", async () => {
    const source = probe(textFrame("a"), "open");
    const adapter = await adapterFor(source.body);
    for await (const event of adapter.stream!(REQUEST)) {
      if (event.type === "delta") break;
    }
    assert.equal(source.cancelled(), true);
    assert.equal(source.body.locked, false);
  });

  it("rejects as cancelled when aborted during a pending read, and cancels the body", async () => {
    const source = probe(textFrame("a"), "open");
    const adapter = await adapterFor(source.body);
    const controller = new AbortController();
    const iterator = adapter.stream!(REQUEST, { signal: controller.signal })[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.next();
    const pending = iterator.next();
    setImmediate(() => controller.abort());
    await assert.rejects(within(pending), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "cancelled");
      return true;
    });
    assert.equal(source.cancelled(), true);
    assert.equal(source.body.locked, false);
  });

  it("emits no done after an abort, even with [DONE] already buffered", async () => {
    const source = probe(textFrame("a", "stop") + DONE);
    const adapter = await adapterFor(source.body);
    const controller = new AbortController();
    const events: ProviderStreamEvent[] = [];
    let error: unknown;
    try {
      for await (const event of adapter.stream!(REQUEST, { signal: controller.signal })) {
        events.push(event);
        if (event.type === "delta") controller.abort();
      }
    } catch (caught) {
      error = caught;
    }
    assertFailed({ events, error }, /cancelled/, "cancelled");
  });

  it("does not send a request for an already aborted signal", async () => {
    const recorded: RecordedCall[] = [];
    const adapter = await adapterFor(probe(DONE).body, recorded);
    const signal = AbortSignal.abort();
    await assert.rejects(
      (async () => {
        for await (const event of adapter.stream!(REQUEST, { signal })) assert.fail(event.type);
      })(),
      (error: unknown) => error instanceof ProviderError && error.details?.category === "cancelled",
    );
    assert.equal(recorded.length, 0);
  });

  it("cancels the body when the runtime consumer aborts a stalled stream", async () => {
    const source = probe(textFrame("a"), "open");
    const adapter = await adapterFor(source.body);
    const controller = new AbortController();
    await assert.rejects(
      within(
        (async () => {
          for await (const event of collectProviderStream(adapter, REQUEST, { signal: controller.signal })) {
            if (event.type === "delta") setImmediate(() => controller.abort());
          }
        })(),
      ),
      /was cancelled/,
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(source.cancelled(), true);
    assert.equal(source.body.locked, false);
  });
});

describe("vendor provider absent, empty and null tool arguments", () => {
  const call = (args: unknown): Record<string, unknown> => ({
    index: 0,
    id: "c1",
    function: { name: "f", ...(args === undefined ? {} : { arguments: args }) },
  });

  async function invokeWith(args: unknown) {
    const fetch = makeFakeFetch([], {
      ok: true,
      status: 200,
      statusText: "OK",
      headers: {},
      json: () => ({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [call(args)] } }] }),
    });
    const adapter = await createVendorProviderFactory({ fetch }).create({}, makeContext());
    return await adapter.invoke!(REQUEST);
  }

  async function streamWith(...args: unknown[]): Promise<ProviderStreamEvent[]> {
    const chunks = args.map((value) => JSON.stringify({ choices: [{ delta: { tool_calls: [call(value)] } }] }));
    const fetch = makeFakeFetch([], { ok: true, status: 200, statusText: "OK", headers: {}, body: sseBody(chunks) });
    const adapter = await createVendorProviderFactory({ fetch, toolCallIdentity: "repeated" }).create({}, makeContext());
    const events: ProviderStreamEvent[] = [];
    for await (const event of adapter.stream!(REQUEST)) events.push(event);
    return events;
  }

  const rejected = (error: unknown): boolean =>
    error instanceof ProviderError && /non-object arguments/.test(error.message);

  for (const [label, args] of [
    ["absent", undefined],
    ["an empty string", ""],
  ] as const) {
    it(`maps ${label} arguments to {} on invoke and stream`, async () => {
      assert.deepEqual((await invokeWith(args)).toolCalls?.[0]?.arguments, {});
      const events = await streamWith(args);
      const toolCall = events.find((event) => event.type === "tool-call");
      assert.deepEqual(toolCall?.type === "tool-call" && toolCall.toolCall.arguments, {});
    });
  }

  it("rejects explicit null arguments on invoke", async () => {
    await assert.rejects(invokeWith(null), rejected);
  });

  it("rejects explicit null in any streamed fragment", async () => {
    for (const fragments of [[null], ["", null], [null, ""], ['{"a":1}', null], [null, '{"a":1}']]) {
      await assert.rejects(streamWith(...fragments), rejected, JSON.stringify(fragments));
    }
  });
});
