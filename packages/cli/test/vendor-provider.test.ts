import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ProviderError,
  type Logger,
  type ProviderContext,
  type ProviderRequest,
  type ProviderStreamEvent,
} from "@nexus/contracts";
import { ConfigService, EventBus, checkProviderAdapter, ProviderConformanceCheckIds, type ConformanceReport } from "@nexus/core";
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
          return "error body";
        },
        async json(): Promise<unknown> {
          return { error: { message: "boom" } };
        },
        get body() {
          return null;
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
