# Wave 03 F2 — Stream Framing Layer

Decision record: [ADR-028](../architecture/adr/ADR-028-stream-framing.md).
Status: implemented. Additive only: no new packages, no runtime dependencies, no version bumps,
no contract edits, no edits to `provider-runtime.ts`, `agent-runner.ts`, contracts,
infrastructure, CLI or root `tests/*`.

## Scope

| File | Change |
| --- | --- |
| `packages/core/src/stream-framing.ts` | NEW — frame types, `createFrameStream`, `createFrameBuffer`, `cancelFrames`, `isTerminalFrame`, `frameText` |
| `packages/core/src/index.ts` | one added re-export line (`export * from "./stream-framing.js";`) |
| `packages/core/test/stream-framing.test.ts` | NEW — focused deterministic tests |
| `docs/architecture/adr/ADR-028-stream-framing.md` | NEW |
| `docs/wave-03/stream-framing.md` | NEW (this file) |

## Public API (exported from `@nexus/core`)

```ts
type StreamFrameKind = "start" | "delta" | "tool-call" | "done" | "error" | "cancel" | "heartbeat";

interface StreamFrame {
  index: number;
  kind: StreamFrameKind;
  at: number;
  text?: string;
  toolCall?: ToolCall;
  response?: ProviderResponse;
  error?: { message: string; category?: ProviderErrorCategory; retryable?: boolean };
  metadata?: Record<string, unknown>;
}

interface StreamFramingOptions {
  clock?: () => number;
  heartbeatMs?: number;
  highWaterMark?: number;
}

interface FrameBufferResult {
  frames: StreamFrame[];
  truncated: boolean;
  terminal?: StreamFrame;
}

createFrameStream(source: AsyncIterable<ProviderStreamEvent>, options?: StreamFramingOptions): AsyncIterable<StreamFrame>
createFrameBuffer(source: AsyncIterable<ProviderStreamEvent>, options?: StreamFramingOptions): Promise<FrameBufferResult>
cancelFrames(source: AsyncIterable<ProviderStreamEvent>, controller: AbortController | AbortSignal, options?: StreamFramingOptions): AsyncIterable<StreamFrame>
isTerminalFrame(frame: StreamFrame): boolean
frameText(frames: Iterable<StreamFrame>): string
```

## Validation

- `heartbeatMs`: non-negative integer (`0`/undefined disables), else `ValidationError`.
- `highWaterMark`: positive integer, default `8`, else `ValidationError`.
- `clock`: function, default `Date.now`, else `ValidationError`.
- Source must be an async iterable; controller must be an `AbortController` or `AbortSignal`.
- Validation throws synchronously from all three entry points.

## Framing semantics

- Pull-based, lazy, source order preserved; each source event maps 1:1 to a frame.
- `start` → `start` with `metadata.model` when present; `delta` → `delta` (`text`);
  `tool-call` → `tool-call` (`toolCall`); `done` → `done` (`response`); `error` →
  `error` (shallow copy).
- `index` strictly increasing from 0 over every yielded frame; `at` non-decreasing via the
  injected clock (clamped so backwards clock movement cannot decrease `at`).
- Stops after `done` or `error`; the source iterator is closed before yielding that frame.
- Early consumer break calls the source iterator's `return()` exactly once; repeated
  `return()` calls do not double-close.

## Buffer semantics

- Collects at most `highWaterMark` frames. Filling the buffer on a non-terminal frame peeks
  one more frame to set `truncated: true`; a terminal frame on the boundary stops without a
  peek and sets `terminal`. The frame stream is always closed in `finally` (source `return()`
  once when not exhausted).

## Heartbeat semantics

- `heartbeatMs > 0`: every wait for the next source event races the pending pull against a
  `heartbeatMs` timer; each timeout yields one `heartbeat` frame (next index, clock `at`) and
  keeps awaiting the same pull. Never reorders, duplicates or drops source frames.
- `heartbeatMs === 0`/undefined: no timers, no heartbeat frames.
- Timer is cleared in `finally` for each wait; no timer survives completion or early return.

## Cancellation semantics

- Pre-aborted: source iterator `return()` called, one `cancel` frame (index 0) yielded, then done.
- Mid-stream: abort observed before the next pull or races the pending pull; one `cancel` frame
  with the next index and current clock timestamp, source closed, subsequent `next()` done.
- After the first terminal (`done`/`error`/`cancel`) frame no further frames are yielded.
- The abort listener is removed in `finally`.

## Helpers

- `isTerminalFrame`: `done`, `error`, `cancel` → true; `start`, `delta`, `tool-call`,
  `heartbeat` → false.
- `frameText`: concatenates `text` of `delta`/`start` frames in order; ignores all other
  fields/kinds (does not throw).

## Test map (`packages/core/test/stream-framing.test.ts`)

| Group | Cases |
| --- | --- |
| ordering/mapping | full start/delta*/tool-call/done sequence fields, indices, timestamps; backwards clock clamp |
| terminal stop | done stops + closes; error stops + closes; source end without terminal |
| early break/cleanup | for-await break closes once; repeated `return()` no double-close; throwing source closes and rethrows |
| buffer | truncation at highWaterMark; full collection with terminal; terminal on boundary no peek; short source cleanup |
| heartbeats | absent when 0; emitted on slow source with fake clock, no reordering, indices/timestamps monotonic |
| cancellation | pre-abort; mid-stream abort; bare signal after terminal; abort before first pull |
| helpers | `frameText` from real frames and mixed frames; `isTerminalFrame` truth table |
| validation | invalid `heartbeatMs`, `highWaterMark`, `clock`, source, controller |

## Commands run

```
npm run build
node --disable-warning=ExperimentalWarning --test packages/core/test/stream-framing.test.ts
node --disable-warning=ExperimentalWarning --test packages/core/test/*.test.ts
npm run verify
npm run format
```

## Boundary pins (approved during integration)

Adding `packages/core/src/stream-framing.ts` and its re-export changed exact invariants pinned by
`tests/wave-02e-boundaries.test.ts`: the `packages/cli|contracts|core|infrastructure/src`
file set (now 47 with the Wave 03 modules), the `packages/core/src/index.ts` re-export list (now
includes `stream-framing` and `observability-bridge`), and the graph-size assertion (47). The
conductor approved those additions; the remaining text below is historical.
update the pins.
