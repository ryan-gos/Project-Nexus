# ADR-037 — OmniRoute skill adapter and the Nexus tool registry

**Status:** Accepted
**Date:** 2026-12-27
**Wave:** 05 — OmniRoute skills integration (H6)
**Owner:** Wave 05 H6 — OmniRoute adapter engineer
**Supersedes:** none

## Context

Nexus Wave 05 needs a remote *skill* provider: OmniRoute (a local AI gateway, `3.8.55`
observed on `http://localhost:20128`) advertises A2A skills through
`GET /.well-known/agent.json` and executes them through a JSON-RPC 2.0
`message/send` call on `POST /a2a`. Until this wave, `@nexus/core` had a provider
registry and an agent runtime with tool *permission* handling
(`AgentToolSpec` / `AgentToolPolicy` / `assertToolAllowed`) but no generic, refreshable
tool registry to turn a remote catalog into agent-usable tools. Two constraints shaped the
design: hard rule 10 (no new top-level systems without an accepted decision) and the
requirement that **permissions stay Nexus-owned and the gateway credential never reaches the
model**.

The deployed API was verified against the running gateway rather than from documentation:
the agent card (`GET /.well-known/agent.json` and the legacy `/a2a` card) reports
`version: "3.8.55"`, `authentication: { schemes: ["api-key"], apiKeyHeader: "Authorization" }`, and
six skills (`smart-routing`, `quota-management`, `provider-discovery`, `cost-analysis`,
`health-report`, `list-capabilities`) with `{ id, name, description, tags, examples }` and **no**
per-skill JSON schema. `list-capabilities` and `health-report` execute over the loopback A2A
endpoint without a credential. The separate MCP skill registry needs a `read:skills` scope this
connection does not have, so it was not used.

## Decision

1. **Add one additive core module, `packages/core/src/tool-registry.ts`.** It exports
   `TOOL_SOURCE_ID_PATTERN`, `ToolSourceTool`, `ToolCatalog`, `ToolSource`, `ToolRegistryOptions`,
   `ToolBinding` and `ToolRegistry`. A `ToolSource` exposes `id` + `discover()`; `ToolRegistry`
   registers sources, validates catalogs (`ValidationError` for shape/duplicate/executable
   problems, `ConflictError` on duplicate ids), refreshes atomically (a failed discovery leaves the
   previous catalog intact), publishes `catalogVersion`/`toolNames`/`resolve`, and hands out
   revocable `ToolBinding` views.
2. **Permissions remain Nexus-owned.** `bind(sourceId, { allowedNames })` maps *listed tool names*
   to `permission: "allow"` and everything else to `"deny"`; `allowedNames` absent means every tool
   is `deny` (fail closed). `AgentRuntime` therefore rejects an ungranted tool with
   `AgentError` `details.category: "tool-denied"` before the adapter runs, reusing the existing
   Wave 02-B tool policy — no change to `@nexus/contracts`.
3. **Add one additive CLI module, `packages/cli/src/omniroute-skills.ts`.** It exports
   `OMNIROUTE_SOURCE_ID` (`"omniroute"`), `OMNIROUTE_AGENT_ID` (`"omniroute.skills"`),
   `OmniRouteSkillOptions`, `OmniRouteSkillAdapter`, `OmniRouteSkillsAgentOptions`,
   `createOmniRouteSkillsAgentFactory`, `resolveOmniRouteSkillAllowlist` and `runSkillsCommand`.
   `OmniRouteSkillAdapter` implements `ToolSource`: it reads the agent card, requires a compatible
   stable `3.x` semver, and maps every advertised skill to an `omniroute_<id>` `ToolDefinition`
   whose only argument is a required `message` string with `additionalProperties: false`.
   Execution issues a `message/send` JSON-RPC call whose `skill` is captured by the adapter, so a
   caller cannot redirect a tool, and it accepts only `type: "text"` artifacts.
4. **Trust and credentials.** The base URL must be `https:` or an `http:` loopback origin; redirects
   are refused and the agent card's own `url` is never followed. The optional credential is a
   private class field used only as an `Authorization: Bearer` header on the configured origin. It
   is never placed in tool definitions, results, metadata, error details or logs, and any echoed
   occurrence in remote text (descriptions, artifacts, error messages) is replaced with
   `[redacted]`.
5. **Timeout, cancellation and errors.** Every call is bounded by `AbortSignal.timeout(timeoutMs)`
   (`10_000` default, `NEXUS_OMNIROUTE_TIMEOUT_MS` override) composed with the caller signal, and
   additionally raced against a guard timer so a transport that ignores the abort signal still
   cannot outlive the budget. Aborts map to `AgentError` `details.category: "cancelled"`, budget
   expiry to `"timeout"`, and transport/protocol/HTTP/JSON-RPC failures to `"agent-failed"` with a
   finer `details.reason` (`transport`, `protocol`, `remote`).
6. **CLI surface (additive).** `nexus skills discover [--json]` lists the catalog through the
   registry; `nexus skills run --skill <id> "<message>" [--timeout ms] [--json]` registers the
   adapter, refreshes it, binds it with the config allowlist, registers
   `createOmniRouteSkillsAgentFactory` and executes one skill through `AgentRuntime`. The allowlist
   is read from Nexus config (`NEXUS_OMNIROUTE_SKILLS`, comma-separated skill ids) and defaults to
   deny-all.

## Consequences

- No public contract changes: `@nexus/contracts` gains no files and no new exports; the core and
  CLI indexes gain exactly one additive re-export/export set. `AgentAdapter`/`AgentFactory`,
  `ProviderAdapter` and session contracts are untouched, and new behavior is expressed through the
  existing tool policy (`allow` / `deny` / `ask`).
- Agents receive a `ToolBinding`, not a source: they cannot enumerate another source's tools, call
  an unlisted tool, or observe the credential. Bindings are revoked after a run, so stale grants
  fail closed; a `refresh` that removes a tool makes later calls fail with `NotFoundError`.
- Catalogs are snapshotted at `bind` time for `list()` while `invoke` resolves against the current
  catalog, so hosts refresh and re-bind to adopt new skills — documented, deterministic behavior.
- Failures are never surfaced as raw transport exceptions: results stay in the `AgentResponse`
  shape (remote failures become `finishReason: "error"` with `metadata.isError`), and infrastructure
  failures stay typed `NexusError` subclasses with preserved causes.
- Cost: one extra refresh per `skills run` invocation; the gateway is reachable only when the
  operator invokes the command, so unrelated CLI paths make no network calls.

## References

- `packages/core/src/tool-registry.ts`, `packages/cli/src/omniroute-skills.ts`
- `docs/wave-05/omniroute-skills.md`
- ADR-006 (adapter abstractions), ADR-010/ADR-014/ADR-017 (agent runtime and provider port),
  ADR-020 (runtime hardening), ADR-027 (product run command)
