# Wave 01.1 Acceptance Report — A4 QA & Regression

**Date:** 2026-12-26
**Owner:** A4 — QA & Regression Engineer
**Worktree:** G:\Projects\OpenCode\nexus-worktrees\a4-qa (branch agent/a4-qa, base commit 1990691)
**Scope:** Wave 01.1 Stabilization & Hardening — baseline verification, workspace security regression, contract test specification/tests, flake check, CI coverage, consistency check.

## 1. Files created / changed

Created:

- `docs/testing/contract-test-spec.md` — layered contract test specification (current Wave 01 invariants vs Wave 02 proposals) with per-domain tests-vs-contract consistency matrices.
- `tests/wave-01.1-contracts.test.ts` — 7 contract invariant tests (registry/matrix, error model, events, provider version gate, string unions, additive-only declaration snapshot, acyclic/domain import guard).
- `tests/wave-01.1-workspace-environment.test.ts` — 5 environment-compatibility tests (dot segments, dangling internal link, linked files directory boundary, Windows path spellings, junction capability report).
- `docs/wave-01.1/acceptance-report.md` — this report.

Changed:

- `docs/testing/test-strategy.md` — added Wave 01.1 layers, layout entries, coverage-map rows and the static-guard exception note.

Not modified: `packages/*/src`, `packages/*/test`, `scripts/*`, `.github/workflows/ci.yml`, `tsconfig.tests.json`, `docs/architecture/**`, `docs/wave-02/**`. The primary repo `G:\Projects\OpenCode\Project Nexus` was read-only (no writes).

## 2. Git baseline verification (primary repo, read-only)

Commands:

```bash
git -C "G:\Projects\OpenCode\Project Nexus" log --oneline -6
git -C "G:\Projects\OpenCode\Project Nexus" worktree list
git -C "G:\Projects\OpenCode\Project Nexus" status --short
```

Observed (`log`):

```text
1990691 merge: Wave 01.1 A2 workspace path security hardening
c87b9a0 fix(core): realpath workspace path containment with security tests
ddf3f73 merge: Wave 01.1 A3 provider/agent/session contract review
c89bcdb docs(contracts): Wave 01.1 provider/agent/session contract review + ADR-009..011
af4c0d6 docs: add git workflow and worktree guide (Wave 01.1 A1)
7bc0445 chore: freeze Foundation v0.1 baseline (Wave 01)
```

Observed (`worktree list`):

```text
G:/Projects/OpenCode/Project Nexus         1990691 [main]
G:/Projects/OpenCode/nexus-worktrees/a4-qa 1990691 [agent/a4-qa]
```

Observed (`status --short`): empty output (main working tree clean).

Baseline verdict: **valid**. `main` is at `1990691` and clean. A1 (af4c0d6), A3 (c89bcdb/ddf3f73) and A2 (c87b9a0/1990691) were developed on branches, merged, and their worktrees removed — only `main` and the current `a4-qa` worktree remain. A4 started from `1990691` on branch `agent/a4-qa`.

## 3. Gate checklist (Wave 01.1 conductor gate, 10 items)

| # | Gate item | Status | Evidence |
| --- | --- | --- | --- |
| 1 | Git baseline valid: main clean, worktrees used and removed | PASS | `1990691` main, empty `status --short`, worktree list above (`2) |
| 2 | Scope discipline: only `docs/testing/**`, `docs/wave-01.1/**`, `tests/**` changed | PASS | `git show --stat` of the A4 commit; no package/script/ci edits (`1) |
| 3 | Workspace security regression: required cases covered and passing; environment gaps added | PASS | A2 suite 10/10 pass, 0 skipped; new env suite 5/5 pass, 0 skipped; coverage table (`5, `6) |
| 4 | Contract test spec written with current vs Wave 02 layers and consistency matrices | PASS | `docs/testing/contract-test-spec.md` (sections 2-8) |
| 5 | Contract invariant tests guard registry/matrix, errors, events, provider gate, surfaces, imports | PASS | `tests/wave-01.1-contracts.test.ts` 7/7 pass (`5.4) |
| 6 | Build, lint, typecheck successful | PASS (note D4) | `npm run build` exit 0; `node scripts/lint.mjs` "lint passed (34 source files)"; `npm run verify` (`5.8) |
| 7 | Full suite green and baseline retained/expanded | PASS | Baseline 134 tests/29 suites/18 files -> 146 tests/31 suites/20 files; run 1 and run 2 both 146 pass, 0 fail, 0 skipped (`4, `5.5) |
| 8 | Flake check: full suite twice; workspace security + foundation 3x | PASS | 2 full runs identical; 3 targeted runs 36 tests/11 suites each, 0 fail, 0 skipped (`5.6) |
| 9 | CI coverage confirmed: Node 24 `npm ci` + `npm run verify`; root tests collected | PASS (note D4) | `.github/workflows/ci.yml:14,20,22,23`; `scripts/test.mjs:32,35` (`7) |
| 10 | Final hygiene: format, verify, commit on `agent/a4-qa`, no push, main untouched | PASS | section 13 (format/verify/commit output) |

## 4. Test counts before / after

| Metric | Before (baseline `1990691`) | After (A4) | Delta |
| --- | --- | --- | --- |
| Test files collected by `npm test` | 18 | 20 | +2 |
| Tests | 134 | 146 | +12 |
| Suites | 29 | 31 | +2 |
| Pass / Fail / Skipped | 134 / 0 / 0 | 146 / 0 / 0 | +12 pass |
| Root suites (`tests/**/*.test.ts`) | 1 file, 14 tests, 8 suites | 3 files, 36 tests, 11 suites | +2 files, +22 tests, +3 suites |

Breakdown of the 146 tests: existing package suites 110; `workspace-security.test.ts` 10; `foundation.test.ts` 14; `wave-01.1-contracts.test.ts` 7; `wave-01.1-workspace-environment.test.ts` 5.

## 5. Command evidence

Environment: Windows (win32), Node `v24.19.0`, non-administrator (`IsInRole(Administrator) = False`), Developer Mode enabled (`HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock\AllowDevelopmentWithoutDevLicense = 1`).

### 5.1 Build

```text
> npm run build
> tsc -b packages/contracts packages/infrastructure packages/core packages/cli
(exit 0, no diagnostics)
```

### 5.2 Workspace security suite (A2)

Command:

```bash
node --disable-warning=ExperimentalWarning --test --test-reporter=spec packages/core/test/workspace-security.test.ts
```

Observed:

```text
tests 10
suites 1
pass 10
fail 0
cancelled 0
skipped 0
todo 0
duration_ms 296.0875
```

All 10 A2 tests passed with 0 skipped. Link creation (file symlink, directory symlink, directory junction) succeeded without elevation; diagnostics from the new suite confirmed `file:created`, `dir:created`, `junction:created`.

### 5.3 New environment-compatibility suite

```bash
node --disable-warning=ExperimentalWarning --test --test-reporter=spec tests/wave-01.1-workspace-environment.test.ts
```

Observed: `tests 5, suites 1, pass 5, fail 0, cancelled 0, skipped 0, todo 0, duration_ms 235.2622`.
Diagnostics: `internal dangling link: file:created`, `files-root link: junction:created`, `Windows link capability: dir:created, junction:created`.

### 5.4 Contract invariant suite

```bash
node --disable-warning=ExperimentalWarning --test --test-reporter=spec tests/wave-01.1-contracts.test.ts
```

Observed: `tests 7, suites 1, pass 7, fail 0, cancelled 0, skipped 0, todo 0, duration_ms 168.9537`.
Tests: CONTRACT_VERSION/registry/matrix alignment; error codes/subclasses; core event types/patterns/envelope; provider contract-version gate; stable string unions; additive-only baseline declarations; acyclic/direction-safe imports.

### 5.5 Full suite (run twice)

Command: `npm test`

Run 1:

```text
test: running 20 file(s)
...
ℹ tests 146
ℹ suites 31
ℹ pass 146
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1060.7179
```

Run 2 (`npm test 2>&1 | Select-String ...` summary):

```text
test: running 20 file(s)
ℹ tests 146
ℹ suites 31
ℹ pass 146
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1613.3922
```

### 5.6 Flake check (targeted, 3 runs)

Command (looped 3 times):

```bash
node --disable-warning=ExperimentalWarning --test --test-reporter=spec \
  packages/core/test/workspace-security.test.ts \
  tests/foundation.test.ts \
  tests/wave-01.1-contracts.test.ts \
  tests/wave-01.1-workspace-environment.test.ts
```

| Run | tests | suites | pass | fail | skipped | duration_ms |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 36 | 11 | 36 | 0 | 0 | 547.7016 |
| 2 | 36 | 11 | 36 | 0 | 0 | 818.1697 |
| 3 | 36 | 11 | 36 | 0 | 0 | 781.8595 |

No flakes. No sleeps, no network, temp directories created under `tmpdir()` and removed in `finally`; symlink/junction capability identical on every run.

### 5.7 Lint and typecheck

```text
> node scripts/lint.mjs
lint passed (34 source files)
```

```text
> npm run typecheck
(exit 0 via npm run verify; see section 13)
```

Root tests manual typecheck (because D4 — not covered by `npm run typecheck`):

```bash
.\node_modules\.bin\tsc.cmd --noEmit --target ES2022 --module NodeNext --moduleResolution NodeNext --strict --skipLibCheck --types node tests/wave-01.1-contracts.test.ts tests/wave-01.1-workspace-environment.test.ts
```

Observed: `TSC_ROOT_EXIT=0` (after fixing one `Set<string>` annotation in the new test; no production code touched).

### 5.8 Format / verify / commit

Format:

```text
> node scripts/format.mjs --write
format: rewrote 0 file(s)
> node scripts/format.mjs --check
format:check passed (105 files)
```

Full gate (`npm run verify`):

```text
> project-nexus@0.1.0 verify
> npm run format:check && npm run lint && npm run build && npm run typecheck && npm test
> project-nexus@0.1.0 format:check
format:check passed (105 files)
> project-nexus@0.1.0 lint
lint passed (34 source files)
> project-nexus@0.1.0 build
> tsc -b packages/contracts packages/infrastructure packages/core packages/cli
> project-nexus@0.1.0 typecheck
> tsc -p tsconfig.tests.json
> project-nexus@0.1.0 test
test: running 20 file(s)
ℹ tests 146
ℹ suites 31
ℹ pass 146
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1218.2136
VERIFY_EXIT=0
```

## 6. Workspace security review (A2 + A4 additions)

A2's `packages/core/test/workspace-security.test.ts` contains 10 tests in one suite:

| Required case | A2 test | Additional A4 evidence | Status |
| --- | --- | --- | --- |
| Normal path (read/write/list/remove, missing file) | "allows normal files and non-existent targets inside the files root" | env #1 dot segments | Covered |
| `..` traversal (incl. mixed separators, root itself) | "rejects traversal, absolute paths, control characters and the files root itself"; "rejects non-existent targets..." | env #1 `a/../..`, `a/b/../../../escape.txt`, `./..` | Covered |
| Absolute / rooted / drive-relative / UNC / NUL | same test (+ Windows `C:drive-relative.txt`, UNC) | env #4 includes `\\?\` prefix, lowercase drive, forward-slash abs, `C:`/`c:`, `\x`, `/x`, UNC and `\\?\UNC` | Covered |
| External symlink | "rejects external symlinks for read, write, remove and listing" (file, dir, dangling external) | env #5 fallback junction probe | Covered, 0 skipped |
| Internal symlink | "allows internal symlinks and keeps operations within the real files root" (file, dir, cycle) | — | Covered |
| Nested symlink chain | "rejects nested external symlink chains and allows nested internal chains" | — | Covered |
| Windows junction | "rejects external directory junctions and allows internal junctions" | env #5 reports `dir:created, junction:created` and re-asserts external junction rejection | Covered, 0 skipped |
| Non-existent target through escaping link/traversal | "rejects non-existent targets reached through escaping links or traversal" | env #2 dangling internal link allowed and materializes inside root; dangling external still rejected | Covered |
| Case / separator variants | "handles case and separator variations without allowing escapes" | env #4 Windows casing, mixed separators, drive-letter casing | Covered |
| Sibling-prefix (files-other / workspace-other) | "rejects sibling-prefix directory escapes" | — | Covered |
| Missing `files/` directory | "keeps working and confined when the files directory is missing" | env #3 linked `files/` uses real directory as boundary | Covered |

Extra environment coverage added by A4 (`tests/wave-01.1-workspace-environment.test.ts`):

1. Dot-segment normalization inside root + escape rejection.
2. Dangling internal link resolves inside real files root; dangling external link rejected.
3. A symlinked/junctioned `files/` directory is treated as the real files-root boundary (documented in workspace-security.md section 3.2) and traversal still rejected.
4. Windows-specific: drive-letter casing, `\\?\` extended-length prefixes, UNC/`\\?\UNC`, drive-relative `C:x`/`c:x`, mixed separators, case-insensitive access; all escape variants throw `WorkspaceError` with `details.path` equal to the caller input.
5. Windows junction capability: tries `dir` symlink then junction, reports capability via `t.diagnostic`, asserts `lstat().isSymbolicLink()` and `realpath` resolution, and re-asserts external junction containment.

OS capability report: symlink (file and directory) and directory junction creation all succeeded on this host; no elevation was required (Developer Mode enabled, non-admin user). Skipped tests: **0** across A2 and A4 suites and all full/targeted runs. The suite's skip helper only triggers on OS refusal (`EPERM`/`EACCES`/`ENOTSUP`/`EOPNOTSUPP`/`UNKNOWN`) and never hides a failing assertion.

## 7. CI coverage

`.github/workflows/ci.yml`:

- line 14: `runs-on: ubuntu-latest`
- line 20: `node-version: "24"`
- line 22: `- run: npm ci`
- line 23: `- run: npm run verify`

`scripts/test.mjs`:

- line 32: `await collectTests(join(packagesDir, entry.name, "test"), files);` -> collects `packages/*/test/**/*.test.ts`
- line 35: `await collectTests(join(root, "tests"), files);` -> collects `tests/**/*.test.ts` (root suites)

Conclusion: CI already runs `npm ci` + `npm run verify` on Node 24, and `scripts/test.mjs` collects both package tests and root `tests/**/*.test.ts`, so the new root suites (`tests/wave-01.1-contracts.test.ts`, `tests/wave-01.1-workspace-environment.test.ts`) execute in CI without script/CI changes. `npm run verify` = `format:check && lint && build && typecheck && test` (`package.json`).

Notes/gaps:

- `npm run typecheck` uses `tsconfig.tests.json`, which includes only `packages/*/test/**/*.ts` (`tsconfig.tests.json:9`); root `tests/**/*.test.ts` are executed through Node type stripping and are **not** typechecked by CI (defect D4). They do execute and fail at runtime if malformed, and A4 manually typechecked the new files (exit 0).
- CI is Linux-only (ubuntu-latest). On Linux, the Windows-only cases in `wave-01.1-workspace-environment.test.ts` (tests 4 and 5) call `t.skip` by platform guard (expected skip count 2 on Linux; 0 on Windows), while tests 1-3 and A2's symlink tests run on both platforms. A2's case/separator test branches on `process.platform === "win32"` and asserts case-sensitive behavior on POSIX.
- No CI/doc change was required for collection; only `docs/testing/test-strategy.md` was updated to document the new suites (`1).

## 8. Defect list

| ID | Severity | Location | Description | Status |
| --- | --- | --- | --- | --- |
| D1 | Medium | `docs/architecture/reviews/provider-contract-review.md:192` vs `packages/core/src/provider-registry.ts:159` | Review states an adapter built to `1.1.0` "remains compatible with required `1.0.0`". Actual gate call is `assertContractCompatible(contract, adapter.descriptor.contractVersion, CONTRACT_VERSION)`: the adapter version is the required side, core provides `CONTRACT_VERSION` (1.0.0), so a `1.1.0` adapter is rejected `consumer-ahead` (proved by `tests/wave-01.1-contracts.test.ts`). Combined with ADR-009's plan to keep global `CONTRACT_VERSION` at `1.0.0` while shipping `provider@1.1.0`, the gate must move to `ContractRegistry.provider` (domain version) in Wave 02 or `1.1.0` adapters cannot be created. | Open (documented; test locks current Wave 01 semantics) |
| D2 | Low | `docs/architecture/workspace-security.md:132` | Corrupted bullet: `- `listFiles`NaN`files/`.` — content of the `listFiles` operation bullet was lost. | Open (outside A4 docs scope) |
| D3 | Low | `docs/architecture/reviews/*.md` (examples: `provider-contract-review.md:23,24,25,44,47,50,190,192`; `agent-contract-review.md:5,23,53,181,191`; `session-contract-review.md:5,20,54,171,182`; `reviews/README.md:71,73`) | Line references drifted from source: `NEXUS_AGENT`/`NEXUS_SESSION` at `errors.ts:10-11` not `8-9`; gate at `provider-registry.ts:159` not `158`; `create` at `:135` not `146`; `PROVIDER_ID_PATTERN` at `:21` not `:19`; provider events at `events.ts:82-83` not `81-82`; `ContractRegistry.provider/agent/session` at `contract.ts:31-33` not `30-32`; `DefaultCompatibilityMatrix` at `contract.ts:109` not `115`. | Open (docs-only; low impact) |
| D4 | Medium | `tsconfig.tests.json:9` | `include` is `["packages/*/test/**/*.ts"]`; root `tests/**/*.test.ts` (foundation + Wave 01.1 suites) are not typechecked by `npm run typecheck` / CI. A type error in root suites would only surface if it breaks runtime execution. A4 manually ran `tsc --noEmit` on the new files (exit 0). | Open (tooling owner; tsconfig/scripts outside A4 scope) |
| D5 | Low | `docs/testing/test-strategy.md:41,55-70` | Layout/coverage map did not list `workspace-security.test.ts` or the Wave 01.1 root suites. | Fixed in this change (`docs/testing/test-strategy.md`) |
| D6 | Info | `docs/architecture/reviews/*` vs `docs/testing/contract-test-spec.md` | Wave 02 proposals (AgentError/SessionError, model/invoke/stream, checkpoints/resume/isolation, new events) are intentionally not implemented in Wave 01.1; the spec lists them as proposed test requirements. | Expected (review-only scope honored) |

No production-source defect was found by the new contract/security tests: all current Wave 01 invariants pass against the built packages. The only behavioral surprise (provider gate `consumer-ahead` for `1.1.0`) is a documented-semantics mismatch (D1), not a test failure.

## 9. Consistency check — reviews/ADRs vs contracts and tests

Checked `docs/architecture/reviews/{provider,agent,session}-contract-review.md`, `dependency-graph.md`, `reviews/README.md`, ADR-009/010/011 and `docs/wave-02/recommendations.md` against `packages/contracts/src/{provider,agent,session,contract,errors,events}.ts`, `packages/core/src/provider-registry.ts` and the new tests.

Matches (verified accurate):

- Current contract surfaces described in review section 1 tables match the source (ProviderDescriptor fields at `provider.ts:24`; AgentDescriptor at `agent.ts:4` with no `contractVersion`; SessionStore at `session.ts:42`; reserved `NEXUS_AGENT`/`NEXUS_SESSION` codes with no subclasses; provider id pattern core-local; `TokenUsage` in `agent.ts:12`; no agent/session events).
- Dependency graph matches: `provider.ts` imports `config/events/logger/version` type-only (`1-4); `agent.ts` imports `logger` and `provider` type-only (`1-2); `session.ts` imports nothing; zero runtime imports among domains; acyclic.
- ADR-009/010/011 baseline decisions match code: `ContractRegistry` and `DefaultCompatibilityMatrix` at 1.0.0 for core/events/config/module/provider/agent/session/workspace; global `CONTRACT_VERSION` = 1.0.0; `assertContractCompatible` major rule; `ProviderError` at `errors.ts:149`.
- Wave 02 proposed shapes are additive in intent (optional fields/methods, capability interfaces); no Wave 02 proposal is present in Wave 01.1 source (aside from `TokenUsage` still in agent.ts and `PROVIDER_ID_PATTERN` still core-local, as the review states).
- Recommendations R0-R5 ordering and acceptance criteria map to the Wave 02 tables in `docs/testing/contract-test-spec.md` (P-W1..P-W10, A-W1..A-W11, S-W1..S-W13).

Mismatches: D1 (provider gate wording/semantics), D3 (line references), plus D2 (workspace-security doc corruption). No mismatch found between review section 1 current-state tables and actual contracts beyond line numbers.

## 10. Environment notes

- Windows host, Node `v24.19.0`, ESM, TypeScript `~5.9.3`, zero runtime dependencies.
- User `ryan-gos\zhuot` is not an administrator; Developer Mode (`AllowDevelopmentWithoutDevLicense = 1`) allows creating file/directory symlinks and junctions without elevation. All link cases executed (0 skipped).
- Tests use `mkdtemp(join(tmpdir(), "nexus-..."))` under the OS temp directory, with cleanup in `finally`; no writes to the repository by tests; no network; no sleeps; explicit `env: {}` and silent loggers for kernel tests.
- `npm test` requires a prior `npm run build` (tests import `@nexus/*` through `dist` via package exports); `verify` enforces format -> lint -> build -> typecheck -> test order.
- Root `tests/**/*.ts` are not covered by `tsconfig.tests.json` (D4); A4 verified the new files with a manual `tsc --noEmit ...` run (exit 0).

## 11. Coverage gaps not filled

- No behavioural tests for Wave 02 provider invocation/streaming/tool-calls/timeouts, agent run states/tools/permissions, or session store/checkpoints/resume/isolation — none of these are implemented in Wave 01/01.1; the spec defines the red/green tests to add with implementation.
- `ProviderAdapter.healthCheck?` has no runtime caller in Wave 01 core, so only its declaration is guarded; no lifecycle/health test exists.
- Windows-only environment tests (`wave-01.1-workspace-environment.test.ts` tests 4-5) are skipped on the Linux CI runner; Windows evidence comes from this local run only.
- Root test suites are type-stripped and not part of `npm run typecheck` (D4).
- No property-based/fuzz tests for path/contract validators; no performance budgets; no fault-injection beyond existing kernel/migration tests.
- `scripts/lint.mjs` scans only `packages/*/src`; the new import guard covers `packages/contracts/src/{provider,agent,session}.ts` but no general root-test lint exists.

## 12. Recommended Wave 02 entry conditions

1. **Resolve D1 before any contract bump.** Change the provider gate to compare against `ContractRegistry.provider` (and add a symmetric domain gate for `agent`/`session` stores/registries) so `provider@1.1.0` adapters are accepted while global `CONTRACT_VERSION` stays `1.0.0`; write the domain-version gate test first (update the `consumer-ahead` expectation in `tests/wave-01.1-contracts.test.ts` in the same change).
2. **Fix documentation defects D2/D3** (corrupted `workspace-security.md:132` bullet; drifted line refs in reviews/README) and **close D4** by adding `tests/**/*.ts` to `tsconfig.tests.json` (or a dedicated root-test tsconfig in `typecheck`).
3. **Approve ADR-009/010/011 and the R0-R5 plan** (`docs/wave-02/recommendations.md`); R0.1's mechanical import guard already exists in `tests/wave-01.1-contracts.test.ts`.
4. **Implement R1 shared primitives first** (`capability.ts`, usage, `PROVIDER_ID_PATTERN` export, `AgentError`/`SessionError`) with re-exports; keep existing provider/agent tests green and extend the error-model test rows.
5. **Ship tests with each implementation** (fake adapters/stores; temp-file SQLite for persistence; no sleeps; control timers/signals explicitly) and keep the 3x targeted flake check + 2x full suite in the A4 gate.
6. **Preserve the baseline:** 146 tests / 31 suites / 20 files green, security suite 10/10 + env suite 5/5 (0 skips on Windows), `npm run verify` green, no weakening of path-confinement assertions.
7. **Keep the matrices current:** update `docs/testing/contract-test-spec.md` and `docs/architecture/contracts.md` section 9 for every new type/test; keep `ContractRegistry`, `DefaultCompatibilityMatrix`, `contracts.md` and `forward-compatibility.md` in one change.

## 13. Final hygiene (format / verify / commit)

1. `node scripts/format.mjs --write` -> `format: rewrote 0 file(s)` (exit 0); `node scripts/format.mjs --check` -> `format:check passed (105 files)` (exit 0, re-run after this report was finalized).
2. `npm run verify` -> `VERIFY_EXIT=0`: format:check passed (105 files), lint passed (34 source files), build OK, typecheck OK, `test: running 20 file(s)`, `tests 146 / suites 31 / pass 146 / fail 0 / cancelled 0 / skipped 0 / todo 0` (duration_ms 1218.2136).
3. Committed all A4 files on branch `agent/a4-qa` with message `test(qa): Wave 01.1 security regression, contract tests and acceptance report`. Not pushed; primary `main` untouched (no writes in `G:\Projects\OpenCode\Project Nexus`).

## Addendum — Conductor integration fixes (post-A4)

After A4's commit was merged into `main` (`21aff1d`), the conductor fixed the reported documentation
and tooling defects so the documents match the code and the gate covers root tests:

| Defect | Resolution | Files |
| --- | --- | --- |
| D1 (Medium) | Corrected the provider contract-version gate wording: the Wave 01 gate compares the adapter's `contractVersion` with the global `CONTRACT_VERSION` (`provider-registry.ts:159`) and rejects `1.1.0` adapters as `consumer-ahead` (`provider-registry.ts:159`, `contract.ts:48`); Wave 02 must gate against `ContractRegistry.provider`. | `docs/architecture/reviews/provider-contract-review.md`, `docs/architecture/reviews/README.md` |
| D2 (Low) | Restored the `listFiles` bullet: walks the canonical files root, returns paths relative to it, skips external links, dangling links and link cycles. | `docs/architecture/workspace-security.md` |
| D3 (Low) | Fixed drifted line references: `errors.ts:10-11` (NEXUS_AGENT/NEXUS_SESSION), `provider-registry.ts:159` (gate), `:135` (create), `:21` (PROVIDER_ID_PATTERN), `events.ts:82-83`, `contract.ts:31` (provider registry entry), `contract.ts:109` (compatibility matrix). | `docs/architecture/reviews/*.md` |
| D4 (Medium) | Added `tests/**/*.ts` to `tsconfig.tests.json` `include`, so `npm run typecheck` (and `npm run verify`) now typechecks the root acceptance/security/contract suites as well. | `tsconfig.tests.json` |

Result after the fixes: `npm run format` -> 0 rewrites; `npm run verify` -> `VERIFY_EXIT=0` with
format:check, lint, build, typecheck (packages + root tests) and the full suite (146 tests / 31 suites,
0 failed, 0 skipped) green on `main`.
