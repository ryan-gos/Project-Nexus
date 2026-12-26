export interface ConfigIssue {
  path: string;
  message: string;
}

export type ConfigValidationResult<T> = { ok: true; value: T } | { ok: false; issues: ConfigIssue[] };

export type ConfigValidator<T> = (value: unknown) => ConfigValidationResult<T>;

export interface ConfigSnapshot {
  schemaVersion: string;
  loadedAt: string;
  sources: string[];
  values: Record<string, unknown>;
}

export interface ReadonlyConfig {
  get<T = unknown>(key: string): T | undefined;
  require<T = unknown>(key: string): T;
  has(key: string): boolean;
  snapshot(): ConfigSnapshot;
}

export interface ConfigSectionDefinition<T> {
  readonly key: string;
  readonly version: string;
  readonly validate: ConfigValidator<T>;
}
