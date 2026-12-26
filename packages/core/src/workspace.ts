import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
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

/**
 * A workspace is a directory with a versioned manifest and a "files" subtree.
 * All file access is confined to the "files" subtree (path traversal is rejected).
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
    const target = this.resolveFilePath(relativePath);
    try {
      return await readFile(target, "utf8");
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
    const target = this.resolveFilePath(relativePath);
    try {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, "utf8");
    } catch (error) {
      throw new WorkspaceError(`Unable to write workspace file "${relativePath}"`, {
        cause: error,
        details: { path: relativePath },
      });
    }
    this.logger?.debug("workspace file written", { workspaceId: this.manifest.id, path: relativePath });
  }

  async removeFile(relativePath: string): Promise<boolean> {
    const target = this.resolveFilePath(relativePath);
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
    if (!existsSync(this.filesRoot)) return [];
    const files: string[] = [];
    const walk = async (directory: string): Promise<void> => {
      const entries = await readdir(directory, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = join(directory, entry.name);
        if (entry.isDirectory()) {
          await walk(fullPath);
        } else if (entry.isFile()) {
          files.push(relative(this.filesRoot, fullPath).split(sep).join("/"));
        }
      }
    };
    await walk(this.filesRoot);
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

  private resolveFilePath(relativePath: string): string {
    if (typeof relativePath !== "string" || relativePath.trim().length === 0) {
      throw new WorkspaceError("Workspace file path must not be empty");
    }
    if (relativePath.includes("\0") || isAbsolute(relativePath)) {
      throw new WorkspaceError(`Workspace path must be relative: "${relativePath}"`, {
        details: { path: relativePath },
      });
    }
    const target = resolve(this.filesRoot, relativePath);
    const base = this.filesRoot.endsWith(sep) ? this.filesRoot : `${this.filesRoot}${sep}`;
    if (target === this.filesRoot || !target.startsWith(base)) {
      throw new WorkspaceError(`Workspace path escapes the workspace root: "${relativePath}"`, {
        details: { path: relativePath },
      });
    }
    return target;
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
