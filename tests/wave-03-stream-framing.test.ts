import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ValidationError,
  type ModelRef,
  type ProviderRequest,
  type ProviderResponse,
  type ProviderStreamEvent,
  type ToolCall,
} from "@nexus/contracts";
import {
  ConfigService,
  EventBus,
  ProviderRegistry,
  ProviderRuntime,
  cancelFrames,
  createFrameBuffer,
  createFrameStream,
  frameText,
  isTerminalFrame,
  type StreamFrame,
} from "@nexus/core";
import { createLogger } from "@nexus/infrastructure";
import { createEchoProviderFactory } from "../packages/cli/dist/providers/echo-provider.js";

const ECHO_ID = "echo.echo-provider";
const ECHO_MODEL: ModelRef = { providerId: ECHO_ID, modelId: "echo-small" };
const RESPONSE: ProviderResponse = { content: "ab", finishReason: "stop" };
const TOOL_CALL: ToolCall = { id: "call-1", name: "read", arguments: { path: "README.md" } };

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

function startEvent(): ProviderStreamEvent {
  return { type: "start", model: ECHO_MODEL };
}

function deltaEvent(text: string): ProviderStreamEvent {
  return { type: "delta", text };
}

function doneEvent(response: ProviderResponse = RESPONSE): ProviderStreamEvent {
  return { type: "done", response };
}

function steppingClock(start = 1000, step = 5): { clock: () => number } {
  let now = start;
  return {
    clock: () => {
      const value = now;
      now += step;
      return value;
    },
  };
}

interface SpySource {
  iterable: AsyncIterable<ProviderStreamEvent>;
  readonly returnCalls: number;
  readonly nextCalls: number;
}

function spySource(events: readonly ProviderStreamEvent[]): SpySource {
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
          position += 1;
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

async function collect(iterable: AsyncIterable<StreamFrame>): Promise<StreamFrame[]> {
  const frames: StreamFrame[] = [];
  for await (const frame of iterable) frames.push(frame);
  return frames;
}

describe("Wave 03 stream framing: real echo provider through ProviderRuntime", () => {
  it("frames an ordered stream with strictly increasing index and non-decreasing at", async () => {
    const runtime = await echoRuntime();
    const content = "  padded  task\nwith   spaces  ";
    const request: ProviderRequest = {
      model: ECHO_MODEL,
      messages: [{ role: "user", content }],
    };
    const invoked = await runtime.invoke(request);
    assert.equal(invoked.content, content, "echo invoke returns the raw task text");

    const clock = steppingClock(1000, 3);
    const frames = await collect(createFrameStream(runtime.stream(request), { clock: clock.clock }));

    assert.equal(frames.length >= 3, true, "start + at least one delta + done");
    const first = frames[0];
    const last = frames[frames.length - 1];
    assert.ok(first !== undefined && last !== undefined);
    assert.equal(first.kind, "start");
    assert.equal(last.kind, "done");

    for (let index = 0; index < frames.length; index += 1) {
      const frame = frames[index] as StreamFrame;
      assert.equal(frame.index, index, "frame index is contiguous from 0");
      if (index > 0) {
        const previous = frames[index - 1] as StreamFrame;
        assert.ok(frame.index > previous.index, "index strictly increases");
        assert.ok(frame.at >= previous.at, "at is non-decreasing");
      }
      if (frame.kind === "heartbeat" || frame.kind === "cancel") {
        assert.fail("unexpected " + frame.kind + " frame in an unbounded healthy stream");
      }
    }

    assert.deepEqual(first.metadata, { model: ECHO_MODEL });
    assert.equal(isTerminalFrame(last), true);
    assert.equal(frames.filter((frame) => isTerminalFrame(frame)).length, 1, "one terminal frame");
    assert.equal(last.response?.content, content);
    assert.equal(frameText(frames), content, "frameText reconstructs the exact content");
    assert.equal(frameText(frames), invoked.content, "frameText equals invoke content");
    assert.ok(content.startsWith("  ") && content.endsWith("  "), "whitespace edge case is present");
    await runtime.disposeAll();
  });

  it("clamps timestamps when the injected clock moves backwards", async () => {
    const runtime = await echoRuntime();
    const values = [500, 400, 450, 300, 600];
    let cursor = 0;
    const clock = (): number => values[Math.min(cursor++, values.length - 1)] as number;
    const request: ProviderRequest = {
      model: ECHO_MODEL,
      messages: [{ role: "user", content: "alpha beta gamma" }],
    };
    const frames = await collect(createFrameStream(runtime.stream(request), { clock }));
    assert.ok(frames.length >= 2);
    for (let index = 1; index < frames.length; index += 1) {
      const frame = frames[index] as StreamFrame;
      const previous = frames[index - 1] as StreamFrame;
      assert.ok(frame.at >= previous.at, "backwards clock must be clamped to non-decreasing at");
    }
    assert.equal(frames[0]?.at, 500);
    assert.equal(frames.at(-1)?.at, 600);
    await runtime.disposeAll();
  });

  it("stops after done and ignores trailing source events while closing the source once", async () => {
    const spy = spySource([
      startEvent(),
      deltaEvent("a"),
      doneEvent(),
      deltaEvent("after-terminal"),
      doneEvent(),
    ]);
    const frames = await collect(createFrameStream(spy.iterable, { clock: () => 10 }));
    assert.deepEqual(
      frames.map((frame) => frame.kind),
      ["start", "delta", "done"],
    );
    assert.equal(frameText(frames), "a", "no text is emitted after the terminal frame");
    assert.equal(spy.returnCalls, 1, "source iterator closed exactly once after done");
  });

  it("stops after error and closes the source", async () => {
    const spy = spySource([
      startEvent(),
      deltaEvent("partial"),
      { type: "error", error: { message: "boom", category: "rate-limit", retryable: true } },
      deltaEvent("after-error"),
    ]);
    const frames = await collect(createFrameStream(spy.iterable, { clock: () => 10 }));
    assert.deepEqual(
      frames.map((frame) => frame.kind),
      ["start", "delta", "error"],
    );
    const errorFrame = frames[2];
    assert.equal(errorFrame?.error?.message, "boom");
    assert.equal(errorFrame?.error?.category, "rate-limit");
    assert.equal(errorFrame?.error?.retryable, true);
    assert.equal(spy.returnCalls, 1);
  });

  it("maps tool-call frames and keeps isTerminalFrame truthful", async () => {
    const spy = spySource([
      startEvent(),
      { type: "tool-call", toolCall: TOOL_CALL },
      doneEvent(),
    ]);
    const frames = await collect(createFrameStream(spy.iterable, { clock: () => 1 }));
    assert.deepEqual(
      frames.map((frame) => frame.kind),
      ["start", "tool-call", "done"],
    );
    assert.deepEqual(frames[1]?.toolCall, TOOL_CALL);
    assert.equal(isTerminalFrame(frames[0] as StreamFrame), false);
    assert.equal(isTerminalFrame(frames[1] as StreamFrame), false);
    assert.equal(isTerminalFrame(frames[2] as StreamFrame), true);
    for (const kind of ["start", "delta", "tool-call", "heartbeat"] as const) {
      assert.equal(isTerminalFrame({ index: 0, kind, at: 0 }), false, kind);
    }
    for (const kind of ["done", "error", "cancel"] as const) {
      assert.equal(isTerminalFrame({ index: 0, kind, at: 0 }), true, kind);
    }
  });
});

describe("Wave 03 stream framing: early break, buffer and cancellation", () => {
  it("closes the source exactly once on early consumer break", async () => {
    const spy = spySource([startEvent(), deltaEvent("a"), deltaEvent("b"), doneEvent()]);
    const stream = createFrameStream(spy.iterable, { clock: () => 10 });
    const seen: string[] = [];
    for await (const frame of stream) {
      seen.push(frame.kind);
      if (frame.kind === "delta") break;
    }
    assert.deepEqual(seen, ["start", "delta"]);
    assert.equal(spy.returnCalls, 1, "early break closes the source once");
  });

  it("does not double-close when the consumer iterator return is called repeatedly", async () => {
    const spy = spySource([startEvent(), deltaEvent("a"), doneEvent()]);
    const iterator = createFrameStream(spy.iterable, { clock: () => 10 })[Symbol.asyncIterator]();
    const first = await iterator.next();
    assert.equal(first.done, false);
    assert.equal(first.value?.kind, "start");
    await iterator.return?.();
    await iterator.return?.();
    assert.equal(spy.returnCalls, 1);
    const after = await iterator.next();
    assert.equal(after.done, true);
  });

  it("createFrameBuffer truncates at highWaterMark and closes the source once", async () => {
    const events: ProviderStreamEvent[] = [startEvent()];
    for (const word of ["a", "b", "c", "d", "e", "f"]) events.push(deltaEvent(word));
    events.push(doneEvent());
    const spy = spySource(events);
    const buffered = await createFrameBuffer(spy.iterable, { highWaterMark: 4, clock: () => 50 });
    assert.equal(buffered.frames.length, 4);
    assert.equal(buffered.truncated, true);
    assert.equal(buffered.terminal, undefined);
    assert.deepEqual(
      buffered.frames.map((frame) => frame.index),
      [0, 1, 2, 3],
    );
    assert.equal(buffered.frames[0]?.kind, "start");
    assert.equal(spy.returnCalls, 1, "truncated buffer closes the frame stream (and source) once");
  });

  it("createFrameBuffer collects a full terminal stream without truncation", async () => {
    const events: ProviderStreamEvent[] = [startEvent(), deltaEvent("a"), deltaEvent("b"), doneEvent()];
    const spy = spySource(events);
    const buffered = await createFrameBuffer(spy.iterable, { highWaterMark: 100, clock: () => 50 });
    assert.equal(buffered.frames.length, 4);
    assert.equal(buffered.truncated, false);
    assert.equal(buffered.terminal?.kind, "done");
    assert.equal(frameText(buffered.frames), "ab");
  });

  it("createFrameBuffer stops on a terminal frame at the boundary without peeking", async () => {
    const events: ProviderStreamEvent[] = [startEvent(), deltaEvent("a"), doneEvent()];
    const spy = spySource(events);
    const buffered = await createFrameBuffer(spy.iterable, { highWaterMark: 3, clock: () => 50 });
    assert.equal(buffered.frames.length, 3);
    assert.equal(buffered.truncated, false);
    assert.equal(buffered.terminal?.kind, "done");
    assert.equal(spy.nextCalls, 3, "no extra peek after a terminal frame fills the buffer");
  });

  it("createFrameBuffer works against the real echo provider stream", async () => {
    const runtime = await echoRuntime();
    const content = "one two three four five six seven eight";
    const request: ProviderRequest = {
      model: ECHO_MODEL,
      messages: [{ role: "user", content }],
    };
    const truncated = await createFrameBuffer(runtime.stream(request), {
      highWaterMark: 3,
      clock: steppingClock().clock,
    });
    assert.equal(truncated.frames.length, 3);
    assert.equal(truncated.truncated, true);

    const full = await createFrameBuffer(runtime.stream(request), {
      highWaterMark: 100,
      clock: steppingClock().clock,
    });
    assert.equal(full.truncated, false);
    assert.equal(full.terminal?.kind, "done");
    assert.equal(frameText(full.frames), content);
    assert.equal(full.terminal?.response?.content, content);
    await runtime.disposeAll();
  });

  it("cancelFrames aborts mid-stream: yields one cancel frame then ends", async () => {
    const spy = spySource([startEvent(), deltaEvent("a"), deltaEvent("b"), doneEvent()]);
    const controller = new AbortController();
    const frames: StreamFrame[] = [];
    for await (const frame of cancelFrames(spy.iterable, controller, { clock: () => 250 })) {
      frames.push(frame);
      if (frame.kind === "start") controller.abort();
    }
    assert.deepEqual(
      frames.map((frame) => frame.kind),
      ["start", "cancel"],
    );
    assert.equal(frames[1]?.index, 1);
    assert.equal(frames[1]?.at, 250);
    assert.equal(frames.filter((frame) => frame.kind === "cancel").length, 1);
    assert.equal(isTerminalFrame(frames[1] as StreamFrame), true);
    assert.equal(spy.returnCalls, 1, "cancellation closes the source once");
  });

  it("cancelFrames races a pending pull on abort and emits exactly one cancel", async () => {
    const events: ProviderStreamEvent[] = [startEvent(), deltaEvent("slow"), doneEvent()];
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let returnCalls = 0;
    const source: AsyncIterable<ProviderStreamEvent> = {
      [Symbol.asyncIterator](): AsyncIterator<ProviderStreamEvent> {
        let position = 0;
        return {
          async next(): Promise<IteratorResult<ProviderStreamEvent>> {
            if (position === 1) await gate;
            if (position >= events.length) return { done: true, value: undefined };
            const value = events[position] as ProviderStreamEvent;
            position += 1;
            return { done: false, value };
          },
          async return(): Promise<IteratorResult<ProviderStreamEvent>> {
            returnCalls += 1;
            return { done: true, value: undefined };
          },
        };
      },
    };
    try {
      const controller = new AbortController();
      const iterator = cancelFrames(source, controller, { clock: () => 300 })[Symbol.asyncIterator]();
      const first = await iterator.next();
      assert.equal(first.done, false);
      assert.equal(first.value.kind, "start");
      const pendingPull = iterator.next();
      controller.abort();
      const cancelled = await pendingPull;
      assert.equal(cancelled.done, false);
      assert.equal(cancelled.value.kind, "cancel");
      assert.equal(cancelled.value.index, 1);
      assert.equal(cancelled.value.at, 300);
      const after = await iterator.next();
      assert.equal(after.done, true, "no frames are yielded after the cancel frame");
      // Cancellation closes the inner frame stream without awaiting the abandoned pull; the
      // source return() runs once the abandoned pull settles.
      release?.();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(returnCalls, 1);
      const again = await iterator.next();
      assert.equal(again.done, true);
    } finally {
      release?.();
    }
  });

  it("cancelFrames with a pre-aborted signal yields one cancel frame at index 0", async () => {
    const spy = spySource([startEvent(), deltaEvent("never"), doneEvent()]);
    const controller = new AbortController();
    controller.abort();
    const frames = await collect(cancelFrames(spy.iterable, controller, { clock: () => 5 }));
    assert.equal(frames.length, 1);
    assert.equal(frames[0]?.kind, "cancel");
    assert.equal(frames[0]?.index, 0);
    assert.equal(frames[0]?.at, 5);
    assert.equal(isTerminalFrame(frames[0] as StreamFrame), true);
    assert.equal(spy.returnCalls, 1);
  });

  it("cancelFrames accepts a bare AbortSignal", async () => {
    const spy = spySource([startEvent(), doneEvent()]);
    const controller = new AbortController();
    controller.abort();
    const frames = await collect(cancelFrames(spy.iterable, controller.signal, { clock: () => 7 }));
    assert.deepEqual(
      frames.map((frame) => frame.kind),
      ["cancel"],
    );
  });
});

describe("Wave 03 stream framing: heartbeats and cleanup", () => {
  it("emits heartbeats while the source is idle and clears every timer", async () => {
    const events: ProviderStreamEvent[] = [startEvent(), deltaEvent("hi"), doneEvent()];
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const source: AsyncIterable<ProviderStreamEvent> = {
      [Symbol.asyncIterator](): AsyncIterator<ProviderStreamEvent> {
        let position = 0;
        return {
          async next(): Promise<IteratorResult<ProviderStreamEvent>> {
            if (position === 1) await gate;
            if (position >= events.length) return { done: true, value: undefined };
            const value = events[position] as ProviderStreamEvent;
            position += 1;
            return { done: false, value };
          },
          async return(): Promise<IteratorResult<ProviderStreamEvent>> {
            return { done: true, value: undefined };
          },
        };
      },
    };

    const tracked = new Set<unknown>();
    const g = globalThis as unknown as {
      setTimeout: typeof setTimeout;
      clearTimeout: typeof clearTimeout;
    };
    const realSetTimeout = g.setTimeout;
    const realClearTimeout = g.clearTimeout;
    g.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const handle = realSetTimeout(...args);
      tracked.add(handle);
      return handle;
    }) as typeof setTimeout;
    g.clearTimeout = ((handle?: Parameters<typeof clearTimeout>[0]) => {
      tracked.delete(handle);
      realClearTimeout(handle);
    }) as typeof clearTimeout;

    try {
      const clock = steppingClock(100, 5);
      const iterator = createFrameStream(source, { heartbeatMs: 1, clock: clock.clock })[
        Symbol.asyncIterator
      ]();

      const start = await iterator.next();
      assert.equal(start.done, false);
      assert.equal(start.value?.kind, "start");
      assert.equal(start.value?.index, 0);
      assert.equal(start.value?.at, 100);

      // The source's second pull is blocked on the gate, so the 1ms heartbeat timer must win.
      const heartbeat = await iterator.next();
      assert.equal(heartbeat.done, false);
      assert.equal(heartbeat.value?.kind, "heartbeat");
      assert.equal(heartbeat.value?.index, 1);
      assert.equal(heartbeat.value?.at, 105);

      release?.();
      const delta = await iterator.next();
      assert.equal(delta.done, false);
      assert.equal(delta.value?.kind, "delta");
      assert.equal(delta.value?.index, 2);
      assert.equal(delta.value?.at, 110);
      assert.equal(delta.value?.text, "hi");

      const done = await iterator.next();
      assert.equal(done.done, false);
      assert.equal(done.value?.kind, "done");
      assert.equal(done.value?.index, 3);
      assert.equal(done.value?.at, 115);

      const end = await iterator.next();
      assert.equal(end.done, true);
      assert.equal(tracked.size, 0, "heartbeat timers must not linger after completion");
    } finally {
      g.setTimeout = realSetTimeout;
      g.clearTimeout = realClearTimeout;
      release?.();
    }
  });

  it("emits no heartbeat frames and creates no timers when heartbeatMs is 0 or omitted", async () => {
    const runtime = await echoRuntime();
    const request: ProviderRequest = {
      model: ECHO_MODEL,
      messages: [{ role: "user", content: "no heartbeats" }],
    };
    for (const options of [{}, { heartbeatMs: 0 }]) {
      const frames = await collect(createFrameStream(runtime.stream(request), options));
      assert.equal(
        frames.some((frame) => frame.kind === "heartbeat"),
        false,
      );
      assert.equal(frames.at(-1)?.kind, "done");
    }
    await runtime.disposeAll();
  });
});

describe("Wave 03 stream framing: option validation", () => {
  function assertValidation(action: () => unknown, label: string): void {
    assert.throws(action, (error: unknown) => {
      assert.ok(error instanceof ValidationError, label + " must throw ValidationError");
      assert.equal((error as ValidationError).code, "NEXUS_VALIDATION");
      return true;
    }, label);
  }

  it("rejects invalid options and sources synchronously from all entry points", () => {
    const source = spySource([startEvent()]).iterable;
    assertValidation(() => createFrameStream(source, { heartbeatMs: -1 }), "negative heartbeatMs");
    assertValidation(() => createFrameStream(source, { heartbeatMs: 1.5 }), "fractional heartbeatMs");
    assertValidation(() => createFrameStream(source, { heartbeatMs: Number.NaN }), "NaN heartbeatMs");
    assertValidation(
      () => createFrameStream(source, { highWaterMark: 0 }),
      "zero highWaterMark",
    );
    assertValidation(
      () => createFrameStream(source, { highWaterMark: -3 }),
      "negative highWaterMark",
    );
    assertValidation(
      () => createFrameStream(source, { highWaterMark: 2.5 }),
      "fractional highWaterMark",
    );
    assertValidation(
      () => createFrameStream(source, { clock: 42 as unknown as () => number }),
      "non-function clock",
    );
    assertValidation(
      () => createFrameStream(null as unknown as AsyncIterable<ProviderStreamEvent>),
      "null source",
    );
    assertValidation(
      () => createFrameStream({} as unknown as AsyncIterable<ProviderStreamEvent>),
      "non-iterable source",
    );
    assertValidation(
      () => createFrameBuffer(source, { highWaterMark: 0 }),
      "createFrameBuffer invalid highWaterMark",
    );
    assertValidation(
      () => createFrameBuffer(source, { heartbeatMs: -2 }),
      "createFrameBuffer invalid heartbeatMs",
    );
    assertValidation(
      () => cancelFrames(source, {} as unknown as AbortController),
      "invalid controller",
    );
    assertValidation(
      () => cancelFrames(source, 123 as unknown as AbortController),
      "numeric controller",
    );
    assertValidation(
      () => cancelFrames(null as unknown as AsyncIterable<ProviderStreamEvent>, new AbortController()),
      "cancelFrames null source",
    );
  });
});
