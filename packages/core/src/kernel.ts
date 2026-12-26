import { randomUUID } from "node:crypto";
import {
  CONTRACT_VERSION,
  CoreEventTypes,
  ErrorCodes,
  LifecycleError,
  ModuleError,
  NEXUS_VERSION,
  NexusError,
  assertContractCompatible,
  toNexusError,
  type LogLevel,
  type Logger,
  type ModuleContext,
  type ModuleEventPayload,
  type ModuleState,
  type NexusModule,
} from "@nexus/contracts";
import {
  DiagnosticCollector,
  MetricsRegistry,
  createLogger,
  type LoggerOptions,
} from "@nexus/infrastructure";
import { EventBus, type EventBusOptions } from "./event-bus.js";
import { ConfigService, type ConfigServiceOptions } from "./config.js";
import { coreConfigDefinition, type CoreConfig } from "./core-config.js";
import { LifecycleMachine, assertModuleTransition, type KernelState } from "./lifecycle.js";
import { ModuleRegistry } from "./module-registry.js";
import { ProviderRegistry } from "./provider-registry.js";
import { PROVIDER_RUNTIME_SERVICE_KEY, ProviderRuntime } from "./provider-runtime.js";
import { ServiceContainer } from "./services.js";
import { WorkspaceService } from "./workspace.js";

export interface KernelOptions {
  name?: string;
  version?: string;
  config?: ConfigService;
  configOptions?: ConfigServiceOptions;
  logger?: Logger;
  loggerOptions?: LoggerOptions;
  eventBusOptions?: EventBusOptions;
  diagnostics?: DiagnosticCollector;
  metrics?: MetricsRegistry;
  /**
   * Publish the kernel-owned ProviderRuntime under the
   * `nexus.core.providerRuntime` service key from construction (and keep it
   * registered for the kernel's lifetime). Defaults to `false` so existing
   * composition (including `createProviderRuntimeModule` and callers that
   * register their own service under that key) is unchanged; the runtime is
   * always constructed and exposed as `kernel.providerRuntime`.
   */
  providerRuntime?: boolean;
}

export interface ModuleHealth {
  id: string;
  version: string;
  state: ModuleState;
}

export interface KernelHealth {
  healthy: boolean;
  state: KernelState;
  name: string;
  version: string;
  contractVersion: string;
  modules: ModuleHealth[];
}

/**
 * Nexus Core runtime.
 *
 * Lifecycle: created -> initializing -> initialized -> starting -> running -> stopping -> stopped
 * Any in-flight phase failure moves the kernel to "failed"; stop() is still allowed from "failed".
 * Module order is derived from declared dependencies (topological, stable by registration order).
 */
export class NexusKernel {
  readonly id: string = randomUUID();
  readonly name: string;
  readonly version: string;
  readonly config: ConfigService;
  readonly logger: Logger;
  readonly events: EventBus;
  readonly diagnostics: DiagnosticCollector;
  readonly metrics: MetricsRegistry;
  readonly services: ServiceContainer;
  readonly modules: ModuleRegistry;
  readonly workspaces: WorkspaceService;
  readonly providers: ProviderRegistry;
  /** Kernel-owned provider runtime; disposed on kernel stop (ADR-019). */
  readonly providerRuntime: ProviderRuntime;

  private readonly lifecycle = new LifecycleMachine();
  private readonly moduleStates = new Map<string, ModuleState>();
  private readonly moduleContexts = new Map<string, ModuleContext>();

  constructor(options: KernelOptions = {}) {
    this.version = options.version ?? NEXUS_VERSION;

    const baseDefaults: Record<string, unknown> = {
      core: { name: options.name ?? "nexus", logLevel: "info" },
    };
    this.config =
      options.config ??
      new ConfigService({
        ...options.configOptions,
        defaults: { ...baseDefaults, ...(options.configOptions?.defaults ?? {}) },
      });

    const coreConfig: CoreConfig = this.config.section(coreConfigDefinition);
    this.name = options.name ?? coreConfig.name;

    this.logger =
      options.logger ??
      createLogger({
        ...options.loggerOptions,
        level: options.loggerOptions?.level ?? coreConfig.logLevel,
        module: options.loggerOptions?.module ?? "nexus.core",
      });

    this.diagnostics =
      options.diagnostics ??
      new DiagnosticCollector({ logger: this.logger.child({}, "nexus.diagnostics") });
    this.metrics = options.metrics ?? new MetricsRegistry();
    this.events = new EventBus({
      source: `nexus.core/${this.name}`,
      diagnostics: this.diagnostics,
      logger: this.logger.child({}, "nexus.events"),
      ...options.eventBusOptions,
    });

    this.modules = new ModuleRegistry();
    this.services = new ServiceContainer();
    this.services.register("nexus.core.kernel", this);
    this.services.register("nexus.core.config", this.config);
    this.services.register("nexus.core.events", this.events);
    this.services.register("nexus.core.diagnostics", this.diagnostics);
    this.services.register("nexus.core.metrics", this.metrics);
    this.services.register("nexus.core.modules", this.modules);

    this.workspaces = new WorkspaceService({
      logger: this.logger,
      events: this.events,
      diagnostics: this.diagnostics,
    });
    this.services.register("nexus.core.workspaces", this.workspaces);

    this.providers = new ProviderRegistry({
      logger: this.logger.child({}, "nexus.providers"),
      config: this.config,
      events: this.events,
    });
    this.services.register("nexus.core.providers", this.providers);

    this.providerRuntime = new ProviderRuntime({
      registry: this.providers,
      logger: this.logger.child({}, "nexus.provider-runtime"),
      diagnostics: this.diagnostics,
      metrics: this.metrics,
    });
    if (options.providerRuntime === true) {
      this.services.register(PROVIDER_RUNTIME_SERVICE_KEY, this.providerRuntime);
    }
  }

  get state(): KernelState {
    return this.lifecycle.state;
  }

  moduleState(moduleId: string): ModuleState | undefined {
    return this.moduleStates.get(moduleId);
  }

  register(module: NexusModule): this {
    if (this.lifecycle.state !== "created") {
      throw new LifecycleError(
        `Modules can only be registered before kernel initialization (current state: ${this.lifecycle.state})`,
        { details: { state: this.lifecycle.state } },
      );
    }
    if (module?.descriptor?.contractVersion !== undefined) {
      assertContractCompatible(
        `module:${module.descriptor.id}`,
        module.descriptor.contractVersion,
        CONTRACT_VERSION,
      );
    }
    this.modules.register(module);
    this.moduleStates.set(module.descriptor.id, "registered");
    this.logger.debug("module registered", {
      moduleId: module.descriptor.id,
      version: module.descriptor.version,
    });
    void this.events.emit(CoreEventTypes.ModuleRegistered, {
      moduleId: module.descriptor.id,
      version: module.descriptor.version,
    });
    return this;
  }

  async initialize(): Promise<void> {
    this.requireKernelState("initializing");
    this.lifecycle.transition("initializing");
    const startedAt = performance.now();
    await this.events.emit(CoreEventTypes.KernelInitializing, {
      kernelId: this.id,
      name: this.name,
      version: this.version,
    });

    try {
      for (const module of this.modules.resolveOrder()) {
        await this.initializeModule(module);
      }
    } catch (error) {
      const normalized = toNexusError(error, ErrorCodes.MODULE);
      this.markFailed(normalized);
      throw normalized;
    }

    this.lifecycle.transition("initialized");
    this.metrics.observe("nexus.kernel.init.duration", performance.now() - startedAt);
    await this.events.emit(CoreEventTypes.KernelInitialized, {
      kernelId: this.id,
      name: this.name,
      version: this.version,
    });
    this.logger.info("kernel initialized", { kernelId: this.id, modules: this.modules.ids() });
  }

  async start(): Promise<void> {
    if (this.lifecycle.state !== "initialized") {
      throw new LifecycleError(
        `Kernel can only be started from "initialized" state (current: ${this.lifecycle.state})`,
        { details: { state: this.lifecycle.state } },
      );
    }
    this.lifecycle.transition("starting");
    const startedAt = performance.now();
    await this.events.emit(CoreEventTypes.KernelStarting, {
      kernelId: this.id,
      name: this.name,
      version: this.version,
    });

    try {
      for (const module of this.modules.resolveOrder()) {
        await this.startModule(module);
      }
    } catch (error) {
      const normalized = toNexusError(error, ErrorCodes.MODULE);
      this.markFailed(normalized);
      throw normalized;
    }

    this.lifecycle.transition("running");
    this.metrics.observe("nexus.kernel.start.duration", performance.now() - startedAt);
    await this.events.emit(CoreEventTypes.KernelStarted, {
      kernelId: this.id,
      name: this.name,
      version: this.version,
    });
    this.logger.info("kernel started", { kernelId: this.id });
  }

  async stop(): Promise<void> {
    const current = this.lifecycle.state;
    if (current === "stopped") return;
    if (current === "created") {
      const errors: NexusError[] = [];
      await this.disposeProviderRuntime(errors);
      this.lifecycle.transition("stopped", "stopped before initialization");
      await this.events.emit(CoreEventTypes.KernelStopped, {
        kernelId: this.id,
        name: this.name,
        version: this.version,
      });
      this.throwStopErrors(errors);
      return;
    }
    if (current !== "initialized" && current !== "running" && current !== "failed") {
      throw new LifecycleError(`Kernel cannot stop from state "${current}"`, { details: { state: current } });
    }

    this.lifecycle.transition("stopping");
    const startedAt = performance.now();
    await this.events.emit(CoreEventTypes.KernelStopping, {
      kernelId: this.id,
      name: this.name,
      version: this.version,
    });

    const errors: NexusError[] = [];
    const order = [...this.modules.resolveOrder()].reverse();
    for (const module of order) {
      await this.stopModule(module, errors);
    }
    // Modules stop/dispose first; provider adapters owned by the kernel runtime
    // are disposed next, before the kernel reaches "stopped" (ADR-019).
    await this.disposeProviderRuntime(errors);

    this.lifecycle.transition("stopped");
    this.metrics.observe("nexus.kernel.stop.duration", performance.now() - startedAt);
    await this.events.emit(CoreEventTypes.KernelStopped, {
      kernelId: this.id,
      name: this.name,
      version: this.version,
    });
    this.logger.info("kernel stopped", { kernelId: this.id });

    this.throwStopErrors(errors);
  }

  private async disposeProviderRuntime(errors: NexusError[]): Promise<void> {
    try {
      await this.providerRuntime.disposeAll();
    } catch (error) {
      const failure = toNexusError(error, ErrorCodes.LIFECYCLE);
      errors.push(failure);
      this.diagnostics.capture(failure, { severity: "error" });
    }
  }

  private throwStopErrors(errors: NexusError[]): void {
    if (errors.length === 0) return;
    const aggregate = new NexusError(`Kernel stopped with ${errors.length} error(s)`, {
      code: ErrorCodes.LIFECYCLE,
      details: { errors: errors.map((error) => error.toJSON()) },
    });
    this.diagnostics.capture(aggregate, { severity: "error" });
    throw aggregate;
  }

  health(): KernelHealth {
    const modules: ModuleHealth[] = this.modules.list().map((module) => ({
      id: module.descriptor.id,
      version: module.descriptor.version,
      state: this.moduleStates.get(module.descriptor.id) ?? "registered",
    }));
    return {
      healthy: this.lifecycle.state === "running" && modules.every((module) => module.state === "active"),
      state: this.lifecycle.state,
      name: this.name,
      version: this.version,
      contractVersion: CONTRACT_VERSION,
      modules,
    };
  }

  private requireKernelState(expected: "initializing"): void {
    if (this.lifecycle.state !== "created") {
      throw new LifecycleError(
        `Kernel can only be initialized from "created" state (current: ${this.lifecycle.state})`,
        { details: { state: this.lifecycle.state, expected } },
      );
    }
  }

  private requireModuleState(moduleId: string): ModuleState {
    const state = this.moduleStates.get(moduleId);
    if (state === undefined) {
      throw new LifecycleError(`Module "${moduleId}" has no lifecycle state`, { moduleId });
    }
    return state;
  }

  private createModuleContext(module: NexusModule): ModuleContext {
    const moduleId = module.descriptor.id;
    const existing = this.moduleContexts.get(moduleId);
    if (existing !== undefined) return existing;
    const context: ModuleContext = {
      moduleId,
      logger: this.logger.child({ moduleId }, moduleId),
      config: this.config,
      events: this.events,
      services: this.services,
      diagnostics: this.diagnostics,
      metrics: this.metrics,
    };
    this.moduleContexts.set(moduleId, context);
    return context;
  }

  private async initializeModule(module: NexusModule): Promise<void> {
    const descriptor = module.descriptor;
    const state = this.requireModuleState(descriptor.id);
    assertModuleTransition(descriptor.id, state, "initializing");
    this.moduleStates.set(descriptor.id, "initializing");
    const context = this.createModuleContext(module);
    const startedAt = performance.now();

    try {
      await module.init?.(context);
    } catch (error) {
      await this.handleModuleFailure(module, "init", error);
    }

    const durationMs = performance.now() - startedAt;
    this.moduleStates.set(descriptor.id, "initialized");
    this.metrics.observe("nexus.module.init.duration", durationMs, { module: descriptor.id });
    await this.emitModuleEvent(CoreEventTypes.ModuleInitialized, {
      moduleId: descriptor.id,
      version: descriptor.version,
      durationMs,
    });
    this.logger.info("module initialized", { moduleId: descriptor.id, version: descriptor.version, durationMs });
  }

  private async startModule(module: NexusModule): Promise<void> {
    const descriptor = module.descriptor;
    const state = this.requireModuleState(descriptor.id);
    if (state !== "initialized") {
      throw new LifecycleError(`Module "${descriptor.id}" cannot start from state "${state}"`, {
        moduleId: descriptor.id,
        details: { moduleId: descriptor.id, state },
      });
    }
    assertModuleTransition(descriptor.id, state, "starting");
    this.moduleStates.set(descriptor.id, "starting");
    const context = this.createModuleContext(module);
    const startedAt = performance.now();

    try {
      await module.start?.(context);
    } catch (error) {
      await this.handleModuleFailure(module, "start", error);
    }

    const durationMs = performance.now() - startedAt;
    this.moduleStates.set(descriptor.id, "active");
    this.metrics.observe("nexus.module.start.duration", durationMs, { module: descriptor.id });
    await this.emitModuleEvent(CoreEventTypes.ModuleStarted, {
      moduleId: descriptor.id,
      version: descriptor.version,
      durationMs,
    });
    this.logger.info("module started", { moduleId: descriptor.id, version: descriptor.version, durationMs });
  }

  private async stopModule(module: NexusModule, errors: NexusError[]): Promise<void> {
    const descriptor = module.descriptor;
    const moduleId = descriptor.id;
    const state = this.requireModuleState(moduleId);
    if (state === "registered" || state === "stopped") return;

    const context = this.createModuleContext(module);
    try {
      assertModuleTransition(moduleId, state, "stopping");
      this.moduleStates.set(moduleId, "stopping");
      await this.emitModuleEvent(CoreEventTypes.ModuleStopping, {
        moduleId,
        version: descriptor.version,
        phase: "stop",
      });
      const failures: { phase: "stop" | "dispose"; error: unknown }[] = [];
      if (state === "active" || state === "initialized") {
        try {
          await module.stop?.(context);
        } catch (error) {
          failures.push({ phase: "stop", error });
        }
      }
      try {
        await module.dispose?.();
      } catch (error) {
        failures.push({ phase: "dispose", error });
      }
      if (failures.length > 0) {
        const first = failures[0];
        const messages = failures.map((failure) =>
          failure.error instanceof Error ? failure.error.message : String(failure.error),
        );
        const hasStopFailure = failures.some((failure) => failure.phase === "stop");
        const phase = failures.length === 1 ? first.phase : hasStopFailure ? "stop" : "dispose";
        const message =
          failures.length === 1
            ? `Module "${moduleId}" failed during ${phase}: ${messages[0]}`
            : `Module "${moduleId}" failed during stop and dispose: ${messages.join("; ")}`;
        throw new ModuleError(message, { cause: first.error, moduleId, details: { moduleId, phase } });
      }
      this.moduleStates.set(moduleId, "stopped");
      await this.emitModuleEvent(CoreEventTypes.ModuleStopped, {
        moduleId,
        version: descriptor.version,
      });
      this.logger.info("module stopped", { moduleId });
    } catch (error) {
      this.moduleStates.set(moduleId, "failed");
      const failure =
        error instanceof ModuleError && error.moduleId === moduleId
          ? error
          : new ModuleError(
              `Module "${moduleId}" failed during stop: ${error instanceof Error ? error.message : String(error)}`,
              {
                cause: error,
                moduleId,
                details: { moduleId, phase: state === "failed" ? "dispose" : "stop" },
              },
            );
      errors.push(failure);
      this.diagnostics.capture(failure, { moduleId, severity: "error" });
      await this.emitModuleEvent(CoreEventTypes.ModuleFailed, {
        moduleId,
        version: descriptor.version,
        phase: "stop",
        error: failure.toJSON(),
      });
      this.logger.error("module failed during stop", { moduleId, error: failure });
    }
  }

  private async handleModuleFailure(
    module: NexusModule,
    phase: "init" | "start",
    error: unknown,
  ): Promise<never> {
    const descriptor = module.descriptor;
    this.moduleStates.set(descriptor.id, "failed");
    const failure = new ModuleError(
      `Module "${descriptor.id}" failed during ${phase}: ${error instanceof Error ? error.message : String(error)}`,
      {
        cause: error,
        moduleId: descriptor.id,
        details: { moduleId: descriptor.id, phase },
      },
    );
    this.diagnostics.capture(failure, { moduleId: descriptor.id, severity: "error" });
    await this.emitModuleEvent(CoreEventTypes.ModuleFailed, {
      moduleId: descriptor.id,
      version: descriptor.version,
      phase,
      error: failure.toJSON(),
    });
    this.logger.error("module failed", { moduleId: descriptor.id, phase, error: failure });
    throw failure;
  }

  private async emitModuleEvent(type: string, payload: ModuleEventPayload): Promise<void> {
    await this.events.emit(type, payload);
  }

  private markFailed(error: NexusError): void {
    if (this.lifecycle.canTransition("failed")) {
      this.lifecycle.transition("failed", error.message);
    }
    this.diagnostics.capture(error, { severity: "critical" });
    this.logger.error("kernel failed", { error });
    void this.events.emit(CoreEventTypes.KernelFailed, {
      kernelId: this.id,
      name: this.name,
      version: this.version,
      error: error.toJSON(),
    });
  }
}
