import {
  createId,
  toNexusError,
  type DiagnosticEntryInput,
  type DiagnosticRecord,
  type DiagnosticSeverity,
  type DiagnosticSink,
  type Logger,
} from "@nexus/contracts";

export interface DiagnosticCollectorOptions {
  limit?: number;
  logger?: Logger;
}

export interface CaptureContext {
  moduleId?: string;
  code?: string;
  severity?: DiagnosticSeverity;
  context?: Record<string, unknown>;
}

export class DiagnosticCollector implements DiagnosticSink {
  private readonly entries: DiagnosticRecord[] = [];
  private readonly limit: number;
  private readonly logger?: Logger;

  constructor(options: DiagnosticCollectorOptions = {}) {
    this.limit = options.limit ?? 500;
    this.logger = options.logger;
  }

  record(entry: DiagnosticEntryInput): DiagnosticRecord {
    const record: DiagnosticRecord = {
      ...entry,
      id: createId("diag"),
      timestamp: new Date().toISOString(),
    };
    this.entries.push(record);
    if (this.entries.length > this.limit) {
      this.entries.splice(0, this.entries.length - this.limit);
    }
    this.logger?.debug("diagnostic recorded", {
      diagnosticId: record.id,
      severity: record.severity,
      code: record.code,
      moduleId: record.moduleId,
    });
    return record;
  }

  capture(error: unknown, context: CaptureContext = {}): DiagnosticRecord {
    const normalized = toNexusError(error);
    return this.record({
      severity: context.severity ?? "error",
      code: context.code ?? normalized.code,
      message: normalized.message,
      moduleId: context.moduleId ?? normalized.moduleId,
      context: context.context ?? normalized.details,
      error: normalized.toJSON(),
    });
  }

  list(): readonly DiagnosticRecord[] {
    return [...this.entries];
  }

  recent(limit = 20): DiagnosticRecord[] {
    if (!Number.isFinite(limit) || limit < 1) return [];
    return this.entries.slice(-Math.floor(limit));
  }

  count(severity?: DiagnosticSeverity): number {
    if (severity === undefined) return this.entries.length;
    return this.entries.filter((entry) => entry.severity === severity).length;
  }

  clear(): void {
    this.entries.length = 0;
  }
}
