import assert from "node:assert/strict";
import { setImmediate as yieldImmediate } from "node:timers/promises";
import { describe, it } from "node:test";
import {
  ValidationError,
  type ProviderRequest,
  type ProviderStreamEvent,
  type ToolCall,
} from "@nexus/contracts";
import {
  ConfigService,
  EventBus,
  ProviderRegistry,
  ProviderRuntime,
  cancelSseStream,
  createFrameStream,
  decodeSseFrame,
  encodeSseFrame,
  encodeSseFrames,
  parseSseFrames,
  sseResponseHeaders,
  type StreamFrame,
} from "@nexus/core";
import { createLogger } from "@nexus/infrastructure";
import { createEchoProviderFactory } from "../packages/cli/dist/providers/echo-provider.js";

const ECHO_ID = "echo.echo-provider";
const ECHO_MODEL = { providerId: ECHO_ID, modelId: "echo-small" } as const;

const TOOL_CALL: ToolCall = { id: "call-1", name: "read", arguments: { path: "README.md", lines: [1, 2] } };

function silentLogger() {
  return createLogger({ level: "fatal", sinks: [() => undefined] });
}

async function echoRuntime(): Promise<ProviderRuntime> {
  const registry = new ProviderRegistry({
    logger: silentLogger(),
    config: new ConfigService({ env: {} }),
    events: new EventBus(),
  });
  registry.register(createEchoProviderFactory());
  const runtime = new ProviderRuntime({ registry });
  await runtime.createAdapter(ECHO_ID);
  await runtime.refreshModels(ECHO_ID);
  return runtime;
}

function steppingClock(start = 1000, step = 7): () => number {
  let now = start;
  return () => {
    const value = now;
    now += step;
    return value;
  };
}

async function* fromArray<T>(items: Iterable<T>): AsyncGenerator<T, void, void> {
  for (const item of items) yield item;
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of iterable) values.push(value);
  return values;
}

async function collectStrings(iterable: AsyncIterable<string>): Promise<string[]> {
  return await collect(iterable);
}

function* splitEvery(text: string, size: number): Generator<string, void, void> {
  for (let offset = 0; offset < text.length; offset += size) {
    yield text.slice(offset, offset + size);
  }
}

function splitAtEveryCrLf(text: string): string[] {
  const chunks: string[] = [];
  let cursor = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\r" && text[index + 1] === "\n") {
      chunks.push(text.slice(cursor, index + 1));
      cursor = index + 1;
      index += 1;
    }
  }
  chunks.push(text.slice(cursor));
  return chunks.filter((chunk) => chunk.length > 0);
}

interface SpySource<T> {
  iterable: AsyncIterable<T>;
  readonly returnCalls: number;
  readonly nextCalls: number;
}

function spySource<T>(items: readonly T[]): SpySource<T> {
  let returnCalls = 0;
  let nextCalls = 0;
  const iterable: AsyncIterable<T> = {
    [Symbol.asyncIterator](): AsyncIterator<T> {
      let position = 0;
      return {
        async next(): Promise<IteratorResult<T>> {
          nextCalls += 1;
          if (position >= items.length) return { done: true, value: undefined };
          const value = items[position] as T;
          position += 1;
          return { done: false, value };
        },
        async return(): Promise<IteratorResult<T>> {
          returnCalls += 1;
          return { done: true, value: undefined };
        },
      };
    },
  };
  return {
    iterable,
    get returnCalls() {
      return returnCalls;
    },
    get nextCalls() {
      return nextCalls;
    },
  };
}

function assertValidation(
  action: () => unknown,
  expectedDetails: Record<string, unknown>,
  label: string,
): void {
  assert.throws(
    action,
    (error: unknown) => {
      assert.ok(error instanceof ValidationError, label + " must throw ValidationError, got " + String(error));
      assert.equal(error.code, "NEXUS_VALIDATION", label + " error code");
      assert.deepEqual(error.details, expectedDetails, label + " details");
      return true;
    },
    label,
  );
}

const ALL_KIND_FRAMES: readonly StreamFrame[] = [
  { index: 0, kind: "start", at: 1000, metadata: { model: { providerId: "provider.one", modelId: "model-1" } } },
  { index: 1, kind: "delta", at: 1001, text: 'line one\nline "two"' },
  { index: 2, kind: "tool-call", at: 1002, toolCall: TOOL_CALL },
  {
    index: 3,
    kind: "done",
    at: 1003,
    response: {
      content: "hello",
      finishReason: "stop",
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      model: { providerId: "provider.one", modelId: "model-1" },
    },
  },
  { index: 4, kind: "error", at: 1004, error: { message: "boom", category: "timeout", retryable: true } },
  { index: 5, kind: "cancel", at: 1005 },
  { index: 6, kind: "heartbeat", at: 1006 },
];

describe("Wave 04 SSE: frame encode/decode round-trip for every frame kind", () => {
  it("round-trips all seven frame kinds with exact id/event/data integrity", () => {
    for (const frame of ALL_KIND_FRAMES) {
      const encoded = encodeSseFrame(frame);
      assert.ok(encoded.endsWith("\n\n"), frame.kind + " block must end with a blank line (\\n\\n)");
      assert.equal(encoded.includes("\n\n", 0) && encoded.indexOf("\n\n") !== encoded.length - 2, false, "block must contain no interior blank line");
      const lines = encoded.slice(0, -2).split("\n");
      assert.equal(lines.length, 3, frame.kind + " block must have id/event/data lines");
      assert.equal(lines[0], "id: " + String(frame.index));
      assert.equal(lines[1], "event: " + frame.kind);
      assert.ok((lines[2] ?? "").startsWith("data: "), "third line must be data");
      const dataText = (lines[2] ?? "").slice("data: ".length);
      assert.equal(dataText.includes("\n"), false, "data must be single-line JSON");
      const payload = JSON.parse(dataText) as Record<string, unknown>;
      assert.equal("index" in payload, false, "payload must not repeat index");
      assert.equal("kind" in payload, false, "payload must not repeat kind");
      assert.equal(payload.at, frame.at);
      if (frame.text !== undefined) assert.equal(payload.text, frame.text);
      if (frame.toolCall !== undefined) assert.deepEqual(payload.toolCall, frame.toolCall);
      if (frame.response !== undefined) assert.deepEqual(payload.response, frame.response);
      if (frame.error !== undefined) assert.deepEqual(payload.error, frame.error);
      if (frame.metadata !== undefined) assert.deepEqual(payload.metadata, frame.metadata);

      const decoded = decodeSseFrame(encoded);
      assert.deepEqual(decoded, frame, frame.kind + " frame must round-trip deep-equal");
    }
  });

  it("encodes heartbeat canonically as event heartbeat with only at in data", () => {
    const encoded = encodeSseFrame({ index: 9, kind: "heartbeat", at: 1234 });
    assert.equal(encoded, 'id: 9\nevent: heartbeat\ndata: {"at":1234}\n\n');
  });

  it("decodes CRLF/CR endings, comments, unknown fields and multi-line data", () => {
    const crlf = ': keepalive\r\nretry: 100\r\nid: 7\r\nevent: delta\r\ndata: {"at":8,\r\ndata: "text":"ok"}\r\n\r\n';
    assert.deepEqual(decodeSseFrame(crlf), { index: 7, kind: "delta", at: 8, text: "ok" });
    const crOnly = ': joiner\rid: 2\revent: cancel\rdata: {"at":3}\r';
    assert.deepEqual(decodeSseFrame(crOnly), { index: 2, kind: "cancel", at: 3 });
    const lfCommentOnlyFields = ': ignored\nid: 0\nevent: heartbeat\ndata: {"at":4}';
    assert.deepEqual(decodeSseFrame(lfCommentOnlyFields), { index: 0, kind: "heartbeat", at: 4 });
  });

  it("rejects malformed blocks with structured ValidationError details", () => {
    const cases: Array<{ block: unknown; details: Record<string, unknown>; label: string }> = [
      { block: 'event: delta\ndata: {"at":1}\n\n', details: { field: "id", reason: "missing" }, label: "missing id" },
      { block: 'id: abc\nevent: delta\ndata: {"at":1}\n\n', details: { field: "id", reason: "invalid", value: "abc" }, label: "non-numeric id" },
      { block: 'id: 1\ndata: {"at":1}\n\n', details: { field: "event", reason: "missing" }, label: "missing event" },
      { block: 'id: 1\nevent: bogus\ndata: {"at":1}\n\n', details: { field: "event", reason: "unknown", event: "bogus" }, label: "unknown event" },
      { block: "id: 1\nevent: delta\n\n", details: { field: "data", reason: "missing" }, label: "missing data" },
      { block: "id: 1\nevent: delta\ndata: {not json}\n\n", details: { field: "data", reason: "invalid-json" }, label: "invalid JSON" },
      { block: "id: 1\nevent: delta\ndata: [1,2]\n\n", details: { field: "data", reason: "invalid-payload" }, label: "non-object payload" },
      { block: 'id: 1\nevent: delta\ndata: {}\n\n', details: { field: "data.at", reason: "missing" }, label: "missing at" },
      { block: 'id: 1\nevent: delta\ndata: {"at":"x"}\n\n', details: { field: "data.at", reason: "invalid" }, label: "non-numeric at" },
      { block: 'id: 1\nevent: delta\ndata: {"at":1,"text":5}\n\n', details: { field: "data.text", reason: "invalid" }, label: "bad text" },
      { block: 'id: 1\nevent: tool-call\ndata: {"at":1,"toolCall":{"id":"x"}}\n\n', details: { field: "data.toolCall", reason: "invalid" }, label: "bad toolCall" },
      { block: 'id: 1\nevent: done\ndata: {"at":1,"response":{"content":1}}\n\n', details: { field: "data.response", reason: "invalid" }, label: "bad response" },
      { block: 'id: 1\nevent: error\ndata: {"at":1,"error":"boom"}\n\n', details: { field: "data.error", reason: "invalid" }, label: "bad error" },
      { block: 'id: 1\nevent: delta\ndata: {"at":1,"metadata":[]}\n\n', details: { field: "data.metadata", reason: "invalid" }, label: "bad metadata" },
      {
        block: 'id: 1\nevent: delta\ndata: {"at":1}\n\nid: 2\nevent: done\ndata: {"at":2}\n\n',
        details: { reason: "multiple-blocks" },
        label: "multiple blocks",
      },
      { block: 42, details: { reason: "invalid-block" }, label: "non-string block" },
    ];
    for (const entry of cases) {
      assertValidation(() => decodeSseFrame(entry.block as string), entry.details, entry.label);
    }
  });

  it("rejects malformed frames on encode with ValidationError details", () => {
    assertValidation(() => encodeSseFrame(null as unknown as StreamFrame), { reason: "invalid-frame" }, "non-object frame");
    assertValidation(
      () => encodeSseFrame({ index: -1, kind: "delta", at: 1 }),
      { field: "index", index: -1 },
      "negative index",
    );
    assertValidation(
      () => encodeSseFrame({ index: 1.5, kind: "delta", at: 1 }),
      { field: "index", index: 1.5 },
      "fractional index",
    );
    assertValidation(
      () => encodeSseFrame({ index: 0, kind: "bogus" as StreamFrame["kind"], at: 1 }),
      { field: "kind", kind: "bogus" },
      "unknown kind",
    );
    assertValidation(
      () => encodeSseFrame({ index: 0, kind: "delta", at: Number.POSITIVE_INFINITY }),
      { field: "at", at: Number.POSITIVE_INFINITY },
      "non-finite at",
    );
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    assert.throws(
      () => encodeSseFrame({ index: 3, kind: "delta", at: 1, metadata: circular }),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.details?.field, "data");
        assert.equal(error.details?.index, 3);
        assert.ok(error.cause !== undefined, "serialization cause must be preserved");
        return true;
      },
    );
    assert.throws(
      () => encodeSseFrame({ index: 4, kind: "delta", at: 1, metadata: { big: 1n } }),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.details?.field, "data");
        assert.equal(error.details?.index, 4);
        return true;
      },
    );
  });
});

describe("Wave 04 SSE: real echo-provider frame stream", () => {
  it("round-trips every echo frame through encodeSseFrame/decodeSseFrame and the stream pipeline", async () => {
    const runtime = await echoRuntime();
    const content = "  stream this text\nwith   spaces  ";
    const request: ProviderRequest = {
      model: ECHO_MODEL,
      messages: [{ role: "user", content }],
    };
    try {
      const frames = await collect(createFrameStream(runtime.stream(request), { clock: steppingClock() }));
      assert.ok(frames.length >= 3, "echo stream must yield start, deltas and done");
      assert.equal(frames[0]?.kind, "start");
      assert.equal(frames.at(-1)?.kind, "done");
      const joined = frames
        .filter((frame) => frame.kind === "delta")
        .map((frame) => frame.text ?? "")
        .join("");
      assert.equal(joined, content, "echo deltas preserve the exact task text");

      for (const frame of frames) {
        const encoded = encodeSseFrame(frame);
        assert.equal(encoded.startsWith("id: " + String(frame.index) + "\nevent: " + frame.kind + "\ndata: "), true);
        assert.equal(encoded.endsWith("\n\n"), true);
        assert.deepEqual(decodeSseFrame(encoded), frame);
      }

      const blocks = await collectStrings(encodeSseFrames(fromArray(frames)));
      assert.equal(blocks.length, frames.length, "one block per echo frame");
      assert.deepEqual(blocks, frames.map((frame) => encodeSseFrame(frame)));

      const oneCharChunks = splitEvery(blocks.join(""), 1);
      const parsed = await collect(parseSseFrames(fromArray(oneCharChunks)));
      assert.deepEqual(parsed, frames, "encode -> parse through 1-character chunks preserves every frame");
    } finally {
      await runtime.disposeAll();
    }
  });
});

describe("Wave 04 SSE: encodeSseFrames ordering, termination and cleanup", () => {
  it("encodes frames in order, stops at a terminal frame and closes the source once", async () => {
    const frames: StreamFrame[] = [
      { index: 0, kind: "start", at: 10 },
      { index: 1, kind: "heartbeat", at: 11 },
      { index: 2, kind: "delta", at: 12, text: "a" },
      { index: 3, kind: "done", at: 13, response: { content: "a", finishReason: "stop" } },
      { index: 4, kind: "delta", at: 14, text: "after" },
    ];
    const spy = spySource(frames);
    const blocks = await collectStrings(encodeSseFrames(spy.iterable));
    assert.equal(blocks.length, 4, "frames after done must not be encoded");
    assert.deepEqual(
      blocks.map((block) => decodeSseFrame(block)),
      frames.slice(0, 4),
    );
    assert.equal(spy.returnCalls, 1, "terminal frame closes the source once");
    assert.equal(spy.nextCalls, 4, "source is not pulled again after the terminal frame");
  });

  it("stops at an error frame and closes the source once", async () => {
    const frames: StreamFrame[] = [
      { index: 0, kind: "start", at: 1 },
      { index: 1, kind: "error", at: 2, error: { message: "boom" } },
      { index: 2, kind: "done", at: 3, response: { content: "", finishReason: "stop" } },
    ];
    const spy = spySource(frames);
    const blocks = await collectStrings(encodeSseFrames(spy.iterable));
    assert.deepEqual(
      blocks.map((block) => decodeSseFrame(block).kind),
      ["start", "error"],
    );
    assert.equal(spy.returnCalls, 1);
  });

  it("is pull-based and closes the source exactly once on early consumer break", async () => {
    const frames: StreamFrame[] = [
      { index: 0, kind: "start", at: 1 },
      { index: 1, kind: "delta", at: 2, text: "a" },
      { index: 2, kind: "done", at: 3, response: { content: "a", finishReason: "stop" } },
    ];
    const spy = spySource(frames);
    const iterator = encodeSseFrames(spy.iterable)[Symbol.asyncIterator]();
    assert.equal(spy.nextCalls, 0, "no prefetch before first pull");
    const first = await iterator.next();
    assert.equal(first.done, false);
    assert.equal(spy.nextCalls, 1, "one source pull per consumer pull");
    const second = await iterator.next();
    assert.equal(second.done, false);
    assert.equal(spy.nextCalls, 2);
    await iterator.return?.();
    await iterator.return?.();
    assert.equal(spy.returnCalls, 1, "repeated early returns close once");
    const after = await iterator.next();
    assert.equal(after.done, true);

    const spy2 = spySource(frames);
    const seen: string[] = [];
    for await (const block of encodeSseFrames(spy2.iterable)) {
      seen.push(decodeSseFrame(block).kind);
      break;
    }
    assert.deepEqual(seen, ["start"]);
    assert.equal(spy2.returnCalls, 1, "for-await break closes the source once");

    const natural = spySource([{ index: 0, kind: "start", at: 1 } satisfies StreamFrame]);
    assert.equal((await collectStrings(encodeSseFrames(natural.iterable))).length, 1);
    assert.equal(natural.returnCalls, 0, "an exhausted source is not closed");
  });

  it("validates sources synchronously and closes the source once on a malformed frame", async () => {
    assertValidation(
      () => encodeSseFrames(null as unknown as AsyncIterable<StreamFrame>),
      { source: "SSE frame source" },
      "null encode source",
    );
    assertValidation(
      () => encodeSseFrames({} as unknown as AsyncIterable<StreamFrame>),
      { source: "SSE frame source" },
      "non-iterable encode source",
    );
    const spy = spySource([
      { index: 0, kind: "start", at: 1 },
      { index: -5, kind: "delta", at: 2 },
    ] satisfies StreamFrame[]);
    await assert.rejects(
      () => collectStrings(encodeSseFrames(spy.iterable)),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.details?.field, "index");
        return true;
      },
    );
    assert.equal(spy.returnCalls, 1, "malformed frame closes the source once");
  });
});

describe("Wave 04 SSE: parseSseFrames chunking, CRLF, comments and EOF flush", () => {
  function encodedFrames(): { frames: StreamFrame[]; text: string } {
    const frames: StreamFrame[] = [
      { index: 0, kind: "start", at: 100, metadata: { model: { providerId: "p", modelId: "m" } } },
      { index: 1, kind: "delta", at: 101, text: "hello" },
      { index: 2, kind: "delta", at: 102, text: " world" },
      { index: 3, kind: "done", at: 103, response: { content: "hello world", finishReason: "stop" } },
    ];
    return { frames, text: frames.map((frame) => encodeSseFrame(frame)).join("") };
  }

  it("parses chunks split mid-line and mid-block (including one-character chunks)", async () => {
    const { frames, text } = encodedFrames();
    for (const size of [1, 2, 3, 5, 11]) {
      const parsed = await collect(parseSseFrames(fromArray([...splitEvery(text, size)])));
      assert.deepEqual(parsed, frames, "chunk size " + String(size));
    }
  });

  it("accepts CRLF endings including splits between carriage return and line feed", async () => {
    const { frames, text } = encodedFrames();
    const crlf = text.replace(/\n/g, "\r\n");
    const chunks = splitAtEveryCrLf(crlf);
    assert.ok(chunks.length > frames.length);
    const parsed = await collect(parseSseFrames(fromArray(chunks)));
    assert.deepEqual(parsed, frames);
  });

  it("ignores comment lines and comment-only blocks", async () => {
    const { frames, text } = encodedFrames();
    const withComments =
      ": initial comment\n\n" + ": before\n" + text.replace("id: 1\n", "id: 1\n: inside block\n") + ": trailing\n\n";
    const parsed = await collect(parseSseFrames(fromArray(splitEvery(withComments, 9))));
    assert.deepEqual(parsed, frames);

    const commentOnly = await collect(parseSseFrames(fromArray([": ping\n\n: pong\n\n"])));
    assert.deepEqual(commentOnly, []);
    const empty = await collect(parseSseFrames(fromArray([])));
    assert.deepEqual(empty, []);
  });

  it("parses multiple blocks per chunk and flushes a trailing block at EOF", async () => {
    const { frames, text } = encodedFrames();
    const singleChunk = await collect(parseSseFrames(fromArray([text])));
    assert.deepEqual(singleChunk, frames);

    const withoutTrailingBlank = text.slice(0, -2);
    const flushed = await collect(parseSseFrames(fromArray([withoutTrailingBlank])));
    assert.deepEqual(flushed, frames, "trailing block without blank line is flushed at EOF");

    const crWithoutTrailingBlank = frames
      .map((frame) => encodeSseFrame(frame).replace(/\n/g, "\r"))
      .join("")
      .slice(0, -1);
    const flushedCr = await collect(parseSseFrames(fromArray(splitEvery(crWithoutTrailingBlank, 4))));
    assert.deepEqual(flushedCr, frames);
  });

  it("closes the chunk source once on early exit and validates malformed chunks/blocks", async () => {
    const blocks = encodedFrames().frames.map((frame) => encodeSseFrame(frame));
    const spy = spySource(blocks);
    const seen: number[] = [];
    for await (const frame of parseSseFrames(spy.iterable)) {
      seen.push(frame.index);
      break;
    }
    assert.deepEqual(seen, [0]);
    assert.equal(spy.returnCalls, 1, "early exit closes chunk source once");

    const iterator = parseSseFrames(spySource(blocks).iterable)[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.return?.();
    await iterator.return?.();

    assertValidation(
      () => parseSseFrames(null as unknown as AsyncIterable<string>),
      { source: "SSE chunk source" },
      "null chunk source",
    );
    assertValidation(
      () => parseSseFrames({} as unknown as AsyncIterable<string>),
      { source: "SSE chunk source" },
      "non-iterable chunk source",
    );

    const badChunk = spySource([123 as unknown as string]);
    await assert.rejects(
      () => collect(parseSseFrames(badChunk.iterable)),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.deepEqual(error.details, { field: "chunk", reason: "invalid", type: "number" });
        return true;
      },
    );
    assert.equal(badChunk.returnCalls, 1, "invalid chunk closes source once");

    const malformed = spySource(['id: 1\nevent: delta\ndata: {oops}\n\n']);
    await assert.rejects(
      () => collect(parseSseFrames(malformed.iterable)),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.deepEqual(error.details, { field: "data", reason: "invalid-json" });
        return true;
      },
    );
    assert.equal(malformed.returnCalls, 1, "malformed block closes source once");
  });
});

describe("Wave 04 SSE: cancellation", () => {
  it("pre-abort closes the source without pulling and yields one cancel frame at index 0", async () => {
    const spy = spySource([
      { index: 0, kind: "start", at: 1 },
      { index: 1, kind: "done", at: 2, response: { content: "", finishReason: "stop" } },
    ] satisfies StreamFrame[]);
    const controller = new AbortController();
    controller.abort();
    const frames = await collect(cancelSseStream(spy.iterable, controller.signal));
    assert.equal(frames.length, 1);
    assert.equal(frames[0]?.kind, "cancel");
    assert.equal(frames[0]?.index, 0);
    assert.equal(typeof frames[0]?.at, "number");
    assert.equal(Number.isFinite(frames[0]?.at), true);
    assert.equal(spy.nextCalls, 0, "pre-abort must not pull the source");
    assert.equal(spy.returnCalls, 1, "pre-abort closes the source once");
  });

  it("aborting a pending pull yields one cancel frame then ends and closes the source once", async () => {
    const firstFrame: StreamFrame = { index: 0, kind: "start", at: 50 };
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let returnCalls = 0;
    let nextCalls = 0;
    const source: AsyncIterable<StreamFrame> = {
      [Symbol.asyncIterator](): AsyncIterator<StreamFrame> {
        let position = 0;
        return {
          async next(): Promise<IteratorResult<StreamFrame>> {
            nextCalls += 1;
            if (position === 1) await gate;
            if (position === 0) {
              position += 1;
              return { done: false, value: firstFrame };
            }
            if (position === 1) {
              position += 1;
              return { done: false, value: { index: 1, kind: "delta", at: 60, text: "late" } };
            }
            return { done: true, value: undefined };
          },
          async return(): Promise<IteratorResult<StreamFrame>> {
            returnCalls += 1;
            return { done: true, value: undefined };
          },
        };
      },
    };
    try {
      const controller = new AbortController();
      const iterator = cancelSseStream(source, controller.signal)[Symbol.asyncIterator]();
      const first = await iterator.next();
      assert.equal(first.done, false);
      assert.deepEqual(first.value, firstFrame);
      const pending = iterator.next();
      controller.abort();
      const cancelled = await pending;
      assert.equal(cancelled.done, false);
      assert.equal(cancelled.value?.kind, "cancel");
      assert.equal(cancelled.value?.index, 1);
      assert.equal(typeof cancelled.value?.at, "number");
      assert.equal(Number.isFinite(cancelled.value?.at), true);
      assert.ok((cancelled.value?.at ?? 0) >= 50, "cancel timestamp is non-decreasing");
      const after = await iterator.next();
      assert.equal(after.done, true, "nothing follows the cancel frame");
      release?.();
      await yieldImmediate();
      assert.equal(returnCalls, 1, "pending-pull abort closes the source once");
      assert.equal(nextCalls, 2, "only the first frame and the pending pull were requested");
      const again = await iterator.next();
      assert.equal(again.done, true);
    } finally {
      release?.();
    }
  });

  it("aborts mid-stream after a yielded frame, passes terminal frames through, and clamps timestamps", async () => {
    const spy = spySource([
      { index: 0, kind: "start", at: 100 },
      { index: 1, kind: "delta", at: 101, text: "never" },
    ] satisfies StreamFrame[]);
    const controller = new AbortController();
    const frames: StreamFrame[] = [];
    for await (const frame of cancelSseStream(spy.iterable, controller.signal)) {
      frames.push(frame);
      controller.abort();
    }
    assert.deepEqual(
      frames.map((frame) => frame.kind),
      ["start", "cancel"],
    );
    assert.equal(frames[1]?.index, 1);
    assert.equal(spy.returnCalls, 1);
    assert.equal(spy.nextCalls, 1, "abort is observed before the next pull");

    const terminal = spySource([
      { index: 0, kind: "start", at: 1 },
      { index: 1, kind: "done", at: 2, response: { content: "", finishReason: "stop" } },
    ] satisfies StreamFrame[]);
    const passed = await collect(cancelSseStream(terminal.iterable, new AbortController().signal));
    assert.deepEqual(passed, [
      { index: 0, kind: "start", at: 1 },
      { index: 1, kind: "done", at: 2, response: { content: "", finishReason: "stop" } },
    ]);

    const natural = spySource([{ index: 0, kind: "start", at: 1 }] satisfies StreamFrame[]);
    assert.equal((await collect(cancelSseStream(natural.iterable, new AbortController().signal))).length, 1);
    assert.equal(natural.returnCalls, 0, "natural source end is not closed");

    const futureAt = Date.now() + 10_000_000;
    const future = spySource([
      { index: 0, kind: "start", at: futureAt },
      { index: 1, kind: "delta", at: futureAt, text: "x" },
    ] satisfies StreamFrame[]);
    const futureController = new AbortController();
    const clamped: StreamFrame[] = [];
    for await (const frame of cancelSseStream(future.iterable, futureController.signal)) {
      clamped.push(frame);
      futureController.abort();
    }
    assert.equal(clamped[1]?.kind, "cancel");
    assert.equal(clamped[1]?.at, futureAt, "Date.now() cancel timestamp is clamped non-decreasing");
  });

  it("validates source and signal synchronously", () => {
    const source = spySource([{ index: 0, kind: "start", at: 1 }] satisfies StreamFrame[]).iterable;
    assertValidation(
      () => cancelSseStream(null as unknown as AsyncIterable<StreamFrame>, new AbortController().signal),
      { source: "SSE frame source" },
      "null cancel source",
    );
    assertValidation(
      () => cancelSseStream(source, {} as AbortSignal),
      { reason: "invalid-signal" },
      "invalid signal",
    );
    assertValidation(
      () => cancelSseStream(source, "abort" as unknown as AbortSignal),
      { reason: "invalid-signal" },
      "string signal",
    );
  });

  it("accepts a bare AbortController at runtime and passes a source cancel frame through", async () => {
    const controller = new AbortController();
    controller.abort();
    const preAborted = spySource([{ index: 0, kind: "start", at: 1 }] satisfies StreamFrame[]);
    const viaController = await collect(
      cancelSseStream(preAborted.iterable, controller as unknown as AbortSignal),
    );
    assert.equal(viaController.length, 1);
    assert.equal(viaController[0]?.kind, "cancel");
    assert.equal(viaController[0]?.index, 0);
    assert.equal(preAborted.returnCalls, 1);

    const sourceCancel = spySource([
      { index: 0, kind: "start", at: 1 },
      { index: 1, kind: "cancel", at: 2 },
      { index: 2, kind: "delta", at: 3, text: "after" },
    ] satisfies StreamFrame[]);
    const passed = await collect(cancelSseStream(sourceCancel.iterable, new AbortController().signal));
    assert.deepEqual(passed, [
      { index: 0, kind: "start", at: 1 },
      { index: 1, kind: "cancel", at: 2 },
    ]);
    assert.equal(sourceCancel.returnCalls, 1);
  });

  it("cancels a terminal frame stream after the first frame and round-trips through encode/parse", async () => {
    const runtime = await echoRuntime();
    const request: ProviderRequest = {
      model: ECHO_MODEL,
      messages: [{ role: "user", content: "alpha beta gamma" }],
    };
    try {
      const echoFrames = await collect(createFrameStream(runtime.stream(request), { clock: steppingClock() }));
      const controller = new AbortController();
      const cancelled: StreamFrame[] = [];
      for await (const frame of cancelSseStream(fromArray(echoFrames), controller.signal)) {
        cancelled.push(frame);
        if (frame.kind === "start") controller.abort();
      }
      assert.deepEqual(
        cancelled.map((frame) => frame.kind),
        ["start", "cancel"],
      );
      const encoded = await collectStrings(encodeSseFrames(fromArray(cancelled)));
      const parsed = await collect(parseSseFrames(fromArray(splitEvery(encoded.join(""), 3))));
      assert.deepEqual(parsed, cancelled, "cancel frame survives encode -> parse");
    } finally {
      await runtime.disposeAll();
    }
  });
});

describe("Wave 04 SSE: response headers", () => {
  it("returns the exact documented headers and a fresh object on every call", () => {
    const expected = {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    };
    const first: Record<string, string> = sseResponseHeaders();
    assert.deepEqual(first, expected);
    assert.deepEqual(Object.keys(first).sort(), ["cache-control", "connection", "content-type"]);
    const second = sseResponseHeaders();
    assert.notEqual(first, second, "each call returns a fresh object");
    const mutable = sseResponseHeaders();
    mutable["x-added"] = "1";
    assert.deepEqual(sseResponseHeaders(), expected, "mutating a returned header object must not leak");
  });
});
