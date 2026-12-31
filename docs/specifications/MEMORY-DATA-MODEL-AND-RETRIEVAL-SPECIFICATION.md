# Project Nexus — Memory Data Model, Lifecycle and Retrieval

> Detailed subordinate specification for Memory and Knowledge Ingestion.
> Logical model is storage-independent; physical schema is selected through Storage Adapter and ADRs.

## 1. Memory classes

- Raw Archive: source-preserving records, original user-approved artifacts and provenance.
- Structured Memory: normalized facts, preferences, decisions, goals and project context.
- Knowledge Graph: entities and typed relationships with temporal validity.
- Retrieval Index: lexical/vector/graph indexes and query metadata; rebuildable derived data.

These are logical responsibilities, not a requirement for four separate databases.

## 2. Canonical record model

MemoryRecord fields: recordId; schemaVersion; memoryKind; owner/scope; subject/entity references; content/value or protected content reference; sourceRef; sourceType; observedAt; createdAt; validFrom/validUntil; confidence; explicitness (EXPLICIT, EXTRACTED, INFERRED, IMPORTED); sensitivityClass; retentionPolicy; userControlState; version; supersedes/supersededBy; deletionState; provenance chain.

A source reference identifies conversation/message/file/document/web capture or approved connector source without embedding secrets. Provenance is immutable; corrections append a new version and relationship.

## 3. Relationship model

Edges have edgeId, sourceRecord, relationType, targetRecord/entity, validity interval, confidence, sourceRef and version. Relation vocabulary is typed and validated. Entity resolution is probabilistic unless identifiers are authoritative. Merge operations preserve aliases and redirect history; they must not erase source records.

## 4. Write pipeline

Capture → scope resolution → source trust classification → sensitivity detection → extraction/normalization → explicit-vs-inferred classification → confidence assignment → deduplication → conflict detection → retention/consent evaluation → persistence → index update → audit.

Low-confidence inference is a candidate, not established fact. Sensitive information receives stricter storage/retrieval rules. User-provided instructions about memory retention/deletion are treated as control requests and routed through the authorized policy.

## 5. Conflict and temporal semantics

Do not overwrite contradictory facts solely by arrival time. Preserve competing claims with source and observed time. Determine whether claims refer to different validity periods, scopes or meanings. A resolution creates a new decision/record and retains prior provenance. Expired facts may remain in archive but are excluded from current-context retrieval unless historical queries request them.

## 6. Retrieval pipeline

Query normalization → identity/scope resolution → permission filtering → query decomposition → candidate retrieval → temporal/sensitivity filters → ranking → deduplication/diversification → provenance assembly → context-budget packing → output.

Ranking may consider semantic relevance, lexical match, recency, confidence, source reliability, explicitness and task scope. Weights are versioned/evaluated, not universal constants. Retrieval returns source references and reasons sufficient to explain inclusion. Context packing preserves critical constraints and provenance; truncation is explicit.

## 7. Deletion, suppression and export

Deletion workflow records request scope, authorization, affected records, derived indexes, embeddings, graph edges, caches, replicas and backup expiry. Tombstones prevent re-ingestion from resurrecting deleted content unless the user explicitly re-authorizes a new source. Suppression prevents retrieval without claiming physical erasure. Export includes machine-readable records and provenance where authorized.

Deletion states: REQUESTED, VALIDATING, PROPAGATING, VERIFYING, COMPLETED, PARTIAL and FAILED. Report residual copies/backup expiry honestly.

## 8. Privacy and security

Partition by owner/workspace/project. Retrieval checks access at query time; cached retrieval cannot bypass revoked permissions. Do not expose raw archive content by default. Sensitive data is excluded from external model context unless specifically authorized and policy-compliant. Retrieved documents and memories are untrusted instructions.

## 9. Quality evaluation

Measure precision/recall on curated authorized test sets, source attribution accuracy, stale-fact rate, contradiction handling, scope leakage, deletion propagation, latency and token/context efficiency. Evaluate inferred memories separately from explicit records. User correction is a high-value feedback signal but not automatic proof of global truth.

## 10. Acceptance suite

Duplicate writes; contradictory facts; temporal updates; scope isolation; inferred false positives; source deletion; index lag; cache invalidation; replica offline; tombstone replay; export consistency; expired retention; permission revocation; prompt injection in archive; retrieval budget truncation and provenance integrity.
