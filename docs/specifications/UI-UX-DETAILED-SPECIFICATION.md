# Project Nexus — UI/UX Detailed Product Specification

> Status: Detailed target UX specification; subordinate to the UI system specification.
> Design direction: Material 3 Expressive + Liquid Glass + Material Motion.
> This document defines intended product surfaces, not a claim that they are implemented.

## 1. Product-wide shell

### Persistent regions
- **Primary navigation:** Conversation, Workspace, Agents/Tasks, Workflows, Memory, Extensions, Developer, Monitor and Settings. Items are capability-aware; unavailable modules are hidden or shown as unavailable with explanation.
- **Workspace context selector:** current workspace/project, recent items, create/open/switch actions and explicit scope indicator.
- **Global command/search:** search conversations, files, tasks, workflows and settings; commands are filtered by permission and current scope.
- **Activity/notification center:** approvals, task completion/failure, provider degradation, sync conflicts and system alerts.
- **User/profile area:** identity, preferences, connected devices and session/security controls.

### Global interaction rules
Every page identifies the current workspace/project and relevant session/task. Navigation must not silently change execution scope. Deep links must restore a valid authorized context or show a scope/permission error. Long-running operations remain visible after navigating away. Destructive actions use a confirmation summary. Permission-denied and unavailable states explain the reason without exposing secrets.

## 2. Conversation surface

### Layout
- Conversation header: title, workspace/project scope, session selector, model/route indicator, status and overflow actions.
- Timeline: user messages, assistant messages, tool activity, agent handoffs, approval requests, workflow events, artifacts and system notices.
- Composer: multiline input, attachment picker, modality controls, send/stop, draft state and selected context.
- Optional context drawer: referenced files, memory sources, active task plan, tool permissions and session metadata.

### Message components
A message supports author/role, timestamp, content blocks, attachments, citations, status, edit/retry actions and provenance. Content blocks may include text, code, tables, images, audio/video references, structured data and artifact links. Unsupported blocks must be represented by an explicit fallback, not silently discarded.

### Streaming states
IDLE, COMPOSING, SUBMITTING, STREAMING, TOOL_PENDING, WAITING_APPROVAL, PAUSED, COMPLETED, INTERRUPTED and FAILED. Partial output is visually distinguishable. Stop/cancel must target the correct run. An interrupted or abnormal stream is never rendered as a completed answer. Retry creates a new attempt and preserves the previous attempt for inspection where policy permits.

### Composer behavior
- Drafts survive route changes and recoverable reloads within the same authorized scope.
- Attachments show type, size, upload/extraction state and removal action.
- Context selection is explicit; users can inspect what will be sent.
- Voice mode shows recording/transcription/processing/playback state and clear mute/stop controls.
- Send is disabled only for a clear reason; validation errors are attached to the relevant field.
- Keyboard shortcuts are discoverable and do not conflict with assistive technology.

## 3. Workspace and project views

### Workspace overview
Show project identity, repository links, recent work, active sessions, tasks, workflows, storage/index status and project instructions. Each card links to its authoritative system surface.

### File/resource browser
Tree/list navigation, breadcrumbs, filtering, preview, metadata, source provenance and safe open/edit actions. Distinguish local, remote, generated and indexed resources. Display permission and stale/offline states. Never imply that a preview is the authoritative file if it is cached.

### Project context
Show project instructions, included/excluded paths, knowledge sources, recent artifacts and context assembly status. Let users inspect source provenance and remove a source from a particular request without silently changing the durable project configuration.

## 4. Agent and task center

### Task board/list
Columns or filters for queued, running, waiting approval, blocked, completed, failed and cancelled. Each task shows owner/agent, workspace, priority, progress, budget/usage where available, start/update time and risk/approval state.

### Task detail
Show task objective, acceptance criteria, dependencies, assigned agent/session, execution steps, artifacts, changed files, test evidence, errors, retries and audit events. Progress must be based on authoritative events, not guessed percentages.

### Agent detail
Show descriptor/version, role, declared capabilities, runtime adapter, current session/task, tool access and health. Do not expose hidden chain-of-thought or private model reasoning; show plans, actions, evidence and concise explanations intended for users.

### Team/session view
Visualize parent task and child tasks, dependencies, session states and communication summaries. Provide cancellation/reassignment only where authorized. Distinguish a session from an agent identity and from a task.

## 5. Workflow studio

### Workflow library
Search/filter workflows, status (draft/published/archived), owner, version, compatibility and recent runs.

### Editor
Canvas/list hybrid with typed nodes, connections, validation panel, node configuration inspector, input/output schemas and undo/redo. Keyboard alternative must support node selection, connection and reordering without drag-only interaction.

### Validation
Show graph errors, missing capabilities, invalid schemas, cycles, unreachable nodes, unsafe side effects, missing idempotency and approval requirements. Publish is blocked until required validation passes.

### Run inspector
Show immutable workflow version, run input, node-by-node state, timing, retries, outputs, side effects, approval wait, logs and failure cause. Resume/retry controls explain whether already-completed side effects will be repeated.

## 6. Memory center

### Views
- Overview by memory category and scope.
- Search with filters for source, date, confidence, sensitivity and status.
- Record detail with original source/provenance, validity, confidence, inferred-vs-explicit label and relationships.
- Conflict resolution view showing competing records and evidence.
- Retention/deletion/export controls and deletion progress.

### Controls
Users can inspect, correct, suppress, export and request deletion subject to policy. UI must explain that deleting a source may also affect derived records/indexes. A stale index or pending deletion is displayed as pending, not completed.

## 7. Provider and model settings

### Provider connection list
Provider name, adapter, connection status, supported capabilities, last health check, configured models and credential status. Never display raw secrets.

### Model catalogue
Model identity, provider, context/capability metadata, modalities, tool support, availability, pricing provenance and compatibility. Unknown pricing is displayed as unknown, not zero.

### Routing configuration
Default preferences, task-specific policies, fallback chain, budget constraints, privacy constraints and capability requirements. Explain why a route was selected at a high level. Validate fallback capability and policy before saving.

### Diagnostics
Connection test, sanitized error, latency/availability and last successful request. Diagnostics must not reveal credentials or user prompt content.

## 8. Cost and usage

Show spend/usage by time range, provider/model, workspace/project, task/session and operation type. Separate estimated from actual values; display currency, price source/version and confidence. Budget cards show limit, reserved amount, actual usage, remaining amount and reset time. Concurrent reservations and pending reconciliation must be visible. Unknown usage/pricing remains explicitly unknown.

## 9. Extensions

Catalogue/list view, extension detail, publisher/integrity information, version compatibility, provided capabilities, requested permissions, dependency tree, install/update/disable/uninstall and quarantine state. Permission grants are granular and revocable. Explain data/network/filesystem scopes before approval. An extension that becomes incompatible or revoked is clearly marked and cannot continue privileged execution.

## 10. Developer and Git surfaces

### Change workspace
Show base revision, branch/worktree, changed files, diff, patch provenance, agent/session owner and uncommitted user changes. Protect user changes from automated cleanup.

### Verification
Checks grouped by formatting, lint, type, unit, integration, build, security and CI. Each result includes commit SHA, environment, command, status and timestamp. Distinguish skipped from passed.

### PR view
PR metadata, changed files, review decisions, required checks, branch protection state, mergeability and merge action if authorized. Re-check remote state before consequential action. Never present stale check results as current.

## 11. Monitor and security surfaces

Monitor overview includes service health, active sessions, queue depth, provider/runtime health, recent failures, alerts and resource/cost signals. Drill-down views preserve correlation IDs.

Security center includes approval inbox, policy decision explanation, active grants, connected identities/devices, audit events and incident/security holds. Approval detail binds exact action, target, scope, parameters and expiry. Any material change invalidates prior approval.

## 12. Settings and onboarding

Settings are grouped by account, appearance/accessibility, workspace, providers/models, memory, extensions, security, sync, notifications and developer preferences. Each setting shows scope (global/workspace/project/session), default, validation and impact. Onboarding requests only necessary permissions and supports later configuration.

## 13. Design system and component contract

Core components: AppShell, NavigationRail/Sidebar, WorkspaceSwitcher, CommandPalette, ConversationTimeline, MessageBlock, Composer, AttachmentChip, Citation, ToolActivity, ApprovalCard, TaskStatus, AgentBadge, ExecutionTimeline, WorkflowCanvas, NodeInspector, DataTable, DiffViewer, LogViewer, BudgetMeter, ProviderCard, ExtensionCard, EmptyState, ErrorState, OfflineBanner, LoadingSkeleton and ConfirmActionDialog.

Every component defines semantic role, keyboard behavior, focus order, loading/disabled/error states, responsive behavior, localization keys and telemetry events. Components must not implement backend authorization.

## 14. Responsive and accessibility behavior

Support narrow/mobile, tablet and desktop layouts through reflow rather than merely scaling. Navigation may collapse, but current scope and critical status remain visible. Tables provide an accessible alternative at narrow widths. Keyboard focus is visible and predictable. Dialogs trap/restore focus appropriately. Screen readers receive state changes without excessive announcements. Reduced-motion mode removes nonessential transitions. Color is never the only status signal.

## 15. UX acceptance matrix

- User can identify workspace/project/session/task scope on all execution surfaces.
- User can distinguish draft, queued, running, approval-waiting, completed, failed and interrupted states.
- Streaming abnormal EOF never appears successful.
- Every permission-sensitive action has an explanation and backend-enforced decision.
- User can inspect tool activity and data provenance without seeing secrets.
- All major surfaces cover loading, empty, stale, offline, denied and error states.
- Primary journeys work with keyboard and screen reader.
- Responsive layouts preserve critical actions and context.
- Estimated/actual/unknown cost values are never conflated.
- Tests verify navigation, reconnect reconciliation, stale events, optimistic rollback and approval invalidation.
