# Wave 05 — OmniRoute Skills Integration (H6)

**Status:** Implemented and verified
**Owner:** H6 — OmniRoute adapter engineer
**ADR:** [ADR-037](../architecture/adr/ADR-037-omniroute-skill-adapter.md)
**Scope:** additive `ToolRegistry` in `@nexus/core` plus an OmniRoute A2A skill adapter, agent
factory and CLI surface in `@nexus/cli`. No public contract change, no runtime dependency, no
network access outside the operator-invoked `nexus skills` command.

## Delivered

| Area | Location |
| --- | --- |
| Generic tool registry (sources, catalogs, bindings, permission mapping) | `packages/core/src/tool-registry.ts` |
| OmniRoute A2A skill adapter, agent factory, allowlist reader, CLI command | `packages/cli/src/omniroute-skills.ts` |
| Registry unit tests | `packages/core/test/tool-registry.test.ts` |
| Adapter unit tests | `packages/cli/test/omniroute-skill-adapter.test.ts` |
| Cross-package acceptance tests | `tests/wave-05-omniroute.test.ts` |
| Boundary / docs / CI guards | `tests/wave-05-boundaries.test.ts` |
| Decision record | `docs/architecture/adr/ADR-037-omniroute-skill-adapter.md` |

ADR numbers `033`–`036` are reserved for the parallel Wave 05 tracks (vendor provider, orchestrator,
session agent, cost budget); this record is `ADR-037`.

## New additive API surface

`@nexus/core` — `packages/core/src/tool-registry.ts`:

```ts
const TOOL_SOURCE_ID_PATTERN: RegExp;                     // lowercase dot-separated source ids

interface ToolSourceTool { definition: ToolDefinition; execute(args, signal): Promise<string>; }
interface ToolCatalog { version: string; tools: readonly ToolSourceTool[]; }
interface ToolSource { readonly id: string; discover(signal?): Promise<ToolCatalog>; }
interface ToolRegistryOptions { logger?: Logger; }
interface ToolBinding {
  readonly sourceId: string;
  readonly catalogVersion: string;
  list(): readonly AgentToolSpec[];                        // granted => "allow", else "deny"
  invoke(call: ToolCall, signal?): Promise<ToolCallResult>;
  revoke(): void;
}

class ToolRegistry {
  register(source, { replace? }): void;                    // ValidationError / ConflictError
  unregister(sourceId): boolean; has(id): boolean; get(id): ToolSource | undefined; list(): string[];
  refresh(sourceId, signal?): Promise<ToolCatalog>;        // atomic; previous catalog survives a failure
  refreshAll(signal?): Promise<readonly ToolCatalog[]>;
  catalogVersion(sourceId): string | undefined;
  toolNames(sourceId): readonly string[]; resolve(sourceId, name): ToolSourceTool | undefined;
  bind(sourceId, { allowedNames? }): ToolBinding;          // fail closed when the allowlist is absent
  disposeAll(): void;
}
```

`@nexus/cli` — `packages/cli/src/omniroute-skills.ts`:

```ts
const OMNIROUTE_SOURCE_ID = "omniroute";
const OMNIROUTE_AGENT_ID = "omniroute.skills";

interface OmniRouteSkillOptions { baseUrl?: string; apiKey?: string; timeoutMs?: number; fetch?: typeof fetch; }
class OmniRouteSkillAdapter implements ToolSource { readonly id; discover(signal?): Promise<ToolCatalog>; }
interface OmniRouteSkillsAgentOptions { registry; binding; logger?; }
function createOmniRouteSkillsAgentFactory(options): AgentFactory;
function resolveOmniRouteSkillAllowlist(config: ReadonlyConfig): readonly string[];
function runSkillsCommand(args, io): Promise<number>;
```

## Behavior

| Requirement | Implementation |
| --- | --- |
| Discovery | `GET /.well-known/agent.json`; requires a stable `3.x` semver; maps skills to tools |
| Schema mapping | `omniroute_<id>`, single required `message` string, `additionalProperties: false` |
| Registration as agent tool | `ToolRegistry.refresh` + `bind`; specs arrive at `AgentRuntime` as `request.options.tools` |
| Execution | `POST /a2a` JSON-RPC 2.0 `message/send` with `params.skill` captured by the adapter |
| Result mapping | `result.task.state === "completed"` and `type: "text"` artifacts joined into the response |
| Dynamic refresh | `refresh` replaces the catalog atomically; `invoke` resolves the current catalog |
| Version management | Catalog version tracked per source; incompatible majors are rejected (`agent-failed`/`protocol`) |
| Timeout | Budget composed with the caller signal and raced against a guard timer, even if the transport ignores aborts |
| Error handling | `NexusError` subclasses: `cancelled`, `timeout`, `agent-failed` (`reason: transport\|protocol\|remote`), `tool-denied` |
| Permission ownership | Nexus config allowlist -> `allow`/`deny` specs -> existing `assertToolAllowed`; unlisted tools never run |
| Credential isolation | Private field, header-only, redacted in definitions/artifacts/errors/metadata/logs |
| Public contract | Unchanged; additive `ToolRegistry` only |

## Configuration

| Key | Env | Meaning |
| --- | --- | --- |
| `omniroute_url` | `NEXUS_OMNIROUTE_URL` | Gateway origin (https, or http on loopback) |
| `omniroute_skills` | `NEXUS_OMNIROUTE_SKILLS` | Comma-separated skill-id allowlist (default: none, deny all) |
| `omniroute_timeout_ms` | `NEXUS_OMNIROUTE_TIMEOUT_MS` | Per-call budget (default 10000) |
| `omniroute_api_key` | `NEXUS_OMNIROUTE_API_KEY` | Optional credential, never exposed to the model |

## Usage

```bash
node packages/cli/dist/main.js skills discover --json
NEXUS_OMNIROUTE_SKILLS=list-capabilities node packages/cli/dist/main.js skills run --skill list-capabilities "List capabilities"
NEXUS_OMNIROUTE_SKILLS=health-report    node packages/cli/dist/main.js skills run --skill health-report "Summarize gateway health"
```

An ungranted skill exits `1` with `NEXUS_AGENT ... tool-denied` before any remote call.

## Evidence

- Live probe: `GET http://localhost:20128/.well-known/agent.json` -> `version 3.8.55`,
  `authentication { schemes: ["api-key"], apiKeyHeader: "Authorization" }`, skills
  `smart-routing, quota-management, provider-discovery, cost-analysis, health-report, list-capabilities`.
- Live JSON-RPC `message/send` for `list-capabilities` completed over loopback without a credential.
- No skill-level JSON schema is advertised, so the adapter derives a strict single-argument schema.
- `read:skills`-scoped MCP skill registry is out of reach for this connection and was not used.

## Live acceptance (local gateway 3.8.55)

```text
$ node packages/cli/dist/main.js skills discover --json
{ "ok": true, "provider": "omniroute", "version": "3.8.55",
  "skills": [ smart-routing, quota-management, provider-discovery, cost-analysis, health-report, list-capabilities ] }

$ NEXUS_OMNIROUTE_SKILLS=list-capabilities node packages/cli/dist/main.js skills run --skill list-capabilities "List capabilities"
# OmniRoute Agent Skills Catalog ... (46 skills)          -> exit 0

$ node packages/cli/dist/main.js skills run --skill list-capabilities "List capabilities"
error: NEXUS_AGENT Tool "omniroute_list-capabilities" is not allowed (denied)   -> exit 1 (fail closed)
```

## Verification

- `node --disable-warning=ExperimentalWarning --test packages/core/test/tool-registry.test.ts packages/cli/test/omniroute-skill-adapter.test.ts tests/wave-05-omniroute.test.ts tests/wave-05-boundaries.test.ts`
- `npm run verify` — **passed** (`format:check passed`, `lint passed (53 source files)`, clean
  `tsc -b`, every suite green, process exit `0`) on Windows; the CI matrix reruns it on Ubuntu + Windows
- Boundary suites pin the additive-only file set (53 `packages/*/src` files), the index deltas and
  the unchanged `@nexus/contracts` surface

## Acceptance checklist

- [x] OmniRoute skills are discoverable (`nexus skills discover`)
- [x] Skills register as agent tools (`ToolRegistry.refresh` + `bind`)
- [x] An agent run executes a skill and returns its result
- [x] Permission isolation, failure handling and timeout tests pass
- [x] Credential never reaches definitions, results or metadata
- [x] Additive-only API; no public contract change

## Limitations

- Skills without a `message`-shaped request cannot be expressed yet; the adapter intentionally
  rejects unknown arguments instead of forwarding them.
- A catalog snapshot is taken at `bind` time; hosts refresh and re-bind to adopt new skills.
- Only `type: "text"` artifacts are mapped; other artifact types are rejected as protocol errors.
