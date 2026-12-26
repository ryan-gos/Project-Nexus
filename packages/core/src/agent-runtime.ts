import {
  AgentError,
  AgentStates,
  createId,
  FinishReasons,
  type AgentAdapter,
  type AgentRequest,
  type AgentResponse,
  type AgentRunHandle,
  type AgentRunOptions,
  type AgentState,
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
 * - Adapter failures and invalid adapter responses transition to `failed` (category `agent-failed`, cause kept).
 * - `cancel()` after a terminal state is a harmless no-op; repeated `result()` calls return the same promise.
 */
export class AgentRunController implements AgentRunHandle {
  readonly runId: string;
  private readonly adapter: AgentAdapter;
  private readonly request: AgentRequest;
  private readonly externalSignal?: AbortSignal;
  private readonly timeoutMs?: number;
  private readonly machine = new AgentStateMachine("created");
  private readonly abortController = new AbortController();
  private resultPromise?: Promise<AgentResponse>;
  private cancelReason?: string;
  private timedOut = false;

  constructor(adapter: AgentAdapter, request: AgentRequest, options: AgentRunCreateOptions = {}) {
    this.adapter = adapter;
    this.request = request;
    this.runId = options.runId ?? createId("run");
    this.externalSignal = options.signal;
    this.timeoutMs = options.timeoutMs;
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
