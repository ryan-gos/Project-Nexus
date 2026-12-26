export const ErrorCodes = {
  UNKNOWN: "NEXUS_UNKNOWN",
  VALIDATION: "NEXUS_VALIDATION",
  NOT_FOUND: "NEXUS_NOT_FOUND",
  CONFLICT: "NEXUS_CONFLICT",
  LIFECYCLE: "NEXUS_LIFECYCLE",
  CONFIG: "NEXUS_CONFIG",
  MODULE: "NEXUS_MODULE",
  PROVIDER: "NEXUS_PROVIDER",
  AGENT: "NEXUS_AGENT",
  SESSION: "NEXUS_SESSION",
  WORKSPACE: "NEXUS_WORKSPACE",
  DATABASE: "NEXUS_DATABASE",
  MIGRATION: "NEXUS_MIGRATION",
  EVENT: "NEXUS_EVENT",
  CONTRACT: "NEXUS_CONTRACT",
  DEPENDENCY: "NEXUS_DEPENDENCY",
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

export interface SerializedNexusError {
  name: string;
  code: ErrorCode;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
  moduleId?: string;
  cause?: SerializedNexusError;
  stack?: string;
}

export interface NexusErrorOptions {
  code?: ErrorCode;
  details?: Record<string, unknown>;
  cause?: unknown;
  retryable?: boolean;
  moduleId?: string;
}

export type NexusErrorDetailsOptions = Omit<NexusErrorOptions, "code">;

export class NexusError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;
  readonly retryable: boolean;
  readonly moduleId?: string;

  constructor(message: string, options: NexusErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "NexusError";
    this.code = options.code ?? ErrorCodes.UNKNOWN;
    if (options.details !== undefined) this.details = options.details;
    this.retryable = options.retryable ?? false;
    if (options.moduleId !== undefined) this.moduleId = options.moduleId;
  }

  toJSON(seen: Set<unknown> = new Set()): SerializedNexusError {
    const serialized: SerializedNexusError = {
      name: this.name,
      code: this.code,
      message: this.message,
      retryable: this.retryable,
    };
    if (seen.has(this)) return serialized;
    const nextSeen = new Set(seen);
    nextSeen.add(this);
    if (this.details !== undefined) serialized.details = this.details;
    if (this.moduleId !== undefined) serialized.moduleId = this.moduleId;
    if (this.cause !== undefined) serialized.cause = serializeCause(this.cause, nextSeen);
    if (this.stack !== undefined) serialized.stack = this.stack;
    return serialized;
  }

  static from(error: unknown, fallbackCode: ErrorCode = ErrorCodes.UNKNOWN): NexusError {
    if (error instanceof NexusError) return error;
    if (error instanceof Error) {
      return new NexusError(error.message, { code: fallbackCode, cause: error });
    }
    return new NexusError(String(error), { code: fallbackCode });
  }

  static is(value: unknown): value is NexusError {
    return value instanceof NexusError;
  }
}

export function toNexusError(error: unknown, fallbackCode: ErrorCode = ErrorCodes.UNKNOWN): NexusError {
  return NexusError.from(error, fallbackCode);
}

function serializeCause(cause: unknown, seen: Set<unknown>): SerializedNexusError {
  if (cause instanceof NexusError) return cause.toJSON(seen);
  if (cause instanceof Error) {
    const serialized: SerializedNexusError = {
      name: cause.name,
      code: ErrorCodes.UNKNOWN,
      message: cause.message,
      retryable: false,
    };
    if (cause.stack !== undefined) serialized.stack = cause.stack;
    return serialized;
  }
  return { name: "Error", code: ErrorCodes.UNKNOWN, message: String(cause), retryable: false };
}

export class ValidationError extends NexusError {
  constructor(message: string, options: NexusErrorDetailsOptions = {}) {
    super(message, { ...options, code: ErrorCodes.VALIDATION });
    this.name = "ValidationError";
  }
}

export class NotFoundError extends NexusError {
  constructor(message: string, options: NexusErrorDetailsOptions = {}) {
    super(message, { ...options, code: ErrorCodes.NOT_FOUND });
    this.name = "NotFoundError";
  }
}

export class ConflictError extends NexusError {
  constructor(message: string, options: NexusErrorDetailsOptions = {}) {
    super(message, { ...options, code: ErrorCodes.CONFLICT });
    this.name = "ConflictError";
  }
}

export class LifecycleError extends NexusError {
  constructor(message: string, options: NexusErrorDetailsOptions = {}) {
    super(message, { ...options, code: ErrorCodes.LIFECYCLE });
    this.name = "LifecycleError";
  }
}

export class ConfigError extends NexusError {
  constructor(message: string, options: NexusErrorDetailsOptions = {}) {
    super(message, { ...options, code: ErrorCodes.CONFIG });
    this.name = "ConfigError";
  }
}

export class ModuleError extends NexusError {
  constructor(message: string, options: NexusErrorDetailsOptions = {}) {
    super(message, { ...options, code: ErrorCodes.MODULE });
    this.name = "ModuleError";
  }
}

export class ProviderError extends NexusError {
  constructor(message: string, options: NexusErrorDetailsOptions = {}) {
    super(message, { ...options, code: ErrorCodes.PROVIDER });
    this.name = "ProviderError";
  }
}

export class WorkspaceError extends NexusError {
  constructor(message: string, options: NexusErrorDetailsOptions = {}) {
    super(message, { ...options, code: ErrorCodes.WORKSPACE });
    this.name = "WorkspaceError";
  }
}

export class DatabaseError extends NexusError {
  constructor(message: string, options: NexusErrorDetailsOptions = {}) {
    super(message, { ...options, code: ErrorCodes.DATABASE });
    this.name = "DatabaseError";
  }
}

export class MigrationError extends NexusError {
  constructor(message: string, options: NexusErrorDetailsOptions = {}) {
    super(message, { ...options, code: ErrorCodes.MIGRATION });
    this.name = "MigrationError";
  }
}

export class ContractError extends NexusError {
  constructor(message: string, options: NexusErrorDetailsOptions = {}) {
    super(message, { ...options, code: ErrorCodes.CONTRACT });
    this.name = "ContractError";
  }
}

export class DependencyError extends NexusError {
  constructor(message: string, options: NexusErrorDetailsOptions = {}) {
    super(message, { ...options, code: ErrorCodes.DEPENDENCY });
    this.name = "DependencyError";
  }
}

/**
 * Categories used by `AgentError.details.category` (additive, Wave 02-C; mirrors
 * `ProviderErrorCategories`). Every AgentError thrown by the runtime uses one of these values.
 */
export const AgentErrorCategories = [
  "invalid-transition",
  "cancelled",
  "timeout",
  "agent-failed",
  "tool-denied",
] as const;

export type AgentErrorCategory = (typeof AgentErrorCategories)[number];

/**
 * Agent domain error over the reserved `NEXUS_AGENT` code.
 * Classify failures through `details.category` using an `AgentErrorCategory`
 * (`invalid-transition`, `cancelled`, `timeout`, `agent-failed`, `tool-denied`).
 */
export class AgentError extends NexusError {
  constructor(message: string, options: NexusErrorDetailsOptions = {}) {
    super(message, { ...options, code: ErrorCodes.AGENT });
    this.name = "AgentError";
  }
}

/**
 * Session domain error over the reserved `NEXUS_SESSION` code.
 * Classify failures through `details.category` (for example `not-found`,
 * `deleted`, `conflict`, `invalid-checkpoint`, `invalid-transition`).
 */
export class SessionError extends NexusError {
  constructor(message: string, options: NexusErrorDetailsOptions = {}) {
    super(message, { ...options, code: ErrorCodes.SESSION });
    this.name = "SessionError";
  }
}
