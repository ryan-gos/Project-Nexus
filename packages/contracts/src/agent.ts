import type { Logger } from "./logger.js";
import type { CapabilityDescriptor, ProviderDescriptor } from "./provider.js";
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

/** Run states of a single agent run (distinct from kernel/module lifecycle states). */
export const AgentStates = ["created", "running", "succeeded", "failed", "cancelled"] as const;

export type AgentState = (typeof AgentStates)[number];

export const ToolPermissions = ["allow", "deny", "ask"] as const;

export type ToolPermission = (typeof ToolPermissions)[number];

export interface AgentToolSpec {
  name: string;
  permission: ToolPermission;
  description?: string;
}

export interface AgentTaskInput {
  task: string;
  variables?: Record<string, unknown>;
  tools?: readonly AgentToolSpec[];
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
