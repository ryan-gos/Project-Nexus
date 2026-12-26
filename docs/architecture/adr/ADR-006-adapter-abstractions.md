# ADR-006: Adapter abstractions for providers, agents and sessions

- **Status:** Accepted
- **Date:** 2026-12-26
- **Overview IDs:** D7

## Context

Vendor integrations change faster than core. Core must stay provider-agnostic and testable without
real vendors, while integrations plug in without editing core.

## Decision

- Provider: `ProviderFactory.create(config, context) -> ProviderAdapter` with `ProviderDescriptor`
  (`id`, `name`, `version`, `contractVersion`, `capabilities`, optional `deprecated`),
  `ProviderContext` (`providerId`, `logger`, `config`, `events`), optional `healthCheck`/`dispose`
  (`packages/contracts/src/provider.ts`). Core ships `ProviderRegistry` + `CapabilitySet`
  (`packages/core/src/provider-registry.ts`): validates ids against
  `/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/`, rejects duplicates, validates adapters and capability
  descriptors (unique, SemVer), checks `contractVersion` compatibility on creation.
- Capability detection: `CapabilitySet.supports(id, minVersion?)` / `require(id, minVersion?)`;
  `require` throws `ProviderError` with available capabilities in details.
- Agent: `AgentFactory`/`AgentAdapter`, `AgentDescriptor`, `AgentRequest`/`AgentResponse`,
  `AgentRunOptions` (`signal`, `timeoutMs`), `FinishReason` (`packages/contracts/src/agent.ts`).
- Session: `SessionDescriptor`, `SessionMessage`, `CreateSessionInput`, `AppendMessageInput`,
  `SessionStore` (`packages/contracts/src/session.ts`); no concrete store in Wave 01.
- Events for registration/creation: `nexus.core.provider.registered` / `.created`.

## Consequences

- Vendor/agent/session packages live outside `@nexus/core` and never get imported by core.
- Adapters validate their own config and throw `NexusError` subclasses with `cause`.
- Concrete agent and session implementations are deferred to later waves behind these contracts.
