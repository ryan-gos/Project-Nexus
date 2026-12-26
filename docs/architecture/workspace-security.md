# Workspace Path Security

**Status:** Wave 01.1 hardening (v0.1)
**Owner:** Workspace Security (A2)
**Source of truth:** `packages/core/src/workspace.ts`
**Tests:** `packages/core/test/workspace-security.test.ts`

## 1. Scope and boundary

A workspace is a directory containing `nexus.workspace.json` and a `files/` subtree. The **security boundary is the real
path of the `files/` subtree** (the *real files root*). Every file operation exposed by `Workspace` that accepts a
path — `readFile`, `writeFile`, `removeFile` — and the enumeration `listFiles` applies the same policy:

1. The caller-supplied path is validated **lexically** (before touching the filesystem).
2. The root is resolved with `fs.realpath` (**real files root**).
3. The target is resolved to its **canonical (real) path**, including symlinks, directory
   junctions and non-existent suffixes.
4. The canonical target must be a **strict descendant** of the real files root.

`WorkspaceService.create` and `WorkspaceService.open` take a workspace root chosen by the caller; they are workspace
lifecycle operations, not path-confined file operations, and are outside this boundary. The
manifest `nexus.workspace.json` lives outside `files/` and is only touched by `updateManifest` with the workspace root.
`filesDirectory` is a read-only path accessor and performs no I/O.

## 2. Threat model

**Assets:** files, directories and links outside the real files root (other workspaces, the
workspace manifest and root directory, sibling directories such as `files-other`, arbitrary
host paths).

**Adversary:** a caller supplying a crafted relative path, or a local process/user able to
place files, symlinks or directory junctions inside the workspace `files/` tree (for
example, untrusted content extracted into the workspace).

**Goals protected against:**

- Reading, writing, creating, deleting or listing anything outside the real files root
  through `..`, path normalization, absolute or drive-relative paths, mixed separators,
  sibling prefixes (`workspace-other` vs `workspace`, `files-other` vs `files`), symlinks, directory
  junctions, nested link chains, dangling links, or Windows case/separator variations.
- Using a non-existent target (create/write) beneath an escaping link or traversal.
- Leaking outside paths through `listFiles`.

**Out of scope / not protected against:**

- An attacker who already has arbitrary code execution with the same OS privileges (they can
  call the filesystem directly).
- **Hard links.** A hard link created inside the root shares the inode of a file outside; it
  is indistinguishable from a normal file by path. Node provides no portable way to reject
  it. Creating hard links is not something `Workspace` does.
- OS permissions, ACLs, encryption, quotas or audit logging.
- UNC network paths (not required; rooted and device paths are rejected, see §6).
- Resource exhaustion from very large directory trees (cycle guard prevents infinite
  recursion, but size limits are not enforced).
- **Complete elimination of TOCTOU races** — see §7.

## 3. Validation pipeline (all path-taking operations)

### 3.1 Lexical validation

Applied to the caller-supplied string before any filesystem access:

| Rule | Rejection |
| --- | --- |
| Non-string, empty, or whitespace-only | `WorkspaceError` (`details.path` = input) |
| Contains NUL (`\0`) | `WorkspaceError` |
| On non-Windows hosts: contains `\` | `WorkspaceError` (POSIX paths must use `/`; prevents Windows-style traversal being reinterpreted) |
| Absolute, rooted, drive-relative or device path (`path.isAbsolute` or `path.parse(p).root !== ""`; e.g. `/x`, `\x`, `C:\x`, `C:x`, `\\server\share`) | `WorkspaceError` |
| After `resolve(filesRoot, p)` normalization: target is not a strict descendant of `filesRoot` (collapses `..`, `.`, trailing separators) | `WorkspaceError` |

The strict-descendant test compares path segments via `path.relative` (never string prefix
matching), so `.../files-other` is not treated as inside `.../files`, and the files root itself
(`.`, `..`, `a/..`) is never a valid file target.

### 3.2 Real files root

`fs.realpath(filesRoot)` is called on every operation (not cached). If the directory does not
exist:

- `writeFile` creates it (`mkdir recursive`) and then resolves its real path;
- `readFile` returns `null`, `removeFile` returns `false`, `listFiles` returns `[]` (after lexical validation has
  already rejected invalid paths).

If `files/` itself is a link/junction, the boundary is the **real** target it points to: all
operations are confined to that real directory, not to the lexical location.

### 3.3 Canonical target resolution

`canonicalizePath` in `workspace.ts` resolves the lexical target:

- **Existing target:** `fs.realpath`, which follows every symlink and directory junction
  (including nested chains) to the final real location.
- **Non-existent target (create/write):** walk up to the nearest existing ancestor, apply
  `fs.realpath` to that ancestor, then re-append the remaining segments. The resulting
  expected path is still validated against the real files root.
- **Dangling link:** when `realpath` fails with `ENOENT`/`ENOTDIR`, the component is checked with
  `lstat`; if it is a symlink, `readlink` is used to resolve its target and the chain is
  followed (depth capped at 40, then `WorkspaceError`). This prevents creating a file
  outside the root through a dangling external link (for example `link -> /outside/new.txt`).
- `\\?\` extended-length prefixes on Windows are stripped for consistent comparison.

### 3.4 Containment assertion

The canonical target must be a **strict descendant** of the real files root. Both sides are
resolved and normalized before comparison. On Windows the comparison is case-insensitive;
on POSIX it is case-sensitive. Rejections throw `WorkspaceError` (`code: NEXUS_WORKSPACE`) with
`details: { path: <caller-supplied path> }`. Filesystem failures during resolution or I/O are
wrapped in `WorkspaceError` with the original error as `cause` and the same `details.path`.

## 4. Symlink and junction rules

| Link kind | Real target | Decision |
| --- | --- | --- |
| Symlink (file or directory) | inside real files root | **Allowed** (internal link). Resolved and treated as its real target. |
| Directory junction (Windows) | inside real files root | **Allowed** (internal link). Resolved by `realpath`. |
| Symlink / junction | outside real files root | **Rejected** with `WorkspaceError` (`details.path`) for `readFile`, `writeFile`, `removeFile`. |
| Dangling symlink | target path outside (or unresolved) | **Rejected** for read/write/remove; a dangling internal link resolves inside and is allowed. |
| Nested chain | final real target outside | **Rejected** (whole chain resolved). |
| Nested chain | final real target inside | **Allowed**. |
| Link cycle | — | Symlink depth guard (`MAX_SYMLINK_DEPTH = 40`) or OS `ELOOP` becomes `WorkspaceError`; `listFiles` skips cyclic entries. |

Operation-specific behaviour:

- `readFile` reads the canonical target. Missing target returns `null`.
- `writeFile` writes the canonical target (creates missing parent directories inside the
  root). Writing through an existing link that resolves outside is rejected before any
  directory is created.
- `removeFile` validates the canonical target, then unlinks the **canonical parent directory plus
  the literal leaf name**. A symlink used as the final component is therefore removed itself
  (`unlink` never follows the last component), while links in parent directory components
  are resolved first. External links are rejected.
- `listFiles` walks the canonical files root and returns paths relative to it; entries that resolve outside the real files root (external links), dangling links and link cycles are skipped, so outside paths never leak.

## 5. Non-existent targets

- A target under an existing directory inside the root is allowed
  (for example `new/deep/file.txt`), and `writeFile` creates the missing directories.
- A target beneath an escaping link, including multi-level missing suffixes
  (`escape-dir/nested/deeper/new.txt`), is rejected because the nearest existing ancestor
  resolves outside the root.
- A target reached through `..` that leaves the root is rejected lexically even if the final
  path would not exist.
- A target whose nearest existing ancestor is a file (for example `file.txt/child.txt`) stays
  inside the root for validation purposes and then fails at the filesystem operation with a
  `WorkspaceError` carrying the I/O error as `cause`.

## 6. Windows rules

- **Case sensitivity:** Windows default filesystems are case-insensitive, so containment is
  compared case-insensitively (`toLowerCase` on both normalized paths, segment-boundary aware via
  `path.relative`). This prevents `FILES\..\..`-style discrepancies and accepts `Case/File.TXT`
  addressed as `case/file.txt`. Case folding is simple Unicode lowering, not full NTFS
  upcase semantics; for ASCII workspace paths they agree.
- **Separators:** both `/` and `\` are accepted and normalized by `path.resolve`; mixed separators are
  handled by the same normalization, and any combination that leaves the root is rejected.
- **Drive letters / rooted paths:** `C:\x`, `C:x`, `\x`, `/x` and `\\?\...` are rejected as
  absolute/rooted. UNC paths (`\\server\share`) are not supported by this policy; rooted UNC
  paths are rejected as rooted and UNC itself is out of scope.
- **Links:** both NTFS symlinks and directory junctions (`mklink /J`, `fs.symlink(..., "junction")`) are
  resolved by `fs.realpath` and subject to the same internal/external rule. Creating links may
  require Developer Mode or elevation; tests skip a link case only when the OS refuses to
  create the link (`EPERM`/`EACCES`/`ENOTSUP`/`EOPNOTSUPP`/`UNKNOWN`), never to hide a failing assertion.
- **POSIX hosts:** containment is case-sensitive; a `\` in a relative path is rejected rather than
  treated as a filename so Windows-style traversal can never be misinterpreted.

## 7. TOCTOU (time-of-check / time-of-use) — honest statement

**Realpath checks do not eliminate TOCTOU race conditions.** Node.js exposes no
`openat` / `O_NOFOLLOW` / directory-handle-relative primitive that would let this code open or
unlink a file atomically *relative to an already-validated directory*. A race window remains
between the containment check and the filesystem operation, during which a local attacker
able to modify the workspace `files/` tree could swap a directory or link for another one.

What the implementation does to reduce exposure:

- every operation validates and then operates on the **canonical** path where possible
  (`readFile`, `writeFile`), so a link swapped after validation is not re-followed for
  those calls;
- `removeFile` resolves parent links and unlinks the literal leaf, which never follows the
  final component;
- `listFiles` walks by real directory paths derived from validated entries and skips
  anything that resolves outside.

This narrows, but does not close, the window. Closing it would require an OS-level handle-based
API (for example `openat` with `O_NOFOLLOW` on POSIX, or `NtCreateFile` relative handles on
Windows) exposed as a native addon, which is out of scope for the zero-dependency Wave 01
runtime. Deployments that treat the workspace tree as concurrently writable by an untrusted
local actor should isolate it with OS permissions or a container.

## 8. Error contract

All path-confinement rejections use the existing `WorkspaceError` from `@nexus/contracts`
(`code: "NEXUS_WORKSPACE"`) with `details: { path: <caller-supplied path> }`. I/O failures wrap the
underlying error as `cause`. No new error codes or classes were added. The public API of
`Workspace` and `WorkspaceService` is unchanged; no new exports were added.

## 9. Residual risks and gaps

- TOCTOU as described in §7.
- Hard links cannot be detected by path checks (§2).
- Device names (`CON`, `NUL`, ...) and NTFS alternate data streams are not treated
  specially; they do not escape the root but may yield surprising I/O errors.
- Symlink depth guard (40) is a policy constant and could reject very deep legitimate chains.
- `listFiles` lists internal directory links under the link path in addition to the real path,
  so the same underlying file can appear more than once (intentional: internal links are
  allowed); cycles are prevented.
- Case-insensitive comparison uses Unicode `toLowerCase` rather than full NTFS upcase tables.
- UNC/network paths are out of scope.
