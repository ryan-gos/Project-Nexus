import type { SerializedNexusError } from "./errors.js";

export const LogLevels = ["trace", "debug", "info", "warn", "error", "fatal"] as const;

export type LogLevel = (typeof LogLevels)[number];

export type LogFields = Record<string, unknown>;

export interface LogRecord {
  timestamp: string;
  level: LogLevel;
  message: string;
  module?: string;
  bindings?: LogFields;
  fields?: LogFields;
  error?: SerializedNexusError;
}

export interface Logger {
  readonly level: LogLevel;
  child(bindings: LogFields, module?: string): Logger;
  trace(message: string, fields?: LogFields): void;
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  fatal(message: string, fields?: LogFields): void;
}

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
};

export function logLevelWeight(level: LogLevel): number {
  return LEVEL_WEIGHT[level];
}

export function shouldLog(configured: LogLevel, candidate: LogLevel): boolean {
  return LEVEL_WEIGHT[candidate] >= LEVEL_WEIGHT[configured];
}

export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === "string" && (LogLevels as readonly string[]).includes(value);
}
