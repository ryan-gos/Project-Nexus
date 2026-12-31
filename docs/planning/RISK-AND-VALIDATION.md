# Project Nexus — Risk and Validation

Baseline: commit `c6f6daf`. Sources: `README.md`, `AGENTS.md`, `docs/specifications/` (test strategy, coverage matrix, adapter architecture). A specified requirement is not implemented, tested or accepted by virtue of documentation. Record requirement ID, owner, spec version, exact implementation SHA, command/environment, test result, CI run, independent review, known limits and acceptance decision (`docs/specifications/REQUIREMENTS-TRACEABILITY-AND-COVERAGE-MATRIX.md` §5). Skipped, stale and missing checks are not passes.

Status vocabulary: IMPLEMENTED / PARTIAL / SPEC_ONLY / NOT_STARTED / BLOCKED / ADR_REQUIRED.

## Layered tests

| Layer | Concrete checks | Target slice |
| --- | --- | --- |
| Static | Format, lint, type/build, schema compatibility, dependency and secret scans | Every change; record exact SHA and toolchain |
| Unit | Provider version/capability mismatch; budget reservation under concurrency; agent cancellation terminal semantics; DAG cycles/limits; session transition and stale revision | H1/H2 contracts and state machines |
| Contract | All seven adapter families: capability discovery, version mismatch, malformed payload, cancel/timeout, abnormal EOF, cleanup, permission boundary; API/event schemas and deprecation | `docs/specifications/ADAPTER-ARCHITECTURE-SPECIFICATION.md` §§2–8 |
| Integration | Provider simulator throttling/fallback/circuit transitions; SQLite crash/restart and migrations; policy execution-time recheck; duplicate dispatch and worker reassignment | H1/H2 durable operations |
| End-to-end | Scoped workspace → approved task → streamed result → reconnect/replay; keyboard, screen-reader, responsive and error/offline journeys | H5; no graphical UI evidenced today |
| Resilience/security | Storage outage, queue saturation, partition, cancellation race, forged trigger, stale approval, revoked identity, untrusted PR, secret redaction, restore drill | H5 release acceptance |

Use isolated synthetic fixtures, controlled provider/runtime fakes and deterministic IDs/clocks where practical. No production credentials or external network in unit tests. Existing test locations in `packages/*/test` are test files, not passing results; no build or test suite was run for this baseline.

## Risk, failure and recovery

| Risk / trigger | Required validation | Containment and rollback |
| --- | --- | --- |
| Provider outage, partial stream or unsafe fallback | Timeouts, fragmented/error frames, abnormal EOF, capability/policy mismatch, budget exhaustion | Stop retries at budget; expose degraded state; switch only to eligible declared adapter; disable new route; retain prior adapter/config until conformance passes |
| Agent cancelled run recorded as success | Regression test at AgentRunController and AgentRunner result/checkpoint boundary | Do not publish succeeded outcome until canonical terminal semantics are fixed; reconcile persisted run state before exposing UI status |
| Duplicate orchestration dispatch / worker crash | Idempotency, lease expiry, restart/reassignment, terminal immutability | Pause dispatch; recover from durable checkpoint; reconcile external side effects before retry; never replay unsafe non-idempotent action blindly |
| Stale policy or approval at execution | Deny precedence, parameter hash change, revocation, scope escalation | Fail closed; recheck at consequential execution; revoke grants; retain audit trail; no UI/text-based grant |
| Migration or storage corruption | Preflight checksum, backup/restore drill, interrupted migration, old/new compatibility | Halt rollout; restore verified backup or forward-fix; binary rollback alone is unsafe after incompatible data change |
| Sync conflict or stale index | Offline/rejoin, duplicate/out-of-order delivery, tombstones, permission revocation, deletion propagation | Quarantine conflicting records; preserve originals; rebuild derived indexes; never silently last-write-wins sensitive data |
| NACG stale head/check/review | Changed SHA, skipped/missing check, identity collision, branch-protection denial | Block merge; require exact-head checks and fresh independent review; no force-push/bypass. CI success does not authorize release |
| School Node outage or resource pressure | Disk/queue/budget ceilings, provider outage, credential revocation | Stop intake; preserve task metadata; report degraded; rotate/revoke credentials; no implicit fallback to another machine |

## Phase gates

1. **H1 Provider Independence:** accepted relevant ADRs; provider conformance and fault-injection evidence for routing, fallback, circuit breaker and budget; `npm run verify` clean on exact SHA.
2. **H2 Orchestrator:** durable DAG, conflict, cancellation, replay, worker-loss and reassignment tests; policy/approval tests; independent review tied to head SHA.
3. **H5 integration/release:** full platform matrix, security/accessibility/resilience and end-to-end checks; artifact integrity, compatibility, migration/restore and rollback evidence; release owner and rollback triggers. Merge and release are separate decisions (`docs/specifications/TEST-STRATEGY-AND-RELEASE-ACCEPTANCE-SPECIFICATION.md` §8).

All gates are planned, not passed. On failure: freeze promotion, preserve evidence, classify cause, fix at source, rerun affected layers plus full gate on the new SHA; a prior green run is stale.
