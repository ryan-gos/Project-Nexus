# Dependency Graph — Provider / Agent / Session

**Status:** Wave 01.1 review
**Owner:** A3 — Architecture Contract Engineer
**Scope:** contract-level dependencies among the three future core domains and the Wave 01 package layers.

## 1. Package layer graph (authoritative, lint-enforced)

```text
@nexus/contracts  <-  @nexus/infrastructure  <-  @nexus/core  <-  @nexus/cli
```

Enforced by `scripts/lint.mjs` (`dependency-direction`), documented in
`docs/architecture/module-boundaries.md` §2. All new contract types for Provider, Agent and Session
live in `@nexus/contracts`; no new package or layer is introduced.

## 2. Domain dependency graph (contract modules in `packages/contracts/src`)

Solid arrows are `import` edges that exist today; dashed arrows are proposed (Wave 02) or
one-way type-only references. Edges point from **importer → imported**.

```text
                         +---------------------+
                         |  shared primitives  |
                         |  version, errors,   |
                         |  events, logger,    |
                         |  config, services,  |
                         |  capability, usage  |
                         +---------------------+
                           ^       ^        ^
                           |       |        |
                   +-------+       |        +--------+
                   |               |                 |
             +-----------+   +-----------+   +-----------+
             |  session  |   |  provider |<--|   agent   |---(type-only -).
             +-----------+   +-----------+   +-----------+               |
                   ^                                  |                   |
                   |                                  |                   |
                   +----------(type-only, ids)--------+                   |
                                                                          |
             agent may reference session ids (AgentRequest.sessionId) ----+
             but session NEVER imports agent or provider.
```

```mermaid
graph LR
  shared["shared primitives<br/>version · errors · events · logger · config · capability · usage"]
  session["session"]
  provider["provider"]
  agent["agent"]

  session --> shared
  provider --> shared
  agent --> shared
  agent -->|"imports CapabilityDescriptor,<br/>ProviderDescriptor (today)"| provider
  agent -.->|"optional type-only:<br/>session ids / resume port"| session
```

### 2.1 Import edges as they exist today (evidence)

| Importer | Imports | Kind | Location |
| --- | --- | --- | --- |
| `provider.ts` | `config`, `events`, `logger`, `version` | type-only | `packages/contracts/src/provider.ts:1-4` |
| `agent.ts` | `logger`, `provider` (`CapabilityDescriptor`, `ProviderDescriptor`) | type-only | `packages/contracts/src/agent.ts:1-2` |
| `session.ts` | *(none)* | — | `packages/contracts/src/session.ts:1` |
| `events.ts` | `errors`, `version` | type-only | `packages/contracts/src/events.ts:1-2` |
| `module.ts` | `config`, `events`, `logger`, `observability`, `services`, `version` | type-only | `packages/contracts/src/module.ts:1-6` |
| `provider-registry.ts` (core) | `@nexus/contracts` | runtime | `packages/core/src/provider-registry.ts:1-17` |
| `kernel.ts` (core) | `@nexus/contracts`, `@nexus/infrastructure` | runtime | `packages/core/src/kernel.ts:11-20` |

**There is no runtime import among `provider`, `agent`, `session`.** All cross-domain edges in
contracts are `import type` and thus erased at emit.

## 3. Proposed direction (Wave 02)

| Edge | Allowed? | Rationale |
| --- | --- | --- |
| Provider → Session | **No** | Provider is stateless transport/model invocation; it must not know conversations. |
| Provider → Agent | **No** | Tools are passed *into* a provider request by the agent layer; the provider never calls back into an agent (this would create an Agent ↔ Provider cycle). |
| Session → Provider | **No** | Session persists opaque messages; it does not model provider calls. |
| Session → Agent | **No** | Session may *store* `agentId` as a primitive string but never imports agent types. |
| Agent → Provider | **Yes (type-only)** | Agent selects a model ref and shapes provider requests; already true at `agent.ts:1-2`. |
| Agent → Session | **Yes (type-only, ids/port)** | Agent attaches runs to a session via `sessionId` and may use a resume/checkpoint port; must be optional. |
| Provider/Session/Agent → shared | **Yes** | Shared primitives carry no domain logic. |

Constraint to preserve: **cross-domain references that cross a persistence boundary use primitive
identifiers (`string`/`BrandedId`), not imported types**, so a store or adapter can be built without
dragging in another domain's contract.

## 4. Acyclicity argument

1. Define the graph over the three domain nodes plus a `shared` sink (nodes with no outgoing edges to
   other domain nodes).
2. `session` has outgoing edges only to `shared` → it is a sink among domains, so no cycle can pass
   through `session`.
3. `provider` has outgoing edges only to `shared`. By design (§3) it has **no** edge to `agent` or
   `session`. Provider cannot be reached from itself through any path that leaves it, so it cannot
   participate in a cycle.
4. `agent` may point to `provider`, `session`, and `shared`. Since neither `provider` nor
   `session` points back to `agent`, no cycle exists: the only candidate cycle would require
   `provider → agent` or `session → agent`, both forbidden.
5. Therefore the subgraph `{session, provider, agent, shared}` is a DAG with topological order
   `shared, session, provider, agent`.

**Mechanical guard (Wave 02 recommendation):** add a lint rule / contract test asserting that
`session.ts` imports no `provider`/`agent`, and `provider.ts` imports no `agent`/`session`.
Current lint only checks package boundaries, not intra-package domain edges.

## 5. Runtime coordination graph (informational)

Runtime implementations (Wave 02+) are `NexusModule`s in `@nexus/core` (or future consumer packages
behind module registration), coordinated by the kernel lifecycle (`lifecycle.ts`), never by direct
cross-imports:

```text
        NexusKernel  (created -> initializing -> ... -> running -> stopping -> stopped)
             |
             +-- ProviderRegistry / ProviderRuntime module  (service key nexus.core.providers)
             +-- AgentRuntime module                        (service key nexus.agent.runtime)
             +-- SessionManager module                      (service key nexus.session.manager)
                        |  depends on Database interface (@nexus/infrastructure)
             |
        event bus  nexus.provider.*   nexus.agent.*   nexus.session.*
```

- Module-to-module calls go through `ServiceRegistry` (`module-boundaries.md` §4) or the event bus,
  never through imports.
- Domain run/session lifecycles (agent run state, session status) are **distinct** from kernel/module
  lifecycle states and must not reuse `LifecycleMachine` (`lifecycle.ts:29`) state names.
- Dependency order at start: `session`/`provider` modules before `agent` module; stop in reverse.
