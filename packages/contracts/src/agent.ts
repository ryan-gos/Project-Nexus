import type { Logger } from "./logger.js";
import type { CapabilityDescriptor, ProviderDescriptor } from "./provider.js";

export interface AgentDescriptor {
  id: string;
  name: string;
  version: string;
  description?: string;
  capabilities: readonly CapabilityDescriptor[];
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
