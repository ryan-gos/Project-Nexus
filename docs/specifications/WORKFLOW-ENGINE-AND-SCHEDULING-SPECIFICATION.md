# Project Nexus — Workflow Engine and Scheduling Specification

## 1. Workflow definition

A workflow version is immutable after publication. Definition includes workflowId, version, input/output schemas, typed nodes, edges, execution policy, required capabilities, resource limits, retry policy and approval requirements. Draft edits create a new revision.

Node definitions include stable nodeId, nodeType/version, input mapping, output schema, timeout, retry policy, idempotency behavior, side-effect class, required capabilities and failure policy. Edges define dependency and conditional routing. Layout coordinates are not execution semantics.

## 2. Validation

Validate schema compatibility, missing inputs, unreachable nodes, cycles, unsupported node versions, capability availability, secret references, unsafe side effects, missing idempotency, unbounded loops and approval requirements. Cycles are rejected unless the workflow language explicitly supports bounded iteration with iteration limits.

## 3. Execution model

A run binds immutable workflow version, validated input, actor, scope, policy version, budget reservation and correlation IDs. Node states: PENDING, READY, RUNNING, WAITING_APPROVAL, RETRY_WAIT, SUCCEEDED, FAILED, SKIPPED, CANCELLED and UNKNOWN. Run states: QUEUED, RUNNING, WAITING, PAUSED, NEEDS_ATTENTION, HUMAN_REQUIRED, SUCCEEDED, FAILED, CANCELLED and TIMED_OUT.

State changes are durable and versioned. Scheduler dispatches only nodes whose dependencies and policy prerequisites are satisfied. Independent nodes may run concurrently within configured limits. NEEDS_ATTENTION and HUMAN_REQUIRED are intervention states, not successful terminal states; they remain unresolved until an authorized operator resolves or cancels the run.

## 4. Scheduling and fairness

Scheduling considers priority, dependency readiness, deadlines, resource availability, risk, budget and workspace quotas. Prevent starvation with aging/fair-share policy. High-priority work cannot bypass security or budget gates. Concurrency is bounded globally and per workspace/provider/agent/node.

## 5. Retry and idempotency

Retry policy declares eligible error classes, max attempts, backoff, jitter and total deadline. Side-effecting nodes require idempotency key or reconciliation strategy. Retry never assumes an unknown external result did not occur. Non-retryable failures propagate according to node failure policy.

## 6. Pause, resume and cancellation

Pause prevents new nodes from starting and asks active nodes to stop at safe boundaries. Resume revalidates workflow version, permissions, budget, capabilities and external resource state. Cancellation is scoped to exact run and records whether active side effects were confirmed stopped or remain unknown.

## 7. Compensation and sagas

For multi-step external effects, define optional compensating actions with explicit semantics and authorization. Compensation is not guaranteed rollback; it is a new side effect and must be audited. A failed compensation moves the run to NEEDS_ATTENTION; if policy or risk requires human intervention, it moves to HUMAN_REQUIRED.

## 8. Data and secret flow

Node inputs/outputs are typed references. Sensitive values are tagged and flow only to nodes/providers permitted by policy. Secret handles are resolved at execution boundary, not embedded in workflow definitions or logs. Output retention is declared per workflow.

## 9. Observability

Record run/node IDs, workflow version, queue/start/end times, attempt, state transitions, resource usage, policy decisions, approval references, sanitized errors and output provenance. Progress derives from completed/ready/blocked nodes, not arbitrary percentages.

## 10. Acceptance criteria

Invalid graph; cycle; unknown node type; capability loss; concurrent dependency scheduling; starvation; duplicate dispatch; timeout; retry storm; non-idempotent side effect; pause/resume after version change; cancellation uncertainty; compensation failure; budget exhaustion and secret-flow denial.
