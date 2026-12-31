# Project Nexus — Orchestrator and Session Manager Specification

## 1. Ownership

Orchestrator owns task decomposition, dependency planning, assignment, scheduling decisions, result aggregation, conflict coordination and workflow-level recovery. Session Manager owns runtime session identity, lifecycle, attachment, event cursor, health, checkpoint references and cleanup. Runtime Adapter performs runtime-specific operations. These responsibilities must remain distinct.

## 2. Orchestration plan

A plan contains planId/version, parent task, objective, acceptance criteria, child tasks, dependencies, write/resource scopes, agent role requirements, capability requirements, risk, budgets, deadlines and integration strategy. Plan versions are immutable once execution begins; replanning creates a new version with rationale.

## 3. Decomposition and assignment

Decompose only when tasks have independently verifiable outputs and clear boundaries. Each child receives minimum necessary context, explicit input/output schema, allowed paths, acceptance tests and resource ceiling. Assignment matches role, capability, runtime availability, policy, budget and current load. Model/provider preference is not a guarantee.

## 4. Scheduling and dependencies

Use a dependency DAG. Reject cycles and unresolved dependencies. Dispatch ready tasks within global, workspace, provider and node concurrency limits. Detect overlapping write sets; serialize or isolate conflicting work. Fairness prevents one project from monopolizing workers.

## 5. Session lifecycle

Session Manager canonical states: NEW, STARTING, ACTIVE, IDLE, WAITING, PAUSING, PAUSED, RECOVERING, TERMINATING, TERMINATED, FAILED and UNKNOWN. State transitions are versioned. Nexus session ID is distinct from runtime session ID. Runtime loss does not erase task state.

## 6. Session attachment and recovery

Attach validates workspace binding, runtime adapter compatibility, authorization and event cursor. Reconnect replays events or reconciles authoritative state. Checkpoint/resume is capability-gated. If runtime session cannot resume, report limitation and create a new attempt only after side-effect reconciliation.

## 7. Inter-agent communication

Messages are typed task artifacts, questions, status events or review findings. Every message has sender/recipient session, task, schema version, correlation and provenance. Do not share entire private contexts by default. Delegated context is scoped and sanitized. Agent-to-agent messages are untrusted input to the receiver.

## 8. Result aggregation and integration

Validate child result schemas and acceptance evidence. Aggregate only verified outputs. Conflicting artifacts are isolated and routed to integration/review. Parent task succeeds only when required children and integration checks satisfy criteria. Partial completion is explicit.

## 9. Reassignment and failure

Reassignment records reason, prior attempt, artifacts, side effects, remaining budget and new scope. Do not run duplicate writers concurrently. Failed sessions release resources and reconcile external effects. Retry limits and escalation prevent infinite loops.

## 10. Acceptance criteria

DAG cycle; worker unavailable; duplicate dispatch; session ID remapping; reconnect replay; stale event; overlapping write set; reviewer/developer isolation; partial child failure; reassignment; incompatible checkpoint and parent completion gating.
