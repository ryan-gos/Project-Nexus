import {
  ConflictError,
  NotFoundError,
  ValidationError,
  type AgentToolSpec,
  type Logger,
  type ToolCall,
  type ToolCallResult,
  type ToolDefinition,
} from "@nexus/contracts";

/** Registered tool-source ids: lowercase, dot-separated segments. */
export const TOOL_SOURCE_ID_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;

/** One executable tool discovered from a {@link ToolSource}. */
export interface ToolSourceTool {
  /** Model-facing tool definition (name, description and JSON-schema parameters). */
  definition: ToolDefinition;
  /** Runs the tool with validated arguments; failures propagate to the caller unchanged. */
  execute(args: Record<string, unknown>, signal: AbortSignal): Promise<string>;
}

/** Immutable snapshot of a source's tools together with its advertised catalog version. */
export interface ToolCatalog {
  version: string;
  tools: readonly ToolSourceTool[];
}

/**
 * A discoverable, refreshable tool provider (a remote skill catalog, an MCP server, ...).
 * `discover` is the only required capability; hosts refresh it on demand and never cache
 * the result outside the registry.
 */
export interface ToolSource {
  readonly id: string;
  discover(signal?: AbortSignal): Promise<ToolCatalog>;
}

export interface ToolRegistryOptions {
  logger?: Logger;
}

/**
 * Nexus-managed view over one registered source. This is the only surface an agent receives:
 * `list()` returns the tool specs AgentRuntime validates, `invoke()` executes exactly one call,
 * and `revoke()` retires the binding at the end of a run.
 */
export interface ToolBinding {
  readonly sourceId: string;
  /** Catalog version the binding was created from. */
  readonly catalogVersion: string;
  /** Tool specs with permissions already mapped by the host; unlisted tools are `deny`. */
  list(): readonly AgentToolSpec[];
  /** Executes one call; throws `NotFoundError` when the tool is unknown, revoked or unlisted. */
  invoke(call: ToolCall, signal?: AbortSignal): Promise<ToolCallResult>;
  /** Permanently retires this binding; later `list()`/`invoke()` calls fail closed. */
  revoke(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertCatalog(sourceId: string, value: unknown): ToolCatalog {
  if (!isRecord(value)) {
    throw new ValidationError(`Tool source "${sourceId}" returned a non-object catalog`, {
      details: { sourceId },
    });
  }
  const version = value.version;
  if (typeof version !== "string" || version.trim().length === 0) {
    throw new ValidationError(`Tool source "${sourceId}" catalog must declare a non-empty version`, {
      details: { sourceId, option: "version" },
    });
  }
  const tools = value.tools;
  if (!Array.isArray(tools)) {
    throw new ValidationError(`Tool source "${sourceId}" catalog must declare a tools array`, {
      details: { sourceId, option: "tools" },
    });
  }
  const seen = new Set<string>();
  const normalized: ToolSourceTool[] = [];
  for (const tool of tools) {
    if (!isRecord(tool) || !isRecord(tool.definition)) {
      throw new ValidationError(`Tool source "${sourceId}" declared a tool without a definition`, {
        details: { sourceId },
      });
    }
    const definition = tool.definition;
    const name = definition.name;
    if (typeof name !== "string" || name.trim().length === 0) {
      throw new ValidationError(`Tool source "${sourceId}" declared a tool without a name`, {
        details: { sourceId },
      });
    }
    if (seen.has(name)) {
      throw new ValidationError(`Tool source "${sourceId}" declared duplicate tool "${name}"`, {
        details: { sourceId, tool: name },
      });
    }
    if (typeof tool.execute !== "function") {
      throw new ValidationError(`Tool source "${sourceId}" tool "${name}" is not executable`, {
        details: { sourceId, tool: name },
      });
    }
    seen.add(name);
    const clean: ToolDefinition = { name };
    if (typeof definition.description === "string") clean.description = definition.description;
    if (isRecord(definition.parameters)) clean.parameters = definition.parameters;
    normalized.push({ definition: clean, execute: tool.execute as ToolSourceTool["execute"] });
  }
  return { version, tools: normalized };
}

/**
 * Registers named {@link ToolSource} implementations, refreshes their catalogs on demand and
 * hands out revocable {@link ToolBinding} views with Nexus-mapped permissions.
 *
 * - Sources are validated on `register` (`ValidationError`/`ConflictError`) and on `refresh`
 *   (catalog shape, unique tool names, executable tools).
 * - `refresh` replaces a source's catalog atomically; a failing discovery leaves the previous
 *   catalog intact and propagates the error unchanged.
 * - `bind` maps listed tools to `allow` and everything else to `deny`, so an agent that was not
 *   granted a tool is rejected by the existing `AgentRuntime` tool policy before any call runs.
 * - `invoke` resolves the tool from the *current* catalog, so a refresh that removes a tool makes
 *   later calls fail closed with `NotFoundError`.
 * - The registry never creates, owns or disposes a source's credentials or transport; hosts pass
 *   injectable dependencies in.
 */
export class ToolRegistry {
  private readonly sources = new Map<string, ToolSource>();
  private readonly registrationGenerations = new Map<string, number>();
  private readonly refreshGenerations = new Map<string, number>();
  private readonly catalogs = new Map<string, ToolCatalog>();
  private readonly logger?: Logger;
  private nextRegistrationGeneration = 0;

  constructor(options: ToolRegistryOptions = {}) {
    this.logger = options.logger;
  }

  register(source: ToolSource, options: { replace?: boolean } = {}): void {
    const id: unknown = source?.id;
    if (typeof id !== "string" || !TOOL_SOURCE_ID_PATTERN.test(id)) {
      throw new ValidationError(`Invalid tool source id "${String(id)}"`, { details: { sourceId: id } });
    }
    if (typeof source.discover !== "function") {
      throw new ValidationError(`Tool source "${id}" must implement discover()`, { details: { sourceId: id } });
    }
    if (this.sources.has(id) && options.replace !== true) {
      throw new ConflictError(`Tool source "${id}" is already registered`, { details: { sourceId: id } });
    }
    this.sources.set(id, source);
    this.nextRegistrationGeneration += 1;
    this.registrationGenerations.set(id, this.nextRegistrationGeneration);
    if (options.replace === true) {
      this.catalogs.delete(id);
      this.refreshGenerations.delete(id);
    }
    this.logger?.info("tool source registered", { sourceId: id });
  }

  unregister(sourceId: string): boolean {
    const removed = this.sources.delete(sourceId);
    this.registrationGenerations.delete(sourceId);
    this.refreshGenerations.delete(sourceId);
    this.catalogs.delete(sourceId);
    if (removed) this.logger?.info("tool source unregistered", { sourceId });
    return removed;
  }

  has(sourceId: string): boolean {
    return this.sources.has(sourceId);
  }

  get(sourceId: string): ToolSource | undefined {
    return this.sources.get(sourceId);
  }

  list(): string[] {
    return [...this.sources.keys()];
  }

  async refresh(sourceId: string, signal?: AbortSignal): Promise<ToolCatalog> {
    const source = this.sources.get(sourceId);
    if (source === undefined) {
      throw new NotFoundError(`Tool source "${sourceId}" is not registered`, { details: { sourceId } });
    }
    const generation = this.registrationGenerations.get(sourceId);
    const refreshGeneration = (this.refreshGenerations.get(sourceId) ?? 0) + 1;
    this.refreshGenerations.set(sourceId, refreshGeneration);
    const discovered = await source.discover(signal);
    if (
      this.sources.get(sourceId) !== source ||
      this.registrationGenerations.get(sourceId) !== generation
    ) {
      if (!this.sources.has(sourceId)) {
        throw new NotFoundError(`Tool source "${sourceId}" is no longer registered`, { details: { sourceId } });
      }
      throw new ConflictError(`Tool source "${sourceId}" changed while its catalog was being refreshed`, {
        details: { sourceId },
      });
    }
    const catalog = assertCatalog(sourceId, discovered);
    if (this.refreshGenerations.get(sourceId) === refreshGeneration) {
      this.catalogs.set(sourceId, catalog);
      this.logger?.info("tool catalog refreshed", {
        sourceId,
        version: catalog.version,
        count: catalog.tools.length,
      });
    }
    return catalog;
  }

  async refreshAll(signal?: AbortSignal): Promise<readonly ToolCatalog[]> {
    const catalogs: ToolCatalog[] = [];
    for (const sourceId of this.sources.keys()) catalogs.push(await this.refresh(sourceId, signal));
    return catalogs;
  }

  catalogVersion(sourceId: string): string | undefined {
    return this.catalogs.get(sourceId)?.version;
  }

  toolNames(sourceId: string): readonly string[] {
    const catalog = this.catalogs.get(sourceId);
    if (catalog === undefined) return [];
    return catalog.tools.map((tool) => tool.definition.name);
  }

  resolve(sourceId: string, name: string): ToolSourceTool | undefined {
    return this.catalogs.get(sourceId)?.tools.find((tool) => tool.definition.name === name);
  }

  bind(sourceId: string, options: { allowedNames?: readonly string[] } = {}): ToolBinding {
    const catalog = this.catalogs.get(sourceId);
    if (catalog === undefined) {
      throw new NotFoundError(`Tool source "${sourceId}" has no catalog; refresh it before binding`, {
        details: { sourceId },
      });
    }
    const allowed = new Set<string>();
    for (const name of options.allowedNames ?? []) {
      if (typeof name !== "string" || name.trim().length === 0) {
        throw new ValidationError(`Tool source "${sourceId}" allowlist entries must be non-empty strings`, {
          details: { sourceId, tool: name },
        });
      }
      allowed.add(name);
    }
    const specs: readonly AgentToolSpec[] = catalog.tools.map((tool) => {
      const spec: AgentToolSpec = {
        name: tool.definition.name,
        permission: allowed.has(tool.definition.name) ? "allow" : "deny",
      };
      if (tool.definition.description !== undefined) spec.description = tool.definition.description;
      return spec;
    });
    const boundVersion = catalog.version;
    let revoked = false;
    const binding: ToolBinding = {
      sourceId,
      catalogVersion: boundVersion,
      list: () => (revoked ? [] : specs),
      invoke: async (call, signal) => {
        if (revoked) {
          throw new NotFoundError(`Tool binding for "${sourceId}" was revoked`, { details: { sourceId } });
        }
        if (!isRecord(call) || typeof call.name !== "string" || call.name.trim().length === 0) {
          throw new ValidationError(`Tool call for "${sourceId}" must declare a name`, { details: { sourceId } });
        }
        if (!allowed.has(call.name)) {
          throw new NotFoundError(`Tool "${call.name}" is not allowed for "${sourceId}"`, {
            details: { sourceId, tool: call.name },
          });
        }
        const tool = this.catalogs.get(sourceId)?.tools.find((entry) => entry.definition.name === call.name);
        if (tool === undefined) {
          throw new NotFoundError(`Tool "${call.name}" is no longer available from "${sourceId}"`, {
            details: { sourceId, tool: call.name },
          });
        }
        const activeSignal = signal ?? new AbortController().signal;
        const content = await tool.execute(isRecord(call.arguments) ? call.arguments : {}, activeSignal);
        return {
          toolCallId: typeof call.id === "string" ? call.id : "",
          name: call.name,
          content,
        };
      },
      revoke: () => {
        revoked = true;
      },
    };
    this.logger?.info("tool binding created", {
      sourceId,
      version: boundVersion,
      allowed: allowed.size,
      tools: specs.length,
    });
    return binding;
  }

  disposeAll(): void {
    this.catalogs.clear();
    this.sources.clear();
    this.registrationGenerations.clear();
    this.refreshGenerations.clear();
  }
}
