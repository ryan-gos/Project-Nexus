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
- BRIDGE_PROJECT_ROOT (required): existing absolute project directory allowlist
- OPENCODE_PASSWORD (required): local OpenCode server password
- OPENCODE_BASE_URL (default http://127.0.0.1:4096, loopback only)
- OPENCODE_USERNAME (default opencode)
- BRIDGE_HOST (default 127.0.0.1, loopback only)
- BRIDGE_PORT (default 8787)
- BRIDGE_TOOL_ALLOWLIST (default all eight tools)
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

## Tunnel

Create a Cloudflare Tunnel from the operator account that forwards external HTTPS /mcp to http://127.0.0.1:8787 (Bridge), never to OpenCode Server. Provide tunnel credentials through the tunnel daemon/operator secret store; do not put them in this repository.

## Security notes

- Bridge authentication uses bearer BRIDGE_TOKEN with constant-time comparison.
- Default operation scope is allowlist-only; tools outside BRIDGE_TOOL_ALLOWLIST are rejected.
- Every OpenCode session and prompt is checked against BRIDGE_PROJECT_ROOT.
- No arbitrary shell execution tool is exposed.
- Sensitive log fields are redacted by StructuredLogger.
- Task submission returns queued; terminal completion is available only via opencode_get_task_status / opencode_get_messages.
- Git push, merge, destructive file operations, and credential revocation require explicit operator action; v0.1 does not auto-approve them.

## Revocation and rotation

To revoke access, stop the Bridge process, rotate BRIDGE_TOKEN (and OpenCode password if needed), restart, and invalidate the HTTPS tunnel if compromised. Active in-memory task tracking is cleared on restart; terminal OpenCode results remain queryable from OpenCode session messages.
