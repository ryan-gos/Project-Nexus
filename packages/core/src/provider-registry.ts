import {
  CONTRACT_VERSION,
  ConflictError,
  CoreEventTypes,
  NotFoundError,
  ProviderError,
  ValidationError,
  assertContractCompatible,
  isSemVer,
  isVersionCompatible,
  type CapabilityDescriptor,
  type CapabilityRegistry,
  type EventPublisher,
  type Logger,
  type ProviderAdapter,
  type ProviderContext,
  type ProviderFactory,
  type ReadonlyConfig,
} from "@nexus/contracts";

const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;

export class CapabilitySet implements CapabilityRegistry {
  readonly capabilities: readonly CapabilityDescriptor[];

  constructor(capabilities: readonly CapabilityDescriptor[]) {
    if (!Array.isArray(capabilities)) {
      throw new ValidationError("Capabilities must be an array");
    }
    const seen = new Set<string>();
    for (const capability of capabilities) {
      if (capability === null || typeof capability !== "object") {
        throw new ValidationError("Capability descriptor must be an object");
      }
      if (typeof capability.id !== "string" || capability.id.trim().length === 0) {
        throw new ValidationError("Capability id must not be empty");
      }
      if (!isSemVer(capability.version)) {
        throw new ValidationError(`Capability "${capability.id}" has invalid version "${String(capability.version)}"`, {
          details: { capability: capability.id, version: capability.version },
        });
      }
      if (seen.has(capability.id)) {
        throw new ConflictError(`Duplicate capability "${capability.id}"`, {
          details: { capability: capability.id },
        });
      }
      seen.add(capability.id);
    }
    this.capabilities = capabilities.map((capability) => ({ ...capability }));
  }

  get(id: string): CapabilityDescriptor | undefined {
    return this.capabilities.find((capability) => capability.id === id);
  }

  supports(id: string, minVersion?: string): boolean {
    const capability = this.get(id);
    if (capability === undefined) return false;
    if (minVersion === undefined) return true;
    if (!isSemVer(minVersion)) return false;
    return isVersionCompatible(minVersion, capability.version);
  }

  require(id: string, minVersion?: string): void {
    if (!this.supports(id, minVersion)) {
      throw new ProviderError(
        `Missing capability "${id}"${minVersion === undefined ? "" : ` (min version ${minVersion})`}`,
        {
          details: {
            capability: id,
            minVersion: minVersion ?? null,
            available: this.capabilities.map((capability) => capability.id),
          },
        },
      );
    }
  }
}

export interface ProviderRegistryDeps {
  logger: Logger;
  config: ReadonlyConfig;
  events: EventPublisher;
}

/**
 * Provider-agnostic registry. Concrete providers plug in through ProviderFactory
 * and are never imported by core.
 */
export class ProviderRegistry {
  private readonly factories = new Map<string, ProviderFactory>();
  private readonly logger: Logger;
  private readonly config: ReadonlyConfig;
  private readonly events: EventPublisher;

  constructor(deps: ProviderRegistryDeps) {
    this.logger = deps.logger;
    this.config = deps.config;
    this.events = deps.events;
  }

  register(factory: ProviderFactory): void {
    const id = factory?.providerId;
    if (typeof id !== "string" || !PROVIDER_ID_PATTERN.test(id)) {
      throw new ValidationError(`Invalid provider id "${String(id)}"`, { details: { providerId: id } });
    }
    if (typeof factory.create !== "function") {
      throw new ValidationError(`Provider factory "${id}" must implement create()`, {
        details: { providerId: id },
      });
    }
    if (this.factories.has(id)) {
      throw new ConflictError(`Provider "${id}" is already registered`, { details: { providerId: id } });
    }
    this.factories.set(id, factory);
    this.logger.info("provider registered", { providerId: id });
    void this.events.emit(CoreEventTypes.ProviderRegistered, { providerId: id });
  }

  unregister(id: string): boolean {
    const removed = this.factories.delete(id);
    if (removed) this.logger.info("provider unregistered", { providerId: id });
    return removed;
  }

  has(id: string): boolean {
    return this.factories.has(id);
  }

  list(): string[] {
    return [...this.factories.keys()];
  }

  async create(id: string, config: Record<string, unknown> = {}): Promise<ProviderAdapter> {
    const factory = this.factories.get(id);
    if (factory === undefined) {
      throw new NotFoundError(`Provider "${id}" is not registered`, { details: { providerId: id } });
    }
    const context: ProviderContext = {
      providerId: id,
      logger: this.logger.child({ providerId: id }, id),
      config: this.config,
      events: this.events,
    };

    let adapter: ProviderAdapter;
    try {
      adapter = await factory.create(config, context);
    } catch (error) {
      throw new ProviderError(
        `Provider "${id}" failed to initialize: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error, details: { providerId: id } },
      );
    }

    try {
      this.validateAdapter(id, adapter);
      assertContractCompatible(`provider:${id}`, adapter.descriptor.contractVersion, CONTRACT_VERSION);
    } catch (error) {
      await this.disposeRejectedAdapter(id, adapter);
      throw error;
    }

    this.logger.info("provider created", {
      providerId: id,
      providerVersion: adapter.descriptor.version,
      capabilities: adapter.descriptor.capabilities.map((capability) => capability.id),
    });
    void this.events.emit(CoreEventTypes.ProviderCreated, { providerId: id });
    return adapter;
  }

  private validateAdapter(id: string, adapter: ProviderAdapter): void {
    if (adapter === undefined || adapter === null || typeof adapter !== "object") {
      throw new ProviderError(`Provider "${id}" factory returned no adapter`, { details: { providerId: id } });
    }
    const descriptor = adapter.descriptor;
    if (descriptor === undefined || descriptor === null) {
      throw new ProviderError(`Provider "${id}" adapter is missing a descriptor`, { details: { providerId: id } });
    }
    if (descriptor.id !== id) {
      throw new ProviderError(`Provider factory "${id}" returned an adapter for "${String(descriptor.id)}"`, {
        details: { providerId: id, adapterId: descriptor.id },
      });
    }
    if (typeof descriptor.name !== "string" || descriptor.name.trim().length === 0) {
      throw new ProviderError(`Provider "${id}" adapter must declare a name`, { details: { providerId: id } });
    }
    if (typeof descriptor.version !== "string" || descriptor.version.trim().length === 0) {
      throw new ProviderError(`Provider "${id}" adapter must declare a version`, { details: { providerId: id } });
    }
    if (!Array.isArray(descriptor.capabilities)) {
      throw new ProviderError(`Provider "${id}" adapter must declare capabilities`, { details: { providerId: id } });
    }
    new CapabilitySet(descriptor.capabilities);
  }

  /** Releases resources of an adapter that was rejected before it could be used. */
  private async disposeRejectedAdapter(id: string, adapter: ProviderAdapter): Promise<void> {
    if (adapter === null || adapter === undefined) return;
    try {
      await adapter.dispose?.();
    } catch (error) {
      this.logger.warn("provider adapter dispose failed after rejected create", {
        providerId: id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
