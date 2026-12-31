# Project Nexus — Synchronization and Conflict Resolution Specification

## 1. Scope and invariants

Sync coordinates authorized state across clients and nodes. It is not a replacement for domain ownership or transaction guarantees. Every synchronized entity declares owner, scope, version, merge policy, conflict policy, deletion semantics and sensitivity. Local replicas are projections unless explicitly designated authoritative.

## 2. Sync envelope

A sync operation includes operationId, entityType/id, sourceNode, targetNode, baseVersion, sourceVersion, operationType, payload/reference, schemaVersion, createdAt, actor, scope, idempotencyKey and correlationId. Sensitive payloads use protected references.

## 3. Entity sync classes

- Immutable append-only records: replicate by identity; deduplicate.
- Versioned mutable records: optimistic concurrency and conflict detection.
- Derived indexes/cache: rebuild from authoritative sources; never merge as truth.
- Secrets/credentials: do not sync by default; use dedicated secure provisioning.
- Runtime session state: sync only when adapter declares portability.
- User-authored content: preserve concurrent edits; never silently overwrite.

## 4. Conflict strategies

Policies may be SERVER_WINS, CLIENT_WINS, LAST_WRITE_WINS, FIELD_MERGE, CRDT or MANUAL_REVIEW, but each must be explicitly selected per entity and justified. Last-write-wins is prohibited for security grants, approvals, budget ledgers, audit records and user content where it could lose intent. Time alone is not a reliable conflict resolver.

Conflict record contains both versions, base version, source metadata, detectedAt, policy, decision, resolver and audit reference. Manual conflicts remain visible until resolved.

## 5. Tombstones and deletion

Deletion propagates as a versioned tombstone with scope and causal metadata. Replicas must not resurrect tombstoned content from stale peers. Tombstone retention exceeds the maximum supported offline window or uses explicit peer checkpoint acknowledgement.

## 6. Offline and reconnect

Offline changes are queued with bounded storage and explicit pending state. Reconnect authenticates node, verifies compatibility, exchanges cursors, detects gaps, downloads authorized changes and submits local operations through normal policy. Expired permissions are not revived by queued operations. Unknown outcomes are reconciled before replay.

## 7. Ordering and idempotency

Use per-entity versions/causal metadata where supported. Duplicate operation IDs are idempotent. Out-of-order updates are buffered or rejected until missing predecessors are fetched. Cross-entity atomicity is not assumed.

## 8. Security and privacy

Authenticate nodes and bind operations to authorized scopes. Apply data classification and residency policy before replication. Revocation blocks future sync and initiates configured local cache handling. Do not replicate secrets, private memory or workspace files beyond granted scope.

## 9. Acceptance criteria

Concurrent edit; offline queue overflow; permission revoked while offline; stale update; duplicate operation; missing cursor; tombstone resurrection; node clock skew; schema mismatch; partial sync; manual conflict resolution and compromised node revocation.
