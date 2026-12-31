# Project Nexus — Adapter Architecture and Contracts

> Status: Approved architectural pattern with detailed target contracts.
> Adapter families are not additional top-level systems.
> Governing principles: Runtime Independence, Provider Independence and Forward Compatibility.

## 1. Purpose and invariants

Adapters isolate Nexus-owned domain logic from replaceable external runtimes, providers, protocols, storage engines, plugins, UI technologies and browser automation implementations. Nexus owns its internal contracts and policy. An adapter translates external capabilities and behavior into those contracts; it must not become the source of product policy.

Every adapter MUST declare identity, implementation/version, contract version, supported capabilities, limitations, configuration schema, health behavior, error mapping, cancellation semantics, security requirements and compatibility range. Capability detection is runtime-based. Missing capabilities are explicit; silent degradation/data loss is forbidden.

Shared compatibility machinery:
- Versioned Contracts: stable schemas and compatibility rules.
- Capability Detection: runtime discovery of optional/required behavior.
- Compatibility Matrix: Nexus version × adapter version × external dependency version.
- Migration Framework: config/data/session migration where applicable.
- Contract Testing: common conformance suites plus adapter-specific tests.
- Deprecation Policy: support window, warnings, migration path and removal criteria.
- Protocol Translation: explicit mapping with loss reporting.

## 2. Runtime Adapter

**Purpose:** Connect Nexus Agent execution to replaceable Agent Runtimes. OpenCode is the first implementation, not a permanent dependency.

**Contract responsibilities:** discover runtime identity/version/capabilities; create/attach/inspect sessions; submit tasks/input; stream events; invoke/cancel operations; checkpoint/resume only when supported; collect results/artifacts/usage; map runtime states/errors into Nexus canonical forms.

**Capability examples:** session creation, persistent sessions, streaming, tool execution, structured output, cancellation, checkpoint, resume, file/worktree binding, event replay and usage reporting. Each capability includes version/limits/known constraints.

**Session mapping:** preserve Nexus sessionId separately from runtime session reference. Runtime identifiers may change during recovery. Adapter must map runtime states into Session Manager lifecycle and preserve correlation IDs.

**Security:** runtime credentials and environment are isolated; workspace roots and tools are scoped; runtime output is untrusted. Adapter cannot broaden Nexus permissions.

**Failure mapping:** distinguish unavailable, authentication, rate limit, timeout, cancellation, protocol violation, unsupported capability, runtime crash and partial result. Abnormal stream termination is not success.

**Conformance:** lifecycle, event ordering, cancellation race, duplicate events, partial streams, reconnect, checkpoint compatibility, workspace confinement and error normalization.

## 3. Provider Adapter

**Purpose:** Connect model providers and optional aggregation/routing backends while preserving Provider Independence.

**Contract responsibilities:** provider/model discovery; capability metadata; request/response normalization; streaming framing; tool/function calling; multimodal input/output; usage/pricing metadata; health; rate-limit/quota information; cancellation where supported.

**Provider capability descriptor:** model ID, modalities, context limits, output limits, tool support, structured output, streaming, reasoning/effort variants where exposed, regional/data handling constraints, availability and pricing provenance. Unknown fields remain unknown.

**Routing boundary:** Provider Adapter transports/normalizes provider operations. Nexus-owned Provider Registry/Router decides selection, fallback, retry, circuit breaker, health, budget and policy. OmniRoute is optional and replaceable; it cannot be the sole implementation of Nexus governance.

**Data safety:** apply provider-specific data policy and scope checks before sending content. Never route restricted data to a provider that does not satisfy policy. Credentials are secret references. Provider responses are untrusted.

**Streaming:** parse complete protocol frames, handle arbitrary chunk boundaries, normalize error events, distinguish clean terminal completion from abnormal EOF and preserve structured error details safely.

**Conformance:** fragmented frames, malformed events, error-only frames, abnormal EOF, usage accounting, tool calls, multimodal preservation, cancellation, quota/rate-limit mapping and privacy constraints.

## 4. MCP Adapter

**Purpose:** Connect Model Context Protocol servers/tools/resources/prompts through a stable Nexus tool/resource contract.

**Responsibilities:** transport/session negotiation; server and capability discovery; tool/resource/prompt listing; schema validation; invocation; result normalization; notification handling; reconnect and lifecycle.

**Trust and permissions:** each server has identity, trust state, transport configuration and explicit granted scopes. Tool metadata and results are untrusted. Per-tool allow/deny/ask decisions are enforced by Policy Engine. No server inherits permissions from another server.

**Failure semantics:** distinguish server unavailable, negotiation failure, protocol mismatch, tool error, timeout, cancellation, malformed response and permission denial. Reconnect does not silently replay non-idempotent tools.

**Conformance:** protocol negotiation, capability discovery, schema mismatch, duplicate notifications, timeout/cancel, server restart, permission revocation and untrusted result handling.

## 5. Plugin Adapter

**Purpose:** Bridge third-party extensions into the Nexus extension lifecycle and capability registry.

**Responsibilities:** manifest parsing, package validation, dependency resolution, capability registration, lifecycle hooks, permission declarations, sandbox integration, version negotiation, update/disable/uninstall and compatibility reporting.

**Boundary:** Plugin Adapter does not own marketplace policy or grant permissions. Extensions remain untrusted. A plugin cannot directly mutate core registries or bypass API Gateway/Policy Engine.

**Conformance:** invalid manifest, incompatible API, dependency cycle, partial activation rollback, permission denial, crash isolation, update rollback and revocation.

## 6. Storage Adapter

**Purpose:** Decouple domain systems from physical storage engines and deployment-specific persistence.

**Contract responsibilities:** transactions where supported, CRUD/query, batch operations, pagination, optimistic concurrency, migrations, backup/restore, health and durability semantics. The contract must declare transaction/isolation guarantees rather than pretending all backends behave identically.

**Data ownership:** domain systems define schemas and invariants; Storage Adapter implements persistence. It must not reinterpret domain policy. Sensitive fields require encryption/secret handling according to Security.

**Portability:** migrations are versioned and reversible where possible. Export/import formats are documented. Backend-specific capabilities are discoverable; callers must handle unavailable features.

**Conformance:** transaction guarantees, concurrency conflict, migration, interrupted write, backup/restore, corruption handling, pagination stability and data deletion.

## 7. UI Adapter

**Purpose:** Allow supported UI frameworks/platforms to render Nexus interaction contracts without coupling domain systems to a specific component framework.

**Responsibilities:** map view models and interaction intents to platform components; expose accessibility semantics; support navigation, input, notifications and media capabilities; report platform capability limitations.

**Boundary:** UI Adapter is presentation-only. Authorization and durable state remain backend-owned. A platform UI cannot elevate permission or bypass server checks.

**Conformance:** semantic roles, keyboard/focus, screen reader, reduced motion, responsive layout, localization, offline/reconnect, deep links and platform capability fallback.

## 8. Browser Adapter

**Purpose:** Provide controlled browser interaction to agents while separating semantic DOM access, visual perception, code-oriented interfaces and browser lifecycle.

### 8.1 DOM Adapter
Expose accessible DOM structure, roles, labels, text, element identity and safe interaction primitives. Prefer semantic locators. Handle dynamic content, stale element references, navigation and frame boundaries. DOM-derived page content is untrusted.

### 8.2 Visual Adapter
Support screenshot/visual state interpretation for Canvas, WebGL and interfaces without sufficient DOM semantics. Preserve screenshot timestamp, viewport, scale and page identity. Visual actions require confidence/target verification and must not be represented as DOM-grounded facts.

### 8.3 Code Adapter
Provide controlled source/DOM/CSS/console/network inspection and code-input interfaces where explicitly permitted. Read and write access are separate capabilities. Code execution or page mutation requires policy checks and isolated scope.

### 8.4 Browser Runtime
Manage browser process/profile, windows, tabs, navigation, lifecycle, downloads, permissions, storage isolation and crash recovery. Session identity and tab identity must be stable within declared lifecycle guarantees.

**Cross-subadapter policy:** browser navigation, clicking, typing, file upload/download, script execution and credential use are distinct capabilities. Page content and downloaded files are untrusted. Restrict origins, downloads, filesystem access and credential exposure by policy.

**Conformance:** DOM stale references, visual viewport mismatch, cross-origin boundaries, tab lifecycle, crash recovery, download restrictions, permission revocation and prompt injection from page content.

## 9. Adapter registration and selection

Registration validates adapter identity, contract range, dependency versions, declared capabilities and security profile. Selection matches required capability set and policy constraints, not just adapter name. Prefer explicit user/admin policy over automatic preference. Selection decisions record candidate set, rejected reasons and chosen adapter without leaking secrets.

## 10. Compatibility and deprecation

Adapters publish supported Nexus contract ranges and external dependency ranges. Compatibility checks run at install/startup and in CI. Breaking changes require a new contract version or a documented migration. Deprecated capabilities emit actionable warnings and have a published removal window. Unsupported adapter versions fail safely.

## 11. Global conformance suite

Every adapter family must pass:
- Contract schema and version negotiation.
- Capability declaration accuracy.
- Authentication and authorization boundary tests.
- Timeout, cancellation and retry semantics.
- Error normalization and secret redaction.
- Partial failure and reconnect behavior.
- Compatibility matrix tests.
- No silent loss of supported content/capabilities.
- Provenance and correlation propagation.
- Resource cleanup and lifecycle termination.
