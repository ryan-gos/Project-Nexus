# Project Nexus — Event Model and Message Bus Specification

> Logical event contract; broker, transport and persistence technology remain replaceable.

## 1. Event envelope

Every event contains eventId, eventType, schemaVersion, occurredAt, recordedAt, producer, aggregateType, aggregateId, aggregateVersion, sequence, correlationId, causationId, workspace/project scope, dataClassification and payload. Optional fields include trace context, actor and partition key.

Event IDs are globally unique within the declared system boundary. Aggregate sequence is monotonic per aggregate where ordering is guaranteed. Timestamps are diagnostic and do not replace sequence/version ordering.

## 2. Event categories

- Domain events: durable facts such as TaskCreated, RunCompleted or MemoryRecordCorrected.
- Integration events: facts published for external consumers after domain commit.
- Operational events: health, queue, provider and worker observations.
- Audit events: security-relevant actor/action/decision records with stricter retention and access.
- UI projection events: disposable notifications; never the sole source of truth.

Commands express intent; events express facts. A command may be rejected and therefore produce no success event.

## 3. Delivery semantics

Baseline delivery is at-least-once where supported. Consumers must be idempotent using eventId and aggregate version. Exactly-once side effects are not assumed. Outbox/inbox or equivalent transactional coordination should be used where database commit and event publication must remain consistent.

Consumers track checkpoints. Acknowledgement occurs only after durable processing. Poison events move to a bounded dead-letter/quarantine path with reason and replay controls. Replays preserve original event identity and mark replay metadata.

## 4. Ordering and concurrency

Ordering is guaranteed only within a declared aggregate/partition. Cross-aggregate ordering is not assumed. Consumers reject stale aggregate versions and detect sequence gaps. If a gap cannot be replayed, mark projection DEGRADED and reconcile from authoritative state.

Parallel consumers must not process conflicting mutations for the same aggregate concurrently unless optimistic concurrency protects the write.

## 5. Event catalogue

Minimum event families:
- Workspace: WorkspaceCreated, WorkspaceUpdated, WorkspaceArchived.
- Project: ProjectCreated, ProjectConfigurationChanged.
- Conversation: MessageAccepted, RunStarted, ContentDelta, ToolInvocationRequested, ToolInvocationResolved, RunCompleted, RunInterrupted.
- Agent/task: TaskCreated, TaskAssigned, TaskStateChanged, AttemptStarted, AttemptFinished, AgentHealthChanged.
- Workflow: WorkflowVersionPublished, WorkflowRunStarted, WorkflowNodeStateChanged, WorkflowRunFinished.
- Memory/knowledge: SourceAccepted, ExtractionFinished, MemoryCandidateCreated, MemoryRecordCommitted, ConflictDetected, DeletionRequested, DeletionPropagated.
- Provider/cost: ProviderHealthChanged, RouteSelected, ProviderRequestFinished, UsageRecorded, BudgetReserved, BudgetReconciled.
- Extension/security: ExtensionStateChanged, GrantCreated, GrantRevoked, ApprovalRequested, ApprovalResolved, PolicyDecisionRecorded.
- Git/governance: ChangeSetCreated, CheckRunChanged, ReviewSubmitted, MergeGateEvaluated, ContributionStateChanged.
- Platform: NodeHeartbeat, SyncConflictDetected, AlertRaised, BackupFinished, RestoreFinished.

Each event family requires a dedicated payload schema and privacy classification before implementation.

## 6. Schema evolution

Events are immutable historical facts. Additive optional fields are preferred. Consumers must declare supported schema ranges and behavior for unknown fields. Breaking changes use a new event type/version and explicit upcaster or translation path. Never reinterpret an old payload under new semantics.

## 7. Failure and recovery

Handle duplicate delivery, out-of-order delivery, consumer crash, poison event, broker outage, schema mismatch, checkpoint corruption and replay storms. Backpressure must bound memory and queue growth. Recovery replays from durable checkpoints and reconciles projections against authoritative aggregates.

## 8. Security and retention

Events are untrusted at consumer boundaries. Validate producer identity and schema. Minimize personal/sensitive data in payloads; use scoped references for protected content. Audit events have tamper-evident storage and restricted read access. Retention and deletion policies must account for legally/operationally required audit records without using event logs as an excuse to retain unrelated content indefinitely.

## 9. Acceptance criteria

Duplicate idempotency; sequence gap; stale aggregate version; outbox crash window; consumer crash before/after acknowledgement; poison event; replay; schema upgrade; unknown event; permission revocation; sensitive-field redaction; backpressure and reconciliation.
