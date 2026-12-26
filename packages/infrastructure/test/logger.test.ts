import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConfigError } from "@nexus/contracts";
import { createConsoleSink, createLogger, createMemorySink } from "@nexus/infrastructure";

describe("structured logger", () => {
  it("writes structured records with module and bindings", () => {
    const memory = createMemorySink();
    const logger = createLogger({ level: "debug", module: "test.mod", bindings: { run: "r1" }, sinks: [memory.sink] });
    logger.info("hello", { count: 2 });

    assert.equal(memory.records.length, 1);
    const record = memory.records[0];
    assert.ok(record);
    assert.equal(record.level, "info");
    assert.equal(record.message, "hello");
    assert.equal(record.module, "test.mod");
    assert.deepEqual(record.bindings, { run: "r1" });
    assert.deepEqual(record.fields, { count: 2 });
    assert.equal(Number.isNaN(Date.parse(record.timestamp)), false);
  });

  it("filters records below the configured level", () => {
    const memory = createMemorySink();
    const logger = createLogger({ level: "warn", sinks: [memory.sink] });
    logger.trace("trace");
    logger.debug("debug");
    logger.info("info");
    logger.warn("warn");
    logger.error("error");
    logger.fatal("fatal");
    assert.deepEqual(memory.records.map((record) => record.level), ["warn", "error", "fatal"]);
  });

  it("redacts sensitive fields recursively", () => {
    const memory = createMemorySink();
    const logger = createLogger({ level: "trace", sinks: [memory.sink] });
    logger.info("login", {
      user: "ada",
      password: "p@ss",
      nested: { authorization: "Bearer abc", apiKey: "k-123", access_token: "t-1", safe: "ok" },
      headers: { Cookie: "sid=1" },
      inputTokens: 12,
    });

    const fields = memory.records[0]?.fields as Record<string, unknown>;
    const nested = fields.nested as Record<string, unknown>;
    const headers = fields.headers as Record<string, unknown>;
    assert.equal(fields.user, "ada");
    assert.equal(fields.password, "[REDACTED]");
    assert.equal(fields.inputTokens, 12);
    assert.equal(nested.authorization, "[REDACTED]");
    assert.equal(nested.apiKey, "[REDACTED]");
    assert.equal(nested.access_token, "[REDACTED]");
    assert.equal(nested.safe, "ok");
    assert.equal(headers.Cookie, "[REDACTED]");
  });

  it("redacts sensitive keys inside serialized errors and proxy headers", () => {
    const memory = createMemorySink();
    const logger = createLogger({ level: "info", sinks: [memory.sink] });
    logger.error("request failed", {
      error: new ConfigError("bad config", { details: { password: "p@ss", nested: { api_key: "k-1", safe: "ok" } } }),
      headers: { "proxy-authorization": "Basic abc" },
    });
    const record = memory.records[0];
    assert.equal(record?.error?.code, "NEXUS_CONFIG");
    const details = record?.error?.details as Record<string, unknown>;
    assert.equal(details.password, "[REDACTED]");
    assert.deepEqual(details.nested, { api_key: "[REDACTED]", safe: "ok" });
    const headers = (record?.fields as Record<string, unknown>).headers as Record<string, unknown>;
    assert.equal(headers["proxy-authorization"], "[REDACTED]");

    logger.error("pre-serialized", {
      error: { name: "ConfigError", code: "NEXUS_CONFIG", message: "m", retryable: false, details: { token: "t" } } as never,
    });
    const serialized = memory.records[1]?.error?.details as Record<string, unknown>;
    assert.equal(serialized.token, "[REDACTED]");
  });

  it("redacts sensitive keys inside nested Error values and bindings", () => {
    const memory = createMemorySink();
    const logger = createLogger({
      level: "info",
      bindings: { failure: new ConfigError("bad binding", { details: { token: "bind-token" } }) },
      sinks: [memory.sink],
    });
    logger.info("nested error", {
      failure: new ConfigError("bad config", { details: { password: "p@ss", apiKey: "k-1", safe: "ok" } }),
    });
    const record = memory.records[0];
    const fields = record?.fields as { failure: { code: string; details: Record<string, unknown> } };
    assert.equal(fields.failure.code, "NEXUS_CONFIG");
    assert.equal(fields.failure.details.password, "[REDACTED]");
    assert.equal(fields.failure.details.apiKey, "[REDACTED]");
    assert.equal(fields.failure.details.safe, "ok");
    const bindings = record?.bindings as { failure: { details: Record<string, unknown> } };
    assert.equal(bindings.failure.details.token, "[REDACTED]");
  });

  it("handles circular references", () => {
    const memory = createMemorySink();
    const logger = createLogger({ level: "info", sinks: [memory.sink] });
    const value: Record<string, unknown> = { name: "loop" };
    value.self = value;
    logger.info("circular", { value });
    const fields = memory.records[0]?.fields as { value: { self: unknown } };
    assert.equal(fields.value.self, "[Circular]");
  });

  it("merges child bindings and overrides module name", () => {
    const memory = createMemorySink();
    const parent = createLogger({ level: "info", module: "parent", bindings: { a: 1, b: 2 }, sinks: [memory.sink] });
    const child = parent.child({ b: 3, c: 4 }, "child");
    child.info("from child");
    const record = memory.records[0];
    assert.equal(record?.module, "child");
    assert.deepEqual(record?.bindings, { a: 1, b: 3, c: 4 });
    parent.info("from parent");
    assert.deepEqual(memory.records[1]?.bindings, { a: 1, b: 2 });
  });

  it("serializes Error instances and NexusErrors", () => {
    const memory = createMemorySink();
    const logger = createLogger({ level: "info", sinks: [memory.sink] });
    const cause = new Error("root cause");
    logger.error("failed", { error: new ConfigError("bad config", { cause }), requestId: "req-1" });
    const record = memory.records[0];
    assert.equal(record?.error?.code, "NEXUS_CONFIG");
    assert.equal(record?.error?.cause?.message, "root cause");
    assert.deepEqual(record?.fields, { requestId: "req-1" });
  });

  it("writes JSON lines to stdout and stderr", () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const sink = createConsoleSink({ stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) });
    const logger = createLogger({ level: "trace", module: "console", sinks: [sink] });
    logger.info("info line");
    logger.warn("warn line");
    assert.equal(stdout.length, 1);
    assert.equal(stderr.length, 1);
    assert.equal(JSON.parse(stdout[0] ?? "{}").message, "info line");
    assert.equal(JSON.parse(stderr[0] ?? "{}").level, "warn");
  });
});
