import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ValidationError,
  type ProviderResponse,
  type ProviderStreamEvent,
  type ToolCall,
} from "@nexus/contracts";
import {
  cancelFrames,
  createFrameBuffer,
  createFrameStream,
  frameText,
  isTerminalFrame,
  type StreamFrame,
  type StreamFrameKind,
  type StreamFramingOptions,
} from "@nexus/core";

const model = { providerId: "acme", modelId: "chat-large" };

function startEvent(): ProviderStreamEvent {
  return { type: "start", model };
}

function deltaEvent(text: string): ProviderStreamEvent {
  return { type: "delta", text };
}

function toolCallEvent(toolCall: ToolCall): ProviderStreamEvent {
  return { type: "tool-call", toolCall };
}

function doneEvent(response: ProviderResponse): ProviderStreamEvent {
  return { type: "done", response };
}

function errorEvent(message: string): ProviderStreamEvent {
  return { type: "error", error: { message, category: "rate-limit", retryable: true } };
}

const toolCall: ToolCall = { id: "call-1", name: "read", arguments: { path: "README.md" } };
const response: ProviderResponse = { content: "ab", finishReason: "stop" };

function fakeClock(start = 1000): { clock: () => number; advance: (ms: number) => void } {
  let now = start;
  return {
    clock: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

interface SpySource {
  iterable: AsyncIterable<ProviderStreamEvent>;
  readonly returnCalls: number;
  readonly nextCalls: number;
}

function spySource(
  events: readonly ProviderStreamEvent[],
  options: { delayMs?: number; onNext?: (index: number) => void } = {},
): SpySource {
  let returnCalls = 0;
  let nextCalls = 0;
  const iterable: AsyncIterable<ProviderStreamEvent> = {
    [Symbol.asyncIterator](): AsyncIterator<ProviderStreamEvent> {
      let position = 0;
      return {
        async next(): Promise<IteratorResult<ProviderStreamEvent>> {
          nextCalls += 1;
          if (position >= events.length) return { done: true, value: undefined };
          const value = events[position] as ProviderStreamEvent;
          const current = position;
          position += 1;
          options.onNext?.(current);
          if (options.delayMs !== undefined && options.delayMs > 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, options.delayMs));
          }
          return { done: false, value };
        },
        async return(): Promise<IteratorResult<ProviderStreamEvent>> {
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function collect(iterable: AsyncIterable<StreamFrame>): Promise<StreamFrame[]> {
  const frames: StreamFrame[] = [];
  for await (const frame of iterable) frames.push(frame);
  return frames;
}

describe("stream framing: ordering and mapping", () => {
  it("maps a full sequence 1:1 with increasing indices and non-decreasing timestamps", async () => {
    const clock = fakeClock(100);
    const source = spySource([
      startEvent(),
      deltaEvent("a"),
      deltaEvent("b"),
      toolCallEvent(toolCall),
      doneEvent(response),
    ]);
    const frames = await collect(createFrameStream(source.iterable, { clock: clock.clock }));

    assert.deepEqual(
      frames.map((frame) => frame.kind),
      ["start", "delta", "delta", "tool-call", "done"],
    );
    assert.deepEqual(
      frames.map((frame) => frame.index),
      [0, 1, 2, 3, 4],
    );
    const timestamps = frames.map((frame) => frame.at);
    assert.deepEqual(timestamps, [100, 100, 100, 100, 100]);
    for (let index = 1; index < timestamps.length; index += 1) {
      assert.ok(timestamps[index]! >= timestamps[index - 1]!);
    }
    assert.deepEqual(frames[0]!.metadata, { model });
    assert.equal(frames[1]!.text, "a");
    assert.equal(frames[2]!.text, "b");
    assert.deepEqual(frames[3]!.toolCall, toolCall);
    assert.deepEqual(frames[4]!.response, response);
    assert.equal(source.returnCalls, 1);
  });

  it("never reorders timestamps when the clock moves backwards", async () => {
    const values = [500, 400, 450, 300];
    let index = 0;
    const clock = () => values[index++] ?? 300;
    const source = spySource([deltaEvent("a"), deltaEvent("b"), deltaEvent("c"), doneEvent(response)]);
    const frames = await collect(createFrameStream(source.iterable, { clock }));
    assert.deepEqual(
      frames.map((frame) => frame.at),
      [500, 500, 500, 500],
    );
  });
});

describe("stream framing: terminal stop", () => {
  it("yields nothing after a done frame and closes the source", async () => {
    const source = spySource([
      startEvent(),
      deltaEvent("a"),
      doneEvent(response),
      deltaEvent("after-done"),
      errorEvent("never"),
    ]);
    const frames = await collect(createFrameStream(source.iterable, { clock: fakeClock().clock }));
    assert.deepEqual(
      frames.map((frame) => frame.kind),
      ["start", "delta", "done"],
    );
    assert.equal(source.returnCalls, 1);
    assert.equal(source.nextCalls, 3);
  });

  it("yields nothing after an error frame and closes the source", async () => {
    const source = spySource([
      deltaEvent("a"),
      errorEvent("boom"),
      doneEvent(response),
      deltaEvent("after-error"),
    ]);
    const frames = await collect(createFrameStream(source.iterable, { clock: fakeClock().clock }));
    assert.deepEqual(
      frames.map((frame) => frame.kind),
      ["delta", "error"],
    );
    assert.deepEqual(frames[1]!.error, { message: "boom", category: "rate-limit", retryable: true });
    assert.equal(source.returnCalls, 1);
    assert.equal(source.nextCalls, 2);
  });

  it("handles a source that ends without a terminal event", async () => {
    const source = spySource([deltaEvent("a"), deltaEvent("b")]);
    const frames = await collect(createFrameStream(source.iterable, { clock: fakeClock().clock }));
    assert.deepEqual(
      frames.map((frame) => frame.kind),
      ["delta", "delta"],
    );
    assert.equal(source.returnCalls, 0);
  });
});

describe("stream framing: early break and cleanup", () => {
  it("calls the source return() exactly once when the consumer breaks early", async () => {
    const source = spySource([deltaEvent("a"), deltaEvent("b"), deltaEvent("c"), doneEvent(response)]);
    let seen = 0;
    for await (const frame of createFrameStream(source.iterable, { clock: fakeClock().clock })) {
      seen += 1;
      assert.equal(frame.index, 0);
      break;
    }
    assert.equal(seen, 1);
    assert.equal(source.returnCalls, 1);
  });

  it("does not double-close when iterator.return() is called repeatedly", async () => {
    const source = spySource([deltaEvent("a"), deltaEvent("b"), doneEvent(response)]);
    const iterator = createFrameStream(source.iterable, { clock: fakeClock().clock })[
      Symbol.asyncIterator
    ]();
    const first = await iterator.next();
    assert.equal(first.done, false);
    await iterator.return?.();
    await iterator.return?.();
    assert.equal(source.returnCalls, 1);
  });

  it("closes the source and rethrows when the source next() throws", async () => {
    let returnCalls = 0;
    const failing: AsyncIterable<ProviderStreamEvent> = {
      [Symbol.asyncIterator](): AsyncIterator<ProviderStreamEvent> {
        return {
          next(): Promise<IteratorResult<ProviderStreamEvent>> {
            return Promise.reject(new RangeError("source failed"));
          },
          return(): Promise<IteratorResult<ProviderStreamEvent>> {
            returnCalls += 1;
            return Promise.resolve({ done: true, value: undefined });
          },
        };
      },
    };
    await assert.rejects(
      () => collect(createFrameStream(failing, { clock: fakeClock().clock })),
      /source failed/,
    );
    assert.equal(returnCalls, 1);
  });
});

describe("stream framing: buffer", () => {
  it("truncates at highWaterMark and reports truncation", async () => {
    const source = spySource([
      deltaEvent("a"),
      deltaEvent("b"),
      deltaEvent("c"),
      deltaEvent("d"),
      deltaEvent("e"),
    ]);
    const buffer = await createFrameBuffer(source.iterable, {
      clock: fakeClock().clock,
      highWaterMark: 3,
    });
    assert.equal(buffer.frames.length, 3);
    assert.deepEqual(
      buffer.frames.map((frame) => frame.text),
      ["a", "b", "c"],
    );
    assert.equal(buffer.truncated, true);
    assert.equal(buffer.terminal, undefined);
    assert.equal(source.returnCalls, 1);
  });

  it("collects a full sequence below highWaterMark with its terminal frame", async () => {
    const source = spySource([startEvent(), deltaEvent("a"), deltaEvent("b"), doneEvent(response)]);
    const buffer = await createFrameBuffer(source.iterable, {
      clock: fakeClock().clock,
      highWaterMark: 8,
    });
    assert.equal(buffer.frames.length, 4);
    assert.equal(buffer.truncated, false);
    assert.equal(buffer.terminal?.kind, "done");
    assert.equal(buffer.terminal?.index, 3);
    assert.equal(source.returnCalls, 1);
  });

  it("does not peek past a terminal frame sitting exactly on the high-water boundary", async () => {
    const source = spySource([deltaEvent("a"), doneEvent(response), deltaEvent("after")]);
    const buffer = await createFrameBuffer(source.iterable, {
      clock: fakeClock().clock,
      highWaterMark: 2,
    });
    assert.equal(buffer.frames.length, 2);
    assert.equal(buffer.truncated, false);
    assert.equal(buffer.terminal?.kind, "done");
    assert.equal(source.returnCalls, 1);
    assert.equal(source.nextCalls, 2);
  });

  it("cleans up when the source is shorter than highWaterMark without a terminal frame", async () => {
    const source = spySource([deltaEvent("a")]);
    const buffer = await createFrameBuffer(source.iterable, {
      clock: fakeClock().clock,
      highWaterMark: 8,
    });
    assert.equal(buffer.frames.length, 1);
    assert.equal(buffer.truncated, false);
    assert.equal(buffer.terminal, undefined);
    assert.equal(source.returnCalls, 0);
  });
});

describe("stream framing: heartbeats", () => {
  it("emits no heartbeat frames when heartbeatMs is 0 or omitted", async () => {
    const source = spySource([deltaEvent("a"), doneEvent(response)], { delayMs: 5 });
    const frames = await collect(
      createFrameStream(source.iterable, { clock: fakeClock().clock, heartbeatMs: 0 }),
    );
    assert.deepEqual(
      frames.map((frame) => frame.kind),
      ["delta", "done"],
    );
  });

  it("emits heartbeats while waiting on a slow source without reordering source frames", async () => {
    let tick = 0;
    const clock = () => {
      tick += 2;
      return 1000 + tick;
    };
    const source = spySource([deltaEvent("a"), deltaEvent("b"), doneEvent(response)], {
      delayMs: 30,
    });
    const frames = await collect(createFrameStream(source.iterable, { clock, heartbeatMs: 5 }));

    const kinds = frames.map((frame) => frame.kind);
    assert.ok(kinds.includes("heartbeat"), "expected at least one heartbeat frame");
    assert.deepEqual(
      kinds.filter((kind) => kind !== "heartbeat"),
      ["delta", "delta", "done"],
    );
    assert.deepEqual(
      frames.filter((frame) => frame.kind === "delta").map((frame) => frame.text),
      ["a", "b"],
    );
    assert.deepEqual(
      frames.map((frame) => frame.index),
      frames.map((_frame, index) => index),
    );
    const timestamps = frames.map((frame) => frame.at);
    for (let index = 1; index < timestamps.length; index += 1) {
      assert.ok(timestamps[index]! >= timestamps[index - 1]!);
    }
    assert.ok(timestamps[0]! >= 1000, "timestamps come from the injected clock");
    // Completing the iteration releases the heartbeat timer; a lingering timer would
    // keep the test process alive after the suite finishes.
    await sleep(10);
  });
});

describe("stream framing: cancellation", () => {
  it("abort before start yields a terminal cancel frame and closes the source", async () => {
    const source = spySource([startEvent(), doneEvent(response)]);
    const controller = new AbortController();
    controller.abort();
    const iterator = cancelFrames(source.iterable, controller, {
      clock: fakeClock(50).clock,
    })[Symbol.asyncIterator]();

    const first = await iterator.next();
    assert.equal(first.done, false);
    assert.equal(first.value.kind, "cancel");
    assert.equal(first.value.index, 0);
    assert.equal(first.value.at, 50);
    assert.equal(isTerminalFrame(first.value), true);
    assert.equal(source.returnCalls, 1);
    assert.equal(source.nextCalls, 0);

    const after = await iterator.next();
    assert.equal(after.done, true);
    assert.equal(source.returnCalls, 1);
  });

  it("abort mid-stream yields a cancel frame after delivered frames and then stops", async () => {
    const source = spySource([deltaEvent("a"), deltaEvent("b"), doneEvent(response)]);
    const controller = new AbortController();
    const clock = fakeClock(10);
    const iterator = cancelFrames(source.iterable, controller, { clock: clock.clock })[
      Symbol.asyncIterator
    ]();

    const first = await iterator.next();
    assert.equal(first.value.kind, "delta");
    assert.equal(first.value.index, 0);
    clock.advance(5);
    controller.abort();
    const second = await iterator.next();
    assert.equal(second.done, false);
    assert.equal(second.value.kind, "cancel");
    assert.equal(second.value.index, 1);
    assert.equal(second.value.at, 15);
    assert.equal(source.returnCalls, 1);

    const third = await iterator.next();
    assert.equal(third.done, true);
    const fourth = await iterator.next();
    assert.equal(fourth.done, true);
    assert.equal(source.returnCalls, 1);
  });

  it("accepts a bare AbortSignal and stops after a source terminal frame without cancelling", async () => {
    const source = spySource([deltaEvent("a"), errorEvent("boom"), deltaEvent("after")]);
    const controller = new AbortController();
    const frames: StreamFrame[] = [];
    for await (const frame of cancelFrames(source.iterable, controller.signal, {
      clock: fakeClock().clock,
    })) {
      frames.push(frame);
    }
    controller.abort();
    assert.deepEqual(
      frames.map((frame) => frame.kind),
      ["delta", "error"],
    );
    assert.equal(source.returnCalls, 1);
  });

  it("closes the source when aborted before the first pull is consumed", async () => {
    const source = spySource([deltaEvent("a"), doneEvent(response)]);
    const controller = new AbortController();
    const iterable = cancelFrames(source.iterable, controller, { clock: fakeClock().clock });
    controller.abort();
    const frames = await collect(iterable);
    assert.deepEqual(
      frames.map((frame) => frame.kind),
      ["cancel"],
    );
    assert.equal(source.returnCalls, 1);
  });
});

describe("stream framing: helpers", () => {
  it("reconstructs text from delta frames in order", async () => {
    const source = spySource([
      startEvent(),
      deltaEvent("Hel"),
      deltaEvent("lo"),
      toolCallEvent(toolCall),
      deltaEvent("!"),
      doneEvent(response),
    ]);
    const frames = await collect(createFrameStream(source.iterable, { clock: fakeClock().clock }));
    assert.equal(frameText(frames), "Hello!");
  });

  it("concatenates start/delta text and ignores non-text frames", () => {
    const frames: StreamFrame[] = [
      { index: 0, kind: "start", at: 1, text: "He" },
      { index: 1, kind: "delta", at: 2, text: "llo" },
      { index: 2, kind: "tool-call", at: 3, toolCall },
      { index: 3, kind: "heartbeat", at: 4 },
      { index: 4, kind: "error", at: 5, error: { message: "ignored" } },
      { index: 5, kind: "delta", at: 6, text: "!" },
      { index: 6, kind: "done", at: 7, response },
    ];
    assert.equal(frameText(frames), "Hello!");
  });

  it("reports the terminal frame truth table", () => {
    const expected: Record<StreamFrameKind, boolean> = {
      start: false,
      delta: false,
      "tool-call": false,
      done: true,
      error: true,
      cancel: true,
      heartbeat: false,
    };
    for (const kind of Object.keys(expected) as StreamFrameKind[]) {
      assert.equal(isTerminalFrame({ index: 0, kind, at: 0 }), expected[kind], kind);
    }
  });
});

describe("stream framing: option validation", () => {
  const source = spySource([deltaEvent("a")]);

  it("rejects invalid heartbeatMs", () => {
    for (const heartbeatMs of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () => createFrameStream(source.iterable, { heartbeatMs }),
        ValidationError,
        "heartbeatMs=" + String(heartbeatMs),
      );
    }
    assert.throws(
      () => createFrameStream(source.iterable, { heartbeatMs: "5" } as unknown as StreamFramingOptions),
      ValidationError,
    );
  });

  it("rejects invalid highWaterMark", () => {
    for (const highWaterMark of [0, -3, 1.5, Number.NaN]) {
      assert.throws(
        () => createFrameStream(source.iterable, { highWaterMark }),
        ValidationError,
        "highWaterMark=" + String(highWaterMark),
      );
      assert.throws(
        () => createFrameBuffer(source.iterable, { highWaterMark }),
        ValidationError,
        "buffer highWaterMark=" + String(highWaterMark),
      );
    }
  });

  it("rejects invalid clock and non-iterable sources", () => {
    assert.throws(
      () =>
        createFrameStream(source.iterable, {
          clock: "now" as unknown as () => number,
        }),
      ValidationError,
    );
    assert.throws(
      () =>
        cancelFrames(
          source.iterable,
          new AbortController(),
          { clock: 42 as unknown as () => number },
        ),
      ValidationError,
    );
    assert.throws(
      () => createFrameStream({} as unknown as AsyncIterable<ProviderStreamEvent>),
      ValidationError,
    );
  });

  it("rejects invalid abort controllers", () => {
    assert.throws(
      () => cancelFrames(source.iterable, {} as unknown as AbortController),
      ValidationError,
    );
  });
});
