# ADR-030: SSE Text Transport for Stream Frames

- Status: Accepted
- Date: 2026-12-26
- Wave: 04 (transport, G1)
- Owners: G1 (Transport Engineer)

## Context

ADR-028 defined a transport-ready `StreamFrame` envelope (ordered `index`, monotonic
`at`, explicit `kind` vocabulary including `cancel` and `heartbeat`) but no transport
encoding. A text transport needs a deterministic, round-trippable encoding, pull-based
backpressure, chunk-boundary tolerant parsing and cancellation that matches the frame-layer
semantics in `cancelFrames`. Embedding that per transport would duplicate escaping,
framing and cleanup rules.

## Decision

Add one additive module in `@nexus/core`, `packages/core/src/sse.ts`, re-exported from
`packages/core/src/index.ts` with a single `export * from "./sse.js";` line. It imports
only `ValidationError` from `@nexus/contracts` and `isTerminalFrame` plus frame types
from the core-local `./stream-framing.js`. No new top-level packages, no runtime
dependencies, no version bumps, no contract edits, and no edits to
`stream-framing.ts`, `provider-runtime.ts`, `agent-runner.ts`, infrastructure, CLI or
root `tests/*`.

### API

```ts
encodeSseFrame(frame: StreamFrame): string
decodeSseFrame(block: string): StreamFrame
encodeSseFrames(frames: AsyncIterable<StreamFrame>): AsyncIterable<string>
parseSseFrames(chunks: AsyncIterable<string>): AsyncIterable<StreamFrame>
sseResponseHeaders(): Record<string, string>
cancelSseStream(frames: AsyncIterable<StreamFrame>, signal: AbortSignal): AsyncIterable<StreamFrame>
```

### Wire encoding

One block per frame, LF-only, terminated by a blank line (`\n\n`):

```
id: <frame.index>
event: <frame.kind>
data: <single-line JSON>
<blank line>
```

- `id` carries `frame.index` (non-negative integer); `event` carries `frame.kind`
  (one of `start | delta | tool-call | done | error | cancel | heartbeat`).
- The `data` payload is `{ at, ...optional frame fields }` built in a fixed order
  (`at`, then `text`, `toolCall`, `response`, `error`, `metadata` when defined). It
  never repeats `index` or `kind`. A `heartbeat` frame therefore encodes as
  `id: 0
event: heartbeat
data: {"at":<n>}

`.
- `data` is `JSON.stringify` of the payload on one line. JSON escapes raw newlines
  inside strings, so the payload never spans lines and needs no extra escaping.
- Undefined optional frame fields are omitted by `JSON.stringify` and are therefore not
  present after decoding (frames with explicit `undefined` own-properties are outside the
  round-trip guarantee).
- `encodeSseFrame` validates the frame (object, non-negative safe-integer `index`, known
  `kind`, finite numeric `at`) and that the payload serializes, throwing
  `ValidationError` with `details { field, ... }` otherwise.

### Decoding and validation

`decodeSseFrame` parses exactly one block: it accepts CRLF, LF and CR line endings,
ignores comment lines (starting with `:`) and unknown SSE field names, strips at most
one leading space after `:`, and joins multiple `data:` lines with LF per the SSE
specification. It throws `ValidationError` with structured `details` for:

- missing `id` or a non-numeric `id` (`details.field: "id"`, `reason` `missing` | `invalid`);
  A correction: the encoder/decoder never emits an `out-of-range` reason (Wave 04 integration).
- missing or unknown `event` (`field: "event"`, `reason: "missing"` | `"unknown"`);
- missing `data`, invalid JSON, or a payload that is not a JSON object
  (`field: "data"`, `reason: "missing"` | `"invalid-json"` | `"invalid-payload"`, with
  the `JSON.parse` failure preserved as `cause`);
- missing or non-finite numeric `at` (`field: "data.at"`);
- wrong optional field shapes (`data.text` string, `data.toolCall` ToolCall object,
  `data.response` ProviderResponse object, `data.error` object with string `message`,
  `data.metadata` object);
- a string containing more than one event block (`reason: "multiple-blocks"`).

Round-trip: `decodeSseFrame(encodeSseFrame(frame))` deep-equals `frame` for every
frame kind, including nested `toolCall`, `response`, `error` and `metadata`.

### Encoding stream (`encodeSseFrames`)

Pull-based async generator: each source frame is pulled and encoded only when the
consumer pulls the next block (no prefetch or buffering). Blocks are emitted in source
order. Iteration stops after a terminal frame (`done`, `error`, `cancel` — per
`isTerminalFrame`); the source iterator's `return()` is called once before that terminal
block is yielded. If the consumer breaks early, the source iterator's `return()` is called
exactly once (repeated `return()` calls do not double-close). A source that ends on its
own is not closed. A non-iterable source throws `ValidationError` synchronously; a
malformed frame throws `ValidationError` while iterating after closing the source once.

### Parsing stream (`parseSseFrames`)

Splits an `AsyncIterable<string>` into blocks with an incremental line buffer:

- Partial lines and blocks are carried across chunk boundaries; CRLF split between `\r`
  and `\n` across chunks is handled.
- CRLF, LF and CR line endings are accepted; blank lines terminate a block; multiple
  blocks in one chunk are yielded in order.
- Comment lines (`:`) are ignored; comment-only blocks dispatch nothing.
- Every other block is validated with `decodeSseFrame`, so malformed input throws
  `ValidationError`.
- A trailing block without a final blank line is flushed (leniently dispatched) at end of
  stream.
- Terminal frames are not special here: decoding yields every block in the stream.
- If the consumer exits early (break/throw), the chunk iterator's `return()` is called
  exactly once; an exhausted source is not closed. Non-string chunks throw
  `ValidationError`. A non-iterable source throws `ValidationError` synchronously.

### Headers

`sseResponseHeaders()` returns a fresh object:
`{ "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", "connection": "keep-alive" }`.
Pure constants; no HTTP server or socket handling lives here.

### Cancellation (`cancelSseStream`)

Mirrors `cancelFrames` at the frame level and reuses `isTerminalFrame`:

- Accepts an `AbortSignal` (or `AbortController` at runtime); anything else throws
  `ValidationError` synchronously, as does a non-iterable source.
- Pre-aborted: the source iterator's `return()` is called once (without pulling), and a
  single terminal `cancel` frame with `index: 0` is yielded; subsequent `next()` calls
  return `done: true`.
- Mid-stream: an abort either races a pending pull or is observed before the next pull.
  The source is closed once (without awaiting a pending pull, so cancellation stays
  prompt) and one `cancel` frame with the next `index` and `Date.now()` clamped to be
  non-decreasing with the last yielded `at` is yielded; nothing follows.
- A terminal frame (`done`/`error`/`cancel`) from the source is passed through and the
  source closed once without appending a cancel frame. A source that ends on its own is
  not cancelled.
- The abort listener is removed in `finally`.

## Consequences

- Transports can stream `StreamFrame` values as text/event-stream with documented
  encoding, round-trip, backpressure, parsing and cancellation behaviour.
- The module is purely additive. Root boundary tests that pin the exact `packages/*/src`
  file set (now 48), the `packages/core/src/index.ts` re-export list and the graph size
  must be updated by the integrator (root `tests/*` are out of scope for this change).
- `cancelSseStream` uses `Date.now()` for the cancel frame timestamp because its
  signature (fixed by the task) carries no injected clock; tests assert only finiteness
  and non-decreasing order.

## Tests

`packages/core/test/sse.test.ts` covers encode/decode round-trip for every frame kind,
wire-format field presence and single-line JSON validity, heartbeat encoding, malformed
block `ValidationError` details, ordered/terminal-stopping/pull-based encoding, single
close on early break, chunk-split parsing (including CRLF across chunks), comments,
multiple blocks per chunk, early-exit close, header exactness, pre-abort/mid-stream/pending
cancellation and input validation.
