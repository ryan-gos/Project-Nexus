import {
  ConfigError,
  ValidationError,
  type ConfigSectionDefinition,
  type ConfigSnapshot,
  type ConfigValidationResult,
  type ReadonlyConfig,
} from "@nexus/contracts";
import { parseEnvConfig, type ConfigStore } from "@nexus/infrastructure";

export interface ConfigServiceOptions {
  defaults?: Record<string, unknown>;
  store?: ConfigStore;
  env?: Record<string, string | undefined>;
  envPrefix?: string;
  schemaVersion?: string;
}

interface CachedSection {
  version: string;
  value: unknown;
}

/**
 * Unified configuration entry point.
 * Precedence (low -> high): defaults, ConfigStore, environment.
 */
export class ConfigService implements ReadonlyConfig {
  readonly schemaVersion: string;
  private readonly values: Record<string, unknown>;
  private readonly layers: ReadonlyArray<Record<string, unknown>>;
  private readonly overrides: Record<string, unknown>;
  private readonly sources: string[];
  private readonly loadedAt: string;
  private readonly sections = new Map<string, CachedSection>();

  constructor(options: ConfigServiceOptions = {}) {
    const defaults = options.defaults ?? {};
    const storeValues = options.store?.toObject() ?? {};
    const envValues = parseEnvConfig(options.env ?? process.env, options.envPrefix ?? "NEXUS_");
    this.values = { ...defaults, ...storeValues, ...envValues };
    this.overrides = {};
    this.layers = [defaults, storeValues, envValues, this.overrides];
    this.schemaVersion = options.schemaVersion ?? options.store?.schemaVersion ?? "1.0.0";
    this.loadedAt = new Date().toISOString();
    this.sources = ["defaults"];
    if (options.store !== undefined) this.sources.push("store");
    if (Object.keys(envValues).length > 0) this.sources.push("env");
  }

  get<T = unknown>(key: string): T | undefined {
    return this.values[key] as T | undefined;
  }

  has(key: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.values, key);
  }

  require<T = unknown>(key: string): T {
    if (!this.has(key)) {
      throw new ConfigError(`Missing required config key: "${key}"`, { details: { key } });
    }
    return this.values[key] as T;
  }

  set(key: string, value: unknown): void {
    if (!/^[a-zA-Z0-9_.-]+$/.test(key)) {
      throw new ValidationError(`Invalid config key: "${key}"`, { details: { key } });
    }
    this.values[key] = value;
    this.overrides[key] = value;
    // Invalidate every cached section this key feeds: the section itself or a flat
    // dotted child of it (e.g. setting `core.name` invalidates section `core`).
    for (const cachedKey of [...this.sections.keys()]) {
      if (cachedKey === key || key.startsWith(`${cachedKey}.`)) this.sections.delete(cachedKey);
    }
  }

  snapshot(): ConfigSnapshot {
    return {
      schemaVersion: this.schemaVersion,
      loadedAt: this.loadedAt,
      sources: [...this.sources],
      values: { ...this.values },
    };
  }

  checkSection<T>(definition: ConfigSectionDefinition<T>): ConfigValidationResult<T> {
    return definition.validate(this.sectionValue(definition.key));
  }

  section<T>(definition: ConfigSectionDefinition<T>): T {
    const cached = this.sections.get(definition.key);
    if (cached !== undefined) {
      if (cached.version !== definition.version) {
        throw new ConfigError(
          `Config section "${definition.key}" was validated as version ${cached.version}; re-validation as ${definition.version} is not allowed`,
          { details: { key: definition.key, cachedVersion: cached.version, requestedVersion: definition.version } },
        );
      }
      return cached.value as T;
    }
    const result = definition.validate(this.sectionValue(definition.key));
    if (!result.ok) {
      throw new ConfigError(`Invalid configuration section "${definition.key}"`, {
        details: { key: definition.key, version: definition.version, issues: result.issues },
      });
    }
    this.sections.set(definition.key, { version: definition.version, value: result.value });
    return result.value;
  }

  /**
   * Raw value for a section: a whole-object value at the section key wins (env JSON,
   * nested defaults); otherwise flat dotted keys (`core.name`, `core.logLevel`) are
   * assembled into the object so a flat ConfigStore feeds typed sections.
   */
  private sectionValue(key: string): unknown {
    const prefix = `${key}.`;
    const assembled: Record<string, unknown> = {};
    let scalar: unknown = undefined;
    let present = false;
    for (const layer of this.layers) {
      if (Object.prototype.hasOwnProperty.call(layer, key)) {
        const whole = layer[key];
        if (whole !== null && typeof whole === "object" && !Array.isArray(whole)) {
          for (const existing of Object.keys(assembled)) delete assembled[existing];
          Object.assign(assembled, whole as Record<string, unknown>);
          scalar = undefined;
        } else {
          scalar = whole;
        }
        present = true;
      }
      for (const [candidate, value] of Object.entries(layer)) {
        if (!candidate.startsWith(prefix)) continue;
        const rest = candidate.slice(prefix.length);
        if (rest.length === 0 || rest.includes(".")) continue;
        assembled[rest] = value;
        scalar = undefined;
        present = true;
      }
    }
    if (!present) return undefined;
    return scalar !== undefined ? scalar : assembled;
  }
}
