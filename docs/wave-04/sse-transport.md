# Wave 04 G1 — SSE Text Transport

Decision record: [ADR-030](../architecture/adr/ADR-030-sse-transport.md).
Status: implemented. Additive only: no new packages, no runtime dependencies, no version
bumps, no contract edits, no edits to `stream-framing.ts`, `provider-runtime.ts`,
`agent-runner.ts`, contracts, infrastructure, CLI or root `tests/*`.

## Scope

| File | Change |
| --- | --- |
| `packages/core/src/sse.ts` | NEW — SSE encode/decode, stream encode/parse, headers, cancellation |
| `packages/core/src/index.ts` | one added re-export line (`export * from "./sse.js";`) |
| `packages/core/test/sse.test.ts` | NEW — focused deterministic tests |
| `docs/architecture/adr/ADR-030-sse-transport.md` | NEW |
| `docs/wave-04/sse-transport.md` | NEW (this file) |

## Public API (exported from `@nexus/core`)

```ts
encodeSseFrame(frame: StreamFrame): string
decodeSseFrame(block: string): StreamFrame
encodeSseFrames(frames: AsyncIterable<StreamFrame>): AsyncIterable<string>
parseSseFrames(chunks: AsyncIterable<string>): AsyncIterable<StreamFrame>
sseResponseHeaders(): Record<string, string>
cancelSseStream(frames: AsyncIterable<StreamFrame>, signal: AbortSignal): AsyncIterable<StreamFrame>
```

## Wire format

```
id: <frame.index>
event: <frame.kind>
data: <single-line JSON payload>
<blank line>
```

- Terminator: `\n\n` (LF; parser accepts CRLF/LF/CR).
- Payload: `{ at, text?, toolCall?, response?, error?, metadata? }` — frame fields except
  `index` and `kind`. `heartbeat` → `event: heartbeat`, `data: {"at":<n>}`.
- Single-line JSON: `JSON.stringify` escapes newlines inside strings; no extra escaping.
- Round-trip: `decodeSseFrame(encodeSseFrame(frame))` deep-equals `frame` for all kinds
  (frames with explicit `undefined` optional own-properties excluded).

## Validation summary

| Input | Error | `details` |
| --- | --- | --- |
| encode: bad frame / non-serializable payload | `ValidationError` | `{ field: "index" \| "kind" \| "at" \| "data" }` |
| decode: missing/non-numeric id | `ValidationError` | `{ field: "id", reason }` |
| decode: missing/unknown event | `ValidationError` | `{ field: "event", reason }` |
| decode: missing/bad JSON/non-object data | `ValidationError` | `{ field: "data", reason }` (cause preserved) |
| decode: missing/invalid at | `ValidationError` | `{ field: "data.at" }` |
| decode: wrong optional field shape | `ValidationError` | `{ field: "data.<name>", reason: "invalid" }` |
| decode: multiple blocks in one string | `ValidationError` | `{ reason: "multiple-blocks" }` |
| stream: non-iterable source / invalid signal / non-string chunk | `ValidationError` | sync (source/signal) or during iteration (chunk) |

## Backpressure and cleanup

- `encodeSseFrames` is a pull-based async generator: one source pull per consumer pull, no
  prefetch. Stops after a terminal frame (`done`/`error`/`cancel`), closing the source
  once before yielding it.
- `parseSseFrames` uses an incremental buffer; yields each decoded block as it completes.
  Lenient EOF flush of a trailing block without a blank line.
- Early consumer exit closes the source iterator exactly once in both directions
  (`return()` once; repeated `return()` safe). Exhausted sources are not closed.

## Cancellation (`cancelSseStream`)

- Pre-abort → source closed once (no pull), single `cancel` frame at `index: 0`.
- Mid-stream → abort races pending pull or is seen before next pull; source closed once
  without awaiting the pending pull; one `cancel` frame at next `index`, `at` from
  `Date.now()` clamped non-decreasing; nothing after.
- Terminal source frames pass through unchanged; natural source end is not cancelled.
- Abort listener removed in `finally`; accepts `AbortSignal` (and `AbortController`).

## Headers

```json
{
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache",
  "connection": "keep-alive"
}
```

Fresh object per call; no HTTP server.

## Test map (`packages/core/test/sse.test.ts`)

| Group | Cases |
| --- | --- |
| encode | field presence, `\n\n` terminator, single-line JSON, heartbeat shape, payload excludes index/kind, malformed frames |
| decode | round-trip all 7 kinds, LF/CRLF/CR + comments, multi-line data join, missing id/bad JSON/unknown event details, missing event/data, non-object payload, missing at, multiple blocks, non-string |
| encode stream | order + terminal stop (done, error), pull-based no prefetch, early break single close, repeated return, throwing source cleanup, sync validation |
| parse stream | chunk-split mid-block, CRLF split across chunks, comments & comment-only blocks, multiple blocks per chunk, EOF flush, early-exit single close, malformed block/chunk, sync validation |
| headers | exact values, fresh copy |
| cancellation | pre-abort, mid-stream, pending pull abort, abort before first pull, terminal pass-through, natural end, sync validation |
| pipeline | encode → cancel → parse round-trip |

## Commands run

```
npm run build
node --disable-warning=ExperimentalWarning --test packages/core/test/sse.test.ts
node --disable-warning=ExperimentalWarning --test packages/core/test/*.test.ts
npm run verify
npm run format
```

## Boundary pins (for the integrator)

Adding `packages/core/src/sse.ts` and its re-export trips the Wave 02-E boundary pins in
`tests/wave-02e-boundaries.test.ts`: the `packages/*/src` file set (now 48), the
`packages/core/src/index.ts` re-export list (now includes `sse`) and the file-graph size
assertion. Root `tests/*` are out of scope for this change and were not edited.

## Risks and follow-ups

- No HTTP server binding (by design): headers and framing only.
- `cancelSseStream` uses `Date.now()`; an injectable clock option can be added later if a
  transport needs deterministic cancel timestamps.
- Multi-line `data:` is parsed per SSE spec (joined with LF); the encoder never emits it.
