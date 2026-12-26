import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ValidationError,
  type ProviderResponse,
  type ToolCall,
} from "@nexus/contracts";
import {
  cancelSseStream,
  decodeSseFrame,
  encodeSseFrame,
  encodeSseFrames,
  parseSseFrames,
  sseResponseHeaders,
  type StreamFrame,
  type StreamFrameKind,
} from "@nexus/core";

const toolCall: ToolCall = { id: "call-1", name: "read", arguments: { path: "README.md" } };
const response: ProviderResponse = { content: "ab", finishReason: "stop" };

function framesForEveryKind(): StreamFrame[] {
  return [
    {
      index: 0,
      kind: "start",
      at: 11,
      metadata: { model: { providerId: "acme", modelId: "chat-large" } },
    },
    { index: 1, kind: "delta", at: 12, text: "hello\nworld" },
    { index: 2, kind: "tool-call", at: 13, toolCall },
    { index: 3, kind: "done", at: 14, response },
    {
      index: 4,
      kind: "error",
      at: 15,
      error: { message: "boom", category: "rate-limit", retryable: true },
    },
    { index: 5, kind: "cancel", at: 16 },
    { index: 6, kind: "heartbeat", at: 17 },
  ];
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of iterable) values.push(value);
  return values;
}

interface SpySource<T> {
  iterable: AsyncIterable<T>;
  readonly returnCalls: number;
  readonly nextCalls: number;
}

function spySource<T>(
  items: readonly T[],
  options: { blockNext?: boolean } = {},
): SpySource<T> {
  let returnCalls = 0;
  let nextCalls = 0;
  const iterable: AsyncIterable<T> = {
    [Symbol.asyncIterator](): AsyncIterator<T> {
      let position = 0;
      return {
        next(): Promise<IteratorResult<T>> {
          nextCalls += 1;
          if (options.blockNext === true) return new Promise<IteratorResult<T>>(() => undefined);
          if (position >= items.length) return Promise.resolve({ done: true, value: undefined });
          const value = items[position] as T;
          position += 1;
          return Promise.resolve({ done: false, value });
        },
        return(): Promise<IteratorResult<T>> {
          returnCalls += 1;
          return Promise.resolve({ done: true, value: undefined });
        },
      };
    },
  };
  return {
    iterable,
    get returnCalls(): number {
      return returnCalls;
    },
    get nextCalls(): number {
      return nextCalls;
    },
  };
}

async function* chunkStream(chunks: readonly string[]): AsyncIterable<string> {
  for (const chunk of chunks) yield chunk;
}

function splitIntoChunks(text: string, size: number): string[] {
  const chunks: string[] = [];
  for (let offset = 0; offset < text.length; offset += size) {
    chunks.push(text.slice(offset, offset + size));
  }
  return chunks;
}

describe("sse encoding: encodeSseFrame", () => {
  it("emits id, event and single-line JSON data terminated by a blank line", () => {
    const frame: StreamFrame = { index: 3, kind: "delta", at: 42, text: "line1\nline2" };
    const block = encodeSseFrame(frame);
    assert.ok(block.endsWith("\n\n"), "block ends with a blank line");
    const lines = block.split("\n");
    assert.equal(lines.length, 5);
    assert.equal(lines[0], "id: 3");
    assert.equal(lines[1], "event: delta");
    assert.ok(lines[2]!.startsWith("data: "));
    assert.equal(lines[3], "");
    assert.equal(lines[4], "");
    const dataText = lines[2]!.slice("data: ".length);
    assert.equal(dataText.includes("\n"), false, "data is single-line JSON");
    assert.deepEqual(JSON.parse(dataText), { at: 42, text: "line1\nline2" });
  });

  it("encodes a heartbeat as event: heartbeat with { at } data", () => {
    const block = encodeSseFrame({ index: 0, kind: "heartbeat", at: 42 });
    assert.equal(block, 'id: 0\nevent: heartbeat\ndata: {"at":42}\n\n');
  });

  it("keeps index and kind out of the data payload", () => {
    const frame: StreamFrame = { index: 7, kind: "done", at: 9, response };
    const dataLine = encodeSseFrame(frame).split("\n")[2]!;
    const payload = JSON.parse(dataLine.slice("data: ".length)) as Record<string, unknown>;
    assert.equal("index" in payload, false);
    assert.equal("kind" in payload, false);
    assert.deepEqual(payload, { at: 9, response });
  });

  it("rejects malformed frames with ValidationError", () => {
    assert.throws(
      () => encodeSseFrame({ index: -1, kind: "delta", at: 1 } as StreamFrame),
      ValidationError,
    );
    assert.throws(
      () => encodeSseFrame({ index: 1.5, kind: "delta", at: 1 } as StreamFrame),
      ValidationError,
    );
    assert.throws(
      () => encodeSseFrame({ index: 0, kind: "bogus", at: 1 } as unknown as StreamFrame),
      ValidationError,
    );
    assert.throws(
      () => encodeSseFrame({ index: 0, kind: "delta", at: Number.NaN }),
      ValidationError,
    );
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    assert.throws(
      () => encodeSseFrame({ index: 0, kind: "delta", at: 1, metadata: circular }),
      ValidationError,
    );
  });
});

describe("sse encoding: decodeSseFrame", () => {
  it("round-trips every frame kind", () => {
    for (const frame of framesForEveryKind()) {
      const decoded = decodeSseFrame(encodeSseFrame(frame));
      assert.deepEqual(decoded, frame, frame.kind);
    }
  });

  it("decodes LF, CRLF and CR line endings and ignores comments", () => {
    const frame: StreamFrame = { index: 2, kind: "delta", at: 5, text: "x" };
    const base = encodeSseFrame(frame);
    const crlf = base.replace(/\n/g, "\r\n");
    const cr = base.replace(/\n/g, "\r");
    assert.deepEqual(decodeSseFrame(crlf), frame);
    assert.deepEqual(decodeSseFrame(cr), frame);
    const commented = ": keep-alive\n" + base;
    assert.deepEqual(decodeSseFrame(commented), frame);
  });

  it("joins multiple data lines with LF per the SSE specification", () => {
    const block = 'id: 0\nevent: heartbeat\ndata: {"at":\ndata: 7}\n\n';
    assert.deepEqual(decodeSseFrame(block), { index: 0, kind: "heartbeat", at: 7 });
  });

  it("rejects missing id, bad JSON and unknown event with structured details", () => {
    assert.throws(
      () => decodeSseFrame('event: delta\ndata: {"at":1,"text":"a"}\n\n'),
      (error: unknown) =>
        error instanceof ValidationError &&
        error.details?.field === "id" &&
        error.details?.reason === "missing",
    );
    assert.throws(
      () => decodeSseFrame('id: abc\nevent: delta\ndata: {"at":1}\n\n'),
      (error: unknown) =>
        error instanceof ValidationError && error.details?.field === "id",
    );
    assert.throws(
      () => decodeSseFrame('id: 0\nevent: delta\ndata: {not json}\n\n'),
      (error: unknown) =>
        error instanceof ValidationError &&
        error.details?.field === "data" &&
        error.details?.reason === "invalid-json",
    );
    assert.throws(
      () => decodeSseFrame('id: 0\nevent: mystery\ndata: {"at":1}\n\n'),
      (error: unknown) =>
        error instanceof ValidationError &&
        error.details?.field === "event" &&
        error.details?.reason === "unknown",
    );
  });

  it("rejects missing event, missing data, non-object payload and missing at", () => {
    assert.throws(
      () => decodeSseFrame('id: 0\ndata: {"at":1}\n\n'),
      (error: unknown) =>
        error instanceof ValidationError && error.details?.field === "event",
    );
    assert.throws(
      () => decodeSseFrame("id: 0\nevent: delta\n\n"),
      (error: unknown) =>
        error instanceof ValidationError && error.details?.field === "data",
    );
    assert.throws(
      () => decodeSseFrame('id: 0\nevent: delta\ndata: [1,2]\n\n'),
      (error: unknown) =>
        error instanceof ValidationError && error.details?.field === "data",
    );
    assert.throws(
      () => decodeSseFrame('id: 0\nevent: delta\ndata: {"text":"a"}\n\n'),
      (error: unknown) =>
        error instanceof ValidationError && error.details?.field === "data.at",
    );
  });

  it("rejects a block containing more than one event", () => {
    const first = encodeSseFrame({ index: 0, kind: "delta", at: 1, text: "a" });
    const second = encodeSseFrame({ index: 1, kind: "delta", at: 2, text: "b" });
    assert.throws(
      () => decodeSseFrame(first + second),
      (error: unknown) =>
        error instanceof ValidationError && error.details?.reason === "multiple-blocks",
    );
  });

  it("rejects non-string input", () => {
    assert.throws(() => decodeSseFrame(42 as unknown as string), ValidationError);
  });
});

describe("sse frames: encodeSseFrames", () => {
  it("encodes frames in order and stops after a terminal frame", async () => {
    const frames: StreamFrame[] = [
      { index: 0, kind: "start", at: 1 },
      { index: 1, kind: "delta", at: 2, text: "a" },
      { index: 2, kind: "delta", at: 3, text: "b" },
      { index: 3, kind: "done", at: 4, response },
      { index: 4, kind: "delta", at: 5, text: "after-done" },
    ];
    const source = spySource(frames);
    const blocks = await collect(encodeSseFrames(source.iterable));
    assert.equal(blocks.length, 4);
    assert.deepEqual(
      blocks.map((block) => decodeSseFrame(block)),
      frames.slice(0, 4),
    );
    for (const [position, block] of blocks.entries()) {
      assert.equal(block, encodeSseFrame(frames[position]!));
    }
    assert.equal(source.returnCalls, 1);
    assert.equal(source.nextCalls, 4);
  });

  it("stops after an error frame", async () => {
    const frames: StreamFrame[] = [
      { index: 0, kind: "error", at: 1, error: { message: "boom" } },
      { index: 1, kind: "delta", at: 2, text: "after-error" },
    ];
    const source = spySource(frames);
    const blocks = await collect(encodeSseFrames(source.iterable));
    assert.equal(blocks.length, 1);
    assert.equal(source.returnCalls, 1);
    assert.equal(source.nextCalls, 1);
  });

  it("is pull-based: no source frame is pulled before the consumer asks", async () => {
    const frames: StreamFrame[] = [
      { index: 0, kind: "delta", at: 1, text: "a" },
      { index: 1, kind: "delta", at: 2, text: "b" },
      { index: 2, kind: "done", at: 3, response },
    ];
    const source = spySource(frames);
    const iterator = encodeSseFrames(source.iterable)[Symbol.asyncIterator]();
    assert.equal(source.nextCalls, 0);
    const first = await iterator.next();
    assert.equal(first.done, false);
    assert.equal(source.nextCalls, 1);
    const second = await iterator.next();
    assert.equal(second.done, false);
    assert.equal(source.nextCalls, 2);
    await iterator.return?.();
    assert.equal(source.returnCalls, 1);
  });

  it("closes the source exactly once on early break", async () => {
    const source = spySource<StreamFrame>([
      { index: 0, kind: "delta", at: 1, text: "a" },
      { index: 1, kind: "delta", at: 2, text: "b" },
      { index: 2, kind: "done", at: 3, response },
    ]);
    let seen = 0;
    for await (const _block of encodeSseFrames(source.iterable)) {
      seen += 1;
      break;
    }
    assert.equal(seen, 1);
    assert.equal(source.returnCalls, 1);
    assert.equal(source.nextCalls, 1);
  });

  it("does not double-close on repeated return()", async () => {
    const source = spySource<StreamFrame>([
      { index: 0, kind: "delta", at: 1, text: "a" },
      { index: 1, kind: "done", at: 2, response },
    ]);
    const iterator = encodeSseFrames(source.iterable)[Symbol.asyncIterator]();
    const first = await iterator.next();
    assert.equal(first.done, false);
    await iterator.return?.();
    await iterator.return?.();
    assert.equal(source.returnCalls, 1);
  });

  it("closes the source and rejects when the source throws", async () => {
    let returnCalls = 0;
    const failing: AsyncIterable<StreamFrame> = {
      [Symbol.asyncIterator](): AsyncIterator<StreamFrame> {
        return {
          next(): Promise<IteratorResult<StreamFrame>> {
            return Promise.reject(new RangeError("source failed"));
          },
          return(): Promise<IteratorResult<StreamFrame>> {
            returnCalls += 1;
            return Promise.resolve({ done: true, value: undefined });
          },
        };
      },
    };
    await assert.rejects(() => collect(encodeSseFrames(failing)), /source failed/);
    assert.equal(returnCalls, 1);
  });

  it("rejects a non-iterable source synchronously", () => {
    assert.throws(
      () => encodeSseFrames({} as unknown as AsyncIterable<StreamFrame>),
      ValidationError,
    );
  });
});

describe("sse frames: parseSseFrames", () => {
  it("round-trips encoded frames split mid-block across chunks", async () => {
    const frames = framesForEveryKind();
    const wire = frames.map((frame) => encodeSseFrame(frame)).join("");
    const chunks = splitIntoChunks(wire, 7);
    const parsed = await collect(parseSseFrames(chunkStream(chunks)));
    assert.deepEqual(parsed, frames);
  });

  it("handles CRLF endings split between \\r and \\n across chunks", async () => {
    const frame: StreamFrame = { index: 0, kind: "delta", at: 1, text: "a" };
    const crlf = encodeSseFrame(frame).replace(/\n/g, "\r\n");
    const chunks: string[] = [];
    for (let position = 0; position < crlf.length; position += 1) {
      chunks.push(crlf[position]!);
    }
    const parsed = await collect(parseSseFrames(chunkStream(chunks)));
    assert.deepEqual(parsed, [frame]);
  });

  it("ignores comment lines and comment-only blocks", async () => {
    const first = encodeSseFrame({ index: 0, kind: "delta", at: 1, text: "a" });
    const second = encodeSseFrame({ index: 1, kind: "done", at: 2, response });
    const wire = ": keep-alive\n\n" + first + ": comment inside\n" + second;
    const parsed = await collect(parseSseFrames(chunkStream([wire])));
    assert.deepEqual(
      parsed.map((frame) => frame.kind),
      ["delta", "done"],
    );
    assert.equal(parsed[0]!.text, "a");
  });

  it("yields multiple blocks from a single chunk in order", async () => {
    const frames: StreamFrame[] = [
      { index: 0, kind: "start", at: 1 },
      { index: 1, kind: "delta", at: 2, text: "a" },
      { index: 2, kind: "delta", at: 3, text: "b" },
      { index: 3, kind: "done", at: 4, response },
    ];
    const wire = frames.map((frame) => encodeSseFrame(frame)).join("") + "\n\n";
    const parsed = await collect(parseSseFrames(chunkStream([wire])));
    assert.deepEqual(parsed, frames);
  });

  it("flushes a trailing block without a final blank line at EOF", async () => {
    const frame: StreamFrame = { index: 0, kind: "delta", at: 1, text: "tail" };
    const block = encodeSseFrame(frame).replace(/\n\n$/, "");
    const parsed = await collect(parseSseFrames(chunkStream([block])));
    assert.deepEqual(parsed, [frame]);
  });

  it("closes the chunk source exactly once on early exit", async () => {
    const frames: StreamFrame[] = [
      { index: 0, kind: "delta", at: 1, text: "a" },
      { index: 1, kind: "delta", at: 2, text: "b" },
      { index: 2, kind: "done", at: 3, response },
    ];
    const wire = frames.map((frame) => encodeSseFrame(frame)).join("");
    const source = spySource(splitIntoChunks(wire, 5));
    let seen = 0;
    for await (const _frame of parseSseFrames(source.iterable)) {
      seen += 1;
      break;
    }
    assert.equal(seen, 1);
    assert.equal(source.returnCalls, 1);
  });

  it("rejects malformed blocks and non-string chunks with ValidationError", async () => {
    await assert.rejects(
      () => collect(parseSseFrames(chunkStream(["id: 0\nevent: delta\ndata: {bad}\n\n"]))),
      ValidationError,
    );
    await assert.rejects(
      () => collect(parseSseFrames(spySource<unknown>([42]).iterable as unknown as AsyncIterable<string>)),
      ValidationError,
    );
  });

  it("rejects a non-iterable source synchronously", () => {
    assert.throws(
      () => parseSseFrames({} as unknown as AsyncIterable<string>),
      ValidationError,
    );
  });
});

describe("sse headers: sseResponseHeaders", () => {
  it("returns the exact SSE response headers", () => {
    assert.deepEqual(sseResponseHeaders(), {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
  });

  it("returns a fresh object on every call", () => {
    const first = sseResponseHeaders();
    first["x-custom"] = "mutated";
    assert.equal("x-custom" in sseResponseHeaders(), false);
    assert.notEqual(sseResponseHeaders(), sseResponseHeaders());
  });
});

describe("sse cancellation: cancelSseStream", () => {
  it("pre-abort yields one cancel frame at index 0 and closes the source", async () => {
    const source = spySource<StreamFrame>([
      { index: 0, kind: "delta", at: 10, text: "a" },
      { index: 1, kind: "done", at: 20, response },
    ]);
    const controller = new AbortController();
    controller.abort();
    const iterator = cancelSseStream(source.iterable, controller.signal)[Symbol.asyncIterator]();
    const first = await iterator.next();
    assert.equal(first.done, false);
    assert.equal(first.value.kind, "cancel");
    assert.equal(first.value.index, 0);
    assert.equal(typeof first.value.at, "number");
    assert.equal(source.returnCalls, 1);
    assert.equal(source.nextCalls, 0);
    const after = await iterator.next();
    assert.equal(after.done, true);
    assert.equal(source.returnCalls, 1);
  });

  it("mid-stream abort yields delivered frames then one cancel frame and stops", async () => {
    const source = spySource<StreamFrame>([
      { index: 0, kind: "delta", at: 10, text: "a" },
      { index: 1, kind: "delta", at: 20, text: "b" },
      { index: 2, kind: "done", at: 30, response },
    ]);
    const controller = new AbortController();
    const iterator = cancelSseStream(source.iterable, controller.signal)[Symbol.asyncIterator]();
    const first = await iterator.next();
    assert.equal(first.value.kind, "delta");
    assert.equal(first.value.index, 0);
    controller.abort();
    const second = await iterator.next();
    assert.equal(second.done, false);
    assert.equal(second.value.kind, "cancel");
    assert.equal(second.value.index, 1);
    assert.ok(second.value.at >= first.value.at, "cancel timestamp never decreases");
    assert.equal(source.returnCalls, 1);
    const third = await iterator.next();
    assert.equal(third.done, true);
    const fourth = await iterator.next();
    assert.equal(fourth.done, true);
    assert.equal(source.returnCalls, 1);
  });

  it("abort while a pull is pending yields a cancel frame promptly", async () => {
    const source = spySource<StreamFrame>([], { blockNext: true });
    const controller = new AbortController();
    const iterator = cancelSseStream(source.iterable, controller.signal)[Symbol.asyncIterator]();
    const pending = iterator.next();
    controller.abort();
    const result = await pending;
    assert.equal(result.done, false);
    assert.equal(result.value.kind, "cancel");
    assert.equal(result.value.index, 0);
    assert.equal(source.returnCalls, 1);
  });

  it("closes the source when aborted before the first pull", async () => {
    const source = spySource<StreamFrame>([
      { index: 0, kind: "delta", at: 1, text: "a" },
      { index: 1, kind: "done", at: 2, response },
    ]);
    const controller = new AbortController();
    const iterable = cancelSseStream(source.iterable, controller.signal);
    controller.abort();
    const frames = await collect(iterable);
    assert.deepEqual(
      frames.map((frame) => frame.kind),
      ["cancel"],
    );
    assert.equal(source.returnCalls, 1);
  });

  it("passes a terminal frame through without appending cancel", async () => {
    const source = spySource<StreamFrame>([
      { index: 0, kind: "delta", at: 1, text: "a" },
      { index: 1, kind: "error", at: 2, error: { message: "boom" } },
      { index: 2, kind: "delta", at: 3, text: "after" },
    ]);
    const controller = new AbortController();
    const frames = await collect(cancelSseStream(source.iterable, controller.signal));
    controller.abort();
    assert.deepEqual(
      frames.map((frame) => frame.kind),
      ["delta", "error"],
    );
    assert.equal(source.returnCalls, 1);
  });

  it("does not cancel a source that ends on its own", async () => {
    const source = spySource<StreamFrame>([
      { index: 0, kind: "delta", at: 1, text: "a" },
      { index: 1, kind: "delta", at: 2, text: "b" },
    ]);
    const controller = new AbortController();
    const frames = await collect(cancelSseStream(source.iterable, controller.signal));
    assert.deepEqual(
      frames.map((frame) => frame.kind),
      ["delta", "delta"],
    );
    assert.equal(source.returnCalls, 0);
  });

  it("validates its inputs synchronously", () => {
    const source = spySource<StreamFrame>([]);
    assert.throws(
      () => cancelSseStream({} as unknown as AsyncIterable<StreamFrame>, new AbortController().signal),
      ValidationError,
    );
    assert.throws(
      () => cancelSseStream(source.iterable, {} as unknown as AbortSignal),
      ValidationError,
    );
  });
});

describe("sse transport: encode -> cancel -> parse pipeline", () => {
  it("round-trips a cancelled stream through the text transport", async () => {
    const frames: StreamFrame[] = [
      { index: 0, kind: "start", at: 1 },
      { index: 1, kind: "delta", at: 2, text: "Hel" },
      { index: 2, kind: "delta", at: 3, text: "lo" },
      { index: 3, kind: "done", at: 4, response },
    ];
    const controller = new AbortController();
    const source = spySource(frames);
    const blocks = await collect(
      encodeSseFrames(cancelSseStream(source.iterable, controller.signal)),
    );
    const parsed = await collect(parseSseFrames(chunkStream(splitIntoChunks(blocks.join(""), 11))));
    assert.deepEqual(
      parsed.map((frame) => frame.kind),
      ["start", "delta", "delta", "done"],
    );
    assert.equal(source.returnCalls, 1);
  });
});

const kindTruth: Record<StreamFrameKind, true> = {
  start: true,
  delta: true,
  "tool-call": true,
  done: true,
  error: true,
  cancel: true,
  heartbeat: true,
};

it("covers every StreamFrameKind in the round-trip fixture", () => {
  assert.deepEqual(
    framesForEveryKind().map((frame) => frame.kind).sort(),
    Object.keys(kindTruth).sort(),
  );
});
