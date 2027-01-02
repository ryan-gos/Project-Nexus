# P04 OpenCode Bridge v0.1 - Windows Deployment

Status: standalone local relay. This is not the complete MCP Adapter family or Runtime Adapter family.

## Topology

ChatGPT (external) -> HTTPS tunnel (for example Cloudflare Tunnel) -> Bridge on 127.0.0.1:8787 -> OpenCode Server on 127.0.0.1:4096.

OpenCode Server must never be exposed directly to the public internet. Bridge must bind only to loopback. Tunnel credentials, BRIDGE_TOKEN, and OPENCODE_PASSWORD must never be committed.

## Prerequisites

- Windows 11 primary PC
- Node.js >= 24
- OpenCode CLI v2.7.0 with local server (opencode serve --hostname 127.0.0.1 --port 4096 --print-logs). The Bridge runtime baseline for this release is OpenCode 2.7.0; 2.6.7 was audited and remains API-compatible, but 2.7.0 is the version verified on this release.
- A dedicated project directory for BRIDGE_PROJECT_ROOT
- A secure HTTPS tunnel account and tunnel token supplied by the operator

## Configuration

Set environment variables in an operator-managed secret store or process environment:

- BRIDGE_TOKEN (required, >=32 chars): independent Bridge bearer credential
- BRIDGE_PROJECT_ROOT (required): existing absolute project directory allowlist for session creation and session selection
- OPENCODE_PASSWORD (required): local OpenCode server password
- OPENCODE_BASE_URL (default http://127.0.0.1:4096, loopback only)
- OPENCODE_USERNAME (default opencode)
- BRIDGE_HOST (default 127.0.0.1, loopback only)
- BRIDGE_PORT (default 8787)
- BRIDGE_TOOL_ALLOWLIST (default all eight tools)
- BRIDGE_ENABLE_TASK_DISPATCH (default false): explicit opt-in for remote task dispatch
- BRIDGE_POLL_INTERVAL_MS (default 1000)
- BRIDGE_REQUEST_TIMEOUT_MS (default 30000)
- BRIDGE_LOG_LEVEL (default info)
- BRIDGE_MAX_ACTIVE_TASKS (default 8): global ceiling on concurrently tracked tasks
- BRIDGE_MAX_ACTIVE_TASKS_PER_SESSION (default 1): one in-flight task per session by default
- BRIDGE_MAX_TASKS (default 500): retained task records
- BRIDGE_MAX_TASK_AGE_MS (default 86400000): terminal-record retention before pruning
- BRIDGE_MAX_REFRESH_CONCURRENCY (default 4): bounded refreshAll concurrency
- BRIDGE_IDEMPOTENCY_TTL_MS (default 86400000): idempotency-key lifetime, scoped per session
- BRIDGE_POLL_FAILURE_BASE_MS / BRIDGE_POLL_FAILURE_MAX_MS (default 2000 / 30000): polling backoff after a failed refresh
- BRIDGE_CANCEL_TIMEOUT_MS (default 10000): how long cancellation waits to observe a terminal state
- BRIDGE_MESSAGE_PAGE_SIZE (default 200): message page size used while walking cursors
- BRIDGE_MAX_CONCURRENT_REQUESTS (default 100): active Bridge HTTP requests before 503
- BRIDGE_MAX_REQUESTS_PER_MINUTE (default 600): per-client request budget before 429
- Boolean flags accept only the literal strings true or false; any other value fails configuration parsing.

## Start

PowerShell:
npm ci
npm run build
npm run bridge:check
npm run bridge

Or run scripts/start-opencode-bridge.ps1 after setting secrets.

## Security boundaries and remaining risks

- Project Root Validation: Bridge canonicalizes the session location and BRIDGE_PROJECT_ROOT (realpath plus case folding on Windows) and rejects sessions outside the root. Session listings returned by OpenCode are filtered item by item, so a remote query parameter alone is never trusted. This remains a routing/allowlist check: it is NOT OS-level filesystem isolation and does not stop an OpenCode agent/tool from reaching other paths when OpenCode itself permits it.
- OpenCode Tool Permission (measured on 2.7.0): session-level rules are an ordered list of {action, resource, effect} with effect allow|deny|ask. Measured behaviour: the last matching rule wins, not the first. A broad allow placed after a specific deny overrides it; a specific deny placed after a broad allow also overrides it. Rules are inherited verbatim by child sessions unless the child passes its own ruleset; an explicit child ruleset replaces inheritance rather than merging with it. Unknown actions fail closed to deny when a deny rule matches; when no session rule matches, evaluation falls back to the underlying agent/global policy, which in the audited environment returned allow for edit and out-of-scope read. POST /api/session/{id}/permission reports the effective decision without running the agent.
- Bridge policy: remote task dispatch is disabled by default (BRIDGE_ENABLE_TASK_DISPATCH=false). Bridge-created sessions are sent with a session-level deny-all ruleset, and opencode_submit_task re-reads the session and accepts only an exact single-rule ruleset: [{ action: "*", resource: "*", effect: "deny" }]. Any extra, missing, malformed, inherited-with-override, or non-deny rule rejects the session. Because that ruleset denies every tool, a Bridge-dispatched task cannot read, edit, search or run anything until an evidence-backed minimal permission profile is implemented.
- Bridge permission check (2.7.0): fixed. opencode_submit_task now re-reads the session and accepts only an exact single-rule ruleset: [{ action: "*", resource: "*", effect: "deny" }]. Last-match-wins semantics are not simulated; any extra, missing, malformed, inherited-with-override, or non-deny rule rejects the session. This is a fail-closed guard, not a real minimal permission profile.
- OS-level Filesystem Isolation: not implemented. Use a dedicated OS account, a restricted project directory, and an OpenCode permission policy for any untrusted remote use.
- No arbitrary shell execution tool is exposed by the Bridge. The Bridge never provides an arbitrary shell interface.
- Bridge authentication uses bearer BRIDGE_TOKEN with constant-time comparison; no credential is inherited from OpenCode.
- Default operation scope is allowlist-only; tools outside BRIDGE_TOOL_ALLOWLIST are rejected.
- Sensitive log fields are redacted by StructuredLogger.
- Git push, merge, destructive file operations, and credential revocation require explicit operator action; v0.1 does not auto-approve them.

## Task correlation and lifecycle

- Each task records the OpenCode user message ID returned by the prompt endpoint. The prompt id is replay-safe: resending the same id returns the original message.
- Message listing is paginated. Bridge walks cursor.next (never combining cursor with order, which OpenCode rejects with 400), deduplicates by message id, and stops if a cursor repeats or the page budget is exhausted. An incomplete walk yields unknown, never a guessed result.
- Final status and finalText are derived only from assistant output inside the window from the submitted user message to the next user message, plus that window's terminal marker (idle outcome or an assistant finish=error).
- Missing assistant output, more than one idle terminal, or an ambiguous marker returns unknown rather than completed or failed.
- One task is active per session by default (BRIDGE_MAX_ACTIVE_TASKS_PER_SESSION=1). Concurrent submits are rejected atomically and a different idempotency key does not bypass the limit.
- Idempotency keys are scoped per session: the same key in another session is independent, and reusing a key with different text is a conflict.
- Refresh is serialized per task, poller/manual query/cancel share the same path, and a terminal state can never be overwritten by an older running/queued snapshot.
- opencode_cancel_task uses OpenCode's session-level interrupt. Bridge refuses the call when another active task exists in that session, waits for an observed terminal state, and returns unknown when completion is not observed.
- Task tracking is in-memory only. After a Bridge restart a previously issued taskId is not found; no result is fabricated. OpenCode terminal messages remain queryable through opencode_get_messages.
- TOCTOU residual risk: McpServer checks session permissions before TaskTracker.submit, and TaskTracker.submit re-checks permissions immediately before prompt, but OpenCode has no atomic permission-check-and-prompt API. A session permission change between the final check and prompt can still race. This is a residual limitation, not an eliminated risk.

## MCP HTTP protocol behavior

- Streamable HTTP endpoint: /mcp.
- Media types are parsed structurally: Content-Type must be application/json exactly (application/json-patch+json and text/json are rejected with 415), and Accept is evaluated per method, so a POST needs application/json or text/event-stream and a GET needs text/event-stream.
- Notifications (no JSON-RPC id) receive HTTP 202 with an empty body and no JSON-RPC response body.
- Initialize negotiates 2025-03-26 or 2024-11-05 and echoes the selected version in the MCP-Protocol-Version response header. A header that disagrees with params.protocolVersion is rejected with 400.
- Every non-initialize request must carry a supported MCP-Protocol-Version header; missing or unsupported values return JSON-RPC -32600 / -32602 with HTTP 400.
- Malformed JSON returns HTTP 400 with a non-JSON-RPC error body; invalid JSON-RPC version, missing method or invalid id returns HTTP 400 with JSON-RPC -32600.
- Unknown JSON-RPC methods return HTTP 200 with JSON-RPC -32601. Unknown or non-allowlisted tools return JSON-RPC -32600.
- Tool input is validated against the published schema before execution: required fields, primitive types, integer bounds, string lengths, and additionalProperties:false are all enforced.
- Tool execution failures return HTTP 200 with a CallToolResult containing isError: true; JSON-RPC error is reserved for protocol/request errors.
- Bodies above 1 MB return 413 PAYLOAD_TOO_LARGE; more than BRIDGE_MAX_CONCURRENT_REQUESTS active requests returns 503; exceeding BRIDGE_MAX_REQUESTS_PER_MINUTE per client returns 429.
- GET /mcp returns text/event-stream (SSE) with keepalive comments and is closed on shutdown; DELETE /mcp returns 204.

## OpenCode 2.7.0 runtime baseline

- Verified local runtime: OpenCode v2.7.0 on Windows 11.
- OpenAPI comparison versus 2.6.7: 174 paths -> 175 paths. Only `/api/experimental/location/scratch` was removed; `/api/experimental/session/{sessionID}/side` and `/api/experimental/session/{sessionID}/side/metadata` were added. None are used by the Bridge.
- Session API compatibility: VERIFIED. `POST /api/session`, session GET/list, permissions, and child-session inheritance behave the same for the fields consumed by the Bridge.
- Prompt API compatibility: VERIFIED. The prompt request still requires `text` and supports the same replay-safe `id` field used by the Bridge; resending the same id returned the original user message in a live 2.7.0 probe.
- Message pagination compatibility: VERIFIED. The 2.7.0 message endpoint exposes the same `limit`, `order`, `cursor`, and `type` parameters; `cursor` plus `order` still returns HTTP 400, and following `cursor.next` alone returns the next page.
- Task cancellation compatibility: VERIFIED. `POST /api/session/{id}/interrupt` and `POST /api/experimental/session/{id}/wait` are unchanged for Bridge use; a live idle-session interrupt returned `{"interrupted":true}` and wait returned 204.
- Permission semantics on 2.7.0: VERIFIED at the permission-evaluation API level. Rules are evaluated in order and the last matching rule wins; inherited rules are used verbatim; explicit child rules replace inheritance; unknown actions fail closed to deny when a deny rule matches, otherwise evaluation falls back to the agent/global policy; `ask` creates an approval request.
- Real-agent verification: BLOCKED by provider quota (HTTP 429 free-limit). Permission-evaluation probes were real OpenCode 2.7.0 calls, but no real model request or real file read/edit task completed.
- MCP integration: no Bridge-relevant 2.7.0 regression found. OpenCode's own MCP client/server features are out of scope for the Bridge's Streamable HTTP surface.

## Tunnel

Create a Cloudflare Tunnel from the operator account that forwards external HTTPS /mcp to http://127.0.0.1:8787 (Bridge), never to OpenCode Server. Provide tunnel credentials through the tunnel daemon/operator secret store; do not put them in this repository.

## Revocation and rotation

To revoke access, stop the Bridge process, rotate BRIDGE_TOKEN (and OpenCode password if needed), restart, and invalidate the HTTPS tunnel if compromised. Active in-memory task tracking is cleared on restart; terminal OpenCode results remain queryable from OpenCode session messages.

## Not yet implemented

- Durable task tracking or persistent decision records.
- Persistent credential store; token expiry is not enforced by the Bridge beyond rotation/restart.
- OS-level filesystem confinement.
- Reconnect/replay idempotency across Bridge restarts.
- Approval workflow UI for destructive Git operations.
