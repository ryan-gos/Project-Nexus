# Project Nexus — Observability and Reliability Specification

## 1. Signals

Collect structured logs, metrics, traces and durable audit events. Logs explain discrete events; metrics quantify behavior; traces connect operations; audit records prove security-relevant decisions. Do not use logs as the sole source of durable domain state.

## 2. Correlation

Propagate requestId, taskId, attemptId, sessionId, workflowRunId, toolInvocationId, nodeId and correlation/causation IDs where applicable. External IDs are mapped without leaking credentials. Trace sampling must preserve security incidents and critical failures according to policy.

## 3. Minimum metrics

- Availability/readiness and dependency health.
- Request rate, latency percentiles and error categories.
- Queue depth, oldest task age, dispatch delay and worker saturation.
- Provider success/rate-limit/timeout and fallback rate.
- Runtime session start/cancel/recovery outcomes.
- Workflow run/node duration and failure rate.
- Ingestion extraction coverage, index lag and retrieval latency.
- Sync lag, conflict count and failed operations.
- Budget reservation/reconciliation drift and unknown-cost count.
- Storage growth, backup age, restore verification and migration duration.
- Extension crashes, permission denials and security holds.

## 4. SLO framework

Each critical journey defines service-level indicator, target, measurement window, exclusions, owner and error-budget policy. Targets are established from measured baseline and user expectations; do not invent universal percentages before production evidence. Separate internal component health from end-to-end user journey success.

## 5. Alerting

Alerts are actionable, deduplicated, severity-classified and routed to an owner/runbook. Avoid alert storms. Critical security events bypass ordinary sampling. Every alert includes scope, first-seen time, evidence, impact estimate and safe mitigation guidance.

## 6. Reliability patterns

Use bounded timeouts, retries with jitter, circuit breakers, bulkheads, backpressure, idempotency, durable queues and graceful degradation. Retries must be operation-aware. A degraded dependency cannot silently turn incomplete output into success.

## 7. Recovery objectives

Define RPO/RTO per data class and deployment profile. Test backup restore, node failover, queue replay and adapter replacement. Recovery procedures preserve audit and reconcile in-flight side effects.

## 8. Privacy

Apply field-level redaction and retention. Avoid recording prompts, files, tokens or secrets by default. Access to sensitive diagnostic data is separately authorized and audited.

## 9. Acceptance criteria

Trace propagation; cardinality control; secret redaction; alert deduplication; queue backpressure; provider outage; retry storm prevention; stale health; restore drill; SLO calculation and incident audit.
