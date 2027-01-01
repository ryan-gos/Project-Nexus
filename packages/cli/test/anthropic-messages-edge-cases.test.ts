import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Logger, ProviderContext, ProviderRequest, ProviderStreamEvent } from "@nexus/contracts";
import { ConfigService, EventBus } from "@nexus/core";
import { createLogger } from "@nexus/infrastructure";
import { ProviderError } from "@nexus/contracts";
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

async function makeAdapter(fetch: typeof globalThis.fetch) {
  return createAnthropicMessagesProviderFactory({
    baseUrl: "https://anthropic.fixture.invalid/v1",
    fetch,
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
      assert.equal(done.response.content, "secondfirst");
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
    const adapter = await makeAdapter(async () => new Response(
      '{"type":"error","error":{"message":"invalid secret\\u002dfixture-key"}}',
      { status: 401, statusText: "Unauthorized" },
    ));
    // The key is supplied to the adapter so the redactor can protect it.
    const secured = await createAnthropicMessagesProviderFactory({
      baseUrl: "https://anthropic.fixture.invalid/v1",
      apiKey,
      fetch: async () => new Response(
        '{"type":"error","error":{"message":"invalid secret\\u002dfixture-key"}}',
        { status: 401, statusText: "Unauthorized" },
      ),
    }).create({}, makeContext());
    void adapter;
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
});
