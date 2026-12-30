import {
  AgentError,
  ValidationError,
  type AgentExecutionContext,
  type AgentProviderPort,
  type AgentTaskInput,
  type AgentToolSpec,
  type EventPublisher,
  type FinishReason,
  type Logger,
  type SerializedNexusError,
  type TokenUsage,
} from "@nexus/contracts";
import { AgentSessionBridge, type BeginRunInput } from "./agent-session-bridge.js";
import { AgentRuntime, type AgentRuntimeRunOptions } from "./agent-runtime.js";

/** Terminal status of an orchestrated agent run. */
export type AgentRunStatus = "succeeded" | "failed" | "cancelled";

/** Input for {@link AgentRunner.run}. */
export interface AgentRunInput {
  sessionId?: string;
  task: string;
  variables?: Record<string, unknown>;
  tools?: readonly AgentToolSpec[];
  metadata?: Record<string, unknown>;
}

/** Per-run options for {@link AgentRunner.run}. */
export interface AgentRunnerRunOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /**
   * Optional override for the checkpoint state. Called with the checkpoint step index
   * (0 at run start, 1 after the run settles). When omitted each checkpoint stores
   * `{ runId, agentId, status, steps }` and `metadata: { runId }`.
   */
  checkpointState?: (step: number) => Record<string, unknown>;
}

/** Result returned by {@link AgentRunner.run} for a successful run. */
export interface AgentRunResult {
  runId: string;
  agentId: string;
  sessionId?: string;
  output: string;
  finishReason: FinishReason;
  usage?: TokenUsage;
  status: AgentRunStatus;
  error?: SerializedNexusError;
  checkpointIds: string[];
}

/** Dependencies for {@link AgentRunner}. */
export interface AgentRunnerOptions {
  runtime: AgentRuntime;
  sessions?: AgentSessionBridge;
  /**
   * Optional provider port forwarded to the run context (`services.provider`) so adapters can
   * reach it without the runner or runtime owning provider lifecycle. A provider configured on
   * the runtime itself takes precedence over this one.
   */
  provider?: AgentProviderPort;
  /**
   * Accepted for API parity with the runtime/bridge. AgentRunner emits no events of its own:
   * agent run events come from `AgentRuntime` and session events come from
   * `AgentSessionBridge`, so no event is double-emitted. Pass the same publisher to those
   * two components when events are needed.
   */
  events?: EventPublisher;
  logger?: Logger;
  /**
   * Checkpoint cadence in steps (positive integer, default 1). The loop-free runner saves
   * checkpoints at step 0 (run start) and step 1 (run end) whenever `step % checkpointEvery === 0`,
   * so the default 1 saves both and a larger value saves only the start checkpoint.
   */
  checkpointEvery?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface FailureClassification {
  status: "failed" | "cancelled";
  category?: string;
}

/**
 * Maps a run failure to the session-facing status: AgentError categories `cancelled` and
 * `timeout` become `cancelled`, everything else becomes `failed`.
 */
function classifyFailure(error: unknown): FailureClassification {
  const category = error instanceof AgentError ? error.details?.category : undefined;
  const normalized = typeof category === "string" ? category : undefined;
  const status: "failed" | "cancelled" =
    normalized === "cancelled" || normalized === "timeout" ? "cancelled" : "failed";
  if (normalized === undefined) return { status };
  return { status, category: normalized };
}

/**
 * Short system-message mapping for terminal failures:
 * - failed: `Agent run failed: <message>`
 * - cancelled: `Agent run cancelled: <message>`
 * - timeout: `Agent run cancelled (timeout): <message>`
 */
function describeOutcome(status: "failed" | "cancelled", category: string | undefined, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (status === "cancelled") {
    return category === "timeout"
      ? `Agent run cancelled (timeout): ${message}`
      : `Agent run cancelled: ${message}`;
  }
  return `Agent run failed: ${message}`;
}

/**
 * End-to-end agent run orchestrator (Wave 02-E, ADR-026).
 *
 * Ties `AgentRuntime` (run lifecycle, events, adapter disposal) and the optional
 * `AgentSessionBridge` (message recording, checkpoints, session events) into one auditable
 * run loop. Additive-only: it adds no new event names and never emits session events itself.
 *
 * Guarantees:
 * - Validates its dependencies at construction (`ValidationError` with a clear message).
 * - Records a `user` message with the task before the run starts (once `runId` is known from the
 *   run handle), then an `assistant` message on success or a `system` message on failure/cancel.
 * - Saves a start checkpoint (step 0) and an end checkpoint (step 1) when `step % checkpointEvery === 0`.
 * - Propagates the original run error unchanged; session recording is best-effort and a recording
 *   failure is logged via the injected logger without masking the run outcome.
 * - Never creates, owns or disposes provider adapters, and emits no events of its own.
 */
export class AgentRunner {
  private readonly runtime: AgentRuntime;
  private readonly sessions?: AgentSessionBridge;
  private readonly provider?: AgentProviderPort;
  private readonly logger?: Logger;
  private readonly checkpointEvery: number;
  readonly events?: EventPublisher;

  constructor(options: AgentRunnerOptions) {
    if (!isRecord(options)) {
      throw new ValidationError("AgentRunner requires an options object", { details: { option: "options" } });
    }
    const raw = options as unknown as Record<string, unknown>;
    const runtime = raw.runtime;
    if (!isRecord(runtime) || typeof (runtime as { run?: unknown }).run !== "function") {
      throw new ValidationError("AgentRunner requires an AgentRuntime with a run() method", {
        details: { option: "runtime" },
      });
    }
    const sessions = raw.sessions;
    if (
      sessions !== undefined &&
      (!isRecord(sessions) ||
        typeof (sessions as { beginRun?: unknown }).beginRun !== "function" ||
        typeof (sessions as { checkpoint?: unknown }).checkpoint !== "function")
    ) {
      throw new ValidationError("AgentRunner sessions must be an AgentSessionBridge", {
        details: { option: "sessions" },
      });
    }
    const provider = raw.provider;
    if (
      provider !== undefined &&
      (!isRecord(provider) || typeof (provider as { invoke?: unknown }).invoke !== "function")
    ) {
      throw new ValidationError("AgentRunner provider must implement invoke()", {
        details: { option: "provider" },
      });
    }
    const events = raw.events;
    if (
      events !== undefined &&
      (!isRecord(events) || typeof (events as { emit?: unknown }).emit !== "function")
    ) {
      throw new ValidationError("AgentRunner events must be an EventPublisher", {
        details: { option: "events" },
      });
    }
    const checkpointEvery = raw.checkpointEvery;
    if (
      checkpointEvery !== undefined &&
      (typeof checkpointEvery !== "number" || !Number.isInteger(checkpointEvery) || checkpointEvery < 1)
    ) {
      throw new ValidationError("checkpointEvery must be a positive integer", {
        details: { option: "checkpointEvery", checkpointEvery },
      });
    }
    if (options.logger !== undefined && !isRecord(options.logger)) {
      throw new ValidationError("AgentRunner logger must be a Logger", { details: { option: "logger" } });
    }
    this.runtime = runtime as unknown as AgentRuntime;
    if (sessions !== undefined) this.sessions = sessions as unknown as AgentSessionBridge;
    if (provider !== undefined) this.provider = provider as unknown as AgentProviderPort;
    if (events !== undefined) this.events = events as unknown as EventPublisher;
    this.logger = options.logger;
    this.checkpointEvery = checkpointEvery ?? 1;
  }

  /**
   * Runs `agentId` with `input.task`, records the outcome in the session when configured and
   * returns the successful `AgentRunResult`. On failure, cancellation or timeout the promise
   * rejects with the original error after best-effort session recording.
   */
  async run(agentId: string, input: AgentRunInput, options: AgentRunnerRunOptions = {}): Promise<AgentRunResult> {
    if (typeof agentId !== "string" || agentId.trim().length === 0) {
      throw new ValidationError("AgentRunner.run requires a non-empty agentId", { details: { agentId } });
    }
    if (!isRecord(input)) {
      throw new ValidationError("AgentRunner.run requires an input object", { details: { agentId } });
    }
    const runOptions: AgentRunnerRunOptions = options ?? {};

    const taskInput: AgentTaskInput = { task: input.task };
    if (input.variables !== undefined) taskInput.variables = input.variables;
    if (input.tools !== undefined) taskInput.tools = input.tools;
    if (input.metadata !== undefined) taskInput.metadata = input.metadata;

    const runtimeOptions: AgentRuntimeRunOptions = {};
    if (input.sessionId !== undefined) runtimeOptions.sessionId = input.sessionId;
    if (runOptions.signal !== undefined) runtimeOptions.signal = runOptions.signal;
    if (runOptions.timeoutMs !== undefined) runtimeOptions.timeoutMs = runOptions.timeoutMs;
    const context: Partial<AgentExecutionContext> = {};
    if (input.metadata !== undefined) context.metadata = input.metadata;
    if (this.provider !== undefined) context.services = { provider: this.provider };
    if (input.metadata !== undefined || this.provider !== undefined) runtimeOptions.context = context;

    // runtime.run validates the task/tools and creates the adapter synchronously-ish; the run
    // itself only starts when handle.result() is called below, so the session hand-off happens
    // before the run begins while already carrying the canonical runId.
    const handle = await this.runtime.run(agentId, taskInput, runtimeOptions);
    const runId = handle.runId;
    const sessionId = input.sessionId;
    const correlationId =
      typeof input.metadata?.correlationId === "string" && input.metadata.correlationId.length > 0
        ? input.metadata.correlationId
        : runId;
    const checkpointIds: string[] = [];
    const sessions = this.sessions;
    const hasSession = sessions !== undefined && sessionId !== undefined;

    if (hasSession) {
      await this.recordMessage(sessions, sessionId, {
        runId,
        correlationId,
        content: input.task,
        role: "user",
      });
      const startCheckpoint = await this.saveCheckpoint(
        sessions,
        sessionId,
        agentId,
        runId,
        0,
        "running",
        runOptions.checkpointState,
      );
      if (startCheckpoint !== undefined) checkpointIds.push(startCheckpoint);
    }

    try {
      const response = await handle.result();
      if (response.finishReason === "error") {
        throw new AgentError(`Agent run "${runId}" returned an error response`, {
          details: {
            runId,
            category: "agent-failed",
            finishReason: response.finishReason,
            ...(isRecord(response.metadata) && response.metadata.isError === true ? { isError: true } : {}),
          },
        });
      }
      if (hasSession) {
        await this.recordMessage(sessions, sessionId, {
          runId,
          correlationId,
          content: response.output,
          role: "assistant",
          metadata: { finishReason: response.finishReason },
        });
        const endCheckpoint = await this.saveCheckpoint(
          sessions,
          sessionId,
          agentId,
          runId,
          1,
          "succeeded",
          runOptions.checkpointState,
        );
        if (endCheckpoint !== undefined) checkpointIds.push(endCheckpoint);
      }
      const result: AgentRunResult = {
        runId,
        agentId,
        output: response.output,
        finishReason: response.finishReason,
        status: "succeeded",
        checkpointIds,
      };
      const resultSessionId = input.sessionId ?? response.sessionId;
      if (resultSessionId !== undefined) result.sessionId = resultSessionId;
      if (response.usage !== undefined) result.usage = response.usage;
      return result;
    } catch (error) {
      if (hasSession) {
        const failure = classifyFailure(error);
        await this.recordMessage(sessions, sessionId, {
          runId,
          correlationId,
          content: describeOutcome(failure.status, failure.category, error),
          role: "system",
          metadata: {
            runId,
            status: failure.status,
            ...(failure.category !== undefined ? { category: failure.category } : {}),
          },
        });
        await this.saveCheckpoint(
          sessions,
          sessionId,
          agentId,
          runId,
          1,
          failure.status,
          runOptions.checkpointState,
        );
      }
      throw error;
    }
  }

  private async recordMessage(
    sessions: AgentSessionBridge,
    sessionId: string,
    input: BeginRunInput,
  ): Promise<void> {
    try {
      await sessions.beginRun(sessionId, input);
    } catch (error) {
      this.warn("agent runner session message failed", {
        sessionId,
        runId: input.runId,
        role: input.role ?? "user",
        error: describeError(error),
      });
    }
  }

  private async saveCheckpoint(
    sessions: AgentSessionBridge,
    sessionId: string,
    agentId: string,
    runId: string,
    step: number,
    status: "running" | AgentRunStatus,
    checkpointState?: (step: number) => Record<string, unknown>,
  ): Promise<string | undefined> {
    if (step % this.checkpointEvery !== 0) return undefined;
    try {
      const state =
        checkpointState !== undefined
          ? checkpointState(step)
          : { runId, agentId, status, steps: step };
      const saved = await sessions.checkpoint(sessionId, state, { runId });
      return saved.id;
    } catch (error) {
      this.warn("agent runner session checkpoint failed", {
        sessionId,
        runId,
        step,
        error: describeError(error),
      });
      return undefined;
    }
  }

  private warn(message: string, fields: Record<string, unknown>): void {
    try {
      this.logger?.warn(message, fields);
    } catch {
      // Logging must never mask the run outcome.
    }
  }
}
