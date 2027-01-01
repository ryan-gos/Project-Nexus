# Provider protocol validation matrix

- **Status:** Evidence and test-plan document; no contract decision accepted.
- **Repository baseline:** `main` at `57e2af5f2dfeddc4bc2d6d7d882bc41a3cbd4d45` (2027-01-01).
- **Decision:** `OPEN-PROVIDER-SCHEMA`.
- **Scope:** Protocol characterization for OpenAI Chat Completions and Anthropic Messages, mapped against the existing Nexus `provider@1.1.0` boundary.
- **Non-goal:** This document does not authorize a contract bump, a production Anthropic adapter, or a broad provider-runtime rewrite.

## 1. Evidence standard

Use four evidence levels and do not conflate them:

| Level | Meaning | What it proves |
| --- | --- | --- |
| A — protocol specification | Current official provider documentation reviewed | Describes the published wire protocol, not Nexus compatibility |
| B — captured/synthetic wire fixture | Sanitized raw HTTP/SSE payload replayed through a protocol decoder | Deterministic mapping for the captured cases, not live service behavior |
| C — adapter conformance | Adapter passes Nexus conformance and protocol-specific edge cases | Adapter behavior against the tested fixture set |
| D — live integration | Explicitly authorized, credentialed request against a real endpoint | Only the tested endpoint/model/date; not a universal provider guarantee |

No live provider requests were made for this evaluation. CI must remain credential-free; Level D is optional and must never be a required public CI gate.

## 2. Repository evidence at the baseline

| Item | Current evidence | Consequence |
| --- | --- | --- |
| Canonical contract | `packages/contracts/src/provider.ts`: `ProviderContentPart` is text/image/file; `ProviderResponse.content` is a string; usage is input/output/total tokens; stream events are start/delta/tool-call/done/error. | v1.1 is a narrow chat-completion projection, not a lossless multimodal/event model. |
| OpenAI-compatible adapter | `packages/cli/src/providers/vendor-provider.ts`; `ADR-033`; `docs/wave-05/vendor-provider.md`. Implements `/models`, `/chat/completions`, data-only SSE, tool-call fragment accumulation and usage mapping. | One real wire-protocol family has a production adapter. The adapter is explicitly OpenAI Chat Completions-shaped; it is not an OpenAI Responses adapter. |
| Vendor tests | `packages/cli/test/vendor-provider.test.ts` plus `packages/cli/test/provider-raw-wire-fixtures.test.ts` inject fake `fetch` responses and replay synthetic raw HTTP/SSE chunks through the real adapter; no provider credentials or live API are used. | Proves the request/response and raw-frame cases asserted by the current fixtures, not every compatible gateway or untested edge case. |
| Normalized fixture provider | `packages/cli/src/providers/fixture-provider.ts` replays already-normalized `ProviderResponse` and `ProviderStreamEvent` values. | Useful for runtime/conformance tests, but it does not preserve raw vendor frames or prove protocol parsing. |
| Conformance kit | `packages/core/src/provider-conformance.ts` validates the current adapter contract and terminal stream behavior. | Necessary baseline, but protocol-specific raw-frame assertions must live beside each wire decoder/adapter. |
| Anthropic Messages prototype | `packages/cli/src/providers/anthropic-messages-provider.ts` and `packages/cli/test/anthropic-messages-provider.test.ts` add an isolated `anthropic.messages` factory prototype. It is not re-exported or registered by default. | Synthetic adapter fixtures exercise request mapping, named SSE lifecycle, text/tool blocks, cumulative cache-aware usage, event/type matching, errors and explicit unsupported-content rejection. This is not production support or live integration. |

## 3. Protocol comparison

### 3.1 OpenAI Chat Completions

**Official evidence:** [Create Chat Completion](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create), [Chat Completions streaming events](https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events/), and [Streaming guide](https://developers.openai.com/api/docs/guides/streaming-responses).

Observed protocol properties relevant to Nexus:

- Streaming is data-only SSE. Each chunk contains a `choices` collection; a choice has an index, delta and nullable finish reason.
- Tool-call deltas are incremental and indexed. IDs, function names and argument strings can arrive in fragments; argument JSON must be accumulated and validated before a complete tool call is exposed.
- With `stream_options.include_usage`, a final usage-only chunk can have an empty `choices` array. If the stream is interrupted, that final usage chunk may be absent.
- Usage can include token-detail fields beyond the three counters currently represented by `ProviderTokenUsage` (for example cached, audio, image and reasoning-related details).
- The current Nexus vendor adapter already maps the supported Chat Completions subset and explicitly handles malformed frames, incomplete streams, cancellation and tool-call fragment accumulation.

**Current Nexus mapping:** Implemented for the documented adapter subset; Level B/C evidence exists through fake-fetch tests and adapter conformance. No Level D claim is made.

### 3.2 Anthropic Messages

**Official evidence:** [Messages API](https://platform.claude.com/docs/en/api/messages), [Streaming Messages](https://platform.claude.com/docs/en/build-with-claude/streaming), and [Prompt caching usage fields](https://platform.claude.com/docs/en/build-with-claude/prompt-caching).

Observed protocol properties relevant to Nexus:

- Streaming uses named SSE events, with the event name and JSON `type` identifying the event.
- The message lifecycle is `message_start`, indexed content-block start/delta/stop events, one or more `message_delta` events, then `message_stop`. `ping` events may occur between them.
- Content blocks are independently indexed. A block may contain complete content without deltas; a decoder cannot assume every block is a sequence of text deltas.
- Tool input is streamed as partial JSON strings in `input_json_delta`; the completed tool input is an object. Accumulate by content-block index and parse only after the block is complete.
- Usage appears at message level and may be cumulative across `message_delta` events. Prompt caching exposes separate cache-read and cache-creation input token counts; these must not be silently folded into or double-counted with ordinary input tokens.
- The protocol documents in-stream error events and says new event types may be added; unknown event types must be handled gracefully.

**Current Nexus mapping:** An isolated prototype now exists, but it is not registered by default and is not production support. The implementation is limited by `provider@1.1.0`: it supports text input/output and new tool calls, but rejects image/file input, thinking and other non-text response blocks, and prior assistant tool-use history that the current message contract cannot represent. Synthetic fixtures provide Level B evidence for the asserted cases and adapter tests provide partial Level C evidence; there is no Level D live-provider evidence. Do not describe Nexus as generally supporting Anthropic Messages.

### 3.3 Important boundary: OpenAI Responses is not Chat Completions

OpenAI documents Responses streaming as a semantic event stream and recommends it for new streaming integrations. Its event model is not interchangeable with the data-only Chat Completions chunk stream. It should be tracked as a separate protocol surface if/when Nexus adds it; do not silently widen the existing `vendor.openai-compatible` label to imply support.

Reference: [OpenAI streaming guide](https://developers.openai.com/api/docs/guides/streaming-responses).

## 4. Canonical-contract implications

| Concern | OpenAI Chat Completions evidence | Anthropic Messages evidence | v1.1 gap / required invariant |
| --- | --- | --- | --- |
| Stream framing | Data-only SSE chunks and optional `[DONE]` terminator | Named event types, explicit message lifecycle, ping/error events | Keep framing private to adapters; normalize to exactly one terminal outcome. EOF without protocol completion is not success. |
| Incremental tools | Tool-call array keyed by index; identity and argument fragments | Indexed `tool_use` content block; partial JSON deltas | A stable call/block identity and raw argument-delta representation are needed before validated object arguments. Provider adapters never execute tools. |
| Content | Text, image/audio-related delta fields and optional refusal/tool data | Typed content blocks, including text, image and tool-use shapes | A single response string cannot preserve mixed content. Unsupported required content must fail explicitly, never be silently flattened or dropped. |
| Usage | Optional final usage chunk; detail counters can be present; interrupted streams may omit it | Message-level usage; cache-read/cache-create counters; cumulative updates | Represent unit, source and reported/estimated/unknown status. Missing usage means unknown, not zero. Cumulative updates must not be summed as independent totals. |
| Completion | Per-choice finish reason; usage-only final chunk may have no choices | Message-level stop reason/delta followed by message_stop | Normalize provider-specific stop reasons without treating absent fields as success. |
| Unknown events | Chunk fields may evolve | Explicitly documented extensible event vocabulary | Ignore only safely ignorable unknown optional events; preserve diagnostics without leaking raw payloads. |
| Errors | HTTP and stream error handling; interrupted stream may omit usage | In-stream error event or connection failure | Keep raw provider error bodies local; shared logs/events use allowlisted safe projections. |
| Correlation | Completion/chunk identifiers and choice indexes | Message and content-block indexes | Nexus runtime owns its request ID and monotonic sequence; vendor identifiers remain adapter metadata unless their semantics are stable. |

## 5. Raw protocol fixture plan

The normalized `ProviderFixture` remains unsuitable for protocol validation. A separate test-only raw-wire fixture shape now exists in `packages/cli/test/provider-raw-wire-fixtures.test.ts`; it records protocol identity, synthetic provenance, request metadata, response status/headers and ordered body chunks, then replays those chunks through the real OpenAI Chat Completions adapter. Expected normalized events and terminal outcomes are asserted in the tests rather than embedded in the fixture record. Do not overload the production Provider contract with vendor JSON.

Current fixture coverage includes request dispatch, SSE frames split across transport chunks, usage-only final chunks, interleaved indexed tool-call fragments, finish-reason-plus-EOF without usage, malformed JSON rejection and explicit synthetic provenance. This is an initial Level B seam, not completion of the full matrix below.

The OpenAI fixture harness now pins a schema revision (`openai-chat-completions@2027-01-01`) and provenance URL/observedAt, asserts non-200 HTTP status mapping with bounded redacted error bodies, replays in-band SSE `error` events, and covers caller abort mid-stream. Remaining hardening is first-class expected-outcome metadata embedded in the fixture record and explicit secret-redaction assertions across every fixture; the harness still does not claim full completion. Fixtures remain deterministic and network-free. Captured payloads must be minimized, sanitized and checked into tests only when redistribution is permitted.

The Anthropic prototype has a separate synthetic suite in `packages/cli/test/anthropic-messages-provider.test.ts`. It covers request headers/body mapping, named event and JSON `type` agreement, `message_start` through `message_stop`, ping and unknown events, text blocks, indexed `tool_use` JSON deltas parsed at block stop, stop-reason gating, cumulative usage/cache accounting, in-band errors, malformed/truncated streams, unsupported blocks and input rejection. It is synthetic protocol replay, not a captured provider transcript.

## 6. Required test matrix before accepting the decision

### Existing OpenAI Chat Completions adapter

Retain current tests. The raw-wire harness now directly covers transport-chunk splits, an empty-`choices` usage-only chunk, interleaved tool-call fragments keyed by index, finish-reason-plus-EOF with usage absent, `[DONE]`, and malformed JSON rejection. Existing adapter tests provide additional fake-fetch coverage.

Remaining cases to add or explicitly confirm at raw-wire level:

1. multiple tool calls interleaved by index with arguments split at arbitrary byte boundaries (current test splits fields across SSE events; transport splitting is separately covered);
2. interrupted streams without a finish reason, and usage missing after an interrupted stream;
3. finish reason before usage with usage absent, delayed usage and usage-only chunk timing;
4. in-band error events, HTTP failure bodies, abort and reader failure;
5. unsupported content parts rejected before network dispatch;
6. response fields that the current canonical contract cannot represent are explicitly documented as unsupported, not silently discarded.

### Anthropic Messages protocol characterization / future adapter

The current isolated prototype is at `packages/cli/src/providers/anthropic-messages-provider.ts`, with synthetic tests at `packages/cli/test/anthropic-messages-provider.test.ts`. It is intentionally not registered by default.

Covered in the prototype test suite: request/header mapping, named SSE event/type agreement, lifecycle and terminal handling, ping/unknown events, text deltas, indexed tool-use JSON accumulation and block-stop parsing, tool-use stop-reason gating, cumulative cache-aware usage, in-band errors, malformed/truncated streams, pending-read cancellation, reader failure, unsupported content rejection, bounded HTTP error-body reads and API-key redaction.

Remaining before any production-support claim:

1. out-of-order/missing lifecycle events and blocks delivered whole without deltas (interleaved indexes and duplicate block-stop rejection are now covered);
2. resumable-message `incomplete: true` semantics (or explicitly keep resumable Messages unsupported);
3. omitted usage fields across several cumulative updates, preserving cache counters exactly (explicit zero-valued usage is now covered);
4. repeated-abort/cleanup behavior across supported runtimes (JSON Unicode-escaped API-key redaction is now covered);
5. explicit handling for unsupported delta types, block types and prior tool history, including regression tests that prove rejection happens before network dispatch where possible;
6. broader request parameter mapping and an explicit compatibility statement for the pinned Anthropic API version;
7. any future live integration must be separately authorized and scoped to a named endpoint/model/date; it is not a CI requirement.

### Cross-adapter compatibility

- Run the same normalized contract suite against the existing Echo, recorded-fixture and OpenAI-compatible adapters, then the isolated Anthropic prototype; record any contract mismatch instead of weakening the suite.
- Prove v1.1 adapter compatibility unchanged before any candidate additive contract is introduced.
- Test old-only, candidate-new-only and mixed transitional adapter behavior before selecting a contract version.
- Verify the provider contract dependency graph remains limited to shared contracts; no Agent, Session or vendor SDK dependency.

## 7. Decision outcome at this stage

1. The current evidence supports keeping the existing OpenAI Chat Completions adapter on `provider@1.1.0`; it does not prove universal OpenAI-compatible gateway behavior.
2. Anthropic Messages demonstrates materially different event framing, block identity, partial tool-input and usage semantics. The current contract cannot represent these losslessly.
3. The additive-hybrid direction remains a candidate, but this document does not select it. The OpenAI raw-wire fixture boundary and an isolated Anthropic Messages adapter prototype now exist; remaining protocol edge fixtures and cross-adapter conformance are the next evidence-producing steps.
4. Do not accept `OPEN-PROVIDER-SCHEMA`, bump `provider@1.1.0`, or begin broad route/capability enforcement from this document alone.
5. Keep OpenAI Responses as a separately tracked future protocol surface, not an implicit feature of the Chat Completions adapter.

## 8. Sources

- OpenAI, [Create Chat Completion](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create).
- OpenAI, [Chat Completions streaming events](https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events/).
- OpenAI, [Streaming API responses](https://developers.openai.com/api/docs/guides/streaming-responses).
- Anthropic, [Messages API](https://platform.claude.com/docs/en/api/messages).
- Anthropic, [Streaming Messages](https://platform.claude.com/docs/en/build-with-claude/streaming).
- Anthropic, [Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching).
