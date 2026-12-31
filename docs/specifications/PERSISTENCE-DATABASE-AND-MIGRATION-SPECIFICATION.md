# Project Nexus — Persistence, Database and Migration Specification

> Logical persistence contract. Physical database, vector index and broker choices require measured ADRs.

## 1. Storage ownership

Each domain system owns its logical entities, invariants and migration definitions. Storage Adapter owns backend-specific persistence mechanics. Cross-domain writes use explicit application services/contracts; modules must not write another domain's tables directly.

Do not force all data into one universal schema. Separate transactional records, large artifacts, append-only audit, derived search/vector indexes, caches and secrets according to lifecycle and security requirements.

## 2. Logical entity inventory

| Domain | Core entities |
| --- | --- |
| Identity/Security | Principal, CredentialReference, Grant, Policy, PolicyDecision, Approval, AuditRecord |
| Workspace | Workspace, Membership, ResourceScope, Project, ProjectSource |
| Conversation | Conversation, Message, ContentBlock, Run, RunAttempt, AttachmentReference |
| Agent/Orchestration | AgentDescriptor, Task, TaskDependency, Assignment, Session, SessionEvent, CheckpointReference |
| Tooling | ToolDescriptor, ToolInvocation, ToolResult, CapabilityGrant |
| Workflow | Workflow, WorkflowVersion, WorkflowNode, WorkflowEdge, WorkflowRun, NodeRun |
| Memory | MemoryRecord, MemoryRelation, SourceRecord, Conflict, DeletionRequest, RetrievalFeedback |
| Provider | Provider, Model, CapabilitySnapshot, RoutePolicy, RouteDecision, HealthObservation |
| Efficiency | PriceRecord, UsageRecord, Budget, BudgetReservation, Reconciliation |
| Extension | Extension, ExtensionVersion, Dependency, PermissionManifest, Installation |
| Knowledge | IngestionJob, ExtractionArtifact, Chunk, IndexJob, SourceRevision |
| Developer/Git | RepositoryBinding, Worktree, ChangeSet, CheckRun, ReviewRecord, MergeGate |
| Platform | Node, SyncCursor, SyncOperation, ConflictRecord, BackupRecord, Alert |

This is a logical inventory, not a final physical schema or commitment to one table per entity.

## 3. Common record metadata

Durable entities SHOULD include id, schemaVersion, createdAt, updatedAt, version, owner/scope, status and provenance reference where relevant. Use opaque stable IDs; do not encode mutable names or secrets into identifiers. Timestamps use a documented UTC representation. Version increments on every semantic mutation.

## 4. Constraints and indexes

Define primary keys, foreign keys, uniqueness, check constraints and indexes from actual query patterns. Enforce tenant/workspace scope in query predicates and, where supported, database policy. Unique idempotency keys are scoped by actor/operation. Indexes must be justified by read/write workload and reviewed for sensitive metadata leakage.

## 5. Transactions and consistency

Declare transaction/isolation guarantees per operation. Use atomic transactions for state transitions, budget reservation and idempotency ledger updates. Cross-system workflows use outbox/saga/reconciliation rather than pretending distributed ACID exists. Long-running operations are represented by durable state machines, not long-held database transactions.

## 6. Migrations

Each migration has ordered version, owner, checksum, preconditions, forward operation, postconditions and rollback/forward-fix strategy. Production migrations must be restart-safe and observable. Prefer expand-migrate-contract:
1. Add compatible schema.
2. Deploy readers/writers supporting old and new forms.
3. Backfill in bounded batches with checkpoint.
4. Verify counts/invariants.
5. Switch reads/writes.
6. Remove obsolete schema only after compatibility window and explicit approval.

Destructive migrations require backup verification and human approval. Never run untrusted PR migration scripts with production credentials.

## 7. Backup and restore

Define RPO/RTO per data class. Backups are encrypted, integrity-checked and access-controlled. Test restoration into an isolated environment. A backup is not considered valid until restore verification succeeds. Include metadata/index rebuild plans and key-recovery dependencies. Record restore point and post-restore consistency checks.

## 8. Retention and deletion

Retention is data-class-specific. Deletion covers primary records, replicas, caches, search/vector indexes and derived artifacts according to policy. Use tombstones/checkpoints to prevent stale replicas from resurrecting deleted data. Backup expiry and immutable audit retention are disclosed accurately.

## 9. Performance and capacity

Measure transaction latency, query plans, index growth, write amplification, lock contention, backup duration and restore duration. Capacity plans include active users, concurrent sessions, event rate, artifact size and retention. Avoid hard-coded scale assumptions before workload measurement.

## 10. Acceptance criteria

Concurrent version update; unique constraint race; partial migration; restart mid-backfill; rollback/forward-fix; disk full; corrupt page/index; backup integrity; restore verification; tenant-scope query; deletion propagation; stale replica and idempotent writes.
