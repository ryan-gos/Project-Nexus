import {
  ValidationError,
  type ProviderErrorCategory,
  type ProviderResponse,
  type ProviderStreamEvent,
  type ToolCall,
} from "@nexus/contracts";

/** Ordered, transport-ready frame kinds (additive, Wave 03). */
export type StreamFrameKind = "start" | "delta" | "tool-call" | "done" | "error" | "cancel" | "heartbeat";

/**
 * One ordered frame emitted by the stream framing layer.
 * `index` starts at 0 and increases strictly by 1 per yielded frame;
 * `at` comes from the injected clock and never decreases.
 */
export interface StreamFrame {
  index: number;
  kind: StreamFrameKind;
  at: number;
  text?: string;
  toolCall?: ToolCall;
  response?: ProviderResponse;
  error?: { message: string; category?: ProviderErrorCategory; retryable?: boolean };
  metadata?: Record<string, unknown>;
}

/** Options for `createFrameStream`, `createFrameBuffer` and `cancelFrames`. */
export interface StreamFramingOptions {
  /** Timestamp source in milliseconds; defaults to `Date.now`. Must not decrease. */
  clock?: () => number;
  /** Idle interval in milliseconds between heartbeats; 0 or undefined disables them. */
  heartbeatMs?: number;
  /** Maximum frames collected by `createFrameBuffer`; positive integer, default 8. */
  highWaterMark?: number;
}

/** Result of `createFrameBuffer`. `terminal` is the terminal frame when one was collected. */
export interface FrameBufferResult {
  frames: StreamFrame[];
  truncated: boolean;
  terminal?: StreamFrame;
}

interface ResolvedStreamFramingOptions {
  clock: () => number;
  heartbeatMs: number;
  highWaterMark: number;
}

const DEFAULT_HIGH_WATER_MARK = 8;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveFramingOptions(options: StreamFramingOptions | undefined): ResolvedStreamFramingOptions {
  if (options !== undefined && !isRecord(options)) {
    throw new ValidationError("stream framing options must be an object");
  }
  const raw: Record<string, unknown> = options === undefined ? {} : (options as unknown as Record<string, unknown>);

  const clockValue = raw.clock ?? Date.now;
  if (typeof clockValue !== "function") {
    throw new ValidationError("stream framing option clock must be a function");
  }

  const heartbeatMs = raw.heartbeatMs ?? 0;
  if (
    typeof heartbeatMs !== "number" ||
    !Number.isFinite(heartbeatMs) ||
    !Number.isInteger(heartbeatMs) ||
    heartbeatMs < 0
  ) {
    throw new ValidationError(
      "stream framing option heartbeatMs must be a non-negative integer (0 disables heartbeats)",
      { details: { heartbeatMs } },
    );
  }

  const highWaterMark = raw.highWaterMark ?? DEFAULT_HIGH_WATER_MARK;
  if (
    typeof highWaterMark !== "number" ||
    !Number.isFinite(highWaterMark) ||
    !Number.isInteger(highWaterMark) ||
    highWaterMark < 1
  ) {
    throw new ValidationError("stream framing option highWaterMark must be a positive integer", {
      details: { highWaterMark },
    });
  }

  return { clock: clockValue as () => number, heartbeatMs, highWaterMark };
}

function assertAsyncIterable(source: unknown): asserts source is AsyncIterable<ProviderStreamEvent> {
  if (
    source === null ||
    typeof source !== "object" ||
    typeof (source as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] !== "function"
  ) {
    throw new ValidationError("stream framing source must be an async iterable");
  }
}

function resolveAbortSignal(controller: AbortController | AbortSignal): AbortSignal {
  if (controller === null || typeof controller !== "object") {
    throw new ValidationError("cancelFrames requires an AbortController or AbortSignal");
  }
  const candidate = controller as unknown as { signal?: unknown; aborted?: unknown; addEventListener?: unknown };
  if (typeof candidate.signal === "object" && candidate.signal !== null) {
    const signal = candidate.signal as AbortSignal;
    if (typeof signal.aborted === "boolean" && typeof signal.addEventListener === "function") return signal;
  }
  if (typeof candidate.aborted === "boolean" && typeof candidate.addEventListener === "function") {
    return controller as AbortSignal;
  }
  throw new ValidationError("cancelFrames requires an AbortController or AbortSignal");
}

type FrameFields = Omit<StreamFrame, "index" | "kind" | "at">;

function mapProviderEvent(event: ProviderStreamEvent): {
  kind: "start" | "delta" | "tool-call" | "done" | "error";
  fields: FrameFields;
} {
  switch (event.type) {
    case "start":
      return {
        kind: "start",
        fields: event.model === undefined ? {} : { metadata: { model: event.model } },
      };
    case "delta":
      return { kind: "delta", fields: { text: event.text } };
    case "tool-call":
      return { kind: "tool-call", fields: { toolCall: event.toolCall } };
    case "done":
      return { kind: "done", fields: { response: event.response } };
    case "error":
      return { kind: "error", fields: { error: { ...event.error } } };
    default: {
      const unknownEvent: unknown = event;
      const type = isRecord(unknownEvent) ? String(unknownEvent.type) : "unknown";
      throw new ValidationError("unsupported provider stream event type: " + type);
    }
  }
}

async function* frameStream(
  source: AsyncIterable<ProviderStreamEvent>,
  options: ResolvedStreamFramingOptions,
): AsyncGenerator<StreamFrame, void, void> {
  let iterator: AsyncIterator<ProviderStreamEvent> | undefined;
  let closed = false;
  let exhausted = false;
  let index = 0;
  let lastAt = Number.NEGATIVE_INFINITY;

  const stamp = (): number => {
    const now = options.clock();
    if (now > lastAt) lastAt = now;
    return lastAt;
  };

  const closeSource = async (): Promise<void> => {
    if (closed || iterator === undefined) return;
    closed = true;
    if (exhausted || typeof iterator.return !== "function") return;
    try {
      await iterator.return();
    } catch {
      // Source cleanup failures after completion or cancellation are ignored.
    }
  };

  try {
    iterator = source[Symbol.asyncIterator]();
    let pending: Promise<IteratorResult<ProviderStreamEvent>> | undefined;
    while (true) {
      if (pending === undefined) pending = Promise.resolve(iterator.next());
      let result: IteratorResult<ProviderStreamEvent>;
      if (options.heartbeatMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<"heartbeat">((resolve) => {
          timer = setTimeout(() => resolve("heartbeat"), options.heartbeatMs);
        });
        let raced:
          | { kind: "result"; result: IteratorResult<ProviderStreamEvent> }
          | { kind: "heartbeat" };
        try {
          raced = await Promise.race([
            pending.then((value) => ({ kind: "result" as const, result: value })),
            timeout.then(() => ({ kind: "heartbeat" as const })),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
        if (raced.kind === "heartbeat") {
          yield { index: index++, kind: "heartbeat", at: stamp() };
          continue;
        }
        result = raced.result;
      } else {
        result = await pending;
      }
      pending = undefined;
      if (result.done === true) {
        exhausted = true;
        closed = true;
        return;
      }
      const mapped = mapProviderEvent(result.value);
      const frame: StreamFrame = {
        index: index++,
        kind: mapped.kind,
        at: stamp(),
        ...mapped.fields,
      };
      if (mapped.kind === "done" || mapped.kind === "error") {
        await closeSource();
        yield frame;
        return;
      }
      yield frame;
    }
  } finally {
    await closeSource();
  }
}

/**
 * Pull-based, lazy frame stream over provider stream events. Source order is preserved
 * and every source event maps 1:1 to one frame. Iteration stops after a terminal
 * `done` or `error` frame (closing the source iterator). When the consumer stops early
 * the source iterator's `return()` is called exactly once.
 *
 * Heartbeats (`heartbeatMs > 0`) are emitted while waiting for the next source event,
 * one per elapsed `heartbeatMs` idle interval. Heartbeats take the next `index` and
 * never reorder or duplicate source frames.
 */
export function createFrameStream(
  source: AsyncIterable<ProviderStreamEvent>,
  options: StreamFramingOptions = {},
): AsyncIterable<StreamFrame> {
  const resolved = resolveFramingOptions(options);
  assertAsyncIterable(source);
  return frameStream(source, resolved);
}

/**
 * Collects up to `highWaterMark` frames from the source. `truncated` is true when at
 * least one more frame remained. The source iterator is always closed (cleanup) unless it
 * ended on its own.
 */
export function createFrameBuffer(
  source: AsyncIterable<ProviderStreamEvent>,
  options: StreamFramingOptions = {},
): Promise<FrameBufferResult> {
  const resolved = resolveFramingOptions(options);
  assertAsyncIterable(source);
  return collectFrames(source, resolved);
}

async function collectFrames(
  source: AsyncIterable<ProviderStreamEvent>,
  options: ResolvedStreamFramingOptions,
): Promise<FrameBufferResult> {
  const iterator = frameStream(source, options)[Symbol.asyncIterator]();
  const frames: StreamFrame[] = [];
  let truncated = false;
  let terminal: StreamFrame | undefined;
  try {
    while (frames.length < options.highWaterMark) {
      const result = await iterator.next();
      if (result.done === true) break;
      const frame = result.value;
      frames.push(frame);
      if (isTerminalFrame(frame)) {
        terminal = frame;
        break;
      }
    }
    if (terminal === undefined && frames.length === options.highWaterMark) {
      const peek = await iterator.next();
      if (peek.done !== true) truncated = true;
    }
  } finally {
    try {
      await iterator.return();
    } catch {
      // Cleanup failures are ignored; the frame stream already closes its source once.
    }
  }
  const buffered: FrameBufferResult = { frames, truncated };
  if (terminal !== undefined) buffered.terminal = terminal;
  return buffered;
}

async function closeIterable(source: AsyncIterable<ProviderStreamEvent>): Promise<void> {
  const iterator = source[Symbol.asyncIterator]();
  if (typeof iterator.return !== "function") return;
  try {
    await iterator.return();
  } catch {
    // Source cleanup failures after cancellation are ignored.
  }
}

async function* cancelFramesStream(
  source: AsyncIterable<ProviderStreamEvent>,
  signal: AbortSignal,
  options: ResolvedStreamFramingOptions,
): AsyncGenerator<StreamFrame, void, void> {
  let lastIndex = -1;
  let lastAt = Number.NEGATIVE_INFINITY;
  const cancelStamp = (): number => {
    const now = options.clock();
    if (now > lastAt) lastAt = now;
    return lastAt;
  };
  const cancelFrame = (): StreamFrame => ({
    index: lastIndex + 1,
    kind: "cancel",
    at: cancelStamp(),
  });

  if (signal.aborted) {
    await closeIterable(source);
    yield cancelFrame();
    return;
  }

  const inner = frameStream(source, options)[Symbol.asyncIterator]();
  let innerClosed = false;
  const closeInner = async (): Promise<void> => {
    if (innerClosed) return;
    innerClosed = true;
    if (typeof inner.return !== "function") return;
    try {
      await inner.return();
    } catch {
      // Source cleanup failures after cancellation are ignored.
    }
  };

  let onAbort: (() => void) | undefined;
  let aborted: Promise<void> | undefined;
  if (typeof signal.addEventListener === "function") {
    aborted = new Promise<void>((resolve) => {
      onAbort = () => resolve();
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  try {
    while (true) {
      if (signal.aborted) {
        await closeInner();
        yield cancelFrame();
        return;
      }
      let result: IteratorResult<StreamFrame>;
      if (aborted !== undefined) {
        const raced = await Promise.race([
          inner.next().then((value) => ({ kind: "frame" as const, result: value })),
          aborted.then(() => ({ kind: "abort" as const })),
        ]);
        if (raced.kind === "abort") {
          // Close without awaiting the pending source pull so cancellation stays prompt.
          innerClosed = true;
          const closing = inner.return?.();
          if (closing !== undefined) void Promise.resolve(closing).catch(() => undefined);
          yield cancelFrame();
          return;
        }
        result = raced.result;
      } else {
        result = await inner.next();
      }
      if (result.done === true) return;
      const frame = result.value;
      lastIndex = frame.index;
      if (frame.at > lastAt) lastAt = frame.at;
      yield frame;
      if (isTerminalFrame(frame)) {
        await closeInner();
        return;
      }
    }
  } finally {
    if (onAbort !== undefined && typeof signal.removeEventListener === "function") {
      signal.removeEventListener("abort", onAbort);
    }
    await closeInner();
  }
}

/**
 * Framing with cancellation. An aborted controller/signal before or during iteration
 * yields one terminal `cancel` frame and closes the source iterator; no further frames
 * are yielded after the first terminal or cancel frame.
 */
export function cancelFrames(
  source: AsyncIterable<ProviderStreamEvent>,
  controller: AbortController | AbortSignal,
  options: StreamFramingOptions = {},
): AsyncIterable<StreamFrame> {
  const resolved = resolveFramingOptions(options);
  assertAsyncIterable(source);
  const signal = resolveAbortSignal(controller);
  return cancelFramesStream(source, signal, resolved);
}

/** True for terminal frame kinds: `done`, `error` and `cancel`. */
export function isTerminalFrame(frame: StreamFrame): boolean {
  return frame.kind === "done" || frame.kind === "error" || frame.kind === "cancel";
}

/**
 * Concatenates `text` from `delta` (and `start`) frames in order. Frames without text
 * or of other kinds (including `heartbeat`, `tool-call`, `done`, `error`, `cancel`)
 * are ignored.
 */
export function frameText(frames: Iterable<StreamFrame>): string {
  let text = "";
  for (const frame of frames) {
    if ((frame.kind === "delta" || frame.kind === "start") && typeof frame.text === "string") {
      text += frame.text;
    }
  }
  return text;
}
