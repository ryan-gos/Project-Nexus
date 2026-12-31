# Project Nexus — NACG and School Node Operational Specification

> Detailed operational profile composed from existing systems. Neither NACG nor School Node is a new top-level system.
> Merge authority: eligible low-risk PRs may auto-merge only after every configured gate passes; high-risk, security-sensitive or ambiguous cases require human control.

## 1. Scope

NACG (Nexus Automated Contribution Governance) coordinates GitHub issue/PR intake, triage, development, independent review, CI gates, merge eligibility, integration QA and post-merge bookkeeping. School Node is a constrained remote maintenance deployment profile for bug fixes, reviews and CI monitoring.

## 2. Contribution state machine

OPEN → TRIAGING → ACCEPTED → DEVELOPMENT → PR_OPEN → CI_RUNNING → REVIEWING → APPROVED → MERGE_GATE → MERGED → INTEGRATION_QA → COMPLETED.

Exceptional states: SECURITY_HOLD, CANCELLED, HUMAN_REQUIRED, REJECTED, CI_BLOCKED and REVIEW_CHANGES_REQUESTED. Every transition records actor, evidence, timestamp, policy version and reason. Invalid transitions are rejected.

## 3. Intake and triage

Intake captures repository/issue/PR identity, author trust, source revision, labels, links, changed paths and event provenance. External text, code and metadata are untrusted. Detect duplicates and classify Bug, Feature, Security, Question or Maintenance. Assign priority P0–P3 using impact, scope and urgency with evidence; uncertainty routes to human triage.

Do not run arbitrary issue-provided commands or PR scripts in a privileged environment. Intake cannot grant repository permissions.

## 4. Developer assignment

A Developer task must include reproduction evidence or explicit unknown, scope, acceptance criteria, allowed paths, base SHA, branch/worktree, test plan, risk and budget. Developer works in isolated worktree/branch. Preserve user changes. Limit repair attempts and avoid scope expansion. Each commit is tied to task/session and test evidence.

## 5. Independent review

Reviewer MUST be a separate Agent Session with independent context and no shared write credentials. Reviewer inspects diff against base, requirement, tests, security boundaries and repository conventions. Reviewer output is APPROVE or REQUEST_CHANGES with evidence and exact locations. Reviewer does not edit the Developer branch. A new commit invalidates approval for the old head SHA.

**Documentation impact:** reviewer checks affected specifications, contracts, architecture, implementation status and Wave records against verifiable evidence. Unresolved synchronization is reported, not counted as complete; the independent reviewer does not edit the developer branch.

Cross-system changes require two independent reviews. Database, Provider Runtime, Orchestrator core and security-sensitive changes use strict review and human approval as configured. No reviewer identity may be used to bypass platform rules.

## 6. CI and merge gate

Required checks must match exact current head SHA and authoritative branch-protection configuration. Skipped, stale, cancelled, missing or inconclusive checks are not success. Gate checks:
- required CI success;
- required approvals from eligible identities;
- no unresolved blocking review;
- branch up to date if repository policy requires;
- no security hold;
- scope/risk policy satisfied;
- mergeability and permissions verified immediately before action.

After all configured gates pass, ordinary low-risk PRs are eligible for automatic merge under the approved NACG policy. Cross-system, database, Provider Runtime, Orchestrator-core, security-sensitive or ambiguous changes require the stricter independent-review and human-approval path. Automation must respect authoritative branch protection and permissions; it must never force-push, disable checks or bypass repository rules. Rollout may be staged, but a temporary human-merge rollout phase must not silently redefine the long-term low-risk policy.

## 7. Post-merge

Record merge commit SHA; run main-branch integration QA; verify deployment/release only where authorized; update linked issue, Wave status, system implementation evidence and knowledge docs. A green PR CI does not replace post-merge integration checks.

## 8. School Node profile

School Node is a low-resource maintenance worker, not the primary development/orchestration host. It may monitor issues/PRs/CI, perform bounded triage, bug fixes and independent review, and submit reports. It must not depend on the home primary machine being online.

Concurrency is a configurable ceiling, initially no more than two AI Agent sessions and reduced to one if resource pressure occurs. The coordinator is a lightweight process, not an AI Agent. This is an initial policy ceiling, not a measured hardware guarantee.

Separate Developer and Reviewer workspaces, credentials and sessions. Reviewer receives read-only source access and review submission permission only where needed; it must not receive write/merge credentials. Keep GitHub App permissions minimal. Store private keys outside repositories with restrictive permissions. Do not expose OpenCode server directly to the public internet; use authenticated secure connectivity.

## 9. Resource and reliability controls

Enforce CPU/memory/disk quotas, task timeout, queue depth, log rotation, bounded retries and model/provider budgets. Detect low storage, thermal/resource pressure and provider outage. On pressure, stop accepting new work, preserve active task metadata and report degraded state. Avoid unbounded model loops.

## 10. Node security

Authenticate node identity; rotate/revoke credentials; scope repository access; verify webhook signatures if webhooks are enabled; deduplicate delivery IDs; treat repository content as prompt-injection input; isolate untrusted builds; do not expose secrets to PR code or logs. Node compromise triggers credential revocation and security hold.

## 11. Operational observability

Every task report includes repository, issue/PR, base/head SHA, task/session IDs, agent role, changed files, test commands/results, CI run IDs, review result, blockers, resource usage and next state. No report claims a test passed without a matching revision and evidence.

## 12. Acceptance suite

Duplicate webhook; forged event; malicious issue prompt; untrusted PR build; developer/reviewer identity collision; stale approval; changed head SHA; required check missing; branch protection denial; provider outage; home node unavailable; disk pressure; worker crash/restart; duplicate task dispatch; credential revocation and post-merge integration failure.
