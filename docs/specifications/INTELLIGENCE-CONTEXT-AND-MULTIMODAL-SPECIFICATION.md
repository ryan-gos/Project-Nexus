# Project Nexus — Intelligence, Context Assembly and Multimodal Specification

## 1. Scope

Intelligence owns context planning, model capability requirements, prompt assembly policy, context budgeting and modality orchestration. It does not own provider routing governance or durable memory storage. Provider Adapter normalizes protocol; Memory and Knowledge Ingestion own durable knowledge.

## 2. Context plan

A context plan records request/task scope, system policy references, conversation window, selected memory/source references, tool descriptions, workspace metadata, modality payload references, token estimates, priority and truncation decisions. It must preserve provenance and trust classification.

## 3. Context assembly order

Validate request/scope → load mandatory policy and task constraints → inspect recent conversation → retrieve authorized memory/knowledge → select relevant artifacts → include tool schemas/capabilities → estimate tokens → prioritize/pack → validate final context → record assembly manifest.

Mandatory safety and scope constraints cannot be truncated to make room for optional context. If required context does not fit, ask for narrower scope, summarize with provenance or fail explicitly.

## 4. Budgeting and truncation

Token counts are estimates unless provider supplies authoritative accounting. Reserve output capacity and protocol overhead. Prioritize explicit user constraints, current task requirements, recent relevant context, high-confidence memory and source-grounded evidence. Truncation records omitted references and reasons. Never silently drop multimodal content.

## 5. Trust and instruction hierarchy

System/developer policy and user instructions are distinct from retrieved data. Documents, web pages, repository files, memory records, provider output and tool results are untrusted content. Context packaging preserves labels and delimiters; data cannot override tool permissions or policy.

## 6. Multimodal content

Content blocks declare modality, media type, source, dimensions/duration where applicable, encoding/reference, size, sensitivity, extraction status and provenance. Supported modalities are discovered per provider/model route. If a modality is unsupported, preserve a reference or explicit placeholder and explain the limitation; never silently discard it.

## 7. Audio and voice

Audio pipeline states include capture/ingest, transcription where enabled, understanding, response generation and playback. Consent, recording indicators, retention and provider data policy are explicit. Transcript text retains timestamp/segment provenance when available. Voice interruption and cancellation target exact run/session.

## 8. Image and video

Images retain source reference, dimensions, format and transformation history. Video may be represented as timestamped frames/clips with sampling metadata. Do not imply full-video understanding when only sampled frames were processed. OCR/visual extraction includes confidence and location.

## 9. Context observability

Provide user-facing summary of included source categories, omitted content and model route without exposing hidden chain-of-thought or sensitive internal prompts. Record context manifest references for reproducibility and debugging under retention policy.

## 10. Acceptance criteria

Context overflow; mandatory constraint truncation; stale memory; unauthorized source; prompt injection; multimodal unsupported route; image/video partial processing; audio interruption; provider modality mismatch and context provenance.
