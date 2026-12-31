# Project Nexus — Developer and Git Workspace Specification

## 1. Workspace model

A development workspace binds repository, base revision, branch, worktree, filesystem root, owner/session, task scope, permission profile and cleanup policy. Each parallel task receives an isolated worktree or equivalent isolation. A shared mutable working directory is not a safe default.

## 2. Change set provenance

A ChangeSet records changeSetId, repository, base SHA, head SHA, branch/worktree, task/session/agent, changed paths, patch digest, creation time, test evidence and status. User-authored changes are identified and protected from automated cleanup.

## 3. Git operations

Read operations include status, diff, log, blame and branch inspection. Mutations include branch/worktree creation, checkout, commit, push, rebase, merge and tag. Each operation has an explicit permission and side-effect classification. Destructive operations require confirmation and exact target binding.

## 4. Parallel conflict management

Before assignment, compare write sets and shared dependencies. Non-overlapping tasks may run concurrently. Overlapping changes require sequencing, separate branches and explicit integration. Merge conflicts are surfaced with source attribution; agents must not silently choose a side for user-authored changes.

## 5. Verification evidence

Checks bind exact commit SHA, environment, command/workflow, status and timestamp. Results on older SHAs are stale. Required checks distinguish success, failure, skipped, cancelled and unavailable. Local success does not imply remote CI success.

## 6. Pull request lifecycle

PR operations include create/update, inspect diff, request review, submit review, evaluate required checks, inspect branch protection, update branch and merge when authorized. Merge gate re-fetches current head, checks, reviews and protection immediately before action. No force merge or branch-protection bypass.

## 7. Cleanup

Worktree cleanup requires ownership and dirty-state checks. Never delete uncommitted user changes. Preserve artifacts/logs needed for audit and recovery. Expired abandoned workspaces are reported before cleanup according to retention policy.

## 8. Acceptance criteria

Dirty user worktree; parallel overlapping writes; stale CI; changed PR head after approval; branch protection denial; failed push; rebase conflict; cancellation during commit; cleanup with uncommitted files and credential redaction.
