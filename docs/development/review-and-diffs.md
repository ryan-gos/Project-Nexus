# Review and Git Diffs in OpenCode

> Snapshot capture for this session was repaired on 2026-12-26: the session was rebound to the
> Git-aware project record (its `project.vcs` had been `null` because it was created before
> `git init`), so review works from that point on.

How changes show up in OpenCode's review UI, what it needs from Git, and how to review committed
work that the review pane cannot show.

## 1. What the review pane shows

The review pane lists the files an assistant step changed and renders their diffs. Its data comes
from two sources:

1. **File snapshots** taken around each model step (immediately before the model call and when the
   step finishes). The assistant message records which paths changed between those two snapshots.
2. **Git**, for the live worktree: uncommitted changes in the session's active directory.

| Situation | Visible in review |
| --- | --- |
| A step edited files while the session directory was a Git repository | Yes (snapshot diff for that message) |
| Uncommitted changes in the working tree | Yes |
| Work that was already committed | No — the worktree is clean, so there is nothing to diff |
| Steps taken before the directory became a Git repository | No (no snapshot pair was captured) |
| Files outside the session's active directory, Git-ignored files, untracked files over 2 MiB | No |

## 2. Requirements

- Snapshots require a **Git repository** at the session's active directory. Outside a repo, undo can
  still roll back the conversation but cannot restore files, and no file diffs are recorded.
- A session's project record stores the VCS it was created with. A project created before
  `git init` keeps `vcs: null` and never captures snapshots, even after the repository appears.
  The repair is to rebind such a session to a project record with `vcs: "git"` (or start a new
  session in the same directory, which creates one).
- Snapshots are enabled by default; setting `snapshots` to `false` in `opencode.json` disables
  future capture.
- Capture is best effort: if either snapshot of a step is missing, that step simply has no recorded
  file changes.

## 3. Reviewing work that is already committed

```bash
git log --oneline -10
git show --stat <sha>
git show <sha> -- path/to/file
git diff <base>..<head>
git diff <base>..<head> --stat
```

Examples for this repository:

```bash
git diff 3f7c5fb..4973ede --stat       # everything Wave 02-D changed
git diff 7bc0445..HEAD --stat          # everything since the Foundation baseline
```

To inspect an old commit in the desktop diff viewer, open a separate worktree at that commit as a
session:

```bash
git worktree add ../review-wave-02d 3f7c5fb
git worktree remove ../review-wave-02d  # when finished
```

## 4. Making changes visible in review

Any uncommitted edit in the active directory appears in the review pane. If work must stay
reviewable while under review, keep it uncommitted until the review is approved, then commit it.
