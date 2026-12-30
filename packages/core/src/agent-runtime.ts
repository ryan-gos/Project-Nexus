import {
  AgentError,
  AgentEventTypes,
  AgentStates,
  ConflictError,
  createId,
  FinishReasons,
  NotFoundError,
  ToolPermissions,
  ValidationError,
  assertDomainContractCompatible,
  type AgentAdapter,
  type AgentContext,
  type AgentDescriptor,
  type AgentEventType,
  type AgentExecutionContext,
  type AgentFactory,
  type AgentProviderPort,
  type AgentRequest,
  type AgentResponse,
  type AgentRunCancelledEventPayload,
  type AgentRunEventBase,
  type AgentRunEventPayload,
  type AgentRunFailedEventPayload,
  type AgentRunHandle,
  type AgentRunOptions,
  type AgentRunStartedEventPayload,
  type AgentRunSucceededEventPayload,
  type AgentState,
  type AgentTaskInput,
  type AgentToolDecision,
  type AgentToolPolicy,
  type AgentToolSpec,
  type EventOptions,
  type EventPublisher,
  type Logger,
} from "@nexus/contracts";

/** Allowed agent run state transitions. Terminal states have no outgoing transitions. */
export const AgentStateTransitions: Readonly<Record<AgentState, readonly AgentState[]>> = {
  created: ["running", "cancelled"],
  running: ["succeeded", "failed", "cancelled"],
  succeeded: [],
  failed: [],
  cancelled: [],
};

export function isAgentState(value: unknown): value is AgentState {
  return typeof value === "string" && (AgentStates as readonly string[]).includes(value);
}

/**
 * Asserts that `from -> to` is a legal agent run transition.
 * Throws `AgentError` (category `invalid-transition`) for unknown states and illegal edges.
 */
export function assertAgentTransition(from: AgentState, to: AgentState): void {
  if (!isAgentState(from) || !isAgentState(to)) {
    throw new AgentError(`Unknown agent state in transition "${String(from)}" -> "${String(to)}"`, {
      details: { from, to, category: "invalid-transition" },
    });
  }
  if (!AgentStateTransitions[from].includes(to)) {
    throw new AgentError(`Invalid agent state transition: "${from}" -> "${to}"`, {
      details: { from, to, category: "invalid-transition" },
    });
  }
}

/** Small mutable state holder that enforces the agent run transition table. */
export class AgentStateMachine {
  private current: AgentState;

  constructor(initial: AgentState = "created") {
    if (!isAgentState(initial)) {
      throw new AgentError(`Unknown agent state: "${String(initial)}"`, {
        details: { from: initial, to: initial, category: "invalid-transition" },
      });
    }
    this.current = initial;
  }

  get state(): AgentState {
    return this.current;
  }

  canTransition(to: AgentState): boolean {
    return isAgentState(to) && AgentStateTransitions[this.current].includes(to);
  }

  transition(to: AgentState): AgentState {
    assertAgentTransition(this.current, to);
    this.current = to;
    return this.current;
  }
}

export interface AgentRunCreateOptions extends AgentRunOptions {
  /** Optional caller-supplied run id; generated when omitted. */
  runId?: string;
}

function agentResponseIsValid(value: unknown): value is AgentResponse {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.output === "string" &&
    typeof candidate.finishReason === "string" &&
    (FinishReasons as readonly string[]).includes(candidate.finishReason)
  );
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const MAX_TIMER_DELAY_MS = 2_147_483_647;

function validateTimeoutMs(timeoutMs: unknown): void {
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== "number" ||
      !Number.isFinite(timeoutMs) ||
      timeoutMs < 0 ||
      timeoutMs > MAX_TIMER_DELAY_MS)
  ) {
    throw new ValidationError(`timeoutMs must be a finite number between 0 and ${MAX_TIMER_DELAY_MS}`, {
      details: { option: "timeoutMs", value: timeoutMs },
    });
  }
}

function cancelledError(runId: string, category: "cancelled" | "timeout", reason?: string): AgentError {
  const baseMessage = category === "timeout" ? `Agent run "${runId}" timed out` : `Agent run "${runId}" was cancelled`;
  const details: Record<string, unknown> = { runId, category };
  if (reason !== undefined) details.reason = reason;
  const message = reason !== undefined && category === "cancelled" ? `${baseMessage}: ${reason}` : baseMessage;
  return new AgentError(message, { details });
}

/**
 * Minimal runnable controller around `AgentAdapter.run`.
 *
 * - Starts in `created`; `result()` transitions to `running` and invokes the adapter.
 * - `cancel()` before start transitions `created -> cancelled` and `result()` rejects `cancelled`.
 * - `cancel()` during a run aborts the signal and rejects `result()` with `AgentError` (`cancelled`).
 * - `timeoutMs` is enforced by this runtime (not the adapter) and maps to `cancelled` + category `timeout`.
 * - Adapter failures, invalid responses and `finishReason: "error"` transition to `failed`
 *   (category `agent-failed`, cause kept when available).
 * - `cancel()` after a terminal state is a harmless no-op; repeated `result()` calls return the same promise.
 */
export class AgentRunController implements AgentRunHandle {
  readonly runId: string;
  private readonly adapter: AgentAdapter;
  private readonly request: AgentRequest;
  private readonly externalSignal?: AbortSignal;
  private readonly timeoutMs?: number;
  private readonly context?: AgentExecutionContext;
  private readonly provider?: AgentProviderPort;
  private readonly machine = new AgentStateMachine("created");
  private readonly abortController = new AbortController();
  private resultPromise?: Promise<AgentResponse>;
  private cancelReason?: string;
  private timedOut = false;

  constructor(adapter: AgentAdapter, request: AgentRequest, options: AgentRunCreateOptions = {}) {
    validateTimeoutMs(options.timeoutMs);
    this.adapter = adapter;
    this.request = request;
    this.runId = options.runId ?? createId("run");
    this.externalSignal = options.signal;
    this.timeoutMs = options.timeoutMs;
    this.context = options.context;
    this.provider = options.provider;
  }

  state(): AgentState {
    return this.machine.state;
  }

  result(): Promise<AgentResponse> {
    if (this.resultPromise === undefined) {
      this.resultPromise = this.execute();
    }
    return this.resultPromise;
  }

  cancel(reason?: string): void {
    const current = this.machine.state;
    if (current === "created") {
      this.cancelReason = reason;
      this.machine.transition("cancelled");
      return;
    }
    if (current === "running") {
      this.cancelReason = reason;
      this.abortController.abort();
      return;
    }
    // Terminal states (succeeded/failed/cancelled): cancellation is a harmless no-op.
  }

  private execute(): Promise<AgentResponse> {
    const current = this.machine.state;
    if (current === "cancelled") {
      return Promise.reject(cancelledError(this.runId, "cancelled", this.cancelReason));
    }
    if (current === "created" && this.externalSignal?.aborted === true) {
      this.machine.transition("cancelled");
      return Promise.reject(cancelledError(this.runId, "cancelled"));
    }
    this.machine.transition("running");
    return this.runAdapter();
  }

  private runAdapter(): Promise<AgentResponse> {
    return new Promise<AgentResponse>((resolve, reject) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let internalAbortListener: (() => void) | undefined;
      let externalAbortListener: (() => void) | undefined;
      const signal = this.abortController.signal;

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (internalAbortListener !== undefined) {
          signal.removeEventListener("abort", internalAbortListener);
        }
        if (externalAbortListener !== undefined && this.externalSignal !== undefined) {
          this.externalSignal.removeEventListener("abort", externalAbortListener);
        }
      };

      const settle = (apply: () => void): void => {
        if (done) return;
        done = true;
        cleanup();
        apply();
      };

      const settleFailed = (cause: unknown): void => {
        settle(() => {
          this.machine.transition("failed");
          reject(
            new AgentError(`Agent run "${this.runId}" failed: ${describeError(cause)}`, {
              details: { runId: this.runId, category: "agent-failed" },
              cause,
            }),
          );
        });
      };

      const settleCancelled = (category: "cancelled" | "timeout"): void => {
        settle(() => {
          this.machine.transition("cancelled");
          reject(cancelledError(this.runId, category, category === "cancelled" ? this.cancelReason : undefined));
        });
      };

      const onInternalAbort = (): void => {
        settleCancelled(this.timedOut ? "timeout" : "cancelled");
      };

      if (signal.aborted) {
        onInternalAbort();
        return;
      }
      internalAbortListener = onInternalAbort;
      signal.addEventListener("abort", internalAbortListener, { once: true });

      if (this.externalSignal?.aborted === true) {
        this.abortController.abort();
        return;
      }
      if (this.externalSignal !== undefined) {
        externalAbortListener = () => {
          this.abortController.abort();
        };
        this.externalSignal.addEventListener("abort", externalAbortListener, { once: true });
      }

      if (this.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          if (done) return;
          this.timedOut = true;
          this.abortController.abort();
        }, this.timeoutMs);
      }

      const runOptions: AgentRunOptions = { signal };
      if (this.timeoutMs !== undefined) runOptions.timeoutMs = this.timeoutMs;
      if (this.provider !== undefined) runOptions.provider = this.provider;
      if (this.context !== undefined) {
        // The controller owns the canonical runId and cancellation signal for the run.
        runOptions.context = { ...this.context, runId: this.runId, signal };
      }

      let runPromise: Promise<AgentResponse>;
      try {
        runPromise = Promise.resolve(this.adapter.run(this.request, runOptions));
      } catch (error) {
        settleFailed(error);
        return;
      }

      runPromise.then(
        (response) => {
          settle(() => {
            if (!agentResponseIsValid(response)) {
              this.machine.transition("failed");
              reject(
                new AgentError(`Agent run "${this.runId}" returned an invalid AgentResponse`, {
                  details: { runId: this.runId, category: "agent-failed" },
                }),
              );
              return;
            }
            if (response.finishReason === "error") {
              this.machine.transition("failed");
              reject(
                new AgentError(`Agent run "${this.runId}" returned an error response`, {
                  details: {
                    runId: this.runId,
                    category: "agent-failed",
                    finishReason: response.finishReason,
                    ...(response.metadata?.isError === true ? { isError: true } : {}),
                  },
                }),
              );
              return;
            }
            this.machine.transition("succeeded");
            resolve(response);
          });
        },
        (error: unknown) => {
          settleFailed(error);
        },
      );
    });
  }
}

/** Creates a runnable agent run handle around an adapter (starts in `created`). */
export function createAgentRun(
  adapter: AgentAdapter,
  request: AgentRequest,
  options: AgentRunCreateOptions = {},
): AgentRunController {
  return new AgentRunController(adapter, request, options);
}

// ---------------------------------------------------------------------------
// Wave 02-B: agent registry, tool permissions and runtime service
// ---------------------------------------------------------------------------

/** Agent ids are dot-separated lowercase segments, e.g. "planner" or "agent.echo". */
export const AGENT_ID_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;

const NOOP_LOGGER: Logger = {
  level: "fatal",
  child(): Logger {
    return NOOP_LOGGER;
  },
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
};

export interface AgentFactoryRegistrationOptions {
  /** When true, an existing factory with the same agent id is replaced instead of rejected. */
  replace?: boolean;
}

export interface AgentRegistryDeps {
  logger?: Logger;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Registers AgentFactory implementations and creates adapters from them.
 *
 * - Agent ids must match `AGENT_ID_PATTERN` (ValidationError otherwise).
 * - Duplicate ids are rejected with ConflictError unless `{ replace: true }`.
 * - `create()` validates the adapter descriptor id against the registered agent id and, when the
 *   descriptor declares `contractVersion`, gates it through `assertDomainContractCompatible("agent", ...)`
 *   (ContractError on mismatch). Descriptors without `contractVersion` stay valid (1.0.0 compatible).
 * - An adapter rejected during create is disposed before the error propagates.
 * - The registry tracks factories only; it does not own adapters created from them. `unregister`
 *   removes the factory and does not dispose already-created adapters.
 */
export class AgentRegistry {
  private readonly factories = new Map<string, AgentFactory>();
  private readonly logger?: Logger;

  constructor(deps: AgentRegistryDeps = {}) {
    this.logger = deps.logger;
  }

  registerFactory(factory: AgentFactory, options: AgentFactoryRegistrationOptions = {}): void {
    const id: unknown = factory?.agentId;
    if (typeof id !== "string" || !AGENT_ID_PATTERN.test(id)) {
      throw new ValidationError(`Invalid agent id "${String(id)}"`, { details: { agentId: id } });
    }
    if (typeof factory.create !== "function") {
      throw new ValidationError(`Agent factory "${id}" must implement create()`, {
        details: { agentId: id },
      });
    }
    if (this.factories.has(id) && options.replace !== true) {
      throw new ConflictError(`Agent "${id}" is already registered`, { details: { agentId: id } });
    }
    this.factories.set(id, factory);
    this.logger?.info("agent factory registered", { agentId: id });
  }

  unregister(agentId: string): boolean {
    const removed = this.factories.delete(agentId);
    if (removed) this.logger?.info("agent factory unregistered", { agentId });
    return removed;
  }

  has(agentId: string): boolean {
    return this.factories.has(agentId);
  }

  get(agentId: string): AgentFactory | undefined {
    return this.factories.get(agentId);
  }

  list(): string[] {
    return [...this.factories.keys()];
  }

  async create(
    agentId: string,
    config: Record<string, unknown> = {},
    context: Partial<AgentContext> = {},
  ): Promise<AgentAdapter> {
    const factory = this.factories.get(agentId);
    if (factory === undefined) {
      throw new NotFoundError(`Agent "${agentId}" is not registered`, { details: { agentId } });
    }
    const baseLogger = context.logger ?? this.logger ?? NOOP_LOGGER;
    const agentContext: AgentContext = {
      agentId,
      logger: baseLogger.child({ agentId }, agentId),
      ...(context.provider !== undefined ? { provider: context.provider } : {}),
    };

    let adapter: AgentAdapter;
    try {
      adapter = await factory.create(config, agentContext);
    } catch (error) {
      throw new AgentError(`Agent "${agentId}" failed to initialize: ${describeError(error)}`, {
        cause: error,
        details: { agentId, category: "agent-failed" },
      });
    }

    try {
      this.validateAdapter(agentId, adapter);
      const descriptor = adapter.descriptor;
      if (descriptor.contractVersion !== undefined) {
        assertDomainContractCompatible("agent", descriptor.contractVersion);
      }
    } catch (error) {
      await this.disposeRejectedAdapter(agentId, adapter);
      throw error;
    }

    this.logger?.info("agent created", {
      agentId,
      agentVersion: adapter.descriptor.version,
      capabilities: adapter.descriptor.capabilities.map((capability) => capability.id),
    });
    return adapter;
  }

  private validateAdapter(agentId: string, adapter: AgentAdapter | undefined): void {
    if (adapter === undefined || adapter === null || typeof adapter !== "object") {
      throw new AgentError(`Agent "${agentId}" factory returned no adapter`, {
        details: { agentId, category: "agent-failed" },
      });
    }
    const descriptor: AgentDescriptor | undefined = adapter.descriptor;
    if (descriptor === undefined || descriptor === null || typeof descriptor !== "object") {
      throw new AgentError(`Agent "${agentId}" adapter is missing a descriptor`, {
        details: { agentId, category: "agent-failed" },
      });
    }
    if (descriptor.id !== agentId) {
      throw new AgentError(`Agent factory "${agentId}" returned an adapter for "${String(descriptor.id)}"`, {
        details: { agentId, adapterId: descriptor.id, category: "agent-failed" },
      });
    }
    if (typeof adapter.run !== "function") {
      throw new AgentError(`Agent "${agentId}" adapter must implement run()`, {
        details: { agentId, category: "agent-failed" },
      });
    }
    if (typeof descriptor.name !== "string" || descriptor.name.trim().length === 0) {
      throw new AgentError(`Agent "${agentId}" adapter must declare a name`, {
        details: { agentId, category: "agent-failed" },
      });
    }
    if (typeof descriptor.version !== "string" || descriptor.version.trim().length === 0) {
      throw new AgentError(`Agent "${agentId}" adapter must declare a version`, {
        details: { agentId, category: "agent-failed" },
      });
    }
    if (!Array.isArray(descriptor.capabilities)) {
      throw new AgentError(`Agent "${agentId}" adapter must declare capabilities`, {
        details: { agentId, category: "agent-failed" },
      });
    }
  }

  private async disposeRejectedAdapter(agentId: string, adapter: AgentAdapter | undefined): Promise<void> {
    if (adapter === undefined || adapter === null || typeof adapter !== "object") return;
    try {
      await adapter.dispose?.();
    } catch (error) {
      this.logger?.warn("agent adapter dispose failed after rejected create", {
        agentId,
        error: describeError(error),
      });
    }
  }
}

/**
 * Evaluates a tool spec permission: `allow -> allowed`, `deny -> denied`, `ask -> needs-approval`.
 * Unknown permissions throw ValidationError.
 */
export function evaluateToolPermission(spec: AgentToolSpec): AgentToolDecision {
  const permission: unknown = spec?.permission;
  if (typeof permission === "string" && (ToolPermissions as readonly string[]).includes(permission)) {
    if (permission === "allow") return "allowed";
    if (permission === "deny") return "denied";
    return "needs-approval";
  }
  throw new ValidationError(`Unknown tool permission "${String(permission)}"`, {
    details: { tool: spec?.name, permission },
  });
}

/** Default policy: maps `AgentToolSpec.permission` directly through `evaluateToolPermission`. */
export const DefaultAgentToolPolicy: AgentToolPolicy = {
  evaluate: evaluateToolPermission,
};

/**
 * Throws AgentError (category `tool-denied`, details `{ tool, decision }`) unless the tool
 * decision is `allowed`. `needs-approval` is never auto-executed: callers must resolve an
 * approval to an explicit `allow` before starting a run.
 */
export function assertToolAllowed(spec: AgentToolSpec): void {
  const decision = evaluateToolPermission(spec);
  if (decision !== "allowed") {
    throw new AgentError(`Tool "${spec.name}" is not allowed (${decision})`, {
      details: { category: "tool-denied", tool: spec.name, decision },
    });
  }
}

export interface AgentRuntimeOptions {
  registry: AgentRegistry;
  /** Optional structural provider port handed to adapters through AgentRunOptions.provider. */
  provider?: AgentProviderPort;
  logger?: Logger;
  /**
   * Optional event publisher (structural: kernel.events / EventBus). When provided, runs emit
   * `nexus.agent.run.started` plus exactly one terminal event
   * (succeeded/failed/cancelled). Emission is best-effort and never changes run outcomes.
   */
  events?: EventPublisher;
}

export interface AgentRuntimeRunOptions {
  sessionId?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Base execution context merged into the generated context (runId/signal are runtime-owned). */
  context?: Partial<AgentExecutionContext>;
}

function validateTaskTask(task: AgentTaskInput): AgentToolSpec[] {
  if (!isRecord(task)) {
    throw new ValidationError("Agent task must be an object", { details: { task } });
  }
  if (typeof task.task !== "string" || task.task.trim().length === 0) {
    throw new ValidationError("Agent task must have a non-empty task string", { details: { task: task.task } });
  }
  const tools: unknown = task.tools ?? [];
  if (!Array.isArray(tools)) {
    throw new ValidationError("Agent task tools must be an array", { details: { tools } });
  }
  const normalized: AgentToolSpec[] = [];
  for (const spec of tools) {
    if (!isRecord(spec) || typeof spec.name !== "string" || spec.name.trim().length === 0) {
      throw new ValidationError("Agent tool spec must have a non-empty name", {
        details: { tool: isRecord(spec) ? spec.name : spec },
      });
    }
    assertToolAllowed(spec as unknown as AgentToolSpec);
    normalized.push({ ...(spec as unknown as AgentToolSpec) });
  }
  return normalized;
}

/**
 * Run handle that owns the per-run adapter created by AgentRuntime.run.
 *
 * The run owns its adapter (AgentRegistry never disposes adapters it creates). `result()`
 * settles only after `adapter.dispose()` has been attempted exactly once, whether the run
 * resolved or rejected (success, adapter failure, cancel before start, cancel during run,
 * timeout). A dispose failure is logged via the runtime logger and never masks the run result
 * or the original run error. Repeated or concurrent `result()` calls share one promise and one
 * disposal attempt.
 */
interface RunEventContext {
  readonly events: EventPublisher;
  readonly agentId: string;
  readonly sessionId?: string;
  readonly correlationId?: string;
  readonly signal?: AbortSignal;
}

class RunOwnedAgentRunHandle implements AgentRunHandle {
  private readonly controller: AgentRunController;
  private readonly adapter: AgentAdapter;
  private readonly agentId: string;
  private readonly logger?: Logger;
  private readonly eventContext?: RunEventContext;
  private resultPromise?: Promise<AgentResponse>;
  private disposalPromise?: Promise<void>;

  constructor(
    controller: AgentRunController,
    adapter: AgentAdapter,
    agentId: string,
    logger?: Logger,
    eventContext?: RunEventContext,
  ) {
    this.controller = controller;
    this.adapter = adapter;
    this.agentId = agentId;
    this.logger = logger;
    this.eventContext = eventContext;
  }

  get runId(): string {
    return this.controller.runId;
  }

  state(): AgentState {
    return this.controller.state();
  }

  cancel(reason?: string): void {
    this.controller.cancel(reason);
  }

  result(): Promise<AgentResponse> {
    if (this.resultPromise === undefined) {
      this.resultPromise = this.runAndDispose();
    }
    return this.resultPromise;
  }

  private async runAndDispose(): Promise<AgentResponse> {
    const eventContext = this.eventContext;
    const startedAt = new Date().toISOString();
    const startedPerf = Date.now();
    const base = this.runEventBase(startedAt);
    // A run "begins" only when result() enters the running state: a run cancelled before start
    // or whose external signal is already aborted emits only the cancelled terminal event.
    const willStart =
      eventContext !== undefined &&
      this.controller.state() === "created" &&
      eventContext.signal?.aborted !== true;
    if (willStart) {
      await this.emitRunEvent(AgentEventTypes.RunStarted, { ...base } satisfies AgentRunStartedEventPayload);
    }
    try {
      const response = await this.controller.result();
      if (eventContext !== undefined) {
        const payload: AgentRunSucceededEventPayload = {
          ...base,
          durationMs: Date.now() - startedPerf,
          outcome: "succeeded",
          finishReason: response.finishReason,
        };
        await this.emitRunEvent(AgentEventTypes.RunSucceeded, payload);
      }
      return response;
    } catch (error) {
      if (eventContext !== undefined) {
        await this.emitRunFailure(error, base, Date.now() - startedPerf);
      }
      throw error;
    } finally {
      await this.disposeOnce();
    }
  }

  private runEventBase(startedAt: string): AgentRunEventBase {
    const base: AgentRunEventBase = {
      runId: this.controller.runId,
      agentId: this.agentId,
      startedAt,
    };
    const eventContext = this.eventContext;
    if (eventContext?.sessionId !== undefined) base.sessionId = eventContext.sessionId;
    if (eventContext?.correlationId !== undefined) base.correlationId = eventContext.correlationId;
    return base;
  }

  private async emitRunFailure(error: unknown, base: AgentRunEventBase, durationMs: number): Promise<void> {
    const category = error instanceof AgentError ? error.details?.category : undefined;
    const message = error instanceof Error ? error.message : String(error);
    if (this.controller.state() === "cancelled") {
      const payload: AgentRunCancelledEventPayload = {
        ...base,
        durationMs,
        outcome: "cancelled",
        message,
      };
      if (category === "cancelled" || category === "timeout") payload.category = category;
      if (typeof error === "object" && error !== null && "details" in error) {
        const details = (error as { details?: Record<string, unknown> }).details;
        if (typeof details?.reason === "string") payload.reason = details.reason;
      }
      await this.emitRunEvent(AgentEventTypes.RunCancelled, payload);
      return;
    }
    const payload: AgentRunFailedEventPayload = {
      ...base,
      durationMs,
      outcome: "failed",
      message,
    };
    if (typeof category === "string") payload.category = category;
    await this.emitRunEvent(AgentEventTypes.RunFailed, payload);
  }

  /** Best-effort emission: a rejecting/throwing publisher never changes run outcomes or disposal. */
  private async emitRunEvent(type: AgentEventType, payload: AgentRunEventPayload): Promise<void> {
    const eventContext = this.eventContext;
    if (eventContext === undefined) return;
    const options: EventOptions = { correlationId: eventContext.correlationId ?? this.controller.runId };
    try {
      await eventContext.events.emit(type, payload, options);
    } catch {
      // Event delivery is best-effort; listener failures must not change agent run results.
    }
  }

  private disposeOnce(): Promise<void> {
    if (this.disposalPromise === undefined) {
      this.disposalPromise = this.disposeAdapter();
    }
    return this.disposalPromise;
  }

  private async disposeAdapter(): Promise<void> {
    try {
      await this.adapter.dispose?.();
    } catch (error) {
      this.logger?.warn("agent adapter dispose failed after run", {
        agentId: this.agentId,
        runId: this.controller.runId,
        error: describeError(error),
      });
    }
  }
}

/**
 * Runtime service that composes AgentRegistry, tool permission checks and createAgentRun.
 *
 * `run()` is async because AgentFactory.create may be async: it validates the task and every
 * tool spec (denied or needs-approval tools reject with AgentError category `tool-denied` before
 * any adapter is created), merges `AgentTaskInput.metadata` with explicit
 * `options.context.metadata` (explicit context wins) into the execution context, creates the
 * adapter, and returns an AgentRunHandle with the unchanged cancel/timeout/failure semantics of
 * createAgentRun. The per-run adapter is owned by the run and disposed exactly once before
 * `result()` settles. The provider port is only passed through as a capability; AgentRuntime
 * never creates, owns or disposes providers.
 */
export class AgentRuntime {
  private readonly registry: AgentRegistry;
  private readonly provider?: AgentProviderPort;
  private readonly logger?: Logger;
  private readonly events?: EventPublisher;

  constructor(options: AgentRuntimeOptions) {
    this.registry = options.registry;
    this.provider = options.provider;
    this.logger = options.logger;
    this.events = options.events;
  }

  async run(agentId: string, task: AgentTaskInput, options: AgentRuntimeRunOptions = {}): Promise<AgentRunHandle> {
    validateTimeoutMs(options.timeoutMs);
    const tools = validateTaskTask(task);
    const runId = createId("run");
    const sessionId = options.sessionId ?? options.context?.sessionId;
    const signal = options.signal ?? new AbortController().signal;
    const taskMetadata = task.metadata;
    const contextMetadata = options.context?.metadata;
    const hasMetadata = taskMetadata !== undefined || contextMetadata !== undefined;
    const metadata = { ...(taskMetadata ?? {}), ...(contextMetadata ?? {}) };
    const context: AgentExecutionContext = {
      ...(options.context ?? {}),
      runId,
      agentId,
      signal,
    };
    if (sessionId !== undefined) context.sessionId = sessionId;
    // AgentTaskInput.metadata flows into the run context; explicit options.context.metadata wins.
    if (hasMetadata) context.metadata = metadata;
    const services: Record<string, unknown> = { ...(options.context?.services ?? {}) };
    if (this.provider !== undefined) services.provider = this.provider;
    if (Object.keys(services).length > 0) context.services = services;

    const requestOptions: Record<string, unknown> = { tools };
    if (taskMetadata !== undefined) requestOptions.metadata = taskMetadata;
    const request: AgentRequest = { input: task.task, options: requestOptions };
    if (sessionId !== undefined) request.sessionId = sessionId;
    if (task.variables !== undefined) request.variables = task.variables;

    const adapter = await this.registry.create(
      agentId,
      {},
      this.logger !== undefined ? { logger: this.logger } : {},
    );

    const runOptions: AgentRunCreateOptions = { runId, context };
    if (this.provider !== undefined) runOptions.provider = this.provider;
    if (options.signal !== undefined) runOptions.signal = options.signal;
    if (options.timeoutMs !== undefined) runOptions.timeoutMs = options.timeoutMs;
    const controller = createAgentRun(adapter, request, runOptions);
    const correlationId = hasMetadata ? metadata.correlationId : undefined;
    const eventContext: RunEventContext | undefined =
      this.events === undefined
        ? undefined
        : {
            events: this.events,
            agentId,
            ...(sessionId !== undefined ? { sessionId } : {}),
            ...(typeof correlationId === "string" && correlationId.length > 0 ? { correlationId } : {}),
            ...(options.signal !== undefined ? { signal: options.signal } : {}),
          };
    return new RunOwnedAgentRunHandle(controller, adapter, agentId, this.logger, eventContext);
  }
}
