import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ProviderError,
  type Logger,
  type ProviderContext,
  type ProviderRequest,
  type ProviderStreamEvent,
} from "@nexus/contracts";
import { ConfigService, EventBus } from "@nexus/core";
import { createLogger } from "@nexus/infrastructure";
import { createAnthropicMessagesProviderFactory, type AnthropicMessagesOptions } from "../dist/providers/anthropic-messages-provider.js";

const PROVIDER_ID = "anthropic.messages";
const REQUEST: ProviderRequest = {
  model: { providerId: PROVIDER_ID, modelId: "claude-test" },
  messages: [
    { role: "system", content: "Be concise." },
    { role: "user", content: "Hello" },
  ],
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

function response(chunks: readonly string[], status = 200, statusText = "OK"): Response {
  const encoder = new TextEncoder();
  const bytes = chunks.map((chunk) => encoder.encode(chunk));
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of bytes) controller.enqueue(chunk);
      controller.close();
    },
  }), {
    status,
    statusText,
    headers: { "content-type": status >= 200 && status < 300 ? "text/event-stream" : "application/json" },
  });
}

function sse(event: string, payload: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
}

function makeAdapter(fetch: typeof globalThis.fetch, options: Partial<AnthropicMessagesOptions> = {}) {
  const factory = createAnthropicMessagesProviderFactory({
    baseUrl: "https://anthropic.fixture.invalid/v1",
    maxTokens: 321,
    fetch,
    ...options,
  });
  return factory.create({}, makeContext());
}

describe("Anthropic Messages adapter prototype", () => {
  it("maps system, messages, tool results, tools and required request headers", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response(JSON.stringify({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-test",
        content: [{ type: "text", text: "ready" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 7, output_tokens: 3 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const adapter = await makeAdapter(fetch, { apiKey: "fixture-key" });
    const request: ProviderRequest = {
      ...REQUEST,
      messages: [
        { role: "system", content: "System A" },
        { role: "system", content: "System B" },
        { role: "user", content: "Find weather" },
      ],
      tools: [{ name: "weather", description: "Weather lookup", parameters: { type: "object", properties: {} } }],
    };
    const result = await adapter.invoke!(request);

    assert.equal(capturedUrl, "https://anthropic.fixture.invalid/v1/messages");
    assert.deepEqual(capturedInit?.headers, {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      "x-api-key": "fixture-key",
    });
    const body = JSON.parse(String(capturedInit?.body));
    assert.equal(body.max_tokens, 321);
    assert.equal(body.stream, false);
    assert.equal(body.system, "System A\n\nSystem B");
    assert.deepEqual(body.messages, [
      { role: "user", content: "Find weather" },
    ]);
    assert.deepEqual(body.tools, [{
      name: "weather",
      description: "Weather lookup",
      input_schema: { type: "object", properties: {} },
    }]);
    assert.equal(result.content, "ready");
    assert.equal(result.finishReason, "stop");
    assert.deepEqual(result.usage, { inputTokens: 7, outputTokens: 3, totalTokens: 10 });
  });

  it("maps cache token components into total input tokens without losing cumulative usage updates", async () => {
    const fetch: typeof globalThis.fetch = async () => new Response(JSON.stringify({
      model: "claude-test",
      content: [{ type: "text", text: "cached" }],
      stop_reason: "end_turn",
      usage: {
        input_tokens: 5,
        cache_creation_input_tokens: 2,
        cache_read_input_tokens: 3,
        output_tokens: 4,
      },
    }), { status: 200 });
    const adapter = await makeAdapter(fetch);
    const result = await adapter.invoke!(REQUEST);
    assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 4, totalTokens: 14 });
  });

  it("decodes named SSE lifecycle, ping, text blocks and cumulative usage", async () => {
    const chunks = [
      sse("message_start", {
        type: "message_start",
        message: { id: "msg_2", model: "claude-test", content: [], usage: { input_tokens: 5, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 0 } },
      }),
      sse("ping", { type: "ping" }),
      sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello " } }),
      sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "world" } }),
      sse("content_block_stop", { type: "content_block_stop", index: 0 }),
      sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }),
      sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 6, output_tokens: 4 } }),
      sse("message_stop", { type: "message_stop" }),
    ];
    const adapter = await makeAdapter(async () => response(chunks));
    const events: ProviderStreamEvent[] = [];
    for await (const event of adapter.stream!(REQUEST)) events.push(event);
    assert.deepEqual(events.map((event) => event.type), ["start", "delta", "delta", "done"]);
    assert.deepEqual(events.filter((event) => event.type === "delta").map((event) => event.text), ["Hello ", "world"]);
    const done = events.at(-1);
    assert.equal(done?.type, "done");
    if (done?.type === "done") {
      assert.equal(done.response.content, "Hello world");
      assert.deepEqual(done.response.usage, { inputTokens: 11, outputTokens: 4, totalTokens: 15 });
    }
  });

  it("accumulates input_json_delta fragments and emits tool calls only after tool_use stop", async () => {
    const chunks = [
      sse("message_start", { type: "message_start", message: { model: "claude-test", content: [], usage: { input_tokens: 2 } } }),
      sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "weather", input: {} } }),
      sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"city":' } }),
      sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '"Tokyo"}' } }),
      sse("content_block_stop", { type: "content_block_stop", index: 0 }),
      sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 8 } }),
      sse("message_stop", { type: "message_stop" }),
    ];
    const adapter = await makeAdapter(async () => response(chunks));
    const events: ProviderStreamEvent[] = [];
    for await (const event of adapter.stream!(REQUEST)) events.push(event);
    const call = events.find((event) => event.type === "tool-call");
    assert.deepEqual(call, { type: "tool-call", toolCall: { id: "toolu_1", name: "weather", arguments: { city: "Tokyo" } } });
    const done = events.at(-1);
    assert.equal(done?.type, "done");
    if (done?.type === "done") {
      assert.equal(done.response.finishReason, "tool-calls");
      assert.deepEqual(done.response.toolCalls, [{ id: "toolu_1", name: "weather", arguments: { city: "Tokyo" } }]);
      assert.deepEqual(done.response.usage, { inputTokens: 2, outputTokens: 8, totalTokens: 10 });
    }
  });

  it("rejects event-name and JSON-type mismatches", async () => {
    const adapter = await makeAdapter(async () => response([
      sse("message_start", { type: "content_block_start" }),
    ]));
    await assert.rejects(async () => {
      for await (const event of adapter.stream!(REQUEST)) void event;
    }, /does not match its JSON type/);
  });

  it("rejects unrepresentable thinking blocks instead of silently dropping them", async () => {
    const adapter = await makeAdapter(async () => response([
      sse("message_start", { type: "message_start", message: { model: "claude-test", content: [], usage: {} } }),
      sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }),
    ]));
    await assert.rejects(async () => {
      for await (const event of adapter.stream!(REQUEST)) void event;
    }, /not representable by provider@1.1.0/);
  });

  it("rejects tool_use blocks when the final stop reason is not tool_use", async () => {
    const adapter = await makeAdapter(async () => response([
      sse("message_start", { type: "message_start", message: { model: "claude-test", content: [], usage: {} } }),
      sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "weather", input: {} } }),
      sse("content_block_stop", { type: "content_block_stop", index: 0 }),
      sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }),
      sse("message_stop", { type: "message_stop" }),
    ]));
    await assert.rejects(async () => {
      for await (const event of adapter.stream!(REQUEST)) void event;
    }, /without stop_reason tool_use/);
  });

  it("handles stream error events and ignores unknown future event names", async () => {
    const adapter = await makeAdapter(async () => response([
      sse("message_start", { type: "message_start", message: { model: "claude-test", content: [], usage: {} } }),
      sse("future_optional_event", { type: "future_optional_event", payload: "ignored" }),
      sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "ok" } }),
      sse("content_block_stop", { type: "content_block_stop", index: 0 }),
      sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }),
      sse("message_stop", { type: "message_stop" }),
    ]));
    const events: ProviderStreamEvent[] = [];
    for await (const event of adapter.stream!(REQUEST)) events.push(event);
    assert.equal(events.at(-1)?.type, "done");

    const failed = await makeAdapter(async () => response([
      sse("message_start", { type: "message_start", message: { model: "claude-test", content: [], usage: {} } }),
      sse("error", { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }),
    ]));
    await assert.rejects(async () => {
      for await (const event of failed.stream!(REQUEST)) void event;
    }, /Overloaded/);
  });

  it("redacts the API key from HTTP error responses", async () => {
    const apiKey = "secret-fixture-key";
    const adapter = await makeAdapter(async () => new Response(JSON.stringify({
      type: "error",
      error: { type: "authentication_error", message: `invalid ${apiKey}` },
    }), { status: 401, statusText: "Unauthorized" }), { apiKey });
    await assert.rejects(adapter.invoke!(REQUEST), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.status, 401);
      assert.equal(error.message.includes(apiKey), false);
      assert.ok(error.message.includes("[redacted]"));
      return true;
    });
  });

  it("maps invoke tool_use only when stop_reason is tool_use", async () => {
    const valid = await makeAdapter(async () => new Response(JSON.stringify({
      content: [{ type: "tool_use", id: "toolu_2", name: "weather", input: { city: "Tokyo" } }],
      stop_reason: "tool_use",
      usage: { input_tokens: 2, output_tokens: 3 },
    }), { status: 200 }));
    const result = await valid.invoke!(REQUEST);
    assert.equal(result.finishReason, "tool-calls");
    assert.deepEqual(result.toolCalls, [{ id: "toolu_2", name: "weather", arguments: { city: "Tokyo" } }]);

    const invalid = await makeAdapter(async () => new Response(JSON.stringify({
      content: [{ type: "tool_use", id: "toolu_2", name: "weather", input: {} }],
      stop_reason: "end_turn",
    }), { status: 200 }));
    await assert.rejects(invalid.invoke!(REQUEST), /without stop_reason tool_use/);
  });

  it("cancels a pending stream read when the caller aborts", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const adapter = await makeAdapter(async () => new Response(body));
    const controller = new AbortController();
    const iterator = adapter.stream!(REQUEST, { signal: controller.signal })[Symbol.asyncIterator]();
    const pending = iterator.next();
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "cancelled");
      return true;
    });
    assert.equal(cancelled, true);
  });

  it("wraps a failed response-body read as a provider error", async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(sse("message_start", {
          type: "message_start",
          message: { model: "claude-test", content: [], usage: {} },
        })));
        controller.error(new Error("ECONNRESET"));
      },
    });
    const adapter = await makeAdapter(async () => new Response(body));
    await assert.rejects(async () => {
      for await (const event of adapter.stream!(REQUEST)) void event;
    }, /stream read failed/);
  });

  it("classifies an already-aborted request as cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const adapter = await makeAdapter(async (_input, init) => {
      if (init?.signal?.aborted) throw new Error("aborted");
      return new Response("{}", { status: 200 });
    });
    await assert.rejects(adapter.invoke!(REQUEST, { signal: controller.signal }), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "cancelled");
      return true;
    });
  });

  it("bounds HTTP error-body reads and cancels oversized bodies", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(12_000)));
      },
      cancel() {
        cancelled = true;
      },
    });
    const adapter = await makeAdapter(async () => new Response(body, { status: 500, statusText: "Internal Server Error" }));
    await assert.rejects(adapter.invoke!(REQUEST), /HTTP 500/);
    assert.equal(cancelled, true);
  });

  it("requires every content block to stop before message_stop and rejects incomplete blocks", async () => {
    const missingStop = await makeAdapter(async () => response([
      sse("message_start", { type: "message_start", message: { model: "claude-test", content: [], usage: {} } }),
      sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }),
      sse("message_stop", { type: "message_stop" }),
    ]));
    await assert.rejects(async () => {
      for await (const event of missingStop.stream!(REQUEST)) void event;
    }, /before a content_block_stop/);

    const incomplete = await makeAdapter(async () => response([
      sse("message_start", { type: "message_start", message: { model: "claude-test", content: [], usage: {} } }),
      sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_3", name: "weather", input: {} } }),
      sse("content_block_stop", { type: "content_block_stop", index: 0, incomplete: true }),
    ]));
    await assert.rejects(async () => {
      for await (const event of incomplete.stream!(REQUEST)) void event;
    }, /incomplete content blocks are not supported/);
  });

  it("rejects prior tool-result history that provider@1.1.0 cannot represent", async () => {
    let calls = 0;
    const adapter = await makeAdapter(async () => {
      calls += 1;
      return new Response("{}", { status: 200 });
    });
    await assert.rejects(adapter.invoke!({
      ...REQUEST,
      messages: [
        { role: "assistant", content: "I will call a tool." },
        { role: "tool", toolCallId: "toolu_1", content: "result" },
      ],
    }), /cannot represent prior assistant tool_use history/);
    assert.equal(calls, 0);
  });

  it("rejects unsupported image and file input before network dispatch", async () => {
    let calls = 0;
    const adapter = await makeAdapter(async () => {
      calls += 1;
      return new Response("{}", { status: 200 });
    });
    for (const part of [
      { type: "image" as const, url: "https://fixture.invalid/image.png" },
      { type: "file" as const, uri: "fixture://document" },
    ]) {
      await assert.rejects(adapter.invoke!({
        ...REQUEST,
        messages: [{ role: "user", content: [part] }],
      }), /does not support/);
    }
    assert.equal(calls, 0);
  });

  it("rejects incomplete tool JSON and streams that end before message_stop", async () => {
    const malformed = await makeAdapter(async () => response([
      sse("message_start", { type: "message_start", message: { model: "claude-test", content: [], usage: {} } }),
      sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "weather", input: {} } }),
      sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"city":' } }),
      sse("content_block_stop", { type: "content_block_stop", index: 0 }),
      sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } }),
      sse("message_stop", { type: "message_stop" }),
    ]));
    await assert.rejects(async () => {
      for await (const event of malformed.stream!(REQUEST)) void event;
    }, /invalid JSON/);

    const truncated = await makeAdapter(async () => response([
      sse("message_start", { type: "message_start", message: { model: "claude-test", content: [], usage: {} } }),
    ]));
    await assert.rejects(async () => {
      for await (const event of truncated.stream!(REQUEST)) void event;
    }, /ended before message_stop/);
  });
});
