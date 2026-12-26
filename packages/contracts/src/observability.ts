import type { SerializedNexusError } from "./errors.js";

export const DiagnosticSeverities = ["debug", "info", "warning", "error", "critical"] as const;

export type DiagnosticSeverity = (typeof DiagnosticSeverities)[number];

export interface DiagnosticEntryInput {
  severity: DiagnosticSeverity;
  code: string;
  message: string;
  moduleId?: string;
  context?: Record<string, unknown>;
  error?: SerializedNexusError;
}

export interface DiagnosticRecord extends DiagnosticEntryInput {
  id: string;
  timestamp: string;
}

export interface DiagnosticSink {
  record(entry: DiagnosticEntryInput): DiagnosticRecord;
}

export interface MetricLabels {
  [key: string]: string;
}

export interface MetricsRecorder {
  increment(name: string, value?: number, labels?: MetricLabels): void;
  gauge(name: string, value: number, labels?: MetricLabels): void;
  observe(name: string, value: number, labels?: MetricLabels): void;
}
