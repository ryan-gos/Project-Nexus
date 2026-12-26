import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  CONTRACT_VERSION,
  ProviderErrorCategories,
  ProviderFinishReasons,
  ProviderMessageRoles,
  type ModelCapabilityDescriptor,
  type ModelMetadata,
  type ModelRef,
  type ProviderAdapter,
  type ProviderContentPart,
  type ProviderDescriptor,
  type ProviderInvokeOptions,
  type ProviderMessage,
  type ProviderRequest,
  type ProviderResponse,
  type ProviderStreamEvent,
  type ProviderTokenUsage,
  type ToolCall,
  type ToolCallResult,
  type ToolDefinition,
} from "@nexus/contracts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const providerSourcePath = join(repoRoot, "packages", "contracts", "src", "provider.ts");

const modelRef: ModelRef = { providerId: "acme", modelId: "chat-large", variant: "fast" };
const baseRequest: ProviderRequest = {
  model: { providerId: "acme", modelId: "chat-large" },
  messages: [{ role: "user", content: "hello" }],
};
const baseResponse: ProviderResponse = { content: "hello", finishReason: "stop" };

describe("provider contract additions (additive, provider@1.1.0)", () => {
  it("models model references, model capabilities and model metadata", () => {
    assert.deepEqual(modelRef, { providerId: "acme", modelId: "chat-large", variant: "fast" });
    const capability: ModelCapabilityDescriptor = { id: "chat.completion", version: "1.1.0", optional: false };
    assert.equal(capability.version, "1.1.0");
    const metadata: ModelMetadata = {
      providerId: modelRef.providerId,
      modelId: modelRef.modelId,
      displayName: "Chat Large",
      contextWindow: 128000,
      maxOutputTokens: 4096,
      inputModalities: ["text", "image", "file"],
      outputModalities: ["text"],
      toolCalling: true,
      streaming: true,
      metadata: { family: "large" },
    };
    assert.equal(metadata.modelId, "chat-large");
    assert.equal(metadata.contextWindow, 128000);
    assert.deepEqual(metadata.inputModalities, ["text", "image", "file"]);
    assert.equal(metadata.toolCalling, true);

    const minimalMetadata: ModelMetadata = { providerId: "acme", modelId: "tiny" };
    assert.equal(minimalMetadata.providerId, "acme");
  });

  it("models messages, content parts, tools, requests, responses and usage", () => {
    const parts: ProviderContentPart[] = [
      { type: "text", text: "describe this" },
      { type: "image", url: "https://example.test/cat.png", mimeType: "image/png" },
      { type: "file", uri: "file:///tmp/report.pdf", mimeType: "application/pdf" },
    ];
    const messages: ProviderMessage[] = [
      { role: "system", content: "be helpful" },
      { role: "user", content: parts },
      { role: "assistant", content: "calling a tool", name: "assistant" },
      { role: "tool", content: "result", toolCallId: "call-1", name: "lookup" },
    ];
    const tool: ToolDefinition = {
      name: "lookup",
      description: "Looks up a record",
      parameters: { type: "object", properties: { id: { type: "number" } } },
    };
    const toolCall: ToolCall = { id: "call-1", name: "lookup", arguments: { id: 1 } };
    const toolResult: ToolCallResult = { toolCallId: "call-1", name: "lookup", content: "ok", isError: false };
    const usage: ProviderTokenUsage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
    const request: ProviderRequest = {
      model: baseRequest.model,
      messages,
      tools: [tool],
      params: { temperature: 0 },
      metadata: { traceId: "trace-1" },
    };
    const response: ProviderResponse = {
      content: "done",
      finishReason: "tool-calls",
      toolCalls: [toolCall],
      usage,
      model: request.model,
      metadata: { raw: true },
    };

    assert.equal(request.messages.length, 4);
    assert.equal(Array.isArray(request.messages[1]?.content), true);
    assert.equal(toolCall.arguments.id, 1);
    assert.equal(toolResult.isError, false);
    assert.equal(response.finishReason, "tool-calls");
    assert.equal(response.usage?.totalTokens, 15);
    assert.deepEqual(ProviderMessageRoles, ["system", "user", "assistant", "tool"]);
    assert.deepEqual(ProviderFinishReasons, [
      "stop",
      "length",
      "tool-calls",
      "content_filter",
      "error",
      "cancelled",
      "unknown",
    ]);
  });

  it("discriminates provider stream events and error categories", () => {
    const events: ProviderStreamEvent[] = [
      { type: "start", model: baseRequest.model },
      { type: "delta", text: "hel" },
      { type: "tool-call", toolCall: { id: "call-1", name: "lookup", arguments: { id: 1 } } },
      { type: "done", response: baseResponse },
      { type: "error", error: { message: "slow down", category: "rate-limit", retryable: true } },
    ];
    assert.deepEqual(
      events.map((event) => event.type),
      ["start", "delta", "tool-call", "done", "error"],
    );
    const terminal = events[4];
    assert.ok(terminal !== undefined && terminal.type === "error");
    assert.equal(terminal.error.category, "rate-limit");
    assert.equal(terminal.error.retryable, true);

    assert.deepEqual(
      [...ProviderErrorCategories],
      ["invalid-request", "auth", "rate-limit", "timeout", "cancelled", "context-length", "unavailable", "provider-failed"],
    );
    assert.equal(new Set(ProviderErrorCategories).size, ProviderErrorCategories.length);
    assert.equal(new Set(ProviderFinishReasons).size, ProviderFinishReasons.length);
    assert.equal(new Set(ProviderMessageRoles).size, ProviderMessageRoles.length);
  });

  it("keeps ProviderAdapter additions optional so Wave 01 adapters stay valid", () => {
    const descriptor: ProviderDescriptor = {
      id: "acme",
      name: "Acme Provider",
      version: "1.0.0",
      contractVersion: CONTRACT_VERSION,
      capabilities: [],
    };

    const minimal: ProviderAdapter = { descriptor };
    const options: ProviderInvokeOptions = {
      signal: new AbortController().signal,
      timeoutMs: 50,
      metadata: { requestId: "r1" },
    };
    const full: ProviderAdapter = {
      descriptor,
      async invoke(request, invokeOptions) {
        assert.equal(request.model.providerId, "acme");
        assert.equal(invokeOptions?.timeoutMs, 50);
        return baseResponse;
      },
      async *stream(request, streamOptions) {
        assert.equal(request.model.modelId, "chat-large");
        assert.equal(streamOptions?.metadata?.requestId, "r1");
        yield { type: "start", model: request.model };
        yield { type: "done", response: baseResponse };
      },
      async listModels(listOptions) {
        assert.equal(listOptions?.signal?.aborted, false);
        return [{ providerId: "acme", modelId: "chat-large", streaming: true }];
      },
    };

    assert.equal(minimal.invoke, undefined);
    assert.equal(minimal.stream, undefined);
    assert.equal(minimal.listModels, undefined);
    assert.equal(typeof full.invoke, "function");
    assert.equal(typeof full.stream, "function");
    assert.equal(typeof full.listModels, "function");
    assert.equal(options.timeoutMs, 50);
  });

  it("keeps provider contract sources free of agent and session imports", async () => {
    const source = await readFile(providerSourcePath, "utf8");
    assert.doesNotMatch(source, /from\s+["']\.\/(?:agent|session)\.js["']/);
    assert.doesNotMatch(source, /from\s+["'][^"']*(?:agent|session)[^"']*["']/);
    const specifiers = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1] ?? "");
    assert.ok(specifiers.length > 0, "provider.ts must keep its shared-primitive imports");
    for (const specifier of specifiers) {
      assert.match(specifier, /^\.\/[a-z0-9-]+\.js$/);
      assert.ok(!specifier.includes("agent") && !specifier.includes("session"));
    }
    assert.match(source, /invoke\?\s*\(/);
    assert.match(source, /stream\?\s*\(/);
    assert.match(source, /listModels\?\s*\(/);
  });
});
