# Project Nexus — UI Component and Interaction Contracts

> Detailed subordinate specification for the UI system. Framework-neutral; no UI library is mandated.

## 1. Component contract

Every reusable component declares: stable component name/version; purpose; semantic role; input/view-model schema; emitted user intents; focus/keyboard behavior; loading/empty/disabled/error states; responsive rules; localization keys; telemetry events; privacy classification; and visual tokens. Components render state and emit intents. They MUST NOT authorize privileged actions, write durable domain state directly, or infer success from a click.

Interaction intents include intentId, componentId, action, target identity, typed parameters, scope, timestamp and correlationId. Backend responses are authoritative. Pending intents are visibly pending and can resolve to confirmed, rejected, expired or unknown. Unknown outcomes require reconciliation, not optimistic success.

## 2. Application shell components

### AppShell
Owns page composition, global navigation regions and responsive shell behavior. Inputs: active workspace/project, navigation model, global status, user capabilities and notification count. Events: navigation requested, workspace switch requested, command palette opened. It preserves current route state where safe and warns before leaving unsaved edits.

### NavigationRail / Sidebar
Renders authorized destinations and current selection. Supports keyboard traversal, collapsed/expanded mode and accessible labels. Hidden destinations are not security controls; route handlers still enforce authorization.

### WorkspaceSwitcher
Shows workspace/project identity, recent authorized workspaces and switch/create/open intents. Before switching, surface active unsaved edits or active tasks that may remain running. A switch changes UI context only; it must not silently retarget existing tasks/sessions.

### CommandPalette
Searches registered commands and resources. Each command declares scope, required capabilities, parameter schema, side-effect class and confirmation policy. Filter unavailable commands and show why they are unavailable. Fuzzy matching must not cause destructive command execution without explicit selection/confirmation.

### GlobalSearch
Searches only authorized indexed sources. Result rows identify source type, scope, freshness and permissions. Search snippets obey source access controls and redaction.

## 3. Conversation components

### ConversationHeader
Displays conversation identity, scope, active session/run, provider/model route label, status and available actions. Route labels are descriptive, not promises of a particular model if fallback occurred; show actual route after execution.

### ConversationTimeline
Renders ordered messages and event blocks. Stable message/event IDs are required. Duplicate events are deduplicated; out-of-order events are reconciled by sequence/version. Virtualization must preserve keyboard and screen-reader navigation.

### MessageBlock
Inputs: author, content blocks, timestamps, status, provenance, citations, attachments and permitted actions. Content types include text, code, table, image, audio/video reference, structured payload, artifact and explicit unsupported-content placeholder. Untrusted content is visually distinguishable where necessary. Never execute embedded content merely because it appears in a message.

### StreamingMessage
States: pending, streaming, completed, interrupted, failed, cancelled. Only a valid terminal completion event marks success. Abnormal EOF, parser error or missing terminal event marks interrupted/failed. Retry creates a new attempt identity; old output remains inspectable.

### ToolActivity
Shows tool/adapter identity, requested action summary, declared side-effect class, permission decision, start/end time, sanitized input/output summary and result. Do not expose hidden chain-of-thought, credentials or sensitive raw payloads. A tool call is not a successful action until a trusted result confirms it.

### Citation / SourceReference
Displays source title/type, retrieval time, provenance and authorized open action. Missing or inaccessible source is explicit; never fabricate a destination.

### Composer
Owns draft text and selected attachments/context. Supports keyboard input, send/stop, modality, attachment removal and validation. A draft is scoped to the current conversation/workspace. On reconnect, reconcile submission status by idempotency key before resending.

### AttachmentChip / AttachmentPreview
Displays file/media type, name, size, extraction/upload state and removal action. Preview is sandboxed and non-authoritative. Unsupported or failed extraction is visible. Upload completion is not equivalent to successful knowledge ingestion.

## 4. Agent/task components

### TaskList / TaskBoard
Filters by state, owner, workspace, priority and risk. Status is sourced from Orchestrator/Session Manager. No guessed percentage progress. Provide accessible list alternative to board layout.

### TaskCard
Shows objective, owner, scope, state, dependencies, risk/approval, updated time and usage when known. Distinguish queued from running and waiting from blocked.

### TaskDetail
Sections: request/acceptance criteria; dependency graph; assignment/session; event timeline; artifacts/diffs; tests/CI evidence; budget; failures/retries; approvals; audit. Each artifact carries revision/provenance.

### AgentCard / AgentDetail
Shows descriptor/version, role, capabilities, runtime adapter, health and current assignment. Do not expose private reasoning. Show declared plan, actions, evidence and user-facing rationale only.

### SessionInspector
Shows stable Nexus session ID, runtime adapter/reference (redacted as needed), workspace binding, state, checkpoint compatibility, active task and last event. Recovery controls explain whether continuation is supported.

## 5. Workflow components

### WorkflowCanvas
Represents typed nodes and edges. Must have keyboard-operable list/tree alternative. Node positions are presentation metadata, not execution order. Stable node IDs survive layout changes.

### WorkflowNode / NodeInspector
Displays node type, schema version, inputs/outputs, side effects, capability requirements, retry/timeout, idempotency and approval policy. Unknown node types are marked unsupported and block publication unless explicitly declared optional.

### WorkflowValidationPanel
Groups errors, warnings and informational findings. Every issue references node/edge and remediation. Errors block publish/run where required; warnings require acknowledgement only if policy says so.

### WorkflowRunInspector
Shows immutable workflow version, run inputs, node states, retries, outputs, side effects and failure cause. Resume/retry explicitly indicates which nodes may execute again.

## 6. Memory and configuration components

### MemoryRecordView
Shows value/content summary, source, explicit/inferred classification, confidence, scope, validity and sensitivity. Editing creates a versioned correction; it does not erase provenance.

### MemoryConflictResolver
Presents competing claims with sources and time validity. User resolution creates a new decision record; it does not falsify historical source data.

### ProviderCard / ModelCapabilityTable
Shows provider adapter, connection health, model identity, capabilities, privacy constraints and pricing provenance. Unknown data is displayed as unknown.

### RoutePolicyEditor
Edits preference and constraints with validation preview. It must distinguish preference from hard policy and explain when a fallback violates capability or privacy constraints.

### BudgetMeter
Separates limit, reserved, actual, estimated and unknown amounts. Never imply remaining budget is exact while reservations/reconciliation are pending.

## 7. Engineering and governance components

### DiffViewer
Shows base/head revisions, changed files, whitespace mode, binary/large-file fallback and patch provenance. Automated changes are attributed to agent/session. User changes are protected.

### CheckRunList
Each check shows commit SHA, environment, command/workflow, status and timestamp. Status values include queued, in progress, success, failure, cancelled, skipped and stale. A check on another SHA cannot satisfy current revision status.

### ApprovalCard
Displays exact actor, action, target, scope, parameter summary/hash, risk, policy version, expiry and consequences. Approve/deny is a typed intent. Any parameter change invalidates prior approval.

### AuditEventTable
Shows actor, action, target, decision, reason, timestamp, correlation and policy version subject to audit permissions. Audit events are not editable through UI.

## 8. Shared state and event rules

- UI query caches are disposable projections, not authoritative records.
- Every mutation has pending/confirmed/rejected/expired/unknown states.
- Reconnect triggers version/cursor reconciliation.
- Duplicate event IDs are idempotently ignored.
- Older entity versions cannot overwrite newer versions.
- Optimistic updates are rolled back on rejection.
- Stale data is labeled; critical actions re-fetch authoritative state.
- Navigation and component unmount do not implicitly cancel durable tasks.
- Explicit cancellation targets an exact run/task/session identity.

## 9. Design tokens and visual behavior

Token families: color roles, typography scale, spacing, shape, elevation/surface, border, motion, focus and density. Components consume semantic tokens rather than hard-coded colors. Liquid Glass is a surface treatment, never a substitute for readable contrast. Material Motion communicates transitions and hierarchy; reduced-motion mode disables nonessential animation. Expressive emphasis is reserved for meaningful actions/status.

## 10. Component acceptance

For every component: schema validation; keyboard and screen-reader test; focus restoration; responsive test; localization expansion; loading/empty/error/offline/denied states; duplicate/out-of-order events; stale version handling; mutation rollback; permission enforcement at backend; privacy/redaction; visual regression. Critical flows additionally require end-to-end tests across reconnect and interrupted execution.
