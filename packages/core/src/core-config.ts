import { isLogLevel, type ConfigIssue, type ConfigSectionDefinition, type LogLevel } from "@nexus/contracts";

export interface CoreConfig {
  name: string;
  logLevel: LogLevel;
}

export const CORE_CONFIG_KEY = "core";
export const CORE_CONFIG_VERSION = "1.0.0";

export const coreConfigDefinition: ConfigSectionDefinition<CoreConfig> = {
  key: CORE_CONFIG_KEY,
  version: CORE_CONFIG_VERSION,
  validate(value: unknown) {
    if (value === undefined) {
      return { ok: true, value: { name: "nexus", logLevel: "info" } };
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      const issues: ConfigIssue[] = [{ path: "core", message: "must be an object" }];
      return { ok: false, issues };
    }
    const candidate = value as Record<string, unknown>;
    const issues: ConfigIssue[] = [];
    const name = candidate.name ?? "nexus";
    const logLevel = candidate.logLevel ?? "info";
    if (typeof name !== "string" || name.trim().length === 0) {
      issues.push({ path: "core.name", message: "must be a non-empty string" });
    }
    if (!isLogLevel(logLevel)) {
      issues.push({ path: "core.logLevel", message: "must be one of trace, debug, info, warn, error, fatal" });
    }
    if (issues.length > 0) return { ok: false, issues };
    return { ok: true, value: { name: name as string, logLevel: logLevel as LogLevel } };
  },
};
