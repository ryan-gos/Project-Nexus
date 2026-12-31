# Project Nexus — Test Strategy and Release Acceptance Specification

## 1. Test pyramid and evidence

- Static checks: formatting, lint, type checks, schema validation and dependency/license policy.
- Unit tests: deterministic domain logic, state transitions, validation and error mapping.
- Contract tests: API/event/adapter compatibility and consumer-provider agreement.
- Integration tests: persistence, queues, provider simulators, runtime adapters and policy enforcement.
- End-to-end tests: user journeys across UI, gateway, orchestration and durable state.
- Resilience tests: outage, retry, crash, replay, timeout, corruption and recovery.
- Security tests: authorization, scope isolation, injection, secret redaction, dependency and artifact integrity.
- Accessibility/usability tests: keyboard, screen reader, reduced motion and responsive layouts.

Test results are evidence tied to exact commit SHA, environment, toolchain, command, test selection and timestamp. A skipped test is not a pass.

## 2. Traceability

Every requirement has a stable requirement ID, owner, risk, acceptance criteria and linked tests. A release candidate is traceable from requirement to implementation commit to test evidence to review decision. Untested requirements are explicitly marked NOT_VERIFIED.

## 3. Determinism and test data

Tests use isolated fixtures, deterministic clocks/IDs where practical and controlled provider/runtime fakes. Never use live production credentials. Avoid external network dependencies in unit tests. Integration tests may use sandbox services with bounded quotas. Sensitive fixture data is synthetic.

## 4. Adapter conformance

Each Adapter family runs the shared contract suite plus implementation-specific tests. Test missing capabilities, version mismatch, malformed payloads, cancellation, timeout, partial failure, reconnect, resource cleanup and permission boundaries. Adapter claims must match observed behavior.

## 5. Failure-path minimums

Every long-running operation tests duplicate submission, cancellation race, worker crash, restart/recovery, timeout, stale event, invalid transition and terminal-state immutability. Every external side effect tests idempotency/reconciliation. Every stream tests fragmented frames, error frames and abnormal EOF.

## 6. Security gates

Required checks include secret scanning, dependency vulnerability review, unsafe permission changes, untrusted PR isolation, input/schema validation and authorization tests. Findings are severity-classified. Critical/high issues block release according to policy; exceptions require documented owner, scope, expiry and approval.

## 7. Platform matrix

CI must define supported OS/runtime/toolchain combinations and test the required matrix. Platform-specific failures cannot be hidden by a green result on another platform. Record environment details and distinguish unsupported from skipped.

## 8. Release gate

Release eligibility requires:
- all required checks successful on the exact candidate SHA;
- required independent reviews completed;
- no unresolved blocking security/reliability issue;
- migration and rollback/forward-fix plan verified;
- compatibility matrix validated;
- release notes and known limitations published;
- artifact provenance/integrity verified;
- backup/restore requirements satisfied for stateful changes;
- post-release monitoring and rollback owner assigned.

Merge and release are separate decisions. CI success alone does not authorize release.

## 9. Post-release verification

Use staged rollout where supported. Verify health, error rates, latency, queue depth, provider success, budget accounting and critical journeys. Define rollback triggers before deployment. Rollback itself must be tested and must not corrupt forward-only data migrations.

## 10. Acceptance reporting

Report exact SHA, checks run, pass/fail/skipped counts, environment matrix, test coverage scope, known gaps, security findings, review approvals and release-gate outcome. Never claim complete verification when evidence is partial.
