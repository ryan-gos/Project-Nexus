# Wave 02-A Acceptance Report — Contract Infrastructure & Runtime Foundation

**Status:** Accepted — QA verification complete
**Owner:** A4 — Integration & QA Engineer
**Branch:** `agent/a4-qa` (base `ba801c2` = main with A1 + A2 + A3 merged)
**Date:** 2026-12-26
**Environment:** Windows, Node v24.19.0, npm 11.17.0, worktree `G:\Projects\OpenCode\nexus-worktrees\a4-qa`

## 1. Scope and method

- QA wrote only: new root test files under `tests/`, `docs/testing/**`, and this report under `docs/wave-02a/**`.
- No `packages/*/src`, `packages/*/test`, `scripts`, CI, or existing root tests were edited.
- New tests import exclusively through the published package roots `@nexus/contracts` and `@nexus/core`; no deep imports into `src/` or `dist/`.
- The additive-only API check embeds a Wave 01.1 baseline snapshot (commit `90c5ce6`) as constants and does not invoke git at test runtime.
- Existing tests and production expectations were not weakened or adjusted.

## 2. Conductor gate checklist (17 items)

| # | Gate item | Status | Evidence |
| --- | --- | --- | --- |
| 1 | Contract registry works | PASS | `tests/wave-02a-contracts.test.ts:142,160,175,219,232` — 1.0.0/1.1.0 accepted, exact reasons (consumer-ahead, provider-behind, major-mismatch, unsupported, invalid-version), duplicate registration throws `ContractError`, domains independent. |
| 2 | Provider domain gate | PASS | `tests/wave-02a-contracts.test.ts:251` — `ProviderRegistry.create` accepts 1.0.0/1.1.0, rejects 1.2.0/2.0.0 with `ContractError` details `{ domain: "provider", reason, providedVersion, hostVersion, minSupportedVersion }` and disposes each rejected adapter. |
| 3 | Agent contract usable | PASS | `tests/wave-02a-contracts.test.ts:555,556,574,599-661` — allowed/invalid transitions with `AgentError details { from, to, category: "invalid-transition" }`; cancel before/during/after terminal; timeout; adapter failure with cause. |
| 4 | Session contract usable | PASS | `tests/wave-02a-contracts.test.ts:676-848` — state machine active↔archived, →deleted terminal; store create/get/list, monotonic sequence, archive/restore/delete, checkpoints + deep-clone integrity, resume by checkpointId/latest/fromSequence, multi-session isolation. |
| 5 | Lifecycle + error model consistent | PASS (with low-sev D-Q1) | `tests/wave-02a-boundaries.test.ts:522-604` — `NEXUS_AGENT` / `NEXUS_SESSION` / `NEXUS_PROVIDER`, unique `nexus.agent.*` / `nexus.session.*` event names, provider events stay `nexus.core.provider.*`. Defect D-Q1: undocumented `invalid-session` category. |
| 6 | No cycles | PASS | `tests/wave-02a-boundaries.test.ts:337-522` — session.ts import-free; provider.ts no agent/session; agent.ts type-only to logger/provider/version; three runtime modules import only `@nexus/contracts`; full `packages/*/src` graph acyclic and direction-safe. |
| 7 | No unapproved breaking API changes | PASS | `tests/wave-02a-boundaries.test.ts:288-337` — every baseline export of provider/agent/session/contract/errors and every baseline core export/index re-export still present (removed/renamed = 0); additive exports enumerated in §4. |
| 8 | 216 existing tests pass | PASS | Baseline `npm test`: 216 tests / 47 suites / 0 skipped / 0 fail. After QA additions: 258 tests / 57 suites / 0 skipped / 0 fail (216 existing unchanged + 42 new). |
| 9 | All new tests pass | PASS | `tests/wave-02a-contracts.test.ts`: 30 tests / 6 suites; `tests/wave-02a-boundaries.test.ts`: 12 tests / 4 suites; combined 42 tests / 10 suites, 0 fail, 0 skipped. |
| 10 | Format | PASS | `npm run format:check` in `npm run verify` (exit 0); `node scripts/format.mjs --write` rewrote 0 files after QA edits. |
| 11 | Lint | PASS | `npm run lint` in `npm run verify` (exit 0). |
| 12 | Build | PASS | `npm run build` (`tsc -b` contracts → infrastructure → core → cli) in `npm run verify` (exit 0). |
| 13 | Typecheck | PASS | `tsc -p tsconfig.tests.json` includes `tests/**/*.ts` (`tsconfig.tests.json:9`); no diagnostics. |
| 14 | `npm run verify` exit 0 | PASS | `npm run verify` → `VERIFY_EXIT=0`, 258 tests / 57 suites / 0 skipped / 0 fail, duration 2627.47 ms. |
| 15 | Docs match code | PASS with low-sev doc notes | ADR-012..015, contract-versioning.md, contracts.md, adr/README.md checked against code. Mismatches D-Q1, D-Q2, D-Q3 (Low, non-blocking); `docs/testing` stale content fixed (D-Q4, closed). |
| 16 | Git clean | PASS after commit | This report and the QA files are committed on `agent/a4-qa`; working tree clean after commit (verified by `git status --short`). |
| 17 | 4 worktrees cleaned | READ-ONLY VERIFIED | Primary repo `git worktree list` shows only `G:/Projects/OpenCode/Project Nexus [main]` (ba801c2) and `G:/Projects/OpenCode/nexus-worktrees/a4-qa [agent/a4-qa]`. A1/A2/A3 worktrees are already removed; `a4-qa` remains until merge and must be removed by the conductor. |

## 3. Test statistics (actual command output)

### 3.1 Baseline (before QA changes)

Command: `npm run build; npm test 2>&1 | Select-Object -Last 30`

```text
ℹ tests 216
ℹ suites 47
ℹ pass 216
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1467.5098
```

### 3.2 After QA additions

Commands:
- `npm run verify 2>&1 | Select-Object -Last 45` → `VERIFY_EXIT=0`
- `npm test` (run twice for stability)

```text
(npm run verify)  tests 258  suites 57  pass 258  fail 0  skipped 0  duration_ms 2627.47
(npm test run 1)  tests 258  suites 57  pass 258  fail 0  skipped 0  duration_ms 2746.4839
(npm test run 2)  tests 258  suites 57  pass 258  fail 0  skipped 0  duration_ms 2668.8067
```

### 3.3 New suites (stability ×3, then split)

Command: `node --disable-warning=ExperimentalWarning --test --test-reporter=spec tests/wave-02a-contracts.test.ts tests/wave-02a-boundaries.test.ts` (×3)

```text
run 1: tests 42  suites 10  pass 42  fail 0  skipped 0  duration_ms 435.35
run 2: tests 42  suites 10  pass 42  fail 0  skipped 0  duration_ms 374.3111
run 3: tests 42  suites 10  pass 42  fail 0  skipped 0  duration_ms 406.0141
```

Split:
- `tests/wave-02a-contracts.test.ts`: `tests 30  suites 6  pass 30  fail 0  skipped 0  duration_ms 404.2817`
- `tests/wave-02a-boundaries.test.ts`: `tests 12  suites 4  pass 12  fail 0  skipped 0  duration_ms 404.0483`

### 3.4 Windows compatibility

Command: `node --disable-warning=ExperimentalWarning --test --test-reporter=spec tests/wave-01.1-workspace-environment.test.ts tests/wave-02a-contracts.test.ts tests/wave-02a-boundaries.test.ts`

```text
tests 47  suites 11  pass 47  fail 0  cancelled 0  skipped 0  todo 0  duration_ms 482.8232
```

- `tests/wave-01.1-workspace-environment.test.ts`: 5 tests, 0 skipped on Windows (junction/symlink creation succeeded; diagnostics `dir:created, junction:created`).
- No `t.skip` was taken in the new suites (they use no filesystem, network, or clock fixtures).

### 3.5 CI / typecheck coverage of root tests

| Concern | Evidence |
| --- | --- |
| `scripts/test.mjs` matches `*.test.ts` | `scripts/test.mjs:22` |
| `scripts/test.mjs` collects `tests/` recursively | `scripts/test.mjs:35` |
| `tsconfig.tests.json` includes `tests/**/*.ts` | `tsconfig.tests.json:9` |
| CI runs `npm run verify` | `.github/workflows/ci.yml:23` |

## 4. Public API changes (additive only)

Baseline vs Wave 01.1 (`90c5ce6`): **removed/renamed = 0** for every contract module and core export in the snapshot (`tests/wave-02a-boundaries.test.ts:289-325`).

Additive exports landed in Wave 02-A:

- `packages/contracts/src/provider.ts` (`provider@1.1.0`): `ModelId`, `ModelRef`, `ModelCapabilityDescriptor`, `ModelMetadata`, `ProviderContentPart`, `ProviderMessageRole`, `ProviderMessageRoles`, `ProviderMessage`, `ToolDefinition`, `ToolCall`, `ToolCallResult`, `ProviderTokenUsage`, `ProviderRequest`, `ProviderResponse`, `ProviderFinishReason`, `ProviderFinishReasons`, `ProviderStreamEvent`, `ProviderInvokeOptions`, `ProviderErrorCategory`, `ProviderErrorCategories`; optional `ProviderAdapter.invoke? / stream? / listModels?`.
- `packages/contracts/src/agent.ts`: `AgentStates`, `AgentState`, `ToolPermissions`, `ToolPermission`, `AgentToolSpec`, `AgentTaskInput`, `AgentTaskOutput`, `AgentExecutionContext`, `AgentRunHandle`, `AgentEventTypes`, `AgentEventType`; optional `AgentDescriptor.contractVersion?`.
- `packages/contracts/src/session.ts`: `SessionStatuses`, `SessionStatus`, `SessionCheckpoint`, `ResumeOptions`, `ResumeResult`, `SessionEventTypes`, `SessionEventType`; optional `SessionDescriptor.status?`, optional message correlation fields, optional `SessionStore.listCheckpoints? / saveCheckpoint? / resume?`.
- `packages/contracts/src/errors.ts`: `AgentError` (`NEXUS_AGENT`), `SessionError` (`NEXUS_SESSION`) — no new error codes.
- `packages/contracts/src/contract.ts`: `DomainContractName`, `DOMAIN_CONTRACT_NAMES`, `DomainCompatibilityReason`, `DomainCompatibilityResult`, `DomainVersionRegistration`, `DomainContractResolution`, `DomainContractRegistry`, `evaluateDomainCompatibility`, `assertDomainContractCompatible`.
- `packages/core/src/provider-runtime.ts` (new): `ProviderRequestValidationIssue`, `validateProviderRequest`, `invokeProvider`, `collectProviderStream`.
- `packages/core/src/agent-runtime.ts` (new): `AgentStateTransitions`, `isAgentState`, `assertAgentTransition`, `AgentStateMachine`, `AgentRunCreateOptions`, `AgentRunController`, `createAgentRun`.
- `packages/core/src/session-runtime.ts` (new): `SessionStateTransitions`, `isSessionStatus`, `assertSessionTransition`, `SessionStateMachine`, `InMemorySessionStoreOptions`, `InMemorySessionStore`.
- `packages/core/src/index.ts` adds `provider-runtime.js`, `agent-runtime.js`, `session-runtime.js`.
- Versions: `ContractRegistry.` `provider`/`agent`/`session` = `1.1.0`; global `CONTRACT_VERSION` remains `1.0.0`; other contracts and package versions unchanged.

## 5. Defects

| ID | Severity | Location | Summary | Repro | Status |
| --- | --- | --- | --- | --- | --- |
| D-Q1 | Low (docs/contract gap) | `packages/core/src/session-runtime.ts:123` vs `docs/architecture/contracts.md:50` | `InMemorySessionStore.create` throws `SessionError` with `details.category: "invalid-session"` for an empty id. That category is not listed in the documented `SessionError` categories (contracts.md §3 lists `invalid-transition`, `not-found`, `deleted`, `conflict`, `invalid-checkpoint`, `invalid-message`, `invalid-options`). | `node --input-type=module -e "import { InMemorySessionStore } from '@nexus/core'; import { SessionError } from '@nexus/contracts'; try { await new InMemorySessionStore().create({ id: '' }); } catch (e) { console.log(e instanceof SessionError, e.code, e.details?.category); }"` → `true NEXUS_SESSION invalid-session` | Open — owner Architect/A3 (QA scope forbids editing src or docs/architecture). Recommend documenting `invalid-session` or mapping to `invalid-message`/`conflict`. |
| D-Q2 | Low (historical doc drift) | `docs/architecture/reviews/README.md:3,8-9,90-96` | Review README still says "Status: Wave 01.1 … proposals pending Wave 02 approval" and "None applied in Wave 01.1"; its proposal symbol list (`ModelDescriptor`, `ProviderStreamChunk`, `ProviderToolCall`, `AgentRun`, `AgentRunState`, `SessionResumable`, `MessagePage`, `ResumeView`) differs from the accepted implementation names (ADR-013/014/015 and contracts.md are accurate). The README has a Wave 02-A D1 note at line 77. | Read `docs/architecture/reviews/README.md` §Status and "Public API changes proposed". | Open (info) — owner Architect; no runtime impact. |
| D-Q3 | Low (doc completeness) | `docs/architecture/contracts.md:50,135-151` | §9 contract-test table omits the Wave 02-A root verification suites (`tests/wave-02a-contracts.test.ts`, `tests/wave-02a-boundaries.test.ts`) and the pre-existing `tests/wave-01.1-contracts.test.ts`; SessionError row (line 50) omits `invalid-session` (same root cause as D-Q1). | Read `docs/architecture/contracts.md` §9 and §3 error table. | Open — owner Architect (QA scope forbids editing contracts.md). |
| D-Q4 | Info — Closed | `docs/testing/test-strategy.md`, `docs/testing/contract-test-spec.md` | Both testing docs were still Wave 01.1: status had no Wave 02-A, layout/coverage omitted the new suites, contract-test-spec P-C6 described the superseded Wave 01 provider gate and marked Wave 02 items "Proposed". | Before fix: `Select-String -Path docs/testing/*.md -Pattern 'Wave 02-A'` returned no matches (the earlier "Wave 02" hits were all "Proposed"). | Closed in this change — QA updated both files with Wave 02-A coverage, P-C6 supersession note, and new suite map. |

No functional defects were found in A1/A2/A3 behavior: every specified contract, gate, runtime, lifecycle, error, event, and boundary requirement passed the independent tests.

## 6. Residual risks and unverified gaps

- **Real timers in timeout tests:** the provider/agent timeout tests use a 20 ms guard timer against never-settling adapters. They are deterministic in logic (the guard rejects regardless of the adapter) but depend on event-loop scheduling under extreme load; no sleeps are used.
- **In-memory only session store:** `InMemorySessionStore` is a reference implementation; durability, optimistic concurrency (`revision`), workspace scoping, and SQLite persistence remain future work (Wave 02-B+ per ADR-011/recommendations R3.4-R3.5).
- **No domain event emission yet:** `AgentEventTypes` / `SessionEventTypes` are reserved name constants only; no runtime emits them and no payload types exist yet. `Provider` runtime events (`nexus.provider.*`) are also not emitted (only `nexus.core.provider.*` exists).
- **Historical docs:** D-Q2/D-Q3 remain open until the Architect updates the review README and contracts.md §9. ADR-009/010/011 prose still describes 1.1.0 proposals as future work (immutable ADRs; superseded by ADR-012..015).
- **Platform coverage:** CI runs Ubuntu only; Windows behavior was verified locally (47/47 pass, 0 skipped). Linux/macOS matrix remains a future layer.
- **No property-based/fuzz tests** for request validation or store invariants; no performance budget tests.
- **Undocumented `invalid-session`** (D-Q1) could be relied upon by consumers before it is documented or changed.
- **Worktree cleanup:** `a4-qa` worktree cannot remove itself; conductor must prune it after merging `agent/a4-qa`.

## 7. Wave 02-A conclusion and Wave 02-B entry conditions

**Conclusion:** Wave 02-A (Contract Infrastructure & Runtime Foundation) is **accepted**. All 17 conductor gate items pass (item 17 verified read-only; `a4-qa` worktree cleanup is a post-merge action). Baseline 216 existing tests remain green (258 total / 57 suites / 0 skipped / 0 failed), 42 new independent QA tests pass, the public API is additive-only (0 removed/renamed), the full import graph is acyclic and direction-safe, and `npm run verify` exits 0.

**Wave 02-B entry conditions:**

1. Resolve or explicitly accept D-Q1 (document `invalid-session` or align the category) and D-Q3 (add the Wave 02-A root suites to `docs/architecture/contracts.md` §9) before extending session/agent contracts further.
2. Any Wave 02-B work must keep the additive-only discipline: optional members/new exports only; bump a domain via `ContractRegistry` + `DefaultCompatibilityMatrix` + doc checklist (`contract-versioning.md` §6); do not bump global `CONTRACT_VERSION` without a major decision.
3. New top-level packages/modules/systems require an accepted ADR and approved scope change (AGENTS.md rule 10); reuse the existing extension points (`NexusModule`, `ProviderFactory`, `AgentFactory`, `SessionStore`).
4. Keep `tests/wave-02a-contracts.test.ts` and `tests/wave-02a-boundaries.test.ts` green; add Wave 02-B tests at the appropriate layer and map them in the contract test spec.
5. Preserve the verified invariants: `session.ts` import-free, `provider.ts` never imports agent/session, `agent.ts` type-only to logger/provider/version, runtime modules import only `@nexus/contracts`, dependency direction `contracts <- infrastructure <- core <- cli`, no cycles.
6. CI (`npm run verify` on Node 24) must remain the merge gate, including format, lint, build, typecheck, and the full test suite.
7. After merging `agent/a4-qa`, prune the `a4-qa` worktree and branch.

## 8. Files added / changed in this QA change

- Added `tests/wave-02a-contracts.test.ts` (30 tests / 6 suites — A1 domain registry/gate, A2 provider runtime, A3 agent/session runtime).
- Added `tests/wave-02a-boundaries.test.ts` (12 tests / 4 suites — additive API snapshot, dependency/cycle graph, error/event consistency, CI/typecheck coverage).
- Added `docs/wave-02a/acceptance-report.md` (this report).
- Updated `docs/testing/test-strategy.md` (Wave 02-A status/layers/layout/coverage map).
- Updated `docs/testing/contract-test-spec.md` (Wave 02-A status note, guard suites, P-C6 supersession, coverage of implemented items).
- No production source, existing package tests, scripts, CI, or existing root tests were modified.

## Addendum — Conductor integration fixes (post-A4)

After A4's commit was merged into `main` (`5b42e41`), the conductor closed the low-severity documentation
defects reported by A4:

| Defect | Resolution | Files |
| --- | --- | --- |
| D-Q1 | Documented `SessionError` category `invalid-session` (explicit empty `id` on `InMemorySessionStore.create`) in the error-model table and the session runtime paragraph. | `docs/architecture/contracts.md` |
| D-Q2 | Updated the review index status: Wave 02-A implementation landed (ADR-012…015); proposal names differ from the implemented names and code/ADRs/contracts.md are authoritative. | `docs/architecture/reviews/README.md` |
| D-Q3 | Added `tests/wave-02a-contracts.test.ts` and `tests/wave-02a-boundaries.test.ts` to the contract test map; included `invalid-session` in the `SessionError` row. | `docs/architecture/contracts.md` |

Final gate on `main` after the fixes: `npm run format` -> 0 rewrites; `npm run verify` -> `VERIFY_EXIT=0`
with format:check, lint, build, typecheck (packages + root tests) and 258 tests / 57 suites passing,
0 failed, 0 skipped.
