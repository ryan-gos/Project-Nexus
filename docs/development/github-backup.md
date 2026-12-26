# GitHub Remote Backup — Status and First-Push Procedure

**Status:** No remote configured (Wave 02-A check)
**Owner:** Conductor

## 1. Current state (checked during Wave 02-A)

| Check | Result |
| --- | --- |
| Git remote | none (`git remote -v` empty) |
| GitHub CLI | `gh` not installed on this machine |
| Local branch | `main` at the Wave 01.1 baseline `90c5ce6` (fast-forward target for the backup) |
| Uncommitted/unpushed work | working tree clean; all commits are local only |
| Secrets scan | tracked files contain no `.env`, secret, credential, `.pem`, `.key`, `.p12`, `.sqlite` or `.db` files; only dummy test fixtures contain fake passwords |

Because no remote exists and no explicit authorization to publish was given, **no repository was
created and nothing was pushed**. GitHub backup is intentionally not a blocker for local Waves.

## 2. Rules

- Never force-push or overwrite remote history.
- Never publish the repository (public) before the owner explicitly authorizes it.
- Keep `main` as the protected integration branch; agents push only their `agent/*` branches if
  a remote is later enabled.
- Never commit secrets. `.gitignore` already excludes `.env*`, `secrets/`, `.credentials/`,
  `*.pem`, `*.key`, `*.p12`, databases, logs and build output.

## 3. First-push procedure (after explicit owner authorization)

Create an **empty private** repository (no README, no .gitignore, no license) and do one of:

```bash
# Option A: GitHub CLI (after installing/authenticating: gh auth login)
gh repo create <owner>/project-nexus --private --source . --remote origin --push

# Option B: manual remote
git remote add origin git@github.com:<owner>/project-nexus.git
git push -u origin main
```

Then verify:

```bash
git remote -v
git ls-remote --heads origin
git status -sb            # should show main...origin/main and a clean tree
```

For subsequent waves, push feature branches and merge through the remote `main`:

```bash
git push -u origin agent/<name>
```

Rollback: if the wrong repository was targeted, delete the remote in the GitHub UI and remove
the local remote with `git remote remove origin`; local history is untouched.
