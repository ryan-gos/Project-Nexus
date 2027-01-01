import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Logger, ProviderContext, ProviderRequest } from "@nexus/contracts";
import { ConfigService, EventBus } from "@nexus/core";
import { createLogger } from "@nexus/infrastructure";
import { createVendorProviderFactory } from "../dist/providers/vendor-provider.js";

interface RawWireFixture {
  protocol: "openai-chat-completions";
  provenance: { kind: "synthetic"; source: string; note: string };
  request: { method: "POST"; path: string; headers: Readonly<Record<string, string>>; body: Readonly<Record<string, unknown>> };
  response: { status: number; statusText: string; headers: Readonly<Record<string, string>>; chunks: readonly string[] };
}

function createFixtureResponse(raw: RawWireFixture): Response {
  const encoder = new TextEncoder();
  const chunks = raw.response.chunks.map((chunk) => encoder.encode(chunk));
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  }), {
    status: raw.response.status,
    statusText: raw.response.statusText,
    headers: raw.response.headers,
  });
}

const PROVIDER_ID = "vendor.openai-compatible";
const REQUEST: ProviderRequest = {
  model: { providerId: PROVIDER_ID, modelId: "fixture-model" },
  messages: [{ role: "user", content: "wire fixture test" }],
};

function makeContext(): ProviderContext {
  const logger: Logger = createLogger({ level: "fatal", sinks: [() => undefined] });
  return {
    providerId: PROVIDER_ID,
    logger,
    config: new ConfigService({ env: {} }),
    events: new EventBus(),
  };
}

function fixture(chunks: readonly string[]): RawWireFixture {
  return {
    protocol: "openai-chat-completions",
    provenance: {
      kind: "synthetic",
      source: "OpenAI Chat Completions streaming protocol documentation",
      note: "Synthetic deterministic test data; not captured from a live provider.",
    },
    request: {
      method: "POST",
      path: "/v1/chat/completions",
      headers: { "content-type": "application/json" },
      body: { model: "fixture-model", stream: true },
    },
    response: {
      status: 200,
      statusText: "OK",
      headers: { "content-type": "text/event-stream" },
      chunks,
    },
  };
}

describe("provider raw-wire fixture harness", () => {
  it("replays chunked Chat Completions SSE through the real adapter", async () => {
    const raw = fixture([
      'data: {"id":"chatcmpl-fixture","choices":[{"index":0,"delta":{"content":"Hello "},"finish_reason":null}]}\n',
      "\n",
      'data: {"id":"chatcmpl-fixture","choices":[{"index":0,"delta":{"content":"wire"},"finish_reason":null}]}\n\n',
      'data: {"id":"chatcmpl-fixture","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ]);
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(url), init });
      return createFixtureResponse(raw);
    };
    const adapter = await createVendorProviderFactory({ baseUrl: "https://fixture.invalid/v1", fetch }).create({}, makeContext());
    const events = [];
    for await (const event of adapter.stream!(REQUEST)) events.push(event);

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, "https://fixture.invalid/v1/chat/completions");
    assert.equal(calls[0]?.init?.method, "POST");
    const requestBody = JSON.parse(String(calls[0]?.init?.body));
    assert.equal(requestBody.model, "fixture-model");
    assert.equal(requestBody.stream, true);
    assert.equal(requestBody.messages[0].content, "wire fixture test");
    assert.deepEqual(calls[0]?.init?.headers, { "Content-Type": "application/json", Accept: "text/event-stream" });
    assert.deepEqual(events.map((event) => event.type), ["start", "delta", "delta", "done"]);
    assert.deepEqual(
      events.filter((event) => event.type === "delta").map((event) => event.text),
      ["Hello ", "wire"],
    );
    const terminal = events.at(-1);
    assert.equal(terminal?.type, "done");
    if (terminal?.type === "done") {
      assert.equal(terminal.response.content, "Hello wire");
      assert.equal(terminal.response.finishReason, "stop");
    }
  });

  it("preserves SSE parsing across transport chunk splits and maps a usage-only final chunk", async () => {
    const firstFrame = 'data: {"id":"chatcmpl-split","choices":[{"index":0,"delta":{"content":"split "},"finish_reason":null}]}\n\n';
    const raw = fixture([
      firstFrame.slice(0, 17),
      firstFrame.slice(17, 63),
      firstFrame.slice(63),
      'data: {"id":"chatcmpl-split","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: {"id":"chatcmpl-split","choices":[],"usage":{"prompt_tokens":11,"completion_tokens":4,"total_tokens":15}}\n\n',
      "data: [DONE]\n\n",
    ]);
    const fetch = async (): Promise<Response> => createFixtureResponse(raw);
    const adapter = await createVendorProviderFactory({ baseUrl: "https://fixture.invalid/v1", fetch }).create({}, makeContext());
    const events = [];
    for await (const event of adapter.stream!(REQUEST)) events.push(event);

    const terminal = events.at(-1);
    assert.equal(terminal?.type, "done");
    if (terminal?.type === "done") {
      assert.equal(terminal.response.content, "split ");
      assert.deepEqual(terminal.response.usage, { inputTokens: 11, outputTokens: 4, totalTokens: 15 });
    }
  });

  it("accumulates interleaved tool-call fragments by index before emitting complete calls", async () => {
    const raw = fixture([
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"call_","function":{"name":"weather","arguments":"{\\"city\\":"}}]},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_0","function":{"name":"lookup","arguments":"{\\"id\\":"}}]},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"1","function":{"name":"_tool","arguments":"\\"Tokyo\\"}"}},{"index":0,"function":{"arguments":"1}"}}]},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      "data: [DONE]\n\n",
    ]);
    const fetch = async (): Promise<Response> => createFixtureResponse(raw);
    const adapter = await createVendorProviderFactory({ baseUrl: "https://fixture.invalid/v1", fetch }).create({}, makeContext());
    const events = [];
    for await (const event of adapter.stream!(REQUEST)) events.push(event);

    const calls = events.filter((event) => event.type === "tool-call");
    assert.equal(calls.length, 2);
    if (calls[0]?.type === "tool-call" && calls[1]?.type === "tool-call") {
      assert.deepEqual(calls[0].toolCall, { id: "call_0", name: "lookup", arguments: { id: 1 } });
      assert.deepEqual(calls[1].toolCall, { id: "call_1", name: "weather_tool", arguments: { city: "Tokyo" } });
    }
    assert.equal(events.at(-1)?.type, "done");
  });

  it("accepts a finish reason followed by EOF without inventing usage", async () => {
    const raw = fixture([
      'data: {"choices":[{"index":0,"delta":{"content":"complete"},"finish_reason":"stop"}]}\n\n',
    ]);
    const fetch = async (): Promise<Response> => createFixtureResponse(raw);
    const adapter = await createVendorProviderFactory({ baseUrl: "https://fixture.invalid/v1", fetch }).create({}, makeContext());
    const events = [];
    for await (const event of adapter.stream!(REQUEST)) events.push(event);

    const terminal = events.at(-1);
    assert.equal(terminal?.type, "done");
    if (terminal?.type === "done") {
      assert.equal(terminal.response.content, "complete");
      assert.equal(terminal.response.usage, undefined);
    }
  });

  it("rejects malformed JSON in a raw SSE data frame", async () => {
    const raw = fixture(["data: {not-json}\n\n"]);
    const fetch = async (): Promise<Response> => createFixtureResponse(raw);
    const adapter = await createVendorProviderFactory({ baseUrl: "https://fixture.invalid/v1", fetch }).create({}, makeContext());

    await assert.rejects(async () => {
      for await (const event of adapter.stream!(REQUEST)) void event;
    }, /invalid JSON/);
  });

  it("keeps fixture provenance explicit and does not imply live-provider validation", () => {
    const raw = fixture(["data: [DONE]\n\n"]);
    assert.equal(raw.provenance.kind, "synthetic");
    assert.match(raw.provenance.note, /not captured from a live provider/);
    assert.equal(raw.request.path, "/v1/chat/completions");
  });
});
