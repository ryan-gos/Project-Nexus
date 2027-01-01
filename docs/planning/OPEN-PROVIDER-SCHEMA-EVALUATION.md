# OPEN-PROVIDER-SCHEMA — canonical contract evaluation

- **Status:** Evaluation draft; no architecture decision accepted.
- **Baseline:** `provider@1.1.0` at main commit `da25396efd6b2260480736fb3d810b7e1e71c168`.
- **Owners:** Provider Independence (contract/runtime), Intelligence (modality semantics), Efficiency (usage attribution).
- **Decision key:** `OPEN-PROVIDER-SCHEMA` in `ADR-REGISTER.md`.
- **Scope:** Provider Adapter request, response, stream-event, capability and failure contracts.

This document evaluates the open decision. It does not close `OPEN-PROVIDER-SCHEMA`, accept a new contract, or authorize implementation of unresolved semantics.

## 1. Constraints

1. Nexus owns the canonical internal contract; vendor wire formats remain adapter implementation details.
2. Provider contracts must not depend on Agent, Session, Intelligence implementation details, or vendor SDKs.
3. Forward compatibility is additive-first: unknown optional fields must not invalidate otherwise valid messages; required-field changes need an explicit major-version migration.
4. Multimodal payloads must retain source, media type and provenance. A provider that cannot represent a required part must report that limitation; it must not silently drop or stringify it.
5. Provider-reported usage, Nexus estimates and pricing are distinct facts. Provider Adapter normalizes usage; Efficiency owns pricing, reservations and budget accounting.
6. Provider output, tool arguments, metadata and error text are untrusted. Credentials, raw provider bodies, exception causes and stack traces must not be copied into shared events or telemetry.
7. Existing `provider@1.1.0` adapters and callers remain usable during migration.

## 2. Existing contract gaps

| Area | Current `provider@1.1.0` shape | Gap to resolve |
| --- | --- | --- |
| Content | `text`, `image(url)`, `file(uri)` | No canonical audio/video/structured content part, payload provenance or explicit unsupported-part result. |
| Request | model, messages, tools, generic params/metadata | No typed modality requirements, response format contract or provenance-bearing context references. |
| Response | string `content`, finish reason, tool calls, token usage | Cannot represent mixed text/media output without opaque metadata; no explicit refusal/partial-output semantics. |
| Tool calls | complete object arguments | Streaming partial JSON/tool-argument deltas have no stable canonical representation. |
| Stream | `start`, text `delta`, `tool-call`, `done`, `error` | No normalized usage update, content-part delta, explicit interruption, or stable event sequence metadata. |
| Usage | input/output/total tokens | No cache/reasoning/audio/image units, unit provenance, or estimated-vs-reported confidence. |
| Errors | message/category/retryable | Raw message/cause/details can carry provider response data or credentials; safe telemetry projection must be explicit. |
| Capabilities | model modality string arrays and booleans | No versioned capability detail, observation time, confidence or explicit unknown state. |

The existing runtime already provides request timeout/cancellation, model discovery, basic capability gates, normalized request events and a conformance kit. This evaluation must extend those foundations rather than duplicate them.

The subordinate provider specification already states the target event metadata (request ID, sequence, schema version and correlation). The gap described here is that the concrete v1.1 contract and runtime implementation do not yet fully model and enforce that target—not that the architecture has no stated requirement.

## 3. Options

### Option A — Continue extending flat v1.1 types

Add optional fields to `ProviderContentPart`, `ProviderResponse`, `ProviderStreamEvent` and `ProviderTokenUsage` as each feature arrives.

- **Advantages:** smallest changes; straightforward migration; low immediate implementation cost.
- **Disadvantages:** content, provenance and event metadata become scattered; future multimodal combinations are harder to validate; provider-specific fields tend to accumulate in generic metadata.
- **Assessment:** acceptable for isolated short-term fixes, weak as the long-term canonical boundary.

### Option B — Replace the provider surface with a fully enveloped event/content model

Introduce a new request/response schema, typed content-block graph, fully enveloped stream protocol and capability registry in one migration.

- **Advantages:** consistent model; strong provenance and sequencing; easier to evolve once complete.
- **Disadvantages:** broad migration across adapters, runtime, fixtures and tests; high risk of designing unused abstractions; compatibility burden is disproportionate to current implementation maturity.
- **Assessment:** defer. Do not make a broad breaking rewrite before real provider implementations demonstrate the required semantics.

### Option C — Additive hybrid (recommended for evaluation)

Keep the v1.1 API operational and introduce a versioned, typed canonical layer in additive slices:

1. Add typed content-part variants and a common source/provenance descriptor. Keep existing text/image/file forms as supported legacy variants during migration.
2. Add optional structured content to responses while retaining `content: string` as the compatibility projection for text-only consumers. Mixed content must never be silently flattened.
3. Add explicit stream delta/completion/error variants for content parts, tool-call argument fragments, usage updates and interruption. Keep legacy event variants accepted by the compatibility layer.
4. Add a common event envelope at the runtime boundary (request identity, monotonically increasing sequence, schema version and timestamp). Adapter-specific wire frame IDs remain private unless safely useful.
5. Add typed usage units and provenance; keep pricing and budget decisions outside Provider Adapter.
6. Add a safe failure projection for shared telemetry/events; raw causes remain local to the direct caller and are not serialized.
7. Version the provider contract additively (candidate minor version `1.2.0`, subject to compatibility-matrix verification). Keep v1.1 adapters working through explicit normalization.

- **Advantages:** supports evolution without a flag-day rewrite; separates canonical semantics from vendor protocols; creates testable migration boundaries.
- **Disadvantages:** temporary dual representation; requires careful validation to prevent contradictory legacy/new fields.
- **Assessment:** best balance of forward compatibility, delivery cost and migration risk.

## 4. Candidate canonical shapes (illustrative, not accepted API)

### 4.1 Content source and provenance

A content part should identify its semantic kind and a payload source/reference, not embed arbitrary provider JSON. Candidate source fields:

- `uri` or Nexus artifact reference (never assume a remote URL is safe to fetch).
- `mimeType`, optional byte size and content hash when known.
- provenance/source reference and extraction/transformation metadata where applicable.
- sensitivity/trust labels supplied by the owning Nexus subsystem, not inferred from provider claims.

Candidate content kinds: text, image, audio, video, file and structured data. Each kind must define required fields and whether it supports input, output or both. Large binary payloads remain referenced artifacts; the contract does not transport arbitrary byte arrays by default.

### 4.2 Tool-call streaming

Separate partial argument text from validated completed arguments:

- delta: stable call identity/index plus an argument-text fragment;
- completed: stable call identity, name and parsed object arguments;
- result: tool execution result remains a separate Agent/tool boundary and must not be conflated with a provider tool-call proposal.

The Provider Adapter never executes tools or grants permission.

### 4.3 Usage

Keep provider-reported usage separate from estimates. Candidate unit records include input, output, cached input, reasoning, audio and image units, each with an explicit unit name and numeric value. Record source/provenance and reported/estimated/unknown status. Currency, price-card version, reservation and reconciliation remain owned by Efficiency.

### 4.4 Stream event envelope

The runtime, not each vendor adapter, should own request correlation and event sequencing. Candidate envelope fields: schema version, request ID, sequence number, occurrence timestamp and typed payload. A terminal success, failure or interruption is explicit; abnormal EOF is never success. Sequence validation and terminal-event rules belong in the conformance suite.

### 4.5 Failure and telemetry

A direct caller may receive a detailed `ProviderError` with a cause for local handling. Shared events, logs and Diagnostics must use an allowlisted projection: stable error code, recognized category, retryability and generic safe message. Raw provider text, arbitrary details, causes and stacks are excluded unless a future redaction contract explicitly proves safe fields.

## 5. Compatibility and migration proposal

- Do not mutate existing v1.1 meanings.
- Add new optional types/fields first; do not make them required in the same release.
- Normalize legacy adapter output into the canonical internal representation at one boundary.
- When both legacy and new fields are supplied, define one authoritative representation and reject contradictory values deterministically.
- Preserve unknown optional extension data only in a clearly namespaced, size-bounded and untrusted field; never let it affect routing or policy by itself.
- Publish a compatibility matrix for Nexus runtime × provider contract × adapter version.
- Require conformance fixtures for old-only, new-only and mixed transitional adapters.
- A future removal of legacy fields requires a separate major-version decision and a migration window.

## 6. Required evaluation and acceptance tests

Before accepting the ADR, evaluate at least two real provider protocol families and the existing fixture/vendor adapters. Tests must cover:

1. v1.1 adapter compatibility and v1.2 candidate negotiation.
2. Mixed text/image/audio/video/file content preservation and explicit unsupported modality behavior.
3. Source/provenance retention without unsafe URL dereferencing or binary-size amplification.
4. Tool-call fragments split across arbitrary stream chunks; malformed and conflicting fragments fail safely.
5. Event ordering, monotonically increasing sequence, duplicate/out-of-order events, cancellation and exactly one terminal outcome.
6. Error-only frames, malformed frames and abnormal EOF (never a successful completion).
7. Provider-reported vs estimated usage, unknown units and absent usage.
8. Capability mismatch and stale/unknown capability observations.
9. Unknown extension fields, size limits and untrusted metadata.
10. Error message/cause/details redaction in logs, Diagnostics and shared events while preserving the direct caller's error.
11. Contract graph direction: provider contract imports shared primitives only; no Agent/Session/vendor SDK dependency.

## 7. Protocol evidence update

The repository now has a protocol-level comparison of OpenAI Chat Completions and Anthropic Messages in [`PROVIDER-PROTOCOL-VALIDATION-MATRIX.md`](./PROVIDER-PROTOCOL-VALIDATION-MATRIX.md). It separates four evidence levels: Level A (official specification review), Level B (synthetic raw-wire fixtures replayed through a real adapter), Level C (adapter conformance) and Level D (live integration against a credentialed endpoint). No Level D evidence was performed. Level A describes published vendor protocols, not Nexus compatibility, while Level B and C cover only the tested fixtures and adapter subset.

OpenAI Chat Completions has a production adapter (`vendor.openai-compatible`) in `packages/cli/src/providers/vendor-provider.ts`, plus a test-only raw-wire fixture harness (`packages/cli/test/provider-raw-wire-fixtures.test.ts`) that replays sanitized synthetic HTTP/SSE chunks through the real adapter. The harness is a Level B seam, not live-provider evidence; fake-fetch and conformance tests cover the documented adapter subset only. The adapter is explicitly Chat Completions-shaped and is not an OpenAI Responses adapter.

Anthropic Messages has an isolated, unregistered prototype: `packages/cli/src/providers/anthropic-messages-provider.ts` (provider id `anthropic.messages`, version `0.1.0`) with synthetic tests in `packages/cli/test/anthropic-messages-provider.test.ts`. It is not registered by default and is not production support or live integration. Its scope is limited by `provider@1.1.0`: text-only input/output, rejection of image/file input, thinking and other non-text response blocks, and prior assistant `tool_use`/`tool_result` history. Its tests cover the named SSE lifecycle, indexed `tool_use` JSON accumulation, stop-reason gating and cumulative cache-aware usage on synthetic fixtures, so they provide Level B evidence for the asserted cases and partial Level C evidence for those cases only. No Level D live-provider evidence exists, and synthetic fixtures must not be described as real API validation or as general Anthropic Messages support.

OpenAI Responses remains tracked as a separate future protocol surface. This evidence reinforces the need to preserve protocol-specific framing and content semantics at adapter boundaries. It does not select Option C, does not close `OPEN-PROVIDER-SCHEMA`, and leaves this document an evaluation draft.

## 8. Decision still required

This evaluation recommends Option C as the direction to validate, not as an accepted decision. The following details remain open until evidence is collected:

- Exact content-part variants and whether structured data is a first-class part or a constrained text format.
- URI/artifact reference semantics and which subsystem validates access.
- Exact stream event names, envelope ownership and compatibility mapping.
- Tool-call argument fragment identity and completion rules across provider protocols.
- Usage unit vocabulary and confidence/provenance representation.
- Contract version and migration schedule after compatibility tests.
- Capability taxonomy and freshness/confidence semantics.

**Do not mark `OPEN-PROVIDER-SCHEMA` accepted or begin broad routing enforcement based on this draft.** Small isolated fixes that preserve current semantics may proceed independently.
