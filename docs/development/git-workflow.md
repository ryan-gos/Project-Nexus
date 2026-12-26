# Git Workflow and Worktrees

**Status:** Wave 01.1 baseline
**Owner:** Architect / Conductor

## 1. Repository states

- `main` is the only long-lived branch. It always passes `npm run verify`.
- The Foundation v0.1 baseline is the first commit on `main`.
- Work happens on short-lived branches named `agent/<area>` (for example
  `agent/a2-workspace-security`, `agent/a3-contracts`, `agent/a4-qa`).
- Do not rewrite published history. `git push --force` and `git reset --hard` on `main` are forbidden.

## 2. Commit rules

- Conventional commit prefix: `feat:`, `fix:`, `docs:`, `test:`, `chore:`, `refactor:`.
- One logical change per commit; security fixes include their regression tests.
- Never commit `node_modules/`, `dist/`, `*.tsbuildinfo`, local databases, logs or secrets
  (see `.gitignore`). `npm run format` must run before committing.
- Local Git identity for this repository is configured with `git config user.name` /
  `git config user.email` (repository-local, not global).

## 3. Parallel work with worktrees

Worktrees let several agents work on independent branches at the same time without sharing a
working directory. Keep them outside the repository, for example in `../nexus-worktrees/`.

Create a worktree and branch:

```bash
git worktree add ../nexus-worktrees/a2-workspace-security -b agent/a2-workspace-security main
cd ../nexus-worktrees/a2-workspace-security
npm ci                          # each worktree has its own node_modules (ignored by Git)
npm run verify
```

List and remove:

```bash
git worktree list
git worktree remove ../nexus-worktrees/a2-workspace-security   # after the branch is merged
git branch -d agent/a2-workspace-security
git worktree prune               # drop metadata of already-deleted directories
```

Rules:

- Worktrees are disposable. Never store unique, uncommitted work in a worktree.
- Never check out the same branch in two worktrees (`main` stays in the primary checkout).
- Each worktree runs its own `npm ci`; `node_modules/` and `dist/` are never shared.
- Only the conductor merges into `main`.

## 4. Integrating a branch

```bash
git checkout main
git merge --no-ff agent/a2-workspace-security
npm run verify
git worktree remove ../nexus-worktrees/a2-workspace-security
git branch -d agent/a2-workspace-security
```

If `npm run verify` fails after a merge, fix on the branch (or a follow-up branch) and merge
again; never skip or weaken the gate.

## 5. Secrets and sensitive data

- Credentials, API keys, tokens and private keys never enter the repository. `.env`, `.env.*`,
  `secrets/`, `.credentials/`, `*.pem`, `*.key` and `*.p12` are ignored.
- Before committing, run `git status --short` and `git diff --cached --name-only` and check that
  no untracked secret files are staged.
- If a secret is committed by mistake, treat it as compromised: rotate it, then remove it from
  history in a separate, approved operation.
