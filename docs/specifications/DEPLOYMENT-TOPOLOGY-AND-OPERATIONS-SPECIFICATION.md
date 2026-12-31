# Project Nexus — Deployment Topology and Operations Specification

## 1. Deployment principles

Nexus supports multiple deployment profiles through adapters and configuration, not separate product architectures. A deployment declares nodes, roles, trust zones, resource budgets, connectivity, persistence ownership, backup policy and supported capabilities. No node is assumed to be permanently online.

## 2. Logical node roles

- Primary Development Node: full development runtime, orchestration, local integrations and heavier builds.
- Maintenance Node: constrained issue/PR maintenance, bounded bug fixes, independent review and CI monitoring.
- User Client: UI, voice/media input, local notifications and authorized device integration.
- Optional Worker Node: isolated task execution with declared capabilities.
- External Services: model providers, Git hosting, optional routing aggregation, storage and notification endpoints.

These are deployment roles, not new top-level systems. One physical machine may host several roles if isolation and resource budgets permit.

## 3. Control and execution planes

Control plane owns identity, policy, task state, scheduling, budget, audit and desired configuration. Execution plane performs bounded tasks through Runtime/Provider/Tool adapters. Loss of control-plane connectivity must not grant workers new authority. Workers may finish only already-authorized bounded work where policy permits; otherwise pause safely.

## 4. Connectivity and trust

Authenticate every node and service. Use encrypted transport and scoped credentials. Do not expose agent runtimes, databases or administrative endpoints directly to the public internet. Remote access uses authenticated private connectivity. Node identity is revocable. Network segmentation limits lateral movement.

## 5. Resource profiles

Each node declares CPU, memory, storage, GPU, network and power budgets. Scheduler uses measured capacity and current pressure, not static assumptions. Enforce concurrency, queue depth, timeouts, memory/disk ceilings and log rotation. Under pressure, stop accepting new tasks before risking corruption; preserve durable task state.

## 6. Configuration and secrets

Separate defaults, deployment configuration and secret references. Validate configuration at startup and report safe actionable errors. Secrets come from a protected secret store or restricted local files; never commit them or print them. Rotation supports overlap where providers allow. Revocation propagates to active sessions and workers according to policy.

## 7. Installation and upgrade

Installation verifies artifact provenance, compatibility and required capabilities. Upgrade sequence: preflight → backup → compatibility check → quiesce or drain work → apply migration → upgrade services/adapters → health checks → resume. Failed upgrade enters a documented recovery path. Configuration migrations are versioned and idempotent.

## 8. Health and observability

Liveness indicates process responsiveness; readiness indicates ability to accept work; dependency health is separate. Health records include node identity, software version, adapter versions, resource pressure and dependency status. Correlate logs/metrics/traces with task/session/request IDs while redacting sensitive data.

## 9. Backup, disaster recovery and node loss

Define RPO/RTO by data class. Replicate only authorized data. On node loss, mark leases expired after bounded grace, reconcile in-flight operations and avoid duplicate external side effects. Recover durable task metadata separately from runtime-specific session state. Unsupported session restore is reported rather than fabricated.

## 10. Shutdown and maintenance

Graceful shutdown stops intake, marks readiness false, checkpoints where supported, completes/cancels bounded operations, flushes durable events and closes resources. Forced termination is treated as crash recovery. Maintenance windows and upgrades are auditable.

## 11. Operational runbooks

Required runbooks: provider outage, runtime crash, node offline, storage pressure, queue backlog, sync conflict, credential compromise, failed migration, backup restore, corrupted index, high error rate and emergency disable of an adapter/extension.

## 12. Acceptance criteria

Node authentication/revocation; network partition; primary node unavailable; maintenance node resource pressure; graceful shutdown; crash recovery; duplicate lease; provider outage; credential rotation; upgrade rollback; backup restore; log redaction and no public administrative exposure.
