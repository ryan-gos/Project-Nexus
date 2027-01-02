import type { ReadonlyConfig } from "./config.js";
import type { SerializedNexusError } from "./errors.js";
import type { EventPublisher } from "./events.js";
import type { Logger } from "./logger.js";
import type { SemVer } from "./version.js";

export interface CapabilityDescriptor {
  id: string;
  version: SemVer;
  optional?: boolean;
}

export interface CapabilityRegistry {
  readonly capabilities: readonly CapabilityDescriptor[];
  supports(id: string, minVersion?: string): boolean;
  require(id: string, minVersion?: string): void;
}

export interface ProviderDeprecation {
  since: string;
  sunsetDate?: string;
  message?: string;
}

export interface ProviderDescriptor {
  id: string;
  name: string;
  version: string;
  contractVersion: SemVer;
  capabilities: readonly CapabilityDescriptor[];
  deprecated?: ProviderDeprecation;
}

export const ProviderHealthStatuses = ["healthy", "degraded", "unavailable"] as const;

export type ProviderHealthStatus = (typeof ProviderHealthStatuses)[number];

export interface ProviderHealth {
  status: ProviderHealthStatus;
  checkedAt: string;
  message?: string;
}

export interface ProviderContext {
  readonly providerId: string;
  readonly logger: Logger;
  readonly config: ReadonlyConfig;
  readonly events: EventPublisher;
}

export interface ProviderAdapter {
  readonly descriptor: ProviderDescriptor;
  healthCheck?(): ProviderHealth | Promise<ProviderHealth>;
  dispose?(): void | Promise<void>;
  /** Optional invocation surface; absence is reported by the runtime as invalid-request. */
  invoke?(request: ProviderRequest, options?: ProviderInvokeOptions): Promise<ProviderResponse>;
  /** Optional streaming surface; events are consumed through collectProviderStream. */
  stream?(request: ProviderRequest, options?: ProviderInvokeOptions): AsyncIterable<ProviderStreamEvent>;
  /** Optional model discovery; adapters may list the models they can serve. */
  listModels?(options?: { signal?: AbortSignal }): Promise<readonly ModelMetadata[]>;
}

export interface ProviderFactory<TConfig extends Record<string, unknown> = Record<string, unknown>> {
  readonly providerId: string;
  create(config: TConfig, context: ProviderContext): ProviderAdapter | Promise<ProviderAdapter>;
}

/** Opaque model identifier valid within a provider, e.g. "chat-large-2026". */
export type ModelId = string;

/** Fully qualified model reference crossing the provider boundary. */
export interface ModelRef {
  providerId: string;
  modelId: ModelId;
  /** Optional adapter-specific variant of the model (e.g. "fast", "thinking"). */
  variant?: string;
}

/** Model-level capability descriptor (distinct from provider-level CapabilityDescriptor). */
export interface ModelCapabilityDescriptor {
  id: string;
  version?: SemVer;
  optional?: boolean;
}

/** Model metadata returned by optional ProviderAdapter.listModels. */
export interface ModelMetadata {
  providerId: string;
  modelId: ModelId;
  displayName?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  inputModalities?: readonly string[];
  outputModalities?: readonly string[];
  toolCalling?: boolean;
  streaming?: boolean;
  metadata?: Record<string, unknown>;
}

/** Minimal multipart message content; adapters map the parts they support. */
export type ProviderContentPart =
  | { type: "text"; text: string }
  | { type: "image"; url: string; mimeType?: string }
  | { type: "file"; uri: string; mimeType?: string };

export const ProviderMessageRoles = ["system", "user", "assistant", "tool"] as const;

export type ProviderMessageRole = (typeof ProviderMessageRoles)[number];

export interface ProviderMessage {
  role: ProviderMessageRole;
  content: string | readonly ProviderContentPart[];
  name?: string;
  toolCallId?: string;
}

export interface ToolDefinition {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ToolCallResult {
  toolCallId: string;
  name?: string;
  content: string;
  isError?: boolean;
}

/** Provider-domain token usage; kept separate from the agent contract. */
export interface ProviderTokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface ProviderRequest {
  model: ModelRef;
  messages: readonly ProviderMessage[];
  tools?: readonly ToolDefinition[];
  /** Provider-agnostic sampling hints; adapters ignore unknown keys. */
  params?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export const ProviderFinishReasons = [
  "stop",
  "length",
  "tool-calls",
  "content_filter",
  "error",
  "cancelled",
  "unknown",
] as const;

export type ProviderFinishReason = (typeof ProviderFinishReasons)[number];

export interface ProviderResponse {
  content: string;
  finishReason: ProviderFinishReason;
  toolCalls?: readonly ToolCall[];
  usage?: ProviderTokenUsage;
  model?: ModelRef;
  metadata?: Record<string, unknown>;
}

export const ProviderErrorCategories = [
  "invalid-request",
  "auth",
  "rate-limit",
  "timeout",
  "cancelled",
  "context-length",
  "unavailable",
  "provider-failed",
] as const;

export type ProviderErrorCategory = (typeof ProviderErrorCategories)[number];

/** Streaming events; done and error are terminal, error is mapped to ProviderError by the runtime. */
export type ProviderStreamEvent =
  | { type: "start"; model?: ModelRef }
  | { type: "delta"; text: string }
  | { type: "tool-call"; toolCall: ToolCall }
  | { type: "done"; response: ProviderResponse }
  | {
      type: "error";
      error: { message: string; category?: ProviderErrorCategory; retryable?: boolean };
    };

export interface ProviderInvokeOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /**
   * When true, dispatch ignores the pinned provider and uses automatic routing:
   * every provider in discovery order that lists the request model id becomes a
   * failover candidate. Default false preserves explicit provider/model choice.
   */
  autoRoute?: boolean;
  metadata?: Record<string, unknown>;
}

/**
 * Provider request runtime event names (additive, Wave 02-D).
 * Emitted by `ProviderRuntime` through an optional `EventPublisher`; the event envelope
 * carries `correlationId` read from `ProviderInvokeOptions.metadata` when present.
 */
export const ProviderEventTypes = {
  RequestStarted: "nexus.provider.request.started",
  RequestCompleted: "nexus.provider.request.completed",
  RequestFailed: "nexus.provider.request.failed",
} as const;

export type ProviderEventType = (typeof ProviderEventTypes)[keyof typeof ProviderEventTypes];

/** Provider dispatch method reported on request event payloads. */
export type ProviderRequestMethod = "invoke" | "stream";

/** Terminal outcome reported on completed/failed provider request payloads. */
export type ProviderRequestOutcome = "success" | "error";

/** Shared fields of every `nexus.provider.request.*` payload. */
export interface ProviderRequestEventBase {
  providerId: string;
  modelId: string;
  /** Runtime-generated id shared by the started and terminal event of one dispatch. */
  requestId: string;
  method: ProviderRequestMethod;
  startedAt: string;
  correlationId?: string;
  runId?: string;
}

/** Payload of `nexus.provider.request.started`. */
export interface ProviderRequestStartedEventPayload extends ProviderRequestEventBase {
  outcome?: undefined;
}

/** Payload of `nexus.provider.request.completed`. */
export interface ProviderRequestCompletedEventPayload extends ProviderRequestEventBase {
  durationMs: number;
  outcome: "success";
}

/** Payload of `nexus.provider.request.failed`. */
export interface ProviderRequestFailedEventPayload extends ProviderRequestEventBase {
  durationMs: number;
  outcome: "error";
  category?: ProviderErrorCategory;
  error: SerializedNexusError;
}

/** Union of every `nexus.provider.request.*` payload. */
export type ProviderRequestEventPayload =
  | ProviderRequestStartedEventPayload
  | ProviderRequestCompletedEventPayload
  | ProviderRequestFailedEventPayload;
