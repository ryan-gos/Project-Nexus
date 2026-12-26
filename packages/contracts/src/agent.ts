import type { Logger } from "./logger.js";
import type {
  CapabilityDescriptor,
  ProviderDescriptor,
  ProviderInvokeOptions,
  ProviderRequest,
  ProviderResponse,
  ProviderStreamEvent,
} from "./provider.js";
import type { SemVer } from "./version.js";

export interface AgentDescriptor {
  id: string;
  name: string;
  version: string;
  description?: string;
  capabilities: readonly CapabilityDescriptor[];
  /** Optional contract version the agent was built against (additive, Wave 02). */
  contractVersion?: SemVer;
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export const FinishReasons = ["stop", "length", "cancelled", "content_filter", "error", "unknown"] as const;

export type FinishReason = (typeof FinishReasons)[number];

export interface AgentRequest {
  input: string;
  sessionId?: string;
  variables?: Record<string, unknown>;
  /**
   * Adapter-visible request options. AgentRuntime sets `{ tools }` and, when
   * `AgentTaskInput.metadata` is provided, mirrors it in `options.metadata` (additive, Wave 02-C).
   */
  options?: Record<string, unknown>;
}

export interface AgentResponse {
  output: string;
  sessionId?: string;
  finishReason: FinishReason;
  usage?: TokenUsage;
  metadata?: Record<string, unknown>;
}

export interface AgentRunOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /**
   * Optional per-run execution context supplied by the agent runtime (additive, Wave 02-B).
   * The runtime fills `runId` and `signal` with the canonical run values; adapters that
   * predate this field simply ignore it.
   */
  context?: AgentExecutionContext;
  /**
   * Optional provider invocation port supplied by the agent runtime (additive, Wave 02-B).
   * Agents call providers through this structural port; they never manage provider lifecycle.
   */
  provider?: AgentProviderPort;
}

export interface AgentAdapter {
  readonly descriptor: AgentDescriptor;
  run(request: AgentRequest, options?: AgentRunOptions): Promise<AgentResponse>;
  dispose?(): void | Promise<void>;
}

export interface AgentContext {
  readonly agentId: string;
  readonly logger: Logger;
  readonly provider?: ProviderDescriptor;
}

export interface AgentFactory<TConfig extends Record<string, unknown> = Record<string, unknown>> {
  readonly agentId: string;
  create(config: TConfig, context: AgentContext): AgentAdapter | Promise<AgentAdapter>;
}

/**
 * Structural provider port consumed by agent adapters (additive, Wave 02-B).
 * The dependency direction is one-way: Agent -> Provider. The agent runtime receives an
 * implementation from its caller and never creates, owns or disposes provider adapters.
 * `invoke` is required; `stream` is optional and mirrors `ProviderAdapter`.
 */
export interface AgentProviderPort {
  invoke(request: ProviderRequest, options?: ProviderInvokeOptions): Promise<ProviderResponse>;
  stream?(request: ProviderRequest, options?: ProviderInvokeOptions): AsyncIterable<ProviderStreamEvent>;
}

/** Run states of a single agent run (distinct from kernel/module lifecycle states). */
export const AgentStates = ["created", "running", "succeeded", "failed", "cancelled"] as const;

export type AgentState = (typeof AgentStates)[number];

export const ToolPermissions = ["allow", "deny", "ask"] as const;

export type ToolPermission = (typeof ToolPermissions)[number];

/** Runtime decision for a tool spec: `allow -> allowed`, `deny -> denied`, `ask -> needs-approval`. */
export type AgentToolDecision = "allowed" | "denied" | "needs-approval";

/** Pluggable tool permission policy (additive, Wave 02-B). */
export interface AgentToolPolicy {
  evaluate(spec: AgentToolSpec): AgentToolDecision;
}

export interface AgentToolSpec {
  name: string;
  permission: ToolPermission;
  description?: string;
}

export interface AgentTaskInput {
  task: string;
  variables?: Record<string, unknown>;
  tools?: readonly AgentToolSpec[];
  /**
   * Optional task metadata (additive, Wave 02-C propagation). AgentRuntime merges it into
   * `AgentExecutionContext.metadata` (explicit `options.context.metadata` overrides it) and
   * mirrors it on `AgentRequest.options.metadata`.
   */
  metadata?: Record<string, unknown>;
}

export interface AgentTaskOutput {
  output: string;
  finishReason: FinishReason;
  usage?: TokenUsage;
  metadata?: Record<string, unknown>;
}

/**
 * Light per-run execution context handed to runtime layers (additive, Wave 02).
 * `sessionId` stays a primitive identifier so the agent contract never imports the session contract.
 */
export interface AgentExecutionContext {
  runId: string;
  agentId: string;
  sessionId?: string;
  signal: AbortSignal;
  services?: Readonly<Record<string, unknown>>;
  metadata?: Record<string, unknown>;
}

/** Live handle for an agent run: state observation, cancellation and final result. */
export interface AgentRunHandle {
  runId: string;
  state(): AgentState;
  cancel(reason?: string): void | Promise<void>;
  result(): Promise<AgentResponse>;
}

/** Reserved event names for future agent runtime domain events (not emitted yet). */
export const AgentEventTypes = {
  RunStarted: "nexus.agent.run.started",
  RunSucceeded: "nexus.agent.run.succeeded",
  RunFailed: "nexus.agent.run.failed",
  RunCancelled: "nexus.agent.run.cancelled",
} as const;

export type AgentEventType = (typeof AgentEventTypes)[keyof typeof AgentEventTypes];

/** Shared fields of every `nexus.agent.run.*` payload (additive, Wave 02-D). */
export interface AgentRunEventBase {
  runId: string;
  agentId: string;
  sessionId?: string;
  startedAt: string;
  correlationId?: string;
}

/** Payload of `nexus.agent.run.started`. */
export interface AgentRunStartedEventPayload extends AgentRunEventBase {
  outcome?: undefined;
}

/** Payload of `nexus.agent.run.succeeded`. */
export interface AgentRunSucceededEventPayload extends AgentRunEventBase {
  durationMs: number;
  outcome: "succeeded";
  finishReason?: FinishReason;
}

/** Payload of `nexus.agent.run.failed`. */
export interface AgentRunFailedEventPayload extends AgentRunEventBase {
  durationMs: number;
  outcome: "failed";
  category?: string;
  message?: string;
}

/** Payload of `nexus.agent.run.cancelled`. */
export interface AgentRunCancelledEventPayload extends AgentRunEventBase {
  durationMs: number;
  outcome: "cancelled";
  category?: "cancelled" | "timeout";
  reason?: string;
  message?: string;
}

/** Union of every `nexus.agent.run.*` payload (additive, Wave 02-D). */
export type AgentRunEventPayload =
  | AgentRunStartedEventPayload
  | AgentRunSucceededEventPayload
  | AgentRunFailedEventPayload
  | AgentRunCancelledEventPayload;
