# P04 OpenCode Bridge v0.1 - Windows Deployment

Status: standalone local relay. This is not the complete MCP Adapter family or Runtime Adapter family.

## Topology

ChatGPT (external) -> HTTPS tunnel (for example Cloudflare Tunnel) -> Bridge on 127.0.0.1:8787 -> OpenCode Server on 127.0.0.1:4096.

OpenCode Server must never be exposed directly to the public internet. Bridge must bind only to loopback. Tunnel credentials, BRIDGE_TOKEN, and OPENCODE_PASSWORD must never be committed.

## Prerequisites

- Windows 11 primary PC
- Node.js >= 24
- OpenCode CLI v2 with local server (opencode serve --hostname 127.0.0.1 --port 4096 --print-logs)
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

## Start

PowerShell:
npm ci
npm run build
npm run bridge:check
npm run bridge

Or run scripts/start-opencode-bridge.ps1 after setting secrets.

## Security boundaries and remaining risks

- Project Root Validation: Bridge checks that the OpenCode session's location.directory equals BRIDGE_PROJECT_ROOT and creates sessions in that directory. This is a routing/allowlist check only; it is NOT OS-level filesystem isolation and does NOT prevent an OpenCode agent/tool from accessing other paths if OpenCode permissions allow it.
- OpenCode Tool Permission: Remote task dispatch is disabled by default (BRIDGE_ENABLE_TASK_DISPATCH=false). Bridge-created sessions are sent with a session-level permission ruleset of [{"action":"*","resource":"*","effect":"deny"}] (all tools denied). Even when dispatch is explicitly enabled, opencode_submit_task refuses any session whose permissions do not include that deny-all rule (for example sessions created outside Bridge or inheriting broad project/global permissions). Session-level permissions are reported by OpenCode and are the boundary Bridge checks; they still depend on OpenCode enforcing them and are not a guarantee of OS isolation.
- OS-level Filesystem Isolation: not implemented. Use a dedicated OS account, restricted project directory, and OpenCode permission policy for any untrusted remote use.
- No arbitrary shell execution tool is exposed by the Bridge. The Bridge never provides an arbitrary shell interface.
- Bridge authentication uses bearer BRIDGE_TOKEN with constant-time comparison; no credential is inherited from OpenCode.
- Default operation scope is allowlist-only; tools outside BRIDGE_TOOL_ALLOWLIST are rejected.
- Sensitive log fields are redacted by StructuredLogger.
- Git push, merge, destructive file operations, and credential revocation require explicit operator action; v0.1 does not auto-approve them.

## Task correlation

- Each task records the OpenCode user message ID returned by the prompt endpoint.
- OpenCode v2 message listing is newest-first; Bridge sorts a snapshot by message time and considers only the window from the submitted user message up to the next user message.
- Final status and finalText are derived only from assistant output inside that window plus its terminal marker (an idle outcome or an assistant finish=error). Session-level outcome alone is never used; historical turns are ignored.
- If there is no assistant output inside the window, more than one idle terminal, or no unambiguous terminal marker (for example overlapping concurrent prompts in one session), status is unknown rather than completed or failed.
- Task tracking is in-memory only. After a Bridge restart, a previously issued taskId is not found; no result is fabricated. OpenCode terminal messages remain queryable through opencode_get_messages.
- Submission returns queued. Poll opencode_get_task_status or opencode_get_messages for terminal completion. The task status includes the correlated finalText only after that task reaches a terminal state.

## MCP HTTP protocol behavior

- Streamable HTTP endpoint: /mcp.
- POST requires Content-Type: application/json and Accept including application/json, text/event-stream, or */*; otherwise 415/406.
- Notifications (no JSON-RPC id) receive HTTP 202 with an empty body, no JSON-RPC response body.
- Initialize negotiates MCP protocol version (2025-03-26 or 2024-11-05); unsupported versions return JSON-RPC error -32602.
- Malformed JSON returns HTTP 400 with a non-JSON-RPC error body; invalid JSON-RPC version/missing method/invalid id returns HTTP 400 with JSON-RPC error -32600.
- Unknown JSON-RPC methods return HTTP 200 with JSON-RPC error -32601.
- Tool execution failures return HTTP 200 with a CallToolResult containing isError: true; JSON-RPC error is reserved for protocol/request errors.
- GET /mcp returns text/event-stream (SSE) with keepalive comments; DELETE /mcp returns 204.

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
