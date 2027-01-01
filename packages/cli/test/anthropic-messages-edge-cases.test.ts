import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { describe, it, mock } from "node:test";
import { ProviderError, type Logger, type ProviderContext, type ProviderRequest, type ProviderStreamEvent } from "@nexus/contracts";
import { ConfigService, EventBus } from "@nexus/core";
import { createLogger } from "@nexus/infrastructure";
import { createAnthropicMessagesProviderFactory } from "../dist/providers/anthropic-messages-provider.js";

const PROVIDER_ID = "anthropic.messages";
const REQUEST: ProviderRequest = {
  model: { providerId: PROVIDER_ID, modelId: "claude-test" },
  messages: [{ role: "user", content: "exercise edge cases" }],
};

function makeContext(): ProviderContext {
  const logger: Logger = createLogger({ level: "fatal", sinks: [() => undefined] });
  return { providerId: PROVIDER_ID, logger, config: new ConfigService({ env: {} }), events: new EventBus() };
}

function sse(event: string, payload: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
}

function streamResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function makeAdapter(fetch: typeof globalThis.fetch, options: { apiKey?: string; timeoutMs?: number; healthTimeoutMs?: number } = {}) {
  return createAnthropicMessagesProviderFactory({
    baseUrl: "https://anthropic.fixture.invalid/v1",
    fetch,
    ...options,
  }).create({}, makeContext());
}

describe("Anthropic Messages adapter edge-case regression tests", () => {
  it("keeps multiple interleaved content-block indexes independent", async () => {
    const adapter = await makeAdapter(async () => streamResponse([
      sse("message_start", { type: "message_start", message: { model: "claude-test", content: [], usage: {} } }),
      sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      sse("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_a", name: "alpha", input: {} } }),
      sse("content_block_start", { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } }),
      sse("content_block_start", { type: "content_block_start", index: 3, content_block: { type: "tool_use", id: "toolu_b", name: "beta", input: {} } }),
      sse("content_block_delta", { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "second" } }),
      sse("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"a":1}' } }),
      sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "first" } }),
      sse("content_block_delta", { type: "content_block_delta", index: 3, delta: { type: "input_json_delta", partial_json: '{"b":2}' } }),
      sse("content_block_stop", { type: "content_block_stop", index: 2 }),
      sse("content_block_stop", { type: "content_block_stop", index: 1 }),
      sse("content_block_stop", { type: "content_block_stop", index: 0 }),
      sse("content_block_stop", { type: "content_block_stop", index: 3 }),
      sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } }),
      sse("message_stop", { type: "message_stop" }),
    ]));
    const events: ProviderStreamEvent[] = [];
    for await (const event of adapter.stream!(REQUEST)) events.push(event);
    const done = events.at(-1);
    assert.equal(done?.type, "done");
    if (done?.type === "done") {
      assert.equal(done.response.content, "firstsecond"); // block-index order, not arrival order
      assert.deepEqual(done.response.toolCalls, [
        { id: "toolu_a", name: "alpha", arguments: { a: 1 } },
        { id: "toolu_b", name: "beta", arguments: { b: 2 } },
      ]);
    }
  });

  it("preserves explicitly reported zero usage values", async () => {
    const adapter = await makeAdapter(async () => streamResponse([
      sse("message_start", {
        type: "message_start",
        message: { model: "claude-test", content: [], usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } },
      }),
      sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 0 } }),
      sse("message_stop", { type: "message_stop" }),
    ]));
    const events: ProviderStreamEvent[] = [];
    for await (const event of adapter.stream!(REQUEST)) events.push(event);
    const done = events.at(-1);
    assert.equal(done?.type, "done");
    if (done?.type === "done") {
      assert.deepEqual(done.response.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0 });
    }
  });

  it("redacts API keys even when HTTP error JSON encodes characters as unicode escapes", async () => {
    const apiKey = "secret-fixture-key";
    // The key is supplied to the adapter so the redactor can protect it.
    const secured = await createAnthropicMessagesProviderFactory({
      baseUrl: "https://anthropic.fixture.invalid/v1",
      apiKey,
      fetch: async () => new Response(
        '{"type":"error","error":{"message":"invalid secret\\u002dfixture-key"}}',
        { status: 401, statusText: "Unauthorized" },
      ),
    }).create({}, makeContext());
    await assert.rejects(secured.invoke!(REQUEST), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.message.includes(apiKey), false);
      assert.equal(error.message.includes("secret\\u002dfixture-key"), false);
      assert.ok(error.message.includes("[redacted]"));
      return true;
    });
  });

  it("rejects duplicate content-block stop events", async () => {
    const adapter = await makeAdapter(async () => streamResponse([
      sse("message_start", { type: "message_start", message: { model: "claude-test", content: [], usage: {} } }),
      sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      sse("content_block_stop", { type: "content_block_stop", index: 0 }),
      sse("content_block_stop", { type: "content_block_stop", index: 0 }),
    ]));
    await assert.rejects(async () => {
      for await (const event of adapter.stream!(REQUEST)) void event;
    }, /stopped more than once/);
  });

  it("reorders final content and tool calls by content-block index", async () => {
    const adapter = await makeAdapter(async () => streamResponse([
      sse("message_start", { type: "message_start", message: { model: "claude-test", content: [], usage: {} } }),
      sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      sse("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_b", name: "beta", input: {} } }),
      sse("content_block_start", { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } }),
      sse("content_block_delta", { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "second" } }),
      sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "first" } }),
      sse("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"b":2}' } }),
      sse("content_block_stop", { type: "content_block_stop", index: 2 }),
      sse("content_block_stop", { type: "content_block_stop", index: 1 }),
      sse("content_block_stop", { type: "content_block_stop", index: 0 }),
      sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } }),
      sse("message_stop", { type: "message_stop" }),
    ]));
    const events: ProviderStreamEvent[] = [];
    for await (const event of adapter.stream!(REQUEST)) events.push(event);
    const done = events.at(-1);
    assert.equal(done?.type, "done");
    if (done?.type === "done") {
      assert.equal(done.response.content, "firstsecond", "final content must follow block index order");
      assert.deepEqual(done.response.toolCalls, [{ id: "toolu_b", name: "beta", arguments: { b: 2 } }]);
    }
  });

  it("rejects a tool_use block whose initial input is not a JSON object", async () => {
    const adapter = await makeAdapter(async () => streamResponse([
      sse("message_start", { type: "message_start", message: { model: "claude-test", content: [], usage: {} } }),
      sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_x", name: "bad", input: "not-an-object" } }),
      sse("content_block_stop", { type: "content_block_stop", index: 0 }),
      sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } }),
      sse("message_stop", { type: "message_stop" }),
    ]));
    await assert.rejects(async () => {
      for await (const event of adapter.stream!(REQUEST)) void event;
    }, /tool_use block input must be a JSON object/);
  });

  it("keeps the last valid stop_reason when a usage-only message_delta has no stop_reason", async () => {
    const adapter = await makeAdapter(async () => streamResponse([
      sse("message_start", { type: "message_start", message: { model: "claude-test", content: [], usage: { input_tokens: 3 } } }),
      sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }),
      sse("content_block_stop", { type: "content_block_stop", index: 0 }),
      sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }),
      sse("message_delta", { type: "message_delta", delta: {}, usage: { output_tokens: 2 } }),
      sse("message_stop", { type: "message_stop" }),
    ]));
    const events: ProviderStreamEvent[] = [];
    for await (const event of adapter.stream!(REQUEST)) events.push(event);
    const done = events.at(-1);
    assert.equal(done?.type, "done");
    if (done?.type === "done") {
      assert.equal(done.response.finishReason, "stop");
      assert.deepEqual(done.response.usage, { inputTokens: 3, outputTokens: 2, totalTokens: 5 });
    }
  });

  it("reports unhealthy when the remote endpoint is unreachable or rejecting", async () => {
    const failing = await makeAdapter(async () => new Response("boom", { status: 503, statusText: "Service Unavailable" }));
    const unavailable = await failing.healthCheck!();
    assert.equal(unavailable.status, "unavailable");

    const unauthorized = await makeAdapter(async () => new Response("denied", { status: 401, statusText: "Unauthorized" }), { apiKey: "fixture-key" });
    const degraded = await unauthorized.healthCheck!();
    assert.equal(degraded.status, "degraded");

    const healthy = await makeAdapter(async () => new Response("{}", { status: 200 }), { apiKey: "fixture-key" });
    assert.equal((await healthy.healthCheck!()).status, "healthy");
  });

  it("redacts API keys containing JSON-escaped characters from HTTP error bodies", async () => {
    const cases = [
      { key: "back\\slash-key", body: '{"error":{"message":"invalid back\\\\slash-key"}}' },
      { key: "quo\"te-key", body: '{"error":{"message":"invalid quo\\"te-key"}}' },
      { key: "mix\\\"slash", body: '{"error":{"message":"invalid mix\\\\\\\"slash"}}' },
      { key: "for/ward-key", body: '{"error":{"message":"invalid for\/ward-key"}}' },
      { key: "\u00e9accent-key", body: '{"error":{"message":"invalid \\u00e9accent-key"}}' },
      { key: "tab\tkey", body: '{"error":{"message":"invalid tab\\tkey"}}' },
    ];
    for (const { key, body } of cases) {
      const adapter = await makeAdapter(async () => new Response(body, { status: 401, statusText: "Unauthorized" }), { apiKey: key });
      await assert.rejects(adapter.invoke!(REQUEST), (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.message.includes(key), false, "raw key must be redacted");
        assert.ok(error.message.includes("[redacted]"), "redaction marker must appear");
        return true;
      });
    }
  });

  it("redacts non-JSON HTTP error bodies containing the API key", async () => {
    const apiKey = "plain-fixture-key";
    const adapter = await makeAdapter(async () => new Response("gateway error: invalid " + apiKey + " upstream", { status: 500, statusText: "Internal Server Error" }), { apiKey });
    await assert.rejects(adapter.invoke!(REQUEST), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.message.includes(apiKey), false);
      assert.ok(error.message.includes("[redacted]"));
      return true;
    });
  });

  it("does not over-redact similar but different strings", async () => {
    const apiKey = "exact-key-123";
    const similar = "exact-key-124";
    const adapter = await makeAdapter(async () => new Response(JSON.stringify({ error: { message: "near " + similar } }), { status: 401, statusText: "Unauthorized" }), { apiKey });
    await assert.rejects(adapter.invoke!(REQUEST), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.message.includes(apiKey), false);
      assert.equal(error.message.includes(similar), true, "similar key must survive");
      return true;
    });
  });

  it("classifies invoke timeout and aborts the underlying fetch", async () => {
    const adapter = await makeAdapter(async (_input, init) => await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted by timeout")), { once: true });
    }), { timeoutMs: 25 });
    await assert.rejects(adapter.invoke!(REQUEST), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "timeout");
      assert.equal(error.retryable, true);
      return true;
    });
  });

  it("keeps the default timeout long enough for a slow but bounded response", async () => {
    const adapter = await makeAdapter(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
      return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }), { status: 200 });
    });
    const result = await adapter.invoke!(REQUEST);
    assert.equal(result.content, "ok");
  });

  it("reports caller cancellation as cancelled even when a timeout is configured", async () => {
    const controller = new AbortController();
    const adapter = await makeAdapter(async (_input, init) => await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }), { timeoutMs: 5000 });
    const pending = adapter.invoke!(REQUEST, { signal: controller.signal });
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "cancelled");
      assert.equal(error.retryable, false);
      return true;
    });
  });

  it("classifies stream timeout and cancels the reader", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
    const adapter = await makeAdapter(async () => new Response(body), { timeoutMs: 25 });
    await assert.rejects(async () => {
      for await (const event of adapter.stream!(REQUEST)) void event;
    }, (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "timeout");
      assert.equal(error.retryable, true);
      return true;
    });
    assert.equal(cancelled, true);
  });

  it("redacts 256- and 257-character keys with mixed escapes", async () => {
    const base256 = "a".repeat(256);
    const base257 = "b".repeat(257);
    const slashKey = "b".repeat(100) + "//" + "b".repeat(155);
    const cases = [
      { key: base256, body: '{"error":{"message":"' + base256.slice(0, 200) + "\\u0061" + base256.slice(201) + '"}}' },
      { key: base257, body: '{"error":{"message":"' + base257.slice(0, 256) + "\\u0062" + '"}}' },
      { key: slashKey, body: '{"error":{"message":"' + slashKey.slice(0, 100) + "\\/\\/" + slashKey.slice(102) + '"}}' },
    ];
    for (const entry of cases) {
      const adapter = await makeAdapter(async () => new Response(entry.body, { status: 401, statusText: "Unauthorized" }), { apiKey: entry.key });
      await assert.rejects(adapter.invoke!(REQUEST), (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.message.includes(entry.key), false);
        assert.ok(error.message.includes("[redacted]"), "redaction marker must appear");
        return true;
      });
    }
  });

  it("redacts long keys containing backslash, quote and unicode escapes across mixed encodings", async () => {
    const key = "p".repeat(240) + "\\" + "\"" + "\u00e9" + "q".repeat(15);
    const jsonEscaped = JSON.stringify(key).slice(1, -1);
    const mixed = jsonEscaped.slice(0, 100) + "\\u0070" + jsonEscaped.slice(101);
    const body = '{"error":{"message":"invalid ' + mixed + ' and again ' + jsonEscaped + '"}}';
    const adapter = await makeAdapter(async () => new Response(body, { status: 401, statusText: "Unauthorized" }), { apiKey: key });
    await assert.rejects(adapter.invoke!(REQUEST), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.message.includes(key), false);
      assert.equal(error.message.includes(jsonEscaped), false);
      assert.ok(error.message.includes("[redacted]"));
      return true;
    });
  });

  it("redacts multiple occurrences of a long key and preserves a similar key", async () => {
    const key = "k".repeat(300);
    const similar = "k".repeat(299) + "j";
    const escapedKey = key.slice(0, 290) + "\\u006b" + key.slice(291);
    const body = '{"error":{"message":"first ' + escapedKey + ' second ' + key + ' similar ' + similar + '"}}';
    const adapter = await makeAdapter(async () => new Response(body, { status: 401, statusText: "Unauthorized" }), { apiKey: key });
    await assert.rejects(adapter.invoke!(REQUEST), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.message.includes(key), false);
      assert.equal(error.message.includes(escapedKey), false);
      assert.equal(error.message.includes(similar), true, "similar key must survive");
      assert.ok(error.message.includes("[redacted]"));
      return true;
    });
  });
  it("classifies invoke response-body timeout as timeout and aborts the request", async () => {
    let aborted = false;
    const adapter = await makeAdapter(async (_input, init) => {
      init?.signal?.addEventListener("abort", () => { aborted = true; }, { once: true });
      return new Response(new ReadableStream<Uint8Array>({}), { status: 200 });
    }, { timeoutMs: 25 });
    await assert.rejects(adapter.invoke!(REQUEST), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "timeout");
      assert.equal(error.retryable, true);
      return true;
    });
    assert.equal(aborted, true);
  });

  it("classifies caller cancellation during invoke body read as cancelled", async () => {
    const controller = new AbortController();
    let aborted = false;
    const adapter = await makeAdapter(async (_input, init) => {
      init?.signal?.addEventListener("abort", () => { aborted = true; }, { once: true });
      return new Response(new ReadableStream<Uint8Array>({}), { status: 200 });
    }, { timeoutMs: 5000 });
    const pending = adapter.invoke!(REQUEST, { signal: controller.signal });
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "cancelled");
      assert.equal(error.retryable, false);
      return true;
    });
    assert.equal(aborted, true);
  });

  it("keeps invalid JSON responses as provider-failed", async () => {
    const adapter = await makeAdapter(async () => new Response("{not-json", { status: 200 }));
    await assert.rejects(adapter.invoke!(REQUEST), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "provider-failed");
      assert.match(error.message, /invalid JSON/);
      return true;
    });
  });

  it("rejects invalid timeoutMs option values", () => {
    for (const timeoutMs of [0, -1, 1.5]) {
      assert.throws(() => createAnthropicMessagesProviderFactory({ baseUrl: "https://anthropic.fixture.invalid/v1", timeoutMs }), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /timeoutMs/);
        return true;
      });
    }
  });

  it("uses the default 120000 ms timeout when timeoutMs is omitted", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const adapter = await makeAdapter(async (_input, init) => await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }));
      let settled = false;
      let failure: unknown;
      const pending = adapter.invoke!(REQUEST).then(
        () => { settled = true; },
        (error: unknown) => { settled = true; failure = error; },
      );
      mock.timers.tick(119_999);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(settled, false, "default timeout must not fire before 120000 ms");
      mock.timers.tick(1);
      await pending;
      assert.ok(failure instanceof ProviderError);
      assert.equal((failure as ProviderError).details?.category, "timeout");
      assert.equal((failure as ProviderError).retryable, true);
    } finally {
      mock.timers.reset();
    }
  });
  it("rejects an SSE stream whose buffered bytes exceed the limit before any newline", async () => {
    // 300 KB of data with no newline: the buffer check must fire before parsing.
    const huge = "x".repeat(300 * 1024);
    const adapter = await makeAdapter(async () => streamResponse([
      sse("message_start", { type: "message_start", message: { model: "claude-test", content: [], usage: {} } }),
      huge,
    ]));
    await assert.rejects(async () => {
      for await (const event of adapter.stream!(REQUEST)) void event;
    }, /decoder buffer exceeded the size limit/);
  });
  it("classifies a stalled HTTP 500 error body timeout as timeout", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
    const adapter = await makeAdapter(async () => new Response(body, { status: 500, statusText: "Internal Server Error" }), { timeoutMs: 25 });
    await assert.rejects(adapter.invoke!(REQUEST), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "timeout");
      assert.equal(error.retryable, true);
      return true;
    });
    assert.equal(cancelled, true);
    assert.equal(body.locked, false);
  });

  it("classifies caller cancellation during a stalled HTTP 500 error body as cancelled", async () => {
    const controller = new AbortController();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
    const adapter = await makeAdapter(async () => new Response(body, { status: 500, statusText: "Internal Server Error" }), { timeoutMs: 5000 });
    const pending = adapter.invoke!(REQUEST, { signal: controller.signal });
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "cancelled");
      assert.equal(error.retryable, false);
      return true;
    });
    assert.equal(cancelled, true);
    assert.equal(body.locked, false);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  });

  it("ends healthCheck when a stalled HTTP 503 error body passes healthTimeoutMs", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
    const adapter = await makeAdapter(async () => new Response(body, { status: 503, statusText: "Service Unavailable" }), { healthTimeoutMs: 25 });
    const started = Date.now();
    const health = await adapter.healthCheck!();
    assert.equal(health.status, "unavailable");
    assert.ok(Date.now() - started < 2000);
    assert.equal(cancelled, true);
    assert.equal(body.locked, false);
  });

  it("keeps ordinary non-OK responses provider-failed and releases the reader", async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(encoder.encode('{"error":{"message":"bad request detail"}}')); controller.close(); },
    });
    const adapter = await makeAdapter(async () => new Response(body, { status: 400, statusText: "Bad Request" }));
    await assert.rejects(adapter.invoke!(REQUEST), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.details?.category, "provider-failed");
      assert.equal(error.details?.status, 400);
      assert.match(error.message, /HTTP 400/);
      assert.match(error.message, /bad request detail/);
      return true;
    });
    assert.equal(body.locked, false);
  });

  it("truncates oversized error bodies and still redacts the API key", async () => {
    const apiKey = "secret-in-error-body";
    const payload = '{"error":{"message":"invalid ' + apiKey + ' ' + "x".repeat(9000) + '"}}';
    const adapter = await makeAdapter(async () => new Response(payload, { status: 500, statusText: "Internal Server Error" }), { apiKey });
    await assert.rejects(adapter.invoke!(REQUEST), (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.message.includes(apiKey), false);
      assert.ok(error.message.includes("[redacted]"));
      assert.ok(error.message.length <= 8 * 1024 + 128, "bounded to 8 KB plus fixed wrapper text");
      return true;
    });
  });

  it("removes the caller abort listener after a successful invoke", async () => {
    const controller = new AbortController();
    const adapter = await makeAdapter(async () => new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }), { status: 200 }));
    const result = await adapter.invoke!(REQUEST, { signal: controller.signal });
    assert.equal(result.content, "ok");
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  });

});
