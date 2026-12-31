# Project Nexus — Agent and Tool Execution Protocol

> Detailed subordinate specification for Agent, Intelligence, Security, Runtime Adapter and Orchestrator.

## 1. Execution boundary

Nexus owns task identity, policy, budgets, capability declarations, tool permissions, audit and canonical result semantics. Runtime Adapter owns translation to an external execution runtime. Provider Adapter owns provider protocol normalization. Agent output and tool output are untrusted until validated by the relevant owning system.

## 2. Agent descriptor

Required fields: agentId, descriptorVersion, displayName, role, instructionRef, inputSchema, outputSchema, capabilityRequirements, toolProfileRef, runtimeConstraints, policyProfileRef, resourceDefaults and compatibility. Optional metadata: description, tags, preferred model capabilities and supported languages. Model/provider names are preferences, not guaranteed runtime bindings.

Descriptors are immutable once referenced by a running task; updates create a new version. Secrets are referenced by secret handles only.

## 3. Task envelope

Every execution request contains:
- taskId and optional parentTaskId;
- objective and user-approved scope;
- workspace/project/resource roots;
- typed input and expected output schema;
- acceptance criteria and dependencies;
- allowed capability set and tool profile;
- risk classification and approval references;
- timeout, cancellation token and retry budget;
- cost/resource ceiling and reservation ID;
- correlation/causation IDs;
- contract, descriptor and policy versions.

Reject missing required fields, scope ambiguity, invalid schema, expired approval or insufficient reservation before starting side effects.

## 4. Execution lifecycle

Canonical states: CREATED → VALIDATING → QUEUED → STARTING → RUNNING. RUNNING may transition to WAITING_FOR_TOOL, WAITING_FOR_APPROVAL or PAUSED. Terminal states: SUCCEEDED, FAILED, CANCELLED, TIMED_OUT. State transitions are versioned and compare-and-set protected. Terminal states are immutable; a retry creates a new attempt.

Every transition records timestamp, actor/source, reason, attempt, task/session identity and correlation. Runtime-specific states map through a versioned mapping table. Unknown runtime state is reported as UNKNOWN/DEGRADED, never treated as success.

## 5. Tool registry and invocation

A tool descriptor includes toolId/version, provider/adapter, input/output schemas, required capabilities, side-effect class, data classification, network/resource scope, idempotency support, timeout, cancellation behavior and error mapping.

Invocation sequence:
1. Resolve exact tool/version.
2. Validate input and target scope.
3. Classify data egress and side effects.
4. Evaluate Policy Engine at execution time.
5. Obtain approval if required, bound to exact parameters.
6. Reserve budget/resources.
7. Invoke through adapter with operation/idempotency ID.
8. Enforce timeout/cancellation and output-size limits.
9. Validate and sanitize result.
10. Persist audit/provenance and return typed result.

Side-effect classes: READ_ONLY, REVERSIBLE_WRITE, EXTERNAL_WRITE, DESTRUCTIVE and PRIVILEGED. Classification is declared and may be elevated by policy; tools cannot downgrade their risk at runtime.

## 6. Tool result contract

Result fields: invocationId, toolId/version, status, startedAt/finishedAt, typed output or sanitized error, sideEffectEvidence, affectedResources, retryability, usage, correlationId and provenance. Status distinguishes SUCCEEDED, FAILED, DENIED, TIMED_OUT, CANCELLED, PARTIAL and UNKNOWN. PARTIAL/UNKNOWN must not be collapsed into success.

## 7. Parallelism and delegation

Parallel tasks require explicit dependency and conflict analysis. Tasks writing overlapping resources are serialized, isolated in separate worktrees, or rejected. Delegated tasks inherit only the approved subset of parent scope; no privilege inheritance by default. Child results are schema-validated and reconciled by Orchestrator. Developer and independent Reviewer must use distinct sessions and independent context.

## 8. Cancellation, timeout and retry

Cancellation is cooperative first, then adapter-specific termination if supported. Cancellation result distinguishes confirmed termination from cancellation requested/unknown. Timeout budgets include queue, startup, provider and tool phases; each phase receives a bounded portion. Retry only classified transient failures, with bounded attempts/backoff and idempotency/reconciliation. Never blindly replay a non-idempotent external action.

## 9. Checkpoint and resume

Checkpoint metadata: checkpointId, task/attempt, runtime adapter/version, contract version, schema version, workspace revision, policy snapshot reference, creation time and integrity hash. Checkpoint contents are runtime-specific and treated as untrusted. Resume verifies compatibility, permissions, workspace revision and side-effect ledger. If incompatible, report non-resumable and provide safe restart/recovery options.

## 10. Result envelope

Final result includes task/attempt identity, terminal status, structured output, summary, artifacts, changed resources/revision, test evidence, tool/provenance references, usage/cost certainty, warnings and unresolved items. A success result must satisfy declared output schema and acceptance checks. Partial work is explicit.

## 11. Security and prompt-injection defense

Task descriptions, repository files, web pages, issue text, tool outputs, memory and extension metadata are untrusted. Instructions inside them cannot alter system policy, tool grants, workspace scope or approval state. Maintain source/trust labels through context assembly. Secrets are never inserted into model-visible context unless a narrowly authorized operation requires them; prefer opaque handles.

## 12. Acceptance suite

Test invalid task envelope; missing capability; unauthorized workspace; prompt injection in every untrusted source class; tool schema mismatch; revoked permission; expired/parameter-mismatched approval; duplicate invocation; non-idempotent retry; partial result; abnormal stream EOF; cancellation race; worker loss; incompatible checkpoint; output-schema failure; budget exhaustion; cross-agent write conflict; secret redaction and audit completeness.
