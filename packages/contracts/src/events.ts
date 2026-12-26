import type { SerializedNexusError } from "./errors.js";
import type { SemVer } from "./version.js";

export interface NexusEvent<T = unknown> {
  id: string;
  type: string;
  source: string;
  timestamp: string;
  contractVersion: SemVer;
  payload: T;
  correlationId?: string;
  causationId?: string;
}

export interface EventOptions {
  source?: string;
  contractVersion?: SemVer;
  correlationId?: string;
  causationId?: string;
}

export type EventHandler<T = unknown> = (event: NexusEvent<T>) => void | Promise<void>;

export type Unsubscribe = () => void;

export interface EventPublisher {
  emit<T = unknown>(type: string, payload: T, options?: EventOptions): Promise<NexusEvent<T>>;
}

export interface EventSubscriber {
  on<T = unknown>(type: string, handler: EventHandler<T>): Unsubscribe;
  once<T = unknown>(type: string, handler: EventHandler<T>): Unsubscribe;
}

export interface NexusEventBus extends EventPublisher, EventSubscriber {
  off(type: string, handler: EventHandler): void;
}

/**
 * Declaration-merging extension point for typed event maps.
 * Example:
 *   declare module "@nexus/contracts" {
 *     interface NexusEventMap { "acme.jobs.completed": { jobId: string } }
 *   }
 */
export interface NexusEventMap {}

/**
 * Supported patterns:
 * - exact:   "nexus.core.module.started"
 * - single:  "nexus.core.module.*"   (matches one segment)
 * - prefix:  "nexus.core.**"          (matches any remaining segments)
 * - any:     "*" / "**"
 */
export function eventMatches(pattern: string, type: string): boolean {
  if (pattern === "*" || pattern === "**") return true;
  const patternSegments = pattern.split(".");
  const typeSegments = type.split(".");
  for (let index = 0; index < patternSegments.length; index += 1) {
    const segment = patternSegments[index];
    if (segment === "**") return true;
    if (index >= typeSegments.length) return false;
    if (segment !== "*" && segment !== typeSegments[index]) return false;
  }
  return patternSegments.length === typeSegments.length;
}

export const CoreEventTypes = {
  KernelInitializing: "nexus.core.kernel.initializing",
  KernelInitialized: "nexus.core.kernel.initialized",
  KernelStarting: "nexus.core.kernel.starting",
  KernelStarted: "nexus.core.kernel.started",
  KernelStopping: "nexus.core.kernel.stopping",
  KernelStopped: "nexus.core.kernel.stopped",
  KernelFailed: "nexus.core.kernel.failed",
  ModuleRegistered: "nexus.core.module.registered",
  ModuleInitialized: "nexus.core.module.initialized",
  ModuleStarted: "nexus.core.module.started",
  ModuleStopping: "nexus.core.module.stopping",
  ModuleStopped: "nexus.core.module.stopped",
  ModuleFailed: "nexus.core.module.failed",
  ProviderRegistered: "nexus.core.provider.registered",
  ProviderCreated: "nexus.core.provider.created",
  WorkspaceCreated: "nexus.core.workspace.created",
  WorkspaceOpened: "nexus.core.workspace.opened",
} as const;

export type CoreEventType = (typeof CoreEventTypes)[keyof typeof CoreEventTypes];

export interface KernelEventPayload {
  kernelId: string;
  name: string;
  version: string;
  error?: SerializedNexusError;
}

export interface ModuleEventPayload {
  moduleId: string;
  version: string;
  durationMs?: number;
  phase?: "init" | "start" | "stop" | "dispose";
  error?: SerializedNexusError;
}

export interface ProviderEventPayload {
  providerId: string;
}

export interface WorkspaceEventPayload {
  workspaceId: string;
  root: string;
  name: string;
}
