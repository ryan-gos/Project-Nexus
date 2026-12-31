# Project Nexus — Unified Command System and Automation Specification

> Cross-cutting capability; not an additional core system.

## 1. Command descriptor

Each command declares commandId/version, title, description, input schema, output schema, scope, required capabilities, side-effect class, timeout, idempotency, confirmation policy, owner and compatibility. Commands may be invoked from UI, API, workflow or agent, but all paths converge on the same governed execution contract.

## 2. Discovery and execution

Discovery filters by actor permissions, current scope and available capabilities. Execution validates schema and target, evaluates Policy Engine, obtains approval where required, reserves budget/resources, invokes owning service and records result/audit. UI visibility is not authorization.

## 3. Automation trigger model

Triggers include schedule, domain event, webhook and explicit user request. Trigger records identify source, authentication, delivery ID, scope, payload schema, deduplication key and policy. Webhooks require signature verification and replay protection. Scheduled triggers use timezone-aware definitions and explicit missed-run behavior.

## 4. Automation definition

An automation includes immutable version, trigger, conditions, actions, resource limits, retry policy, idempotency, approval requirements, owner, enabled state and audit. Conditions are typed and side-effect-free. Actions call governed commands; automation cannot directly bypass service APIs.

## 5. Safety controls

Default-deny external side effects until explicitly configured. Apply rate limits, concurrency limits, execution windows, budget ceilings, kill switch and loop detection. Self-triggering cycles are rejected or bounded. High-impact actions require exact approval. Failed/unknown outcomes enter reconciliation rather than blind replay.

## 6. Observability

Track trigger received/deduplicated, condition evaluation, action start/end, policy decision, retries, approval wait, budget use and terminal status. Users can inspect why an automation ran or did not run.

## 7. Acceptance criteria

Forged webhook; duplicate delivery; timezone/DST; missed schedule; self-trigger loop; revoked grant; approval expiry; timeout after side effect; retry storm; kill switch and budget exhaustion.
