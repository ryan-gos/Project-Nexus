# ADR-028: Stream Framing Layer

- Status: Accepted
- Date: 2026-12-26
- Wave: 03 (transport-ready streaming, F2)
- Owners: F2 (Streaming Framing Engineer)

## Context

Wave 02-E streaming delivers raw `ProviderStreamEvent` values through
`collectProviderStream`. Transports (SSE, WebSocket, IPC) need a stable, ordered envelope
with a sequence number, a timestamp, an explicit cancel/heartbeat vocabulary and predictable
lifecycle cleanup (no leaked generators, no lingering timers). Embedding that logic in every
transport would duplicate ordering, backpressure and cancellation rules.

## Decision

Add one additive module in `@nexus/core`, `packages/core/src/stream-framing.ts`, re-exported
from `packages/core/src/index.ts`. It introduces new core-only types (no contract edits), no
new top-level packages, no runtime dependencies and no version bumps. Existing behaviour of
`provider-runtime.ts`, `agent-runner.ts` and all other packages is unchanged.

### API

```ts
type StreamFrameKind = "start" | "delta" | "tool-call" | "done" | "error" | "cancel" | "heartbeat";

interface StreamFrame {
  index: number;              // strictly increasing from 0
  kind: StreamFrameKind;
  at: number;                 // injected clock, monotonically non-decreasing
  text?: string;
  toolCall?: ToolCall;
  response?: ProviderResponse;
  error?: { message: string; category?: ProviderErrorCategory; retryable?: boolean };
  metadata?: Record<string, unknown>;
}

interface StreamFramingOptions {
  clock?: () => number;       // default Date.now
  heartbeatMs?: number;       // non-negative integer; 0/undefined disables heartbeats
  highWaterMark?: number;     // positive integer; default 8
}

interface FrameBufferResult {
  frames: StreamFrame[];
  truncated: boolean;
  terminal?: StreamFrame;
}

createFrameStream(source: AsyncIterable<ProviderStreamEvent>, options?): AsyncIterable<StreamFrame>
createFrameBuffer(source: AsyncIterable<ProviderStreamEvent>, options?): Promise<FrameBufferResult>
cancelFrames(source: AsyncIterable<ProviderStreamEvent>, controller: AbortController | AbortSignal, options?): AsyncIterable<StreamFrame>
isTerminalFrame(frame: StreamFrame): boolean
frameText(frames: Iterable<StreamFrame>): string
```

Option validation is synchronous and throws `ValidationError` (`NEXUS_VALIDATION`):
`heartbeatMs` must be a non-negative integer, `highWaterMark` a positive integer, `clock` a
function, the source an async iterable and the controller an `AbortController`/`AbortSignal`.

### Framing and ordering

- Pull-based async generator: one source event is pulled per consumer pull; no prefetch queue
  and no buffering beyond `highWaterMark` (which only bounds `createFrameBuffer`).
- Each source event maps 1:1 to one frame in source order:
  `start` → `start` (carries `metadata.model` when the event has a model),
  `delta` → `delta` (`text`), `tool-call` → `tool-call` (`toolCall`),
  `done` → `done` (`response`), `error` → `error` (shallow copy of `error`).
- `index` starts at 0 and increases by 1 per yielded frame (heartbeats and a cancel frame
  included). `at` is read from `clock` and clamped to never decrease, so a clock that moves
  backwards cannot produce a decreasing timestamp.
- An unknown event type raises `ValidationError` before any frame is yielded.
- Iteration stops immediately after a terminal `done` or `error` frame; the source iterator
  is closed before the terminal frame is yielded.

### Cleanup, early break and backpressure

- The source iterator is obtained manually; `return()` is called exactly once when the source
  is not exhausted (early break, terminal frame, cancellation, source failure).
- `createFrameBuffer` collects up to `highWaterMark` frames. When the buffer fills on a
  non-terminal frame it peeks exactly one more frame to set `truncated: true`, then always
  closes the frame stream in a `finally` (so the source is closed once). A terminal frame on
  the boundary stops collection without a peek and sets `terminal`.
- Heartbeat timers are cleared in a `finally` around each wait and are never left running
  after completion or early return.

### Heartbeat semantics

When `heartbeatMs > 0`, each wait for the next source event races the pending pull against a
`heartbeatMs` timer. Every time the timer wins, one `heartbeat` frame is yielded (next
`index`, `at` from the clock) and the same pending pull is awaited again. Heartbeats therefore
mark idle wait intervals: they never reorder, duplicate or drop source frames, and a source
that keeps responding within `heartbeatMs` produces none. With `heartbeatMs === 0` (default)
no timers are created.

### Cancellation

`cancelFrames` maps an aborted controller/signal to a single terminal `cancel` frame and
closes the source. If already aborted at the first pull, the source iterator's `return()` is
called and only the cancel frame (index 0) is yielded. Mid-stream, an abort either races a
pending pull or is observed before the next pull; the cancel frame takes the next index and
the current clock timestamp. After the first terminal or cancel frame no further frames are
yielded and every subsequent `next()` returns `done: true`. An abort listener is removed in
`finally`.

### Helpers

- `isTerminalFrame(frame)`: true for `done`, `error` and `cancel`; false for `start`,
  `delta`, `tool-call` and `heartbeat`.
- `frameText(frames)`: concatenates `text` from `delta` and `start` frames in order,
  ignoring frames of other kinds or without a string `text`. It never throws on non-text
  frames.

## Consequences

- Transports can consume one ordered envelope type and rely on documented cleanup,
  cancellation and heartbeat rules without touching provider adapters.
- The layer is purely additive; Wave 01–02 tests that pin the `packages/*/src` file set,
  the `packages/core/src/index.ts` re-export list and the 44-file graph size must be updated
  by the integrator (root `tests/*` are out of this change's scope).
- `createFrameStream` timers use real time while `at` uses the injected clock; tests inject a
  deterministic clock and use short heartbeat intervals.

## Tests

`packages/core/test/stream-framing.test.ts` covers ordering/indices/timestamps, terminal
stop, early-break single close, source failure cleanup, buffer truncation/boundary/cleanup,
heartbeat emission/absence/no-reordering, cancellation before/mid-stream/signal form,
`frameText`, `isTerminalFrame` truth table and option validation.
