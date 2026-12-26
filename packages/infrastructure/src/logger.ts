import {
  shouldLog,
  toNexusError,
  type LogFields,
  type LogLevel,
  type LogRecord,
  type Logger,
  type SerializedNexusError,
} from "@nexus/contracts";

export type LogSink = (record: LogRecord) => void;

const REDACTED = "[REDACTED]";

const DEFAULT_REDACT_KEYS: readonly string[] = [
  "password",
  "passwd",
  "secret",
  "clientsecret",
  "token",
  "accesstoken",
  "refreshtoken",
  "apikey",
  "authorization",
  "cookie",
  "set-cookie",
  "privatekey",
  "credential",
  "credentials",
];

export interface LoggerOptions {
  level?: LogLevel;
  module?: string;
  bindings?: LogFields;
  sinks?: readonly LogSink[];
  redactKeys?: readonly string[];
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_]/g, "");
}

function isSensitiveKey(key: string, keys: ReadonlySet<string>): boolean {
  const normalized = normalizeKey(key);
  if (keys.has(normalized)) return true;
  return (
    normalized.endsWith("password") ||
    normalized.endsWith("secret") ||
    normalized.endsWith("token") ||
    normalized.endsWith("apikey") ||
    normalized.endsWith("authorization") ||
    normalized.endsWith("credential")
  );
}

function redactValue(value: unknown, keys: ReadonlySet<string>, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Error) return redactValue(toNexusError(value).toJSON(), keys, seen);
  if (value instanceof Date) return value.toISOString();
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactValue(item, keys, seen));
    }
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = isSensitiveKey(key, keys) ? REDACTED : redactValue(item, keys, seen);
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

function isSerializedError(value: unknown): value is SerializedNexusError {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { code?: unknown }).code === "string" &&
    typeof (value as { message?: unknown }).message === "string"
  );
}

export class StructuredLogger implements Logger {
  readonly level: LogLevel;
  private readonly moduleName?: string;
  private readonly bindings: LogFields;
  private readonly sinks: readonly LogSink[];
  private readonly redactKeys: ReadonlySet<string>;

  constructor(options: LoggerOptions = {}) {
    this.level = options.level ?? "info";
    this.moduleName = options.module;
    this.bindings = options.bindings === undefined ? {} : { ...options.bindings };
    this.sinks =
      options.sinks !== undefined && options.sinks.length > 0 ? [...options.sinks] : [createConsoleSink()];
    this.redactKeys = new Set((options.redactKeys ?? DEFAULT_REDACT_KEYS).map(normalizeKey));
  }

  child(bindings: LogFields, module?: string): StructuredLogger {
    return new StructuredLogger({
      level: this.level,
      module: module ?? this.moduleName,
      bindings: { ...this.bindings, ...bindings },
      sinks: this.sinks,
      redactKeys: [...this.redactKeys],
    });
  }

  trace(message: string, fields?: LogFields): void {
    this.write("trace", message, fields);
  }

  debug(message: string, fields?: LogFields): void {
    this.write("debug", message, fields);
  }

  info(message: string, fields?: LogFields): void {
    this.write("info", message, fields);
  }

  warn(message: string, fields?: LogFields): void {
    this.write("warn", message, fields);
  }

  error(message: string, fields?: LogFields): void {
    this.write("error", message, fields);
  }

  fatal(message: string, fields?: LogFields): void {
    this.write("fatal", message, fields);
  }

  private write(level: LogLevel, message: string, fields?: LogFields): void {
    if (!shouldLog(this.level, level)) return;

    let error: SerializedNexusError | undefined;
    let restFields: LogFields | undefined = fields;

    const redactError = (value: SerializedNexusError): SerializedNexusError =>
      redactValue(value, this.redactKeys, new WeakSet()) as SerializedNexusError;

    if (fields !== undefined) {
      const rawError = fields.error instanceof Error ? fields.error : fields.err instanceof Error ? fields.err : undefined;
      if (rawError !== undefined) {
        error = redactError(toNexusError(rawError).toJSON());
        const { error: omittedError, err: omittedErr, ...rest } = fields;
        restFields = rest;
      } else if (isSerializedError(fields.error)) {
        error = redactError(fields.error);
        const { error: omittedError, ...rest } = fields;
        restFields = rest;
      } else if (isSerializedError(fields.err)) {
        error = redactError(fields.err);
        const { err: omittedErr, ...rest } = fields;
        restFields = rest;
      }
    }

    const record: LogRecord = {
      timestamp: new Date().toISOString(),
      level,
      message,
    };
    if (this.moduleName !== undefined) record.module = this.moduleName;
    if (Object.keys(this.bindings).length > 0) {
      record.bindings = redactValue(this.bindings, this.redactKeys, new WeakSet()) as LogFields;
    }
    if (restFields !== undefined && Object.keys(restFields).length > 0) {
      record.fields = redactValue(restFields, this.redactKeys, new WeakSet()) as LogFields;
    }
    if (error !== undefined) record.error = error;

    for (const sink of this.sinks) sink(record);
  }
}

export interface ConsoleSinkOptions {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

export function createConsoleSink(options: ConsoleSinkOptions = {}): LogSink {
  const stdout =
    options.stdout ??
    ((line: string) => {
      process.stdout.write(`${line}\n`);
    });
  const stderr =
    options.stderr ??
    ((line: string) => {
      process.stderr.write(`${line}\n`);
    });
  return (record) => {
    const line = JSON.stringify(record);
    if (record.level === "warn" || record.level === "error" || record.level === "fatal") {
      stderr(line);
    } else {
      stdout(line);
    }
  };
}

export interface MemoryLogSink {
  readonly sink: LogSink;
  readonly records: LogRecord[];
  clear(): void;
}

export function createMemorySink(limit = 1000): MemoryLogSink {
  const records: LogRecord[] = [];
  const sink: LogSink = (record) => {
    records.push(record);
    if (records.length > limit) records.splice(0, records.length - limit);
  };
  return {
    sink,
    records,
    clear: () => {
      records.length = 0;
    },
  };
}

export function createLogger(options: LoggerOptions = {}): StructuredLogger {
  return new StructuredLogger(options);
}
