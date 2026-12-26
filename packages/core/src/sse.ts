import {
  ValidationError,
  type ProviderResponse,
  type ToolCall,
} from "@nexus/contracts";
import { isTerminalFrame, type StreamFrame, type StreamFrameKind } from "./stream-framing.js";

/** SSE `event:` names emitted for each frame kind (Wave 04, additive). */
const SSE_FRAME_KINDS: readonly StreamFrameKind[] = [
  "start",
  "delta",
  "tool-call",
  "done",
  "error",
  "cancel",
  "heartbeat",
];

/**
 * Every encoded event block is terminated by a blank line. This transport always emits
 * LF (`\n\n`) and accepts CRLF, LF and CR line endings when parsing.
 */
const SSE_BLOCK_TERMINATOR = "\n\n";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFrameKind(value: unknown): value is StreamFrameKind {
  return typeof value === "string" && (SSE_FRAME_KINDS as readonly string[]).includes(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function assertStreamFrame(frame: unknown): asserts frame is StreamFrame {
  if (!isRecord(frame)) {
    throw new ValidationError("SSE frame must be an object", { details: { reason: "invalid-frame" } });
  }
  if (typeof frame.index !== "number" || !Number.isSafeInteger(frame.index) || frame.index < 0) {
    throw new ValidationError("SSE frame index must be a non-negative integer", {
      details: { field: "index", index: frame.index },
    });
  }
  if (!isFrameKind(frame.kind)) {
    throw new ValidationError("SSE frame kind is not supported", {
      details: { field: "kind", kind: frame.kind },
    });
  }
  if (!isFiniteNumber(frame.at)) {
    throw new ValidationError("SSE frame timestamp must be a finite number", {
      details: { field: "at", at: frame.at },
    });
  }
}

function assertAsyncIterable<T>(source: unknown, label: string): asserts source is AsyncIterable<T> {
  if (
    source === null ||
    typeof source !== "object" ||
    typeof (source as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] !== "function"
  ) {
    throw new ValidationError(label + " must be an async iterable", {
      details: { source: label },
    });
  }
}

/**
 * Encodes one `StreamFrame` as a Server-Sent-Events event block:
 *
 * ```
 * id: <frame.index>
 * event: <frame.kind>
 * data: <single-line JSON payload>
 * <blank line>
 * ```
 *
 * The payload is `{ at, ...optional frame fields }` (never `index` or `kind`, which are
 * carried by the `id` and `event` lines). It is emitted as single-line JSON, so data
 * never contains raw newlines. Blocks end with `\n\n`. Throws `ValidationError` for a
 * malformed or non-JSON-serializable frame.
 */
export function encodeSseFrame(frame: StreamFrame): string {
  assertStreamFrame(frame);
  const payload: Record<string, unknown> = { at: frame.at };
  if (frame.text !== undefined) payload.text = frame.text;
  if (frame.toolCall !== undefined) payload.toolCall = frame.toolCall;
  if (frame.response !== undefined) payload.response = frame.response;
  if (frame.error !== undefined) payload.error = frame.error;
  if (frame.metadata !== undefined) payload.metadata = frame.metadata;
  let data: string;
  try {
    data = JSON.stringify(payload);
  } catch (cause) {
    throw new ValidationError("SSE frame payload is not JSON-serializable", {
      details: { field: "data", index: frame.index },
      cause,
    });
  }
  return (
    "id: " + String(frame.index) +
    "\nevent: " + frame.kind +
    "\ndata: " + data +
    SSE_BLOCK_TERMINATOR
  );
}

function assertToolCall(value: unknown): asserts value is ToolCall {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.name !== "string" ||
    !isRecord(value.arguments)
  ) {
    throw new ValidationError("SSE data.toolCall must be a ToolCall object", {
      details: { field: "data.toolCall", reason: "invalid" },
    });
  }
}

function assertProviderResponse(value: unknown): asserts value is ProviderResponse {
  if (!isRecord(value) || typeof value.content !== "string" || typeof value.finishReason !== "string") {
    throw new ValidationError("SSE data.response must be a ProviderResponse object", {
      details: { field: "data.response", reason: "invalid" },
    });
  }
}

interface ParsedSseFields {
  id?: string;
  event?: string;
  dataLines: string[];
}

function parseSseLines(block: string): ParsedSseFields {
  const fields: ParsedSseFields = { dataLines: [] };
  const lines = block.split(/\r\n|\n|\r/);
  let seenContent = false;
  let seenBlank = false;
  for (const line of lines) {
    if (line === "") {
      if (seenContent) seenBlank = true;
      continue;
    }
    if (line.startsWith(":")) continue;
    if (seenBlank) {
      throw new ValidationError("SSE block contains more than one event", {
        details: { reason: "multiple-blocks" },
      });
    }
    seenContent = true;
    const colon = line.indexOf(":");
    const name = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (name === "id") fields.id = value;
    else if (name === "event") fields.event = value;
    else if (name === "data") fields.dataLines.push(value);
    // Other SSE field names (e.g. `retry`) are ignored per the SSE specification.
  }
  return fields;
}

/**
 * Decodes one SSE event block produced by `encodeSseFrame` back into a `StreamFrame`.
 * Accepts CRLF, LF and CR line endings, ignores comment lines (`:`) and unknown field
 * names, joins multiple `data:` lines with LF per the SSE specification, and flushes no
 * state (one block in, one frame out). Throws `ValidationError` with structured
 * `details` for a missing/non-numeric `id`, a missing/unknown `event`, missing/invalid
 * JSON `data`, a payload that is not an object with a numeric `at`, or a block that
 * contains more than one event.
 */
export function decodeSseFrame(block: string): StreamFrame {
  if (typeof block !== "string") {
    throw new ValidationError("SSE block must be a string", { details: { reason: "invalid-block" } });
  }
  const fields = parseSseLines(block);

  if (fields.id === undefined || fields.id === "") {
    throw new ValidationError("SSE block is missing an id field", {
      details: { field: "id", reason: "missing" },
    });
  }
  if (!/^\d+$/.test(fields.id)) {
    throw new ValidationError("SSE id must be a non-negative integer", {
      details: { field: "id", reason: "invalid", value: fields.id },
    });
  }
  const index = Number(fields.id);
  if (!Number.isSafeInteger(index)) {
    throw new ValidationError("SSE id is out of range", {
      details: { field: "id", reason: "invalid", value: fields.id },
    });
  }

  if (fields.event === undefined || fields.event === "") {
    throw new ValidationError("SSE block is missing an event field", {
      details: { field: "event", reason: "missing" },
    });
  }
  if (!isFrameKind(fields.event)) {
    throw new ValidationError("SSE block has an unknown event kind", {
      details: { field: "event", reason: "unknown", event: fields.event },
    });
  }
  const kind: StreamFrameKind = fields.event;

  if (fields.dataLines.length === 0) {
    throw new ValidationError("SSE block is missing a data field", {
      details: { field: "data", reason: "missing" },
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fields.dataLines.join("\n"));
  } catch (cause) {
    throw new ValidationError("SSE data field is not valid JSON", {
      details: { field: "data", reason: "invalid-json" },
      cause,
    });
  }
  if (!isRecord(parsed)) {
    throw new ValidationError("SSE data payload must be a JSON object", {
      details: { field: "data", reason: "invalid-payload" },
    });
  }
  if (!isFiniteNumber(parsed.at)) {
    throw new ValidationError("SSE data payload must include a finite numeric at timestamp", {
      details: { field: "data.at", reason: parsed.at === undefined ? "missing" : "invalid" },
    });
  }

  const frame: StreamFrame = { index, kind, at: parsed.at };
  if (parsed.text !== undefined) {
    if (typeof parsed.text !== "string") {
      throw new ValidationError("SSE data.text must be a string", {
        details: { field: "data.text", reason: "invalid" },
      });
    }
    frame.text = parsed.text;
  }
  if (parsed.toolCall !== undefined) {
    assertToolCall(parsed.toolCall);
    frame.toolCall = parsed.toolCall;
  }
  if (parsed.response !== undefined) {
    assertProviderResponse(parsed.response);
    frame.response = parsed.response;
  }
  if (parsed.error !== undefined) {
    if (!isRecord(parsed.error) || typeof parsed.error.message !== "string") {
      throw new ValidationError("SSE data.error must be an object with a string message", {
        details: { field: "data.error", reason: "invalid" },
      });
    }
    frame.error = parsed.error as unknown as NonNullable<StreamFrame["error"]>;
  }
  if (parsed.metadata !== undefined) {
    if (!isRecord(parsed.metadata)) {
      throw new ValidationError("SSE data.metadata must be an object", {
        details: { field: "data.metadata", reason: "invalid" },
      });
    }
    frame.metadata = parsed.metadata;
  }
  return frame;
}

async function* encodeFramesStream(
  source: AsyncIterable<StreamFrame>,
): AsyncGenerator<string, void, void> {
  const iterator = source[Symbol.asyncIterator]();
  let closed = false;
  let exhausted = false;

  const closeSource = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (exhausted || typeof iterator.return !== "function") return;
    try {
      await iterator.return();
    } catch {
      // Source cleanup failures after completion or early stop are ignored.
    }
  };

  try {
    while (true) {
      const result = await iterator.next();
      if (result.done === true) {
        exhausted = true;
        closed = true;
        return;
      }
      const frame = result.value;
      const encoded = encodeSseFrame(frame);
      if (isTerminalFrame(frame)) {
        await closeSource();
        yield encoded;
        return;
      }
      yield encoded;
    }
  } finally {
    await closeSource();
  }
}

/**
 * Encodes a frame stream into SSE event blocks. Pull-based and lazy: each source frame is
 * pulled and encoded only when the consumer pulls the next block (no prefetch buffer).
 * Iteration stops after a terminal frame (`done`, `error`, `cancel`) and closes the
 * source iterator before yielding that block. If the consumer stops early, the source
 * iterator's `return()` is called exactly once. Throws `ValidationError` synchronously
 * for a non-iterable source and for a malformed frame while iterating.
 */
export function encodeSseFrames(frames: AsyncIterable<StreamFrame>): AsyncIterable<string> {
  assertAsyncIterable<StreamFrame>(frames, "SSE frame source");
  return encodeFramesStream(frames);
}

function flushBlock(blockLines: string[]): StreamFrame | undefined {
  let meaningful = 0;
  const kept: string[] = [];
  for (const line of blockLines) {
    if (line.startsWith(":")) continue;
    if (line !== "") meaningful += 1;
    kept.push(line);
  }
  if (meaningful === 0) return undefined;
  return decodeSseFrame(kept.join("\n"));
}

async function* parseFramesStream(
  chunks: AsyncIterable<string>,
): AsyncGenerator<StreamFrame, void, void> {
  const iterator = chunks[Symbol.asyncIterator]();
  let closed = false;
  let exhausted = false;

  const closeSource = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (exhausted || typeof iterator.return !== "function") return;
    try {
      await iterator.return();
    } catch {
      // Source cleanup failures after completion or early exit are ignored.
    }
  };

  let buffer = "";
  let blockLines: string[] = [];

  // Extracts the next complete line from the buffer, handling CRLF, LF and CR endings.
  // A trailing CR is held back until the next chunk decides whether an LF follows.
  const extractLine = (): string | undefined => {
    for (let position = 0; position < buffer.length; position += 1) {
      const char = buffer[position];
      if (char === "\n") {
        const line = buffer.slice(0, position);
        buffer = buffer.slice(position + 1);
        return line;
      }
      if (char === "\r") {
        if (position === buffer.length - 1) return undefined;
        const skip = buffer[position + 1] === "\n" ? 2 : 1;
        const line = buffer.slice(0, position);
        buffer = buffer.slice(position + skip);
        return line;
      }
    }
    return undefined;
  };

  try {
    while (true) {
      const result = await iterator.next();
      if (result.done === true) {
        exhausted = true;
        closed = true;
        // Lenient EOF flush: dispatch a final block that lacks a terminating blank line.
        if (buffer.endsWith("\r")) {
          blockLines.push(buffer.slice(0, -1));
          buffer = "";
        } else if (buffer.length > 0) {
          blockLines.push(buffer);
          buffer = "";
        }
        if (blockLines.length > 0) {
          const tail = flushBlock(blockLines);
          blockLines = [];
          if (tail !== undefined) yield tail;
        }
        return;
      }
      const chunk = result.value;
      if (typeof chunk !== "string") {
        throw new ValidationError("SSE chunk must be a string", {
          details: { field: "chunk", reason: "invalid", type: typeof chunk },
        });
      }
      buffer += chunk;
      while (true) {
        const line = extractLine();
        if (line === undefined) break;
        if (line === "") {
          if (blockLines.length > 0) {
            const frame = flushBlock(blockLines);
            blockLines = [];
            if (frame !== undefined) yield frame;
          }
        } else {
          blockLines.push(line);
        }
      }
    }
  } finally {
    await closeSource();
  }
}

/**
 * Parses a stream of text chunks into `StreamFrame` values. Handles partial blocks and
 * lines split across chunk boundaries, CRLF/LF/CR line endings, comment lines (`:`),
 * and multiple blocks per chunk. Comment-only blocks are skipped; every other block is
 * validated with `decodeSseFrame` (a malformed block throws `ValidationError`). Frames
 * are yielded in source order; a trailing block without a final blank line is flushed at
 * end of stream. Stops are not implied by terminal frames: decoding yields every block.
 * If the consumer exits early, the chunk iterator's `return()` is called exactly once.
 * Throws `ValidationError` synchronously for a non-iterable source.
 */
export function parseSseFrames(chunks: AsyncIterable<string>): AsyncIterable<StreamFrame> {
  assertAsyncIterable<string>(chunks, "SSE chunk source");
  return parseFramesStream(chunks);
}

/**
 * Response headers a transport should send for an SSE stream. Pure constants; returns a
 * fresh object on every call so callers may extend it without mutating shared state.
 */
export function sseResponseHeaders(): Record<string, string> {
  return {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  };
}

function resolveSseSignal(controller: AbortSignal | AbortController): AbortSignal {
  if (controller === null || typeof controller !== "object") {
    throw new ValidationError("cancelSseStream requires an AbortSignal or AbortController", {
      details: { reason: "invalid-signal" },
    });
  }
  const candidate = controller as unknown as { signal?: unknown; aborted?: unknown; addEventListener?: unknown };
  if (typeof candidate.signal === "object" && candidate.signal !== null) {
    const signal = candidate.signal as AbortSignal;
    if (typeof signal.aborted === "boolean" && typeof signal.addEventListener === "function") return signal;
  }
  if (typeof candidate.aborted === "boolean" && typeof candidate.addEventListener === "function") {
    return controller as AbortSignal;
  }
  throw new ValidationError("cancelSseStream requires an AbortSignal or AbortController", {
    details: { reason: "invalid-signal" },
  });
}

async function* cancelSseStreamGenerator(
  source: AsyncIterable<StreamFrame>,
  signal: AbortSignal,
): AsyncGenerator<StreamFrame, void, void> {
  const iterator = source[Symbol.asyncIterator]();
  let closed = false;
  let exhausted = false;
  let lastIndex = -1;
  let lastAt = Number.NEGATIVE_INFINITY;

  const stamp = (): number => {
    const now = Date.now();
    if (now > lastAt) lastAt = now;
    return lastAt;
  };
  const cancelFrame = (): StreamFrame => ({ index: lastIndex + 1, kind: "cancel", at: stamp() });
  const closeSource = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (exhausted || typeof iterator.return !== "function") return;
    try {
      await iterator.return();
    } catch {
      // Source cleanup failures after cancellation are ignored.
    }
  };

  if (signal.aborted) {
    await closeSource();
    yield cancelFrame();
    return;
  }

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
        await closeSource();
        yield cancelFrame();
        return;
      }
      const pending = Promise.resolve(iterator.next());
      let result: IteratorResult<StreamFrame>;
      if (aborted !== undefined) {
        const raced = await Promise.race([
          pending.then((value) => ({ kind: "frame" as const, result: value })),
          aborted.then(() => ({ kind: "abort" as const })),
        ]);
        if (raced.kind === "abort") {
          // Close without awaiting the pending pull so cancellation stays prompt.
          closed = true;
          const closing = iterator.return?.();
          if (closing !== undefined) void Promise.resolve(closing).catch(() => undefined);
          yield cancelFrame();
          return;
        }
        result = raced.result;
      } else {
        result = await pending;
      }
      if (result.done === true) {
        exhausted = true;
        closed = true;
        return;
      }
      const frame = result.value;
      lastIndex = frame.index;
      if (frame.at > lastAt) lastAt = frame.at;
      if (isTerminalFrame(frame)) {
        await closeSource();
        yield frame;
        return;
      }
      yield frame;
    }
  } finally {
    if (onAbort !== undefined && typeof signal.removeEventListener === "function") {
      signal.removeEventListener("abort", onAbort);
    }
    await closeSource();
  }
}

/**
 * Frame-level cancellation mirroring `cancelFrames`: an aborted signal before or during
 * iteration closes the source iterator (once) and yields a single terminal `cancel`
 * frame (next index, `Date.now()` clamped to be non-decreasing with the last yielded
 * frame's `at`). After the first terminal (`done`, `error`, `cancel`) frame nothing
 * further is yielded. A source that ends on its own without a terminal frame is not
 * cancelled. Throws `ValidationError` synchronously for a non-iterable source or an
 * invalid signal.
 */
export function cancelSseStream(
  frames: AsyncIterable<StreamFrame>,
  signal: AbortSignal,
): AsyncIterable<StreamFrame> {
  assertAsyncIterable<StreamFrame>(frames, "SSE frame source");
  const resolved = resolveSseSignal(signal);
  return cancelSseStreamGenerator(frames, resolved);
}
