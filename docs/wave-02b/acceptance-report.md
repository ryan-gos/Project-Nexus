# Wave 02-B Acceptance Report — Provider Runtime + Agent Runtime Provider Port

**Status:** Accepted — QA verification complete (14/14 gate items pass; findings D-B1..D-B6 are non-blocking Low/Medium)
**Owner:** B3 — Integration & QA Engineer
**Branch:** `agent/b3-qa` (base `af271a9` = main with B1 + B2 merged)
**Date:** 2026-12-26
**Environment:** Windows, Node v24.19.0, npm 11.17.0, worktree `G:\Projects\OpenCode\nexus-worktrees\b3-qa`

## 1. Scope and method

- QA wrote only: new root test files under `tests/`, updates to `docs/testing/**`, and this report under `docs/wave-02b/**`.
- No `packages/*/src`, `packages/*/test`, `scripts`, CI, existing root tests or `docs/architecture/**` were edited.
- New tests import exclusively through the published package roots `@nexus/contracts` and `@nexus/core`; no deep imports into `src/` or `dist/`.
- The additive-only API check embeds the Wave 02-A baseline (commit `1a691de`) export snapshot as constants and does not invoke git at test runtime.
- Baseline verified on `af271a9` before QA additions: `npm run build` exit 0; `npm test` 291 tests / 65 suites / 0 failed / 0 skipped (duration 1553.5461 ms).
- Existing tests and production expectations were not weakened or adjusted.

## 2. Gate checklist (14 items)

| # | Gate item | Status | Evidence |
| --- | --- | --- | --- |
| 1 | ProviderRuntime usable | PASS | `tests/wave-02b-provider-runtime.test.ts:249,627,1153` — structural registry construction/rejection, invoke/stream success, real `ProviderRegistry` end-to-end. |
| 2 | Model catalog | PASS | `tests/wave-02b-provider-runtime.test.ts:272,368` — `refreshModels` validation (non-objects, wrong providerId, empty ids skipped), first-wins dedupe, per-provider replace, copies from `listModels`/`resolveModel`, `requireModel` invalid-request, missing-adapter / listModels failure mapping. |
| 3 | Adapter lifecycle | PASS | `tests/wave-02b-provider-runtime.test.ts:424,442,473,504,556` — create/config tracking, re-creation order create→dispose-old→clear catalog, old-dispose failure disposes replacement and throws, `disposeAdapter` false/true/error, `disposeAll` attempts all + aggregates `details.failures`. |
| 4 | Capability check | PASS | `tests/wave-02b-provider-runtime.test.ts:770,836` — adapters declaring capabilities without `chat.completion` rejected (`Missing capability "chat.completion"`, details capability/available/method) for invoke and stream; capability-less adapters allowed; unlisted model rejected only after non-empty catalog. |
| 5 | Timeout / cancellation | PASS | `tests/wave-02b-provider-runtime.test.ts:918,961,1055` — invoke timeout→`timeout` (retryable true), abort→`cancelled` (retryable false), pre-aborted skipped, stream timeout/cancel/terminal error mapping; metrics/diagnostics/logs observed. |
| 6 | AgentRegistry / tool policy / AgentRuntime provider port | PASS | `tests/wave-02b-agent-runtime.test.ts:233,252,292,378,452,506,549,578,604,623,653,721,748,775,824,854,879,925,945,964,1005,1021,1064,1160` — registry CRUD/invalid ids/duplicates/replace, descriptor validation + dispose-on-reject, contractVersion gate (`1.0.0`/`1.1.0`/omitted accepted; `1.2.0` ContractError consumer-ahead; rejected adapter disposed), allow/deny/ask + `tool-denied`, denied/ask rejected before adapter creation, context.runId/agentId/sessionId/signal/provider passed structurally, cancel/timeout/agent-failed categories, composition with real `ProviderRuntime` (provider dispose counter stays 0 until explicit dispose). |
| 7 | No reverse dependency / cycles | PASS | `tests/wave-02b-boundaries.test.ts:363,392,447` — provider.ts no agent/session; agent.ts type-only logger/provider/version; provider-runtime.ts imports only `@nexus/contracts` + `node:perf_hooks`; agent-runtime.ts imports only `@nexus/contracts` and references no provider runtime symbol; full `packages/*/src` graph acyclic and `contracts <- infrastructure <- core <- cli`. |
| 8 | Additive-only API | PASS | `tests/wave-02b-boundaries.test.ts:324,343` — every `1a691de` baseline export present (removed/renamed = 0); only the expected Wave 02-B exports added; contract versions unchanged (`provider@1.1.0`, `agent@1.1.0`, `session@1.1.0`, global `CONTRACT_VERSION = 1.0.0`); only optional `AgentRunOptions.context?` / `provider?` shape additions. |
| 9 | Existing 291 tests pass | PASS | Baseline 291/65/0/0 confirmed on `af271a9`; after QA additions full suite is 349/82/0/0 (291 existing unchanged + 58 new). |
| 10 | New tests pass | PASS | 58 tests / 17 suites across the 3 new files (21 + 26 + 11), 0 failed, 0 skipped; stable ×3 (see §3). |
| 11 | format/lint/build/typecheck/verify = 0 | PASS | `node scripts/format.mjs --write` → rewrote 3 files (tests) then `npm run verify` → exit 0 (format:check, lint, build, typecheck, test). |
| 12 | Docs match code | PASS with Low doc defects | ADR-016/017 and ADR index rows 016/017 match code; `contracts.md` §6 matches code. Defects D-B1, D-B2, D-B6 (Low, docs/contract-completeness) reported in §5; `docs/testing` updated (D-B7 closed in this change). |
| 13 | Git clean | PASS after commit | New tests/docs/report committed on `agent/b3-qa`; `git status --short` empty after commit (verified). |
| 14 | Worktrees cleaned | READ-ONLY VERIFIED | Primary `git worktree list` shows only `Project Nexus [main]` (af271a9) and `nexus-worktrees/b3-qa [agent/b3-qa]`; B1/B2 worktrees already removed. `b3-qa` must be pruned by the conductor after merge. |

## 3. Test statistics (actual command output)

### 3.1 Baseline (before QA changes)

Commands: `npm run build` → `BUILD_EXIT=0`; `npm test` → `TEST_EXIT=0`.

```text
ℹ tests 291
ℹ suites 65
ℹ pass 291
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1553.5461
```

### 3.2 New suites combined (stability ×3)

Command: `node --disable-warning=ExperimentalWarning --test --test-reporter=spec tests/wave-02b-provider-runtime.test.ts tests/wave-02b-agent-runtime.test.ts tests/wave-02b-boundaries.test.ts` (×3)

```text
NEW_RUN_1 EXIT=0  tests 58  suites 17  pass 58  fail 0  skipped 0  duration_ms 1089.2549
NEW_RUN_2 EXIT=0  tests 58  suites 17  pass 58  fail 0  skipped 0  duration_ms 313.3008
NEW_RUN_3 EXIT=0  tests 58  suites 17  pass 58  fail 0  skipped 0  duration_ms 329.72
```

### 3.3 Per-file split

Command: `node --disable-warning=ExperimentalWarning --test --test-reporter=spec <file>`

```text
tests/wave-02b-provider-runtime.test.ts   tests 21  suites 5  pass 21  fail 0  skipped 0  duration_ms 3715.1073
tests/wave-02b-agent-runtime.test.ts      tests 26  suites 8  pass 26  fail 0  skipped 0  duration_ms 573.852
tests/wave-02b-boundaries.test.ts         tests 11  suites 4  pass 11  fail 0  skipped 0  duration_ms 1286.3887
```

### 3.4 Full suite (×2)

Command: `npm test` (twice).

```text
NPM_TEST_1 EXIT=0  tests 349  suites 82  pass 349  fail 0  skipped 0  duration_ms 2816.3782
NPM_TEST_2 EXIT=0  tests 349  suites 82  pass 349  fail 0  skipped 0  duration_ms 1519.2795
```

### 3.5 Windows compatibility

Command: `node --disable-warning=ExperimentalWarning --test --test-reporter=spec tests/wave-01.1-workspace-environment.test.ts tests/wave-02b-provider-runtime.test.ts tests/wave-02b-agent-runtime.test.ts tests/wave-02b-boundaries.test.ts`

```text
WINCOMPAT EXIT=0  tests 63  suites 18  pass 63  fail 0  cancelled 0  skipped 0  todo 0  duration_ms 358.9629
```

- `tests/wave-01.1-workspace-environment.test.ts` (5 tests) plus the 58 new Wave 02-B tests; **0 skipped** on Windows (no `t.skip` taken by the new suites).
- New suites use no filesystem, network or clock fixtures; no temp files are created and no sleeps are used.

### 3.6 Full verify gate

Commands: `node scripts/format.mjs --write` → `format: rewrote 3 file(s)`; `npm run typecheck` → exit 0; `npm run verify` → exit 0.

```text
VERIFY_PRE_EXIT=0
ℹ tests 349
ℹ suites 82
ℹ pass 349
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1743.8978
```

`npm run verify` = `format:check && lint && build && typecheck && test`; all five stages passed.

### 3.7 CI / typecheck coverage of root tests

| Concern | Evidence |
| --- | --- |
| `scripts/test.mjs` matches `*.test.ts` | `scripts/test.mjs:22` (`endsWith(".test.ts")`), recursive `collectTests` at `scripts/test.mjs:12-25` |
| `scripts/test.mjs` collects `tests/` recursively | `scripts/test.mjs:35` (`collectTests(join(root, "tests"), files)`) |
| `tsconfig.tests.json` includes root tests | `tsconfig.tests.json:9` (`"include": ["packages/*/test/**/*.ts", "tests/**/*.ts"]`) |
| CI runs `npm run verify` on Node 24 | `.github/workflows/ci.yml:20,23` |
| `package.json` verify chain | `package.json:17` (`"verify": "npm run format:check && npm run lint && npm run build && npm run typecheck && npm test"`) |

## 4. Public API changes (additive only)

Baseline vs Wave 02-A (`1a691de`): **removed/renamed = 0** for every contract module and core export in the snapshot (`tests/wave-02b-boundaries.test.ts:324`).

Wave 02-B additive exports (verified by `tests/wave-02b-boundaries.test.ts:324`):

- `packages/contracts/src/agent.ts`: `AgentProviderPort`, `AgentToolDecision`, `AgentToolPolicy`; optional `AgentRunOptions.context?` (`AgentExecutionContext`), `AgentRunOptions.provider?` (`AgentProviderPort`).
- `packages/contracts/src/provider.ts`: none (unchanged).
- `packages/contracts/src/contract.ts`: none (unchanged).
- `packages/core/src/provider-runtime.ts`: `ProviderRuntimeRegistry`, `ProviderRuntimeOptions`, `PROVIDER_RUNTIME_MODULE_ID` (`:551`), `PROVIDER_RUNTIME_SERVICE_KEY`, `ProviderRuntime`, `createProviderRuntimeModule` (`:952`).
- `packages/core/src/agent-runtime.ts`: `AGENT_ID_PATTERN` (`:319`), `AgentFactoryRegistrationOptions`, `AgentRegistryDeps`, `AgentRegistry` (`:359`), `evaluateToolPermission` (`:503`), `DefaultAgentToolPolicy` (`:516`), `assertToolAllowed` (`:525`), `AgentRuntimeOptions`, `AgentRuntimeRunOptions`, `AgentRuntime` (`:584`).
- `packages/core/src/index.ts`: unchanged (already re-exported `provider-runtime.js` and `agent-runtime.js` in Wave 02-A).
- No contract version bump (`provider@1.1.0`, `agent@1.1.0`, `session@1.1.0`, `CONTRACT_VERSION = 1.0.0`), no new event constants, no new error codes, no new packages or runtime dependencies.

## 5. Defects

| ID | Severity | Location | Summary | Repro | Status |
| --- | --- | --- | --- | --- | --- |
| D-B1 | Low (docs) | `docs/architecture/contracts.md:49` vs `packages/core/src/agent-runtime.ts:525` | `AgentError` row in §3 omits `tool-denied`, which `assertToolAllowed` throws and ADR-017 / `contracts.md:98` document. | Read `contracts.md:49`; or `assertToolAllowed({ name: "shell", permission: "deny" })` → `AgentError` `details.category: "tool-denied"`. | Open — owner Architect (QA scope forbids `docs/architecture/**`). |
| D-B2 | Low (docs) | `docs/architecture/contracts.md:130-152` (§9) | §9 contract-test map omits the new Wave 02-B root suites (`tests/wave-02b-provider-runtime.test.ts`, `tests/wave-02b-agent-runtime.test.ts`, `tests/wave-02b-boundaries.test.ts`). | Read `contracts.md` §9 rows (lines 130-152). | Open — owner Architect/Conductor. |
| D-B3 | Low (robustness) | `packages/core/src/provider-runtime.ts:597,719` | Constructor rejects `registry: undefined` but accepts `registry: null`; later `createAdapter` throws raw `TypeError` instead of `ProviderError` `invalid-request` (ADR-016 §Decision 1 says missing registry throws `ProviderError`). | `new ProviderRuntime({ registry: null }).createAdapter("x")` → `TypeError: Cannot read properties of null (reading 'create')` (no error code). | Open — owner B1. |
| D-B4 | Medium (resource lifecycle) | `packages/core/src/agent-runtime.ts:617,627` | `AgentRuntime.run` creates a new adapter per run and never disposes it after completion; `AgentRunHandle` exposes no adapter. ADR-017 does not specify run-end disposal, but per-run adapters holding resources leak. | Factory with dispose counter → `runtime.run(...)` + `await handle.result()` → `agent-adapter-dispose-after-run: 0`. | Open — design follow-up B2/Architect. |
| D-B5 | Low (contract completeness) | `packages/core/src/agent-runtime.ts:597-615` vs `packages/contracts/src/agent.ts` / `contracts.md:96` | `AgentTaskInput.metadata` is accepted by `AgentRuntime.run` but never propagated: neither `AgentRequest` nor `AgentRunOptions.context.metadata` receives it (only `options.context.metadata` flows). | `run("agent.meta", { task: "hi", metadata: { trace: "t-1" } })` → adapter sees `context.metadata` undefined and `request.options` `{"tools":[]}`. | Open — owner B2/Architect (clarify contract or propagate). |
| D-B6 | Low (contract union gap) | `packages/contracts/src/errors.ts` | `AgentError` has no exported category union constant (categories exist only in prose: ADR-017, `contracts.md` §6, reviews); `ProviderError` has `ProviderErrorCategories`. Boundary suite embeds the documented set (`tests/wave-02b-boundaries.test.ts:721`). | Inspect `@nexus/contracts` exports: no `AgentErrorCategories` / `AgentErrorCategory`. | Open — owner Architect. |
| D-B7 | Info — Closed | `docs/testing/test-strategy.md`, `docs/testing/contract-test-spec.md` | Both testing docs were stale (no Wave 02-B status/layers/layout/coverage/guard suites). | Before fix: `Select-String -Path docs/testing/*.md -Pattern 'Wave 02-B'` returned no matches. | Closed in this change — QA updated both documents. |

No functional defect was found in the required B1/B2 behaviors: every gate item behavior passed independent tests, and the existing package suites (`packages/core/test/provider-runtime-service.test.ts`, `packages/core/test/agent-runtime-service.test.ts`) remain green.

## 6. Residual risks and unverified gaps

- **Timeout tests use real 20 ms timers** against never-settling adapters. The guard rejects independently of the adapter and no sleeps are used (same pattern as Wave 02-A); only the measured duration varies under scheduler load.
- **Open findings D-B1..D-B6** remain for the owning workstreams/architect because QA scope forbids editing `packages/*/src` and `docs/architecture/**`.
- **Run-scoped agent adapter disposal (D-B4)** and **`AgentTaskInput.metadata` handling (D-B5)** should be decided before a composition root relies on them.
- **No agent run events:** `AgentRuntime.events` is accepted/stored but emits nothing (reserved by ADR-017); event emission is unverified because unimplemented.
- **Early stream consumer stop** (breaking out of `for await` before `done`) does not observe duration/logger in `ProviderRuntime.stream`; ADR-016 does not specify this and it is not covered by the new tests.
- **No property-based/fuzz tests** for request validation or metadata catalogs; no performance budget.
- **Platform coverage:** CI matrix remains Ubuntu Node 24 only; Windows behavior verified locally (63/63 pass, 0 skipped).
- **`ProviderAdapter.healthCheck()`** still has no runtime caller (unchanged from Wave 02-A); `ProviderRuntime` only manages `dispose`.
- **Worktree cleanup:** `b3-qa` cannot remove itself; the conductor must prune `agent/b3-qa` after merging.

## 7. Wave 02-B conclusion and next-step entry conditions

**Conclusion:** Wave 02-B (Provider Runtime + Agent Runtime Provider Port) is **accepted**. All 14 gate items pass (item 14 verified read-only; `b3-qa` worktree pruning is a post-merge action). Baseline 291 existing tests remain green; the full suite is 349 tests / 82 suites / 0 failed / 0 skipped; the 58 new independent QA tests pass and are stable across three runs; the public API is additive-only vs `1a691de` (0 removed/renamed); the dependency direction/acyclicity guards hold; and `npm run verify` exits 0. Findings D-B1..D-B6 are non-blocking Low/Medium items for the owning workstreams and architect.

**Entry conditions for the next wave (Session persistence / composition root):**

1. Resolve or explicitly accept D-B1/D-B2/D-B6 (docs/contract-union) and D-B3/D-B4/D-B5 (constructor validation, run-scoped adapter disposal, `AgentTaskInput.metadata`) before a composition root depends on them.
2. Keep additive-only discipline: no contract removal/rename; bump a domain only via `ContractRegistry` + `DefaultCompatibilityMatrix` + the contract-versioning checklist; keep global `CONTRACT_VERSION` at `1.0.0` absent a major decision.
3. **Session persistence:** implement a persistent `SessionStore` (messages, checkpoints, resume/cursors) behind the existing `SessionStore` contract per ADR-011/015 and Wave 02 recommendations; keep `session.ts` free of provider/agent imports and preserve the in-memory store tests.
4. **Composition root:** wire `ProviderRuntime` (via `createProviderRuntimeModule`) and `AgentRuntime` with the provider port into kernel/module registration; decide run-scoped agent adapter lifecycle (D-B4) and whether `AgentContext.provider` descriptor is passed; add kernel-level integration tests.
5. Keep `tests/wave-02a-*` and `tests/wave-02b-*` plus package suites green; map the new root suites in `docs/architecture/contracts.md` §9 and `docs/testing/*`.
6. Keep CI (`npm run verify`, Node 24) as the merge gate; after merging `agent/b3-qa`, prune the `b3-qa` worktree and branch.

## 8. Files added / changed in this QA change

- Added `tests/wave-02b-provider-runtime.test.ts` (21 tests / 5 suites — B1 ProviderRuntime catalog, lifecycle, dispatch, error mapping, real registry/kernel wrapper).
- Added `tests/wave-02b-agent-runtime.test.ts` (26 tests / 8 suites — B2 AgentRegistry, tool policy, AgentRuntime request/context/provider port, cancel/timeout/failure, ProviderRuntime composition).
- Added `tests/wave-02b-boundaries.test.ts` (11 tests / 4 suites — additive-only API vs Wave 02-A baseline `1a691de`, dependency/cycle guards, error/event consistency, CI/typecheck coverage).
- Added `docs/wave-02b/acceptance-report.md` (this report).
- Updated `docs/testing/test-strategy.md` (Wave 02-B status, layers, runner, layout, coverage map).
- Updated `docs/testing/contract-test-spec.md` (Wave 02-B status, sources/guard suites, Wave 02-B update note).
- No production source, package tests, scripts, CI, existing root tests, or `docs/architecture/**` files were modified.

## Addendum — Conductor integration fixes (post-B3)

After B3's commit was merged into `main` (`fb3bcdf`), the conductor closed the documentation defects and
recorded the remaining findings as follow-ups:

| Defect | Resolution | Files |
| --- | --- | --- |
| D-B1 (Low, docs) | Added `tool-denied` to the `AgentError` category list in the error-model table. | `docs/architecture/contracts.md` |
| D-B2 (Low, docs) | Added the Wave 02-B root/package runtime test rows to the contract test map (§9). | `docs/architecture/contracts.md` |
| D-B3 (Low, robustness) | Accepted as Wave 02-C follow-up: `ProviderRuntime` should treat a `null` registry like a missing one (ProviderError `invalid-request`) and validate the registry before use. | `packages/core/src/provider-runtime.ts` (B1 follow-up) |
| D-B4 (Medium, lifecycle) | Accepted as Wave 02-C design item: define adapter disposal at run end (`AgentRuntime.run` should dispose per-run adapters after `result()` settles) in ADR-017/implementation. | `packages/core/src/agent-runtime.ts` (B2 follow-up) |
| D-B5 (Low) | Accepted as Wave 02-C: propagate `AgentTaskInput.metadata` into the run context/request or document it as ignored. | contracts/agent runtime (B2 follow-up) |
| D-B6 (Low) | Accepted as Wave 02-C: export an `AgentErrorCategories` union constant (additive) mirroring `ProviderErrorCategories`. | `packages/contracts/src/errors.ts` (Architect follow-up) |

Final gate on `main` after the fixes: `npm run format` -> 0 rewrites; `npm run verify` -> `VERIFY_EXIT=0`
with format:check, lint, build, typecheck (packages + root tests) and 349 tests / 82 suites passing,
0 failed, 0 skipped.
