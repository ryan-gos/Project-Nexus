import { randomUUID } from "node:crypto";
import { existsSync, type Stats } from "node:fs";
import { lstat, mkdir, readFile, readdir, readlink, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import {
  ConflictError,
  CoreEventTypes,
  NotFoundError,
  ValidationError,
  WorkspaceError,
  type DiagnosticSink,
  type EventPublisher,
  type Logger,
} from "@nexus/contracts";

export const WORKSPACE_MANIFEST_FILE = "nexus.workspace.json";
export const WORKSPACE_FILES_DIR = "files";
export const WORKSPACE_SCHEMA_VERSION = "1.0.0";

export interface WorkspaceManifest {
  schemaVersion: string;
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  metadata: Record<string, unknown>;
}

export interface CreateWorkspaceOptions {
  root: string;
  name: string;
  id?: string;
  metadata?: Record<string, unknown>;
}

export function parseWorkspaceManifest(raw: unknown): WorkspaceManifest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new WorkspaceError("Workspace manifest must be a JSON object");
  }
  const candidate = raw as Record<string, unknown>;
  const { schemaVersion, id, name, createdAt, updatedAt, metadata } = candidate;
  if (typeof schemaVersion !== "string" || !/^\d+\.\d+\.\d+$/.test(schemaVersion)) {
    throw new WorkspaceError("Workspace manifest has an invalid schemaVersion");
  }
  const major = Number(schemaVersion.split(".")[0]);
  const supportedMajor = Number(WORKSPACE_SCHEMA_VERSION.split(".")[0]);
  if (major !== supportedMajor) {
    throw new WorkspaceError(
      `Workspace schema version ${schemaVersion} is not supported (requires major ${supportedMajor})`,
      { details: { found: schemaVersion, supported: WORKSPACE_SCHEMA_VERSION } },
    );
  }
  if (typeof id !== "string" || id.length === 0) {
    throw new WorkspaceError("Workspace manifest is missing a valid id");
  }
  if (typeof name !== "string" || name.trim().length === 0) {
    throw new WorkspaceError("Workspace manifest is missing a valid name");
  }
  if (typeof createdAt !== "string" || typeof updatedAt !== "string") {
    throw new WorkspaceError("Workspace manifest timestamps are invalid");
  }
  if (metadata !== undefined && (typeof metadata !== "object" || metadata === null || Array.isArray(metadata))) {
    throw new WorkspaceError("Workspace manifest metadata must be an object");
  }
  return {
    schemaVersion,
    id,
    name,
    createdAt,
    updatedAt,
    metadata: metadata === undefined ? {} : { ...(metadata as Record<string, unknown>) },
  };
}

const MAX_SYMLINK_DEPTH = 40;

/**
 * Removes the Windows extended-length prefix (`\\?\C:\...`) so canonical paths compare
 * consistently. UNC device paths (`\\?\UNC\...`) are out of scope and left untouched.
 */
function stripWindowsDevicePrefix(value: string): string {
  if (process.platform !== "win32") return value;
  const withoutPrefix = value.startsWith("\\\\?\\") ? value.slice(4) : value;
  if (withoutPrefix.startsWith("\\\\?\\")) return value;
  return withoutPrefix;
}

function normalizeForComparison(value: string): string {
  const resolved = stripWindowsDevicePrefix(resolve(stripWindowsDevicePrefix(value)));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * True only when `candidate` is a strict descendant of `base` (never equal, never a sibling
 * whose name merely shares a prefix such as `files-other` vs `files`). On Windows the
 * comparison is case-insensitive because the default filesystem is case-insensitive.
 */
function isWithinDirectory(base: string, candidate: string): boolean {
  const normalizedBase = normalizeForComparison(base);
  const normalizedCandidate = normalizeForComparison(candidate);
  if (normalizedCandidate === normalizedBase) return false;
  const rel = relative(normalizedBase, normalizedCandidate);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  return true;
}

/**
 * Resolves a path to its real location, following symlinks and directory junctions.
 *
 * When the path (or a suffix of it) does not exist yet, the nearest existing ancestor is
 * resolved with fs.realpath and the missing segments are re-appended, so a non-existent
 * target is still validated against the real files root. Dangling links are resolved by
 * reading the link target, so a link that points outside cannot be used to create files
 * outside the root. The final containment check is always performed by the caller.
 */
async function canonicalizePath(inputPath: string, displayPath: string, depth = 0): Promise<string> {
  if (depth > MAX_SYMLINK_DEPTH) {
    throw new WorkspaceError(`Workspace path exceeds the maximum symlink depth: "${displayPath}"`, {
      details: { path: displayPath },
    });
  }
  try {
    return stripWindowsDevicePrefix(await realpath(inputPath));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      throw new WorkspaceError(`Unable to resolve workspace path "${displayPath}"`, {
        cause: error,
        details: { path: displayPath },
      });
    }
    let entryStats: Stats | null = null;
    try {
      entryStats = await lstat(inputPath);
    } catch (lstatError) {
      const lstatCode = (lstatError as NodeJS.ErrnoException).code;
      if (lstatCode !== "ENOENT" && lstatCode !== "ENOTDIR") {
        throw new WorkspaceError(`Unable to inspect workspace path "${displayPath}"`, {
          cause: lstatError,
          details: { path: displayPath },
        });
      }
    }
    if (entryStats?.isSymbolicLink() === true) {
      let linkTarget: string;
      try {
        linkTarget = await readlink(inputPath);
      } catch (readlinkError) {
        throw new WorkspaceError(`Unable to read workspace link "${displayPath}"`, {
          cause: readlinkError,
          details: { path: displayPath },
        });
      }
      return canonicalizePath(resolve(dirname(inputPath), linkTarget), displayPath, depth + 1);
    }
    const parent = dirname(inputPath);
    if (parent === inputPath) {
      throw new WorkspaceError(`Unable to resolve workspace path "${displayPath}"`, {
        cause: error,
        details: { path: displayPath },
      });
    }
    const canonicalParent = await canonicalizePath(parent, displayPath, depth + 1);
    return join(canonicalParent, basename(inputPath));
  }
}

/**
 * A workspace is a directory with a versioned manifest and a "files" subtree.
 * All file access is confined to the real path of the "files" subtree: lexical traversal is
 * rejected first, then the target's real path (following symlinks and junctions) is resolved
 * and must stay inside the real files root. Symlinks and junctions whose real target is inside
 * the files root are allowed; links whose real target is outside are rejected with WorkspaceError.
 * See docs/architecture/workspace-security.md for the threat model (including TOCTOU limits).
 */
export class Workspace {
  readonly root: string;
  readonly manifest: WorkspaceManifest;
  private readonly filesRoot: string;
  private readonly logger?: Logger;

  constructor(root: string, manifest: WorkspaceManifest, logger?: Logger) {
    this.root = resolve(root);
    this.filesRoot = join(this.root, WORKSPACE_FILES_DIR);
    this.manifest = manifest;
    this.logger = logger;
  }

  get id(): string {
    return this.manifest.id;
  }

  get name(): string {
    return this.manifest.name;
  }

  get filesDirectory(): string {
    return this.filesRoot;
  }

  async readFile(relativePath: string): Promise<string | null> {
    const resolved = await this.resolveContainedPath(relativePath, false);
    if (resolved === null) return null;
    try {
      return await readFile(resolved.canonical, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new WorkspaceError(`Unable to read workspace file "${relativePath}"`, {
        cause: error,
        details: { path: relativePath },
      });
    }
  }

  async writeFile(relativePath: string, content: string): Promise<void> {
    if (typeof content !== "string") {
      throw new ValidationError("Workspace file content must be a string");
    }
    const resolved = await this.resolveContainedPath(relativePath, true);
    if (resolved === null) {
      throw new WorkspaceError(`Unable to resolve workspace files directory for "${relativePath}"`, {
        details: { path: relativePath },
      });
    }
    try {
      await mkdir(dirname(resolved.canonical), { recursive: true });
      await writeFile(resolved.canonical, content, "utf8");
    } catch (error) {
      throw new WorkspaceError(`Unable to write workspace file "${relativePath}"`, {
        cause: error,
        details: { path: relativePath },
      });
    }
    this.logger?.debug("workspace file written", { workspaceId: this.manifest.id, path: relativePath });
  }

  async removeFile(relativePath: string): Promise<boolean> {
    const resolved = await this.resolveContainedPath(relativePath, false);
    if (resolved === null) return false;
    // Unlink the canonical parent plus the literal leaf: a symlink leaf is removed itself
    // (unlink never follows the final component) while directory links are resolved first.
    const parentCanonical = await canonicalizePath(dirname(resolved.lexical), relativePath);
    const target = join(parentCanonical, basename(resolved.lexical));
    try {
      await unlink(target);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw new WorkspaceError(`Unable to remove workspace file "${relativePath}"`, {
        cause: error,
        details: { path: relativePath },
      });
    }
  }

  async listFiles(): Promise<string[]> {
    let realFilesRoot: string;
    try {
      realFilesRoot = stripWindowsDevicePrefix(await realpath(this.filesRoot));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new WorkspaceError(`Unable to resolve workspace files directory "${this.filesRoot}"`, {
        cause: error,
        details: { path: WORKSPACE_FILES_DIR },
      });
    }
    const files: string[] = [];
    const ancestors = new Set<string>();
    const walk = async (canonicalDirectory: string, displayPrefix: string): Promise<void> => {
      const key = normalizeForComparison(canonicalDirectory);
      if (ancestors.has(key)) return; // internal link cycle back to an ancestor directory
      ancestors.add(key);
      try {
        const entries = await readdir(canonicalDirectory, { withFileTypes: true });
        for (const entry of entries) {
          const displayPath = displayPrefix.length === 0 ? entry.name : `${displayPrefix}/${entry.name}`;
          let canonicalEntry: string;
          try {
            canonicalEntry = await canonicalizePath(join(canonicalDirectory, entry.name), displayPath);
          } catch (error) {
            // Unresolvable, dangling or cyclic entries are skipped during enumeration.
            if (error instanceof WorkspaceError) continue;
            throw error;
          }
          if (!isWithinDirectory(realFilesRoot, canonicalEntry)) {
            // External links are never followed or reported by listing.
            this.logger?.debug("workspace listing skipped entry outside files root", {
              workspaceId: this.manifest.id,
              path: displayPath,
            });
            continue;
          }
          let entryStats: Stats;
          try {
            entryStats = await stat(canonicalEntry);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "ENOENT" || code === "ENOTDIR") continue; // dangling link
            throw new WorkspaceError(`Unable to inspect workspace entry "${displayPath}"`, {
              cause: error,
              details: { path: displayPath },
            });
          }
          if (entryStats.isDirectory()) {
            await walk(canonicalEntry, displayPath);
          } else if (entryStats.isFile()) {
            files.push(displayPath);
          }
        }
      } finally {
        ancestors.delete(key);
      }
    };
    try {
      await walk(realFilesRoot, "");
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      throw new WorkspaceError(`Unable to list workspace files at "${this.filesRoot}"`, {
        cause: error,
        details: { path: WORKSPACE_FILES_DIR },
      });
    }
    return files.sort();
  }

  async updateManifest(patch: { name?: string; metadata?: Record<string, unknown> }): Promise<WorkspaceManifest> {
    const next: WorkspaceManifest = { ...this.manifest, updatedAt: new Date().toISOString() };
    if (patch.name !== undefined) {
      if (typeof patch.name !== "string" || patch.name.trim().length === 0) {
        throw new ValidationError("Workspace name must not be empty");
      }
      next.name = patch.name;
    }
    if (patch.metadata !== undefined) {
      if (typeof patch.metadata !== "object" || patch.metadata === null || Array.isArray(patch.metadata)) {
        throw new ValidationError("Workspace metadata must be an object");
      }
      next.metadata = { ...patch.metadata };
    }
    try {
      await writeFile(join(this.root, WORKSPACE_MANIFEST_FILE), `${JSON.stringify(next, null, 2)}\n`, "utf8");
    } catch (error) {
      throw new WorkspaceError(`Unable to update workspace manifest at ${this.root}`, {
        cause: error,
        details: { root: this.root },
      });
    }
    Object.assign(this.manifest, next);
    return this.manifest;
  }

  private resolveLexicalPath(relativePath: string): string {
    if (typeof relativePath !== "string" || relativePath.trim().length === 0) {
      throw new WorkspaceError("Workspace file path must not be empty", { details: { path: relativePath } });
    }
    if (relativePath.includes("\0")) {
      throw new WorkspaceError(`Workspace path must not contain a null byte: "${relativePath}"`, {
        details: { path: relativePath },
      });
    }
    if (process.platform !== "win32" && relativePath.includes("\\")) {
      throw new WorkspaceError(`Workspace path must use "/" separators: "${relativePath}"`, {
        details: { path: relativePath },
      });
    }
    if (isAbsolute(relativePath) || parse(relativePath).root.length > 0) {
      throw new WorkspaceError(`Workspace path must be relative: "${relativePath}"`, {
        details: { path: relativePath },
      });
    }
    const target = resolve(this.filesRoot, relativePath);
    if (!isWithinDirectory(this.filesRoot, target)) {
      throw new WorkspaceError(`Workspace path escapes the workspace root: "${relativePath}"`, {
        details: { path: relativePath },
      });
    }
    return target;
  }

  /**
   * Lexically validates `relativePath`, then resolves its real path and asserts the result is
   * strictly inside the real path of the workspace files root. Returns the lexical target and
   * the canonical (realpath-resolved) target, or null when the files root does not exist and
   * `createFilesRoot` is false. Every rejection is a WorkspaceError with details.path.
   */
  private async resolveContainedPath(
    relativePath: string,
    createFilesRoot: boolean,
  ): Promise<{ lexical: string; canonical: string } | null> {
    const lexical = this.resolveLexicalPath(relativePath);
    let realFilesRoot: string;
    try {
      realFilesRoot = stripWindowsDevicePrefix(await realpath(this.filesRoot));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new WorkspaceError(`Unable to resolve workspace files directory for "${relativePath}"`, {
          cause: error,
          details: { path: relativePath },
        });
      }
      if (!createFilesRoot) return null;
      try {
        await mkdir(this.filesRoot, { recursive: true });
        realFilesRoot = stripWindowsDevicePrefix(await realpath(this.filesRoot));
      } catch (mkdirError) {
        throw new WorkspaceError(`Unable to create workspace files directory for "${relativePath}"`, {
          cause: mkdirError,
          details: { path: relativePath },
        });
      }
    }
    const canonical = await canonicalizePath(lexical, relativePath);
    if (!isWithinDirectory(realFilesRoot, canonical)) {
      throw new WorkspaceError(`Workspace path escapes the workspace root: "${relativePath}"`, {
        details: { path: relativePath },
      });
    }
    return { lexical, canonical };
  }
}

export interface WorkspaceServiceDeps {
  logger?: Logger;
  events?: EventPublisher;
  diagnostics?: DiagnosticSink;
}

export class WorkspaceService {
  private readonly logger?: Logger;
  private readonly events?: EventPublisher;
  private readonly diagnostics?: DiagnosticSink;

  constructor(deps: WorkspaceServiceDeps = {}) {
    this.logger = deps.logger;
    this.events = deps.events;
    this.diagnostics = deps.diagnostics;
  }

  manifestPath(root: string): string {
    return join(resolve(root), WORKSPACE_MANIFEST_FILE);
  }

  async exists(root: string): Promise<boolean> {
    return existsSync(this.manifestPath(root));
  }

  async create(options: CreateWorkspaceOptions): Promise<Workspace> {
    if (typeof options.name !== "string" || options.name.trim().length === 0) {
      throw new ValidationError("Workspace name must not be empty");
    }
    if (typeof options.root !== "string" || options.root.trim().length === 0) {
      throw new ValidationError("Workspace root must not be empty");
    }
    if (options.id !== undefined && (typeof options.id !== "string" || options.id.trim().length === 0)) {
      throw new ValidationError("Workspace id must not be empty", { details: { id: options.id } });
    }
    if (
      options.metadata !== undefined &&
      (typeof options.metadata !== "object" || options.metadata === null || Array.isArray(options.metadata))
    ) {
      throw new ValidationError("Workspace metadata must be an object");
    }
    const root = resolve(options.root);
    const manifestPath = join(root, WORKSPACE_MANIFEST_FILE);
    if (existsSync(manifestPath)) {
      throw new ConflictError(`A workspace already exists at ${root}`, { details: { root } });
    }
    const now = new Date().toISOString();
    const manifest: WorkspaceManifest = {
      schemaVersion: WORKSPACE_SCHEMA_VERSION,
      id: options.id ?? randomUUID(),
      name: options.name,
      createdAt: now,
      updatedAt: now,
      metadata: options.metadata === undefined ? {} : { ...options.metadata },
    };
    try {
      await mkdir(join(root, WORKSPACE_FILES_DIR), { recursive: true });
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    } catch (error) {
      throw new WorkspaceError(`Unable to create workspace at ${root}`, { cause: error, details: { root } });
    }
    const workspace = new Workspace(
      root,
      manifest,
      this.logger?.child({ workspaceId: manifest.id }, "nexus.workspace"),
    );
    this.logger?.info("workspace created", { workspaceId: manifest.id, name: manifest.name, root });
    void this.events?.emit(CoreEventTypes.WorkspaceCreated, {
      workspaceId: manifest.id,
      root,
      name: manifest.name,
    });
    return workspace;
  }

  async open(root: string): Promise<Workspace> {
    if (typeof root !== "string" || root.trim().length === 0) {
      throw new ValidationError("Workspace root must not be empty");
    }
    const workspaceRoot = resolve(root);
    const manifestPath = join(workspaceRoot, WORKSPACE_MANIFEST_FILE);
    let text: string;
    try {
      text = await readFile(manifestPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new NotFoundError(`No workspace found at ${workspaceRoot}`, { details: { root: workspaceRoot } });
      }
      throw new WorkspaceError(`Unable to read workspace manifest: ${manifestPath}`, { cause: error });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new WorkspaceError(`Workspace manifest is not valid JSON: ${manifestPath}`, { cause: error });
    }
    const manifest = parseWorkspaceManifest(parsed);
    const workspace = new Workspace(
      workspaceRoot,
      manifest,
      this.logger?.child({ workspaceId: manifest.id }, "nexus.workspace"),
    );
    this.logger?.info("workspace opened", { workspaceId: manifest.id, name: manifest.name, root: workspaceRoot });
    void this.events?.emit(CoreEventTypes.WorkspaceOpened, {
      workspaceId: manifest.id,
      root: workspaceRoot,
      name: manifest.name,
    });
    return workspace;
  }
}
