import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { compareSemVer, ConfigError, isSemVer, parseSemVer, type SemVer } from "@nexus/contracts";

export const CONFIG_SCHEMA_VERSION: SemVer = "1.0.0";

export interface ConfigStoreFile {
  schemaVersion: string;
  values: Record<string, unknown>;
}

export interface ConfigMigration {
  readonly from: SemVer;
  readonly to: SemVer;
  migrate(values: Record<string, unknown>): Record<string, unknown>;
}

export interface ConfigStoreOptions {
  schemaVersion?: string;
  values?: Record<string, unknown>;
  migrations?: readonly ConfigMigration[];
}

/**
 * Versioned, flat (dotted-key) configuration store persisted as JSON:
 *   { "schemaVersion": "1.0.0", "values": { "core.logLevel": "info" } }
 */
export class ConfigStore {
  readonly schemaVersion: string;
  private readonly values: Map<string, unknown>;
  private readonly migrations: readonly ConfigMigration[];

  constructor(options: ConfigStoreOptions = {}) {
    this.schemaVersion = options.schemaVersion ?? CONFIG_SCHEMA_VERSION;
    if (!isSemVer(this.schemaVersion)) {
      throw new ConfigError(`Invalid config schema version: "${this.schemaVersion}"`);
    }
    this.values = new Map(Object.entries(options.values ?? {}));
    this.migrations = options.migrations ?? [];
  }

  get<T = unknown>(key: string): T | undefined {
    return this.values.get(key) as T | undefined;
  }

  set(key: string, value: unknown): this {
    this.values.set(key, value);
    return this;
  }

  delete(key: string): boolean {
    return this.values.delete(key);
  }

  has(key: string): boolean {
    return this.values.has(key);
  }

  keys(): string[] {
    return [...this.values.keys()];
  }

  toObject(): Record<string, unknown> {
    return Object.fromEntries(this.values);
  }

  toJSON(): ConfigStoreFile {
    return { schemaVersion: this.schemaVersion, values: this.toObject() };
  }

  async save(filePath: string): Promise<void> {
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, `${JSON.stringify(this.toJSON(), null, 2)}\n`, "utf8");
  }

  static async fromFile(
    filePath: string,
    options: Omit<ConfigStoreOptions, "values"> = {},
  ): Promise<ConfigStore> {
    const target = options.schemaVersion ?? CONFIG_SCHEMA_VERSION;
    let text: string;
    try {
      text = await readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return new ConfigStore({ schemaVersion: target, migrations: options.migrations });
      }
      throw new ConfigError(`Unable to read config file: ${filePath}`, {
        cause: error,
        details: { filePath },
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new ConfigError(`Config file is not valid JSON: ${filePath}`, {
        cause: error,
        details: { filePath },
      });
    }
    return ConfigStore.fromObject(parsed, {
      schemaVersion: target,
      migrations: options.migrations,
    });
  }

  static fromObject(
    raw: unknown,
    options: { schemaVersion?: string; migrations?: readonly ConfigMigration[] } = {},
  ): ConfigStore {
    const target = options.schemaVersion ?? CONFIG_SCHEMA_VERSION;
    if (!isSemVer(target)) {
      throw new ConfigError(`Invalid config schema version: "${target}"`);
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new ConfigError("Config data must be a JSON object");
    }
    const file = raw as Partial<ConfigStoreFile>;
    if (typeof file.schemaVersion !== "string" || !isSemVer(file.schemaVersion)) {
      throw new ConfigError("Config data is missing a valid schemaVersion");
    }
    if (typeof file.values !== "object" || file.values === null || Array.isArray(file.values)) {
      throw new ConfigError("Config data is missing a values object");
    }

    const migrations = options.migrations ?? [];
    let version: SemVer = file.schemaVersion;
    let values: Record<string, unknown> = { ...file.values };

    if (parseSemVer(version).major !== parseSemVer(target).major) {
      throw new ConfigError(
        `Config schema version ${version} is not compatible with required ${target}; manual migration required`,
        { details: { found: version, required: target } },
      );
    }

    while (version !== target) {
      const migration = migrations.find((candidate) => candidate.from === version);
      if (migration === undefined) {
        throw new ConfigError(`No config migration registered from ${version} to ${target}`, {
          details: { found: version, required: target },
        });
      }
      if (compareSemVer(migration.to, version) <= 0 || compareSemVer(migration.to, target) > 0) {
        throw new ConfigError(`Config migration ${migration.from} -> ${migration.to} does not advance to ${target}`);
      }
      const migrated: unknown = migration.migrate(values);
      if (typeof migrated !== "object" || migrated === null || Array.isArray(migrated)) {
        throw new ConfigError(
          `Config migration ${migration.from} -> ${migration.to} must return a plain values object`,
          { details: { from: migration.from, to: migration.to } },
        );
      }
      values = migrated as Record<string, unknown>;
      version = migration.to;
    }

    return new ConfigStore({ schemaVersion: target, values, migrations });
  }
}

function parseEnvValue(value: string): unknown {
  const trimmed = value.trim();
  if (trimmed === "") return "";
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  if (/^-?(?:0|[1-9]\d*)$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (Number.isSafeInteger(numeric)) return numeric;
  }
  if (/^-?(?:0|[1-9]\d*)\.\d+$/.test(trimmed)) return Number(trimmed);
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

/**
 * Maps environment variables to flat config keys.
 * Naming: <PREFIX><SEGMENT>[__<SEGMENT>...], lowercased, "__" becomes ".".
 * Example: NEXUS_CORE='{"logLevel":"debug"}' -> key "core".
 * Values are parsed as JSON scalars/objects when possible, otherwise kept as strings.
 */
export function parseEnvConfig(
  env: Record<string, string | undefined> = process.env,
  prefix = "NEXUS_",
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [rawKey, rawValue] of Object.entries(env)) {
    if (rawValue === undefined || !rawKey.startsWith(prefix)) continue;
    const name = rawKey.slice(prefix.length);
    if (name.length === 0) continue;
    const key = name.toLowerCase().replace(/__/g, ".");
    result[key] = parseEnvValue(rawValue);
  }
  return result;
}
