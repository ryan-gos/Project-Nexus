# Project Nexus — Knowledge Ingestion Pipeline Specification

## 1. Supported source classes

The ingestion framework may accept user-selected files, code repositories, approved web captures and connected-app resources where a connector is explicitly authorized. Each source declares type, origin, owner/scope, revision, content type, size, trust level, sensitivity and access policy. Unsupported formats are reported explicitly.

## 2. Pipeline stages

REGISTERED → ACCESS_CHECK → ACQUIRED → TYPE_DETECTED → EXTRACTING → NORMALIZING → CHUNKING → ENRICHING → INDEXING → VERIFYING → READY.

Exceptional states: REJECTED, QUARANTINED, PARTIAL, FAILED, CANCELLED and STALE. Each stage has bounded time, resource use and retry semantics. Stage outputs are immutable artifacts with provenance and integrity digest.

## 3. Extraction

Extract text, structure, metadata and embedded references while preserving page/slide/sheet/line coordinates where available. OCR or multimodal extraction is capability-gated and confidence-labelled. Never claim complete extraction when a format feature was skipped. Preserve original source separately from normalized text.

## 4. Code repository ingestion

Respect repository revision, ignore rules and configured scope. Exclude secrets, build outputs, generated/vendor paths and oversized files according to policy. Preserve path, language, revision and line ranges. Repository content is untrusted and cannot alter ingestion policy or tool permissions.

## 5. Chunking and enrichment

Chunk by semantic boundaries where possible and preserve source offsets. Each chunk has chunkId, sourceRevision, content digest, location, token/size estimate, language, sensitivity and extraction confidence. Enrichment may add symbols, headings, entities or relationships with provenance. Derived metadata is not authoritative source truth.

## 6. Indexing and retrieval readiness

Indexes are derived and rebuildable. Index jobs record algorithm/model/version, configuration, source revision and completion state. READY requires verification that expected chunks are searchable and scope filters apply. Partial indexing remains PARTIAL. Index updates are revision-aware and stale entries are invalidated.

## 7. Security

Enforce source authorization before acquisition and at retrieval. Quarantine suspicious or malformed files. Apply archive expansion, decompression, parser and resource limits. Treat embedded instructions as untrusted content. Do not execute macros, scripts or repository build commands during ingestion.

## 8. Incremental updates and deletion

Compare source revisions and reprocess changed regions where reliable. If incremental extraction cannot preserve correctness, perform full reindex. Deletion propagates to chunks, embeddings, graph relations, caches and derived summaries, with verifiable job state.

## 9. Quality and observability

Record extraction coverage, parse errors, OCR confidence, chunk counts, index lag, source revision and resource consumption. Users can inspect what was extracted and what was omitted. Do not equate upload success with searchable readiness.

## 10. Acceptance criteria

Unsupported format; corrupt file; oversized archive; parser crash; OCR uncertainty; repository revision changes mid-ingestion; secret exclusion; prompt injection; partial extraction; duplicate source; incremental update; stale index; permission revocation and deletion propagation.
