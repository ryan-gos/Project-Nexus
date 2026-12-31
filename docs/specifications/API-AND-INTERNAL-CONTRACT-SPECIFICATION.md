# Project Nexus — API and Internal Contract Specification

> Implementation-oriented contract baseline. Transport and framework choices remain ADR-controlled.

## 1. Contract principles

All externally consumed APIs are versioned, typed, documented and validated at trust boundaries. Internal modules communicate through declared ports/contracts, not private implementation imports. A contract defines owner, purpose, schema version, compatibility policy, authorization, idempotency, timeout, error vocabulary and observability fields.

Use additive evolution by default. Removing/renaming fields, changing meaning, tightening validation incompatibly or changing authorization semantics is breaking. Unknown fields follow the contract's explicit policy: reject for security-sensitive commands; preserve/ignore only where forward compatibility is safe. Never silently coerce ambiguous values.

## 2. Common request envelope

A command request SHOULD carry requestId, contractVersion, actor identity, workspace/project scope, correlationId, causationId, issuedAt, deadline/timeout, idempotencyKey and typed payload. Authentication context is established by the trusted gateway; callers cannot self-assert privileged actor attributes.

Read queries may use cursor pagination with stable ordering. Mutations require explicit target identity and expectedVersion where concurrent updates are possible. Large payloads use references with content type, size, integrity digest and access scope rather than unbounded inline data.

## 3. Common response envelope

Responses include requestId, outcome, contractVersion, serverTime, correlationId and typed result or normalized error. Mutation responses distinguish accepted/pending from completed. A timeout after dispatch yields UNKNOWN until reconciled; it must not be reported as failure if the side effect may have happened.

## 4. Error model

Canonical error fields: code, category, message, retryable, retryAfter, fieldErrors, correlationId and safeDetails. Categories include VALIDATION, AUTHENTICATION, AUTHORIZATION, NOT_FOUND, CONFLICT, RATE_LIMITED, UNAVAILABLE, TIMEOUT, CANCELLED, UNSUPPORTED, INTEGRITY, POLICY_DENIED and INTERNAL.

Error messages are safe for users. Stack traces, secrets, provider raw bodies and sensitive request content remain in access-controlled diagnostics with redaction. Retryability is explicit and operation-aware.

## 5. API surface inventory

The following logical resources define the minimum API surface; actual route names are implementation decisions recorded in API ADRs.

| Domain | Operations |
| --- | --- |
| Identity and access | inspect identity, list grants, request/revoke grant, inspect policy decision |
| Workspaces | list/create/open/update/archive workspace, inspect membership and scope |
| Projects | list/create/open/update project, inspect repository/context configuration |
| Conversations | create/list/read conversation, append message, edit permitted message, cancel run |
| Runs and tasks | submit/get/list/cancel/retry task, inspect attempts, retrieve result/artifacts |
| Agents | list/get descriptors, register/version/disable descriptor where authorized |
| Tools | list capabilities, inspect tool, invoke through governed execution path |
| Workflows | create/version/validate/publish/run/pause/resume/cancel and inspect run |
| Memory | query/inspect/correct/suppress/export/request deletion under policy |
| Providers | list/configure/test providers, inspect models/capabilities/health |
| Routing and budgets | preview route, inspect decision, reserve/reconcile budget, inspect ledger |
| Extensions | catalogue/install/enable/disable/update/uninstall, inspect grants |
| Knowledge ingestion | submit source, inspect extraction/index job, retry supported stages |
| Developer/Git | inspect worktree/diff/checks/PR and request authorized operations |
| Monitor | health, metrics, logs/events and alert acknowledgement |
| Governance | issue/PR intake, triage, review records, merge-gate evaluation |
| Administration | settings, policy versions, compatibility and audit queries |

## 6. Authorization contract

Authorization is evaluated server-side for every read and mutation. Inputs include actor, action, resource, scope, data classification, environment, policy version and risk. Decisions are ALLOW, DENY or REQUIRE_APPROVAL with reason codes and obligations. UI visibility is not authorization.

Resource scopes form an explicit hierarchy but inheritance is deny-by-default for privileged capabilities. Delegation carries only an explicitly selected subset. Revocation is checked at execution time and invalidates outstanding grants/approvals as defined by policy.

## 7. Idempotency and concurrency

Mutation APIs define idempotency support and retention window. Repeated idempotency keys with identical semantic payload return the original outcome; key reuse with a different payload is a conflict. Optimistic concurrency uses expectedVersion/ETag. Conflict responses include current version reference where safe.

## 8. Streaming APIs

Streaming contracts define event schema/version, sequence, terminal-event semantics, heartbeat, reconnect cursor and maximum frame/payload size. Clients must tolerate arbitrary transport chunk boundaries. A stream is complete only after a valid terminal event. Reconnect deduplicates by event ID/sequence; gaps trigger replay or explicit incomplete status.

## 9. Contract artifacts and governance

Each contract has a machine-readable schema where appropriate, human-readable description, owner, examples, compatibility tests and changelog. Breaking changes require a new major contract version, migration guide and deprecation window. Contract tests run provider/runtime adapters and internal consumers against supported versions.

## 10. Acceptance criteria

Validate malformed and oversized payloads; unknown contract versions; unauthorized scope; revoked grants; duplicate idempotency keys; conflicting payload reuse; stale expectedVersion; timeout after side effect; retry-after handling; error redaction; stream chunk fragmentation; event replay; schema compatibility and deprecation warnings.
