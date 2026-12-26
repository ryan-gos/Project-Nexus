import type { ReadonlyConfig } from "./config.js";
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
}

export interface ProviderFactory<TConfig extends Record<string, unknown> = Record<string, unknown>> {
  readonly providerId: string;
  create(config: TConfig, context: ProviderContext): ProviderAdapter | Promise<ProviderAdapter>;
}
