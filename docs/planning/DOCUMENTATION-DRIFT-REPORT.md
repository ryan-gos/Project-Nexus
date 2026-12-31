# Project Nexus — Documentation Drift Report

Baseline SHA: c6f6daf89950d8b5603c600ea5155a0e81ba28cd (implementation evidence baseline; this branch changes documentation only).
Evidence boundary: repo source/tests at c6f6daf89950d8b5603c600ea5155a0e81ba28cd checked; npm run verify at baseline passed 1203 pass, 0 fail before final docs edits. Test evidence identifies existing passing test files at exact paths below.
Prepared 2026-12-31. Main-agent doc fixes are out of scope here.

## 1. README status labels vs full specification status

README.md:14-27 Implementation status labels each area. Against the approved target specs (docs/specifications/*-SYSTEMS.md, *-CAPABILITIES.md), several labels overstate completion:

| README area | README label | Full-spec status | Evidence | Drift |
|---|---|---|---|---|
| Contracts and errors | Implemented | PARTIAL | packages/contracts/src/errors.ts NexusError hierarchy; packages/contracts/test/errors.test.ts | README says Versioned Provider, Agent and Session contracts; contracts.ts:109-121 seeds provider/agent/session 1.0.0/1.1.0 only. Contracts exist; full contract inventory, schemas and deprecation workflow not complete. |
| Kernel and modules | Implemented | PARTIAL | packages/core/src/kernel.ts:78 NexusKernel; module-registry.ts:37 ModuleRegistry; event-bus.ts:32 EventBus; config.ts:28 ConfigService; services.ts:3 ServiceContainer; packages/core/test/kernel.test.ts, packages/core/test/module-registry.test.ts, packages/core/test/event-bus.test.ts, packages/core/test/config.test.ts, packages/core/test/services.test.ts, packages/core/test/lifecycle.test.ts | Foundation implemented; full contract/health semantics, shutdown work-drain policy acceptance (Core spec section 2) not evidenced. |
| Provider runtime | Implemented | PARTIAL | packages/core/src/provider-registry.ts:90 ProviderRegistry; provider-runtime.ts:675 ProviderRuntime; vendor-provider.ts:898 createVendorProviderFactory; packages/core/test/provider-conformance.test.ts, packages/core/test/provider-version-gate.test.ts, packages/core/test/provider-routing.test.ts, packages/core/test/provider-runtime.test.ts | Registry/catalog/dispatch exist; provider fallback/retry/circuit-breaker, full modality/policy preservation, external-version matrix missing (Efficiency/Reliability specs). |
| Provider implementations | Partial | Partial | echo/fixture/vendor provider factories; packages/cli/test/echo-provider.test.ts, packages/cli/test/vendor-provider.test.ts | Label consistent: fallback/retry/circuit breaker not complete. |
| Agent runtime | Implemented | PARTIAL | packages/core/src/agent-runtime.ts:400 AgentRegistry/800 AgentRuntime; agent-runner.ts:138 AgentRunner; packages/core/test/agent-runtime.test.ts, packages/core/test/agent-runner.test.ts, packages/core/test/runtime-hardening.test.ts | Registry/runner/tool-policy foundation real; full Agent spec (descriptor validation, checkpoint compatibility, provenance, complete lifecycle) missing. README overstates full Agent spec completion. |
| Orchestration | Partial | SPEC_ONLY | AgentRunner runs one agent task (agent-runner.ts:267-305, product.ts:272); no workflow/DAG code found; no orchestrator tests | Partial credit belongs to adjacent one-agent runner, not an Orchestrator. Full H2 orchestrator is target behavior only. |
| Session management | Implemented | PARTIAL | packages/contracts/src/session.ts:60 SessionStore; packages/core/src/session-runtime.ts:46 SessionStateMachine/111 InMemorySessionStore; packages/infrastructure/src/session-store.ts:241 SqliteSessionStore; packages/core/test/session-runtime.test.ts, packages/infrastructure/test/session-store.test.ts, packages/infrastructure/test/session-concurrency.test.ts, packages/infrastructure/test/session-revision.test.ts | In-memory + SQLite stores, checkpoints, resume exist; public states only active/archived/deleted; leases, disconnect recovery, ownership isolation, full lifecycle missing. README overstates; catalog PROJECT-NEXUS-SYSTEM-CATALOG.md:10.2 correctly says Partial. |
| SQLite | Implemented | PARTIAL | packages/infrastructure/src/database.ts:63 SqliteDatabase; migrations.ts:33 defineMigration/43 Migrator; packages/infrastructure/test/database-migrations.test.ts, packages/infrastructure/test/database-serialization.test.ts | node:sqlite abstraction, serialized connection, migrations exist; backup/restore, retention, multi-backend conformance are target behavior (Persistence spec). |
| OmniRoute skills | Partial | Partial | packages/cli/src/omniroute-skills.ts:120 OmniRouteSkillAdapter; packages/cli/test/omniroute-skill-adapter.test.ts | Skill adapter (3.x) exists; not a complete OmniRoute Provider Adapter. Label consistent. |
| CLI | Implemented | PARTIAL | packages/cli/src/index.ts:595 runCli; packages/cli/test/cli.test.ts, packages/cli/test/product-command.test.ts | CLI entry surface implemented; README Implemented covers commands only, not governed automation/durable runs (Automation spec). |
| HTTP/IPC transports | Not completed | SPEC_ONLY | No application server code found; sse.ts/stream-framing.ts are transport helpers only | Consistent; no generic remote transport established. |
| Provider fallback/retry/circuit breaker | Not completed | SPEC_ONLY | Adjacent timeout/cancel only (agent-runtime.ts:118-145, provider-runtime.ts:339-395) | Consistent. |
| H5 integration QA and full orchestration | Not completed | SPEC_ONLY | No H5/QA orchestration code found | Consistent. |

Net drift: README marks Agent runtime and Session management Implemented; against specs both are PARTIAL (working slices). README Kernel/Modules and Provider runtime labels likewise describe foundations, not full targets. SYSTEM-CATALOG.md:10.2 is more accurate; README should soften those labels or point to the catalog.

## 2. ADR backlog ID collision vs docs/architecture/adr

docs/specifications/ADR-BACKLOG-AND-DECISION-RECORDS.md:15-49 defines backlog IDs ADR-001 through ADR-025 as OPEN decisions (persistence backend, API transport, policy representation, UI framework, sync conflict strategy, etc.).
docs/architecture/adr/README.md:11-47 defines accepted ADRs ADR-001 through ADR-038 (contracts-first monorepo, zero runtime deps, SQLite behind Database, versioned contracts, cost & budget, OmniRoute skill adapter, etc.).
Same IDs, different decisions and different authorities: backlog IDs are proposed/open; accepted-ADR IDs are binding. Matching numbers do not mean those choices were accepted. Resolve the naming/authority collision (e.g. renumber the backlog) before treating backlog IDs as implementation prerequisites. ADR-034 is absent from the accepted sequence; do not infer its contents.

## 3. Broken link docs/wave-05/cost-budget.md:5

Baseline `c6f6daf` `docs/wave-05/cost-budget.md:5` reads `[ADR-036](../../architecture/adr/ADR-036-cost-budget-tracking.md)`. From `docs/wave-05/` that resolves to `architecture/adr/...` at the repository root, which does not exist; the real file is `docs/architecture/adr/ADR-036-cost-budget-tracking.md`. Fixed in this branch to `../architecture/adr/ADR-036-cost-budget-tracking.md`; link check now resolves.

## 4. UI mutation expired mismatch

UI Component and Interaction Contracts section 1: pending intents resolve to confirmed, rejected, expired or unknown (uiComp.md:9); ApprovalCard shows expiry and any parameter change invalidates prior approval (uiComp.md:111).
UI/UX Detailed Specification streaming states (section 2) are IDLE, COMPOSING, SUBMITTING, STREAMING, TOOL_PENDING, WAITING_APPROVAL, PAUSED, COMPLETED, INTERRUPTED, FAILED no expired state (uiux.md:31). Approval expiry/invalidation is mentioned only in prose (uiux.md:129); section 15 acceptance matrix (uiux.md:155-156) lists reconnect reconciliation, stale events, optimistic rollback and approval invalidation but not expired-mutation reconciliation.
Mismatch: component contract defines an expired resolution outcome and backend-enforced invalidation; UX spec does not define how expired mutations render or reconcile on streaming/session surfaces. Decide whether expired belongs in UI-UX states or remains component-layer only, then align both specs.

## Evidence boundaries

- Source/tests inspected by path and symbol; npm run verify at baseline c6f6daf89950d8b5603c600ea5155a0e81ba28cd passed 1203 pass, 0 fail. Tests present is not tests run for any individual unimplemented row.
- Status vocabulary: IMPLEMENTED / PARTIAL / SPEC_ONLY / NOT_STARTED / BLOCKED / ADR_REQUIRED. No entire system marked implemented from slices.
