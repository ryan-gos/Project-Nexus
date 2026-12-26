import type { ReadonlyConfig } from "./config.js";
import type { EventPublisher } from "./events.js";
import type { Logger } from "./logger.js";
import type { DiagnosticSink, MetricsRecorder } from "./observability.js";
import type { ServiceRegistry } from "./services.js";
import type { SemVer } from "./version.js";

export const ModuleStates = [
  "registered",
  "initializing",
  "initialized",
  "starting",
  "active",
  "stopping",
  "stopped",
  "failed",
] as const;

export type ModuleState = (typeof ModuleStates)[number];

export const MODULE_ID_PATTERN = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9-]*)*$/;

export interface ModuleDescriptor {
  /** Dotted lowercase identifier, e.g. "core.workspace". */
  id: string;
  version: string;
  description?: string;
  /** Module ids that must be registered before this module. */
  dependencies?: string[];
  /** Service keys this module registers in the kernel ServiceRegistry. */
  provides?: string[];
  contractVersion?: SemVer;
}

export interface ModuleContext {
  readonly moduleId: string;
  readonly logger: Logger;
  readonly config: ReadonlyConfig;
  readonly events: EventPublisher;
  readonly services: ServiceRegistry;
  readonly diagnostics: DiagnosticSink;
  readonly metrics: MetricsRecorder;
}

export interface NexusModule {
  readonly descriptor: ModuleDescriptor;
  init?(context: ModuleContext): void | Promise<void>;
  start?(context: ModuleContext): void | Promise<void>;
  stop?(context: ModuleContext): void | Promise<void>;
  dispose?(): void | Promise<void>;
}
