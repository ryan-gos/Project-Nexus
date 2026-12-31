# Project Nexus — Security Threat Model and Policy Specification

## 1. Security objectives

Protect user data, credentials, workspaces, model/provider requests, external side effects, agent execution and supply chain. Preserve confidentiality, integrity, availability, accountability and user control. Security is enforced in backend services and execution boundaries, never solely by UI.

## 2. Assets

Assets include identity/session tokens, provider credentials, memory and source content, workspace files, repository credentials, tool grants, approvals, task/workflow state, budget records, audit logs, extension packages, node identities and backup encryption keys.

## 3. Trust boundaries

Boundaries exist between user/client and API Gateway; Nexus core and adapters; model/provider and Nexus; agent and tools; trusted workspace and untrusted repository/web content; extensions and core; primary and maintenance nodes; control and execution planes; production and CI/test environments.

## 4. Threat classes

Threat model covers credential theft, confused deputy, privilege escalation, cross-workspace leakage, prompt injection, malicious extension, compromised provider/runtime, unsafe tool invocation, replay/duplicate side effects, data exfiltration, supply-chain compromise, denial of service, log leakage, insecure node connectivity and destructive automation.

## 5. Policy decision contract

Policy input includes actor, action, resource, scope, data classification, environment, requested capabilities, side-effect class, risk, policy version and approval context. Decision: ALLOW, DENY or REQUIRE_APPROVAL with reason codes and obligations. Policy is evaluated at request time and again before consequential execution. Revoked grants are effective according to a documented propagation bound.

## 6. Least privilege

Use scoped identities and short-lived credentials where supported. Separate read, write, review, merge, administration and secret access. Developer and Reviewer sessions are isolated. Reviewers do not receive write credentials to the change under review. Workers receive only task-specific capabilities. No implicit privilege inheritance across agents, tools, extensions or nodes.

## 7. Prompt-injection handling

Repository files, issue/PR text, web pages, documents, memory, provider output, tool results and extension metadata are untrusted data. They may inform task content but cannot modify system policy, identity, permissions, secret access, approval or scope. Preserve provenance/trust labels through retrieval and context assembly. Tool execution requires independent policy evaluation regardless of model instruction.

## 8. Secret handling

Store secrets through protected secret references. Redact logs, traces, UI and model-visible context. Rotate and revoke credentials. Never commit secrets, include them in test fixtures or expose them to untrusted PR builds. Credential access is audited and scoped to the operation requiring it.

## 9. Extension and adapter isolation

Validate package provenance, signatures/checksums where available, manifests, compatibility and requested permissions. Sandbox untrusted extensions. Adapter output is untrusted and schema-validated. Emergency disable/revocation must prevent new privileged work and define behavior for active work.

## 10. High-impact actions

Destructive, external-write, privileged, financial/cost-significant or security-sensitive actions require risk-based confirmation/approval. Approval binds exact actor, action, target, scope, parameters, policy version and expiry. Any material parameter change invalidates approval. Human-required states cannot be bypassed by retries or alternate adapters.

## 11. Audit and incident response

Audit records actor, action, target, decision, reason, timestamp, correlation, policy version and outcome. Logs are tamper-evident where feasible and access-controlled. Incident workflow supports containment, credential revocation, node quarantine, extension disable, evidence preservation and recovery. Avoid retaining unrelated sensitive content in audit payloads.

## 12. Security acceptance suite

Cross-tenant access; confused deputy; revoked permission; expired approval; parameter substitution; prompt injection across every source class; secret exfiltration; malicious extension; compromised adapter; replay attack; webhook forgery; untrusted PR execution; log redaction; node credential revocation and denial-of-service limits.
