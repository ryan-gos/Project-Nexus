# First Public Release Runbook

**Status:** PUBLISHED — public repository created, full `main` history pushed, `main` protected
**Owner:** Project Conductor
**Target:** public repository `Project-Nexus`, branch `main`

## 1. Pre-flight results (executed locally)

| Check | Result |
| --- | --- |
| GitHub CLI | `gh` NOT installed |
| Token environment | `GITHUB_TOKEN` absent, `GH_TOKEN` absent |
| Credential manager | `credential.helper=manager`, but **no github entries** stored (`cmdkey /list`) and no `.git-credentials` |
| Git remote | none configured |
| Branch | `main`, clean working tree |
| History | 47 commits, includes Wave 02-D baseline `3f7c5fb`, no branch other than `main` |
| Secret scan (tracked tree) | 0 hits (`sk-`, `ghp_`, `github_pat_`, `AKIA`, `xox`, PEM private keys, `AIza`, `glpat-`) |
| Secret scan (full history) | 0 hits |
| Personal data in tracked files | scrubbed in `4b151fc` (local machine/user identifiers replaced with placeholders) |
| Personal data in older commits | still present in 3 historical commits of `docs/wave-01.1/acceptance-report.md` (see §5 decision) |
| License | **no `LICENSE` file**; `package.json` says `"license": "UNLICENSED"` |
| `.gitignore` | covers `node_modules`, `dist`, `*.tsbuildinfo`, databases, logs, `.env*`, `secrets/`, `*.pem`, `*.key`, `*.p12` |
| README | present, describes Wave 01 foundation, layout and commands |
| Repository name | `GET https://api.github.com/repos/Project-Nexus` -> `404` (name appears available) |
| API access | unauthenticated `api.github.com` reachable (rate limit 60/60) |

## 2. Blocker

Publication cannot proceed without GitHub credentials. One of the following is required:

1. **GitHub CLI** — install `gh`, then `gh auth login` (device flow) and grant the scopes
   `repo`, `workflow` (for CI runs) and `admin:public_key` only if deploy keys are used.
2. **Fine-grained PAT** — export `GITHUB_TOKEN` for this session with at least:
   * Repository creation: *Administration: read/write* on the owner account, or classic `repo` scope.
   * Contents: read/write; Administration: read/write (branch protection); Metadata: read.
3. **Manual repository creation** — create an empty public repo `Project-Nexus` in the browser
   (no README, no .gitignore, no license), then provide the clone URL; the push still needs
   credentials for HTTPS/SSH.

## 3. Publication procedure (run after auth is available)

```bash
# 3.1 create the public repository (no initial commit)
gh repo create Project-Nexus --public --description "Project Nexus — modular runtime for agents, providers and workspaces"

# 3.2 remotes and first push (full history, no force)
git remote add origin git@github.com:<owner>/Project-Nexus.git
git push -u origin main

# 3.3 protect main: no force-push, no deletion, PR-based changes
gh api -X PUT repos/<owner>/Project-Nexus/branches/main/protection \
  -F required_status_checks=null \
  -F enforce_admins=false \
  -F required_pull_request_reviews=null \
  -F restrictions=null \
  -F allow_force_pushes=false \
  -F allow_deletions=false

# 3.4 verify
gh repo view <owner>/Project-Nexus --json visibility,defaultBranchRef,url
git ls-remote --heads origin
git rev-list --count origin/main
```

Permissions policy:

- Owner: the user's own account (sole admin).
- OpenCode: write, push and maintenance rights (via the owner's credentials or a fine-grained
  token scoped to this repository with Contents/Administration read-write).
- No additional collaborators.
- External users: read-only by default; pull requests accepted from forks.
- `main` protected: force-push and branch deletion disabled.

## 4. Release policy

- No GitHub Release or tag is created without an explicit instruction.
- Never force-push; if remote history differs, stop and report.
- CI (`.github/workflows/ci.yml`) runs `npm ci && npm run verify` on Node 24 for pushes and PRs.

## 5. Open decisions

1. **License** — a public repository with no `LICENSE` defaults to "all rights reserved" and
   cannot be reused by others. Choose a license (MIT / Apache-2.0 / ... ) or keep it unlicensed
   deliberately; adding one requires a `LICENSE` file and `package.json` `license` update.
2. **Historical personal data** — the scrubbed identifiers remain in three historical commits of
   `docs/wave-01.1/acceptance-report.md`. Because no remote exists yet, a history rewrite is
   technically possible (it changes every commit hash after the first affected commit) but it is
   destructive and requires explicit approval. Otherwise the identifiers become public with the
   full history.
3. **Displayed identity** — commits are authored as `Project Nexus Conductor <nexus@local>` and
   `D4 QA <...@local>`; these are local placeholders, not personal addresses.

## 6. Publication result (2026-12-26)

| Item | Value |
| --- | --- |
| Repository | https://github.com/ryan-gos/Project-Nexus |
| Visibility | public (`private: false`) |
| Default branch | `main` |
| Detected license | `mit` (plus the separate `AI-USAGE-POLICY.md` condition) |
| Remote | `origin` -> `https://github.com/ryan-gos/Project-Nexus.git` |
| Remote HEAD | `refs/heads/main` = `fddfdb5c3fa64228a263d3b04439b62609461a1d` |
| Commit count | 49 local = 49 remote, same tip |
| Branch protection | force-push disabled, branch deletion disabled, no required reviews, admins not enforced |
| Collaborators | 1 (owner `ryan-gos` only) |
| Tags / releases | 0 / 0 (none created) |
| CI on first push | `CI` workflow: completed / success (30s) |

Authentication used: GitHub CLI 2.108.0, device-flow login as `ryan-gos` with scopes
`gist`, `read:org`, `repo`, `workflow` (expiring refreshable token stored in the OS keyring).

Access model:

- Owner `ryan-gos` holds admin/maintain/push/pull/triage.
- OpenCode operates through the owner's CLI session (same effective rights: write, push, maintain).
- No other collaborators were added.
- External users read the repository and may open pull requests from forks; direct pushes are
  not possible for them.

Still intentionally absent: GitHub Release, tags, deploy keys and webhooks.
