# Project Nexus — Provider Registry, Routing and Cost Governance

> Detailed subordinate specification for Provider Adapter, Intelligence, Efficiency, Security and Monitor.
> OmniRoute is optional and replaceable. Nexus owns provider governance.

## 1. Provider registry

A provider record contains providerId, display metadata, adapterId/version, endpoint profile, authentication reference, supported regions, data handling classification, status, health history and configuration version. Credentials are secret references; never store raw keys in registry records or logs.

A model record contains providerId, providerModelId, canonicalModelId where mapping is reliable, modalities, context/output limits, tool/function support, structured output, streaming, reasoning/effort variants where exposed, rate/quota metadata, availability and pricing reference. Unknown or unverified capabilities remain unknown.

Registry states: DISCOVERED, CONFIGURED, VALIDATING, HEALTHY, DEGRADED, UNAVAILABLE, DISABLED and QUARANTINED. Health is based on timestamped probes and observed requests; stale health becomes UNKNOWN.

## 2. Capability normalization

Normalize provider-specific metadata into a versioned capability vocabulary. Preserve original raw metadata reference and adapter mapping version. Capability claims have source, observation time and confidence. Do not infer image/audio/tool support from model names alone.

Required capability matching includes modality, context, structured output, tool calling, streaming, latency envelope, region/data policy and any task-specific requirement. A route is invalid if any hard requirement is unmet.

## 3. Routing request and decision

Routing request includes task class, required capabilities, quality constraints, context size estimate, data classification, permitted regions/providers, budget reservation, latency target, user preferences and policy context.

Routing pipeline:
1. Validate request and authority.
2. Filter providers/models by hard capability and data-policy constraints.
3. Remove disabled, quarantined or unhealthy candidates according to freshness policy.
4. Estimate cost/latency with explicit confidence.
5. Rank remaining candidates using configured objective and user preferences.
6. Reserve budget/quota atomically.
7. Record decision and selected route.
8. Revalidate availability before dispatch when decision age exceeds threshold.

Decision record includes candidate set, exclusion reasons, score dimensions, selected provider/model/adapter, pricing version, reservation, policy version and timestamp. Do not expose secret or sensitive ranking internals unnecessarily.

## 4. Fallback, retry and circuit breaker

Fallback is a new route decision, not a blind endpoint substitution. Re-check capability, privacy, region, budget and policy. Preserve task semantics; if no equivalent route exists, fail clearly.

Retry classification distinguishes transient network, rate limit, overload, provider unavailable, authentication/configuration, invalid request, policy denial, protocol violation and unknown. Retry transient errors only within bounded count/time/budget. Honor retry-after where trustworthy.

Circuit breaker states: CLOSED, OPEN, HALF_OPEN. Track failure window, threshold, open duration and probe budget. Health recovery requires successful probes/requests. Do not allow synchronized retry storms; use jitter and concurrency limits.

## 5. Streaming contract

Provider Adapter emits normalized events: response.started, content.delta, tool_call.delta/completed, usage.updated, response.completed, response.failed and response.interrupted. Events carry request ID, sequence, schema version and correlation. Chunk boundaries may split protocol frames; parsers buffer until a complete frame. A valid terminal event is required for success. Error frames without text payload remain errors. Abnormal EOF is interrupted, not completed.

## 6. Usage and pricing ledger

Usage record: operationId, provider/model, request/response identifiers, input/output/cache units where supplied, unit names, currency, rate-card ID/version, estimated/actual/unknown status, confidence, timestamp, workspace/project/task/session attribution and correlation. Provider-reported usage and Nexus estimates are stored distinctly.

Pricing record includes source URL/reference, observedAt, effective period, currency, unit definitions, tier/discount assumptions and verification status. Missing price is UNKNOWN, not zero. Currency conversion records exchange-rate source/time.

## 7. Budget reservations

Budget scopes: account, workspace, project, workflow, task, session, agent and provider. Reservation includes amount/currency, scope, expiry, policy, operation and state. Atomic reservation prevents concurrent overspend. States: RESERVED, PARTIALLY_CONSUMED, RECONCILING, RELEASED, EXHAUSTED, EXPIRED and DISPUTED.

Hard limit blocks dispatch if no safe reservation exists. Soft limit may warn or request approval. Actual usage reconciles reservation; unused balance is released. Unknown costs follow conservative configured policy and must not be represented as precise remaining budget.

## 8. OmniRoute integration

OmniRoute is an optional Provider Adapter/backend integration. It may supply aggregation, protocol conversion, routing, fallback, load balancing, health or cost metadata. Nexus must retain its own Provider Registry, route policy, capability matching, budget enforcement, retry/circuit-breaker governance, audit and observability. Disabling/replacing OmniRoute must not remove those core functions.

## 9. Acceptance suite

Capability mismatch; stale health; provider outage; rate limit; malformed/fragmented stream; error-only event; abnormal EOF; unsupported multimodal content; invalid pricing; currency mismatch; concurrent budget reservation; fallback privacy violation; circuit-breaker recovery; OmniRoute unavailable; credential rotation/revocation; usage reconciliation and attribution.
