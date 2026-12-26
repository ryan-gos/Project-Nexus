import { isDeepStrictEqual } from "node:util";
import {
  ProviderError,
  ProviderErrorCategories,
  ProviderFinishReasons,
  isSemVer,
  type ProviderAdapter,
  type ProviderInvokeOptions,
  type ProviderRequest,
  type ProviderResponse,
  type ProviderStreamEvent,
} from "@nexus/contracts";

/**
 * Provider adapter conformance kit (Wave 04, G2).
 *
 * Runs a fixed catalogue of checks against any `ProviderAdapter` (reference,
 * fixture or future vendor adapter) and returns a structured report. Each check
 * is isolated: a failing check is recorded with a detail string and never
 * thrown, so the report always resolves. The kit imports only `@nexus/contracts`
 * plus the `node:util` builtin and performs no I/O.
 */

/** One conformance check outcome. */
export interface ConformanceCheck {
  id: string;
  ok: boolean;
  detail?: string;
}

/** Result of `checkProviderAdapter`: `ok` is true only when every check passed. */
export interface ConformanceReport {
  ok: boolean;
  checks: ConformanceCheck[];
  adapterId?: string;
}

/** Options controlling the conformance run. */
export interface ProviderConformanceOptions {
  /** Request replayed through invoke/stream; a deterministic probe request is used when absent. */
  request?: ProviderRequest;
  /** Budget (ms) for the invoke and stream contract checks; defaults to 2000. */
  invokeTimeoutMs?: number;
  /** Enables the timeout probe with this budget (ms); falls back to `invokeTimeoutMs` when set. */
  probeTimeoutMs?: number;
  /** When true, missing `stream()` fails the streaming contract check. */
  expectStreaming?: boolean;
  /** When true, two invokes with the same request must be deep-equal. */
  expectDeterministic?: boolean;
}

/** Catalogue order of check ids produced by `checkProviderAdapter`. */
export const ProviderConformanceCheckIds = [
  "descriptor.shape",
  "capability.coherence",
  "invoke.contract",
  "stream.contract",
  "timeout.probe",
  "determinism",
] as const;

type ProviderConformanceCheckId = (typeof ProviderConformanceCheckIds)[number];

interface CheckOutcome {
  ok: boolean;
  detail?: string;
}

const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;
const DEFAULT_CHECK_TIMEOUT_MS = 2000;
const STREAM_EVENT_TYPES: readonly string[] = ["start", "delta", "tool-call", "done", "error"];
const USAGE_KEYS = ["inputTokens", "outputTokens", "totalTokens"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isSemVerString(value: unknown): value is string {
  return typeof value === "string" && isSemVer(value);
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function violationCheck(violations: readonly string[]): CheckOutcome {
  if (violations.length === 0) return { ok: true };
  return { ok: false, detail: violations.join("; ") };
}

function readDescriptor(adapter: unknown): { descriptor?: Record<string, unknown>; error?: string } {
  if (!isRecord(adapter)) return { error: "adapter must be an object" };
  let descriptor: unknown;
  try {
    descriptor = adapter.descriptor;
  } catch (error) {
    return { error: "descriptor access threw: " + describeError(error) };
  }
  if (!isRecord(descriptor)) return { error: "descriptor must be an object" };
  return { descriptor };
}

function readInvoke(adapter: unknown): { fn?: ProviderAdapter["invoke"]; error?: string } {
  if (!isRecord(adapter)) return { error: "adapter must be an object" };
  let fn: unknown;
  try {
    fn = adapter.invoke;
  } catch (error) {
    return { error: "invoke access threw: " + describeError(error) };
  }
  if (fn === undefined) return {};
  if (typeof fn !== "function") return { error: "invoke must be a function when present" };
  return { fn: fn as ProviderAdapter["invoke"] };
}

function readStream(adapter: unknown): { fn?: ProviderAdapter["stream"]; error?: string } {
  if (!isRecord(adapter)) return { error: "adapter must be an object" };
  let fn: unknown;
  try {
    fn = adapter.stream;
  } catch (error) {
    return { error: "stream access threw: " + describeError(error) };
  }
  if (fn === undefined) return {};
  if (typeof fn !== "function") return { error: "stream must be a function when present" };
  return { fn: fn as ProviderAdapter["stream"] };
}

function validateDescriptorShape(adapter: unknown): { violations: string[]; adapterId?: string } {
  const violations: string[] = [];
  const read = readDescriptor(adapter);
  if (read.descriptor === undefined) {
    violations.push(read.error ?? "descriptor must be an object");
    return { violations };
  }
  const descriptor = read.descriptor;
  let adapterId: string | undefined;
  if (typeof descriptor.id === "string" && PROVIDER_ID_PATTERN.test(descriptor.id)) {
    adapterId = descriptor.id;
  } else {
    violations.push("descriptor.id must match " + String(PROVIDER_ID_PATTERN));
  }
  if (!isNonEmptyString(descriptor.name)) violations.push("descriptor.name must be a non-empty string");
  if (!isNonEmptyString(descriptor.version)) violations.push("descriptor.version must be a non-empty string");
  if (!isSemVerString(descriptor.contractVersion)) {
    violations.push("descriptor.contractVersion must be a SemVer string");
  }
  const capabilities = descriptor.capabilities;
  if (!Array.isArray(capabilities)) {
    violations.push("descriptor.capabilities must be an array");
  } else {
    const seen = new Set<string>();
    capabilities.forEach((capability, index) => {
      const path = "capabilities[" + String(index) + "]";
      if (!isRecord(capability)) {
        violations.push(path + " must be an object");
        return;
      }
      if (!isNonEmptyString(capability.id)) {
        violations.push(path + ".id must be a non-empty string");
      } else if (seen.has(capability.id)) {
        violations.push(path + ".id duplicates \"" + capability.id + "\"");
      } else {
        seen.add(capability.id);
      }
      if (!isSemVerString(capability.version)) {
        violations.push(path + ".version must be a SemVer string");
      }
      if (capability.optional !== undefined && typeof capability.optional !== "boolean") {
        violations.push(path + ".optional must be a boolean when present");
      }
    });
  }
  const result: { violations: string[]; adapterId?: string } = { violations };
  if (adapterId !== undefined) result.adapterId = adapterId;
  return result;
}

function validateCapabilityCoherence(adapter: unknown): string[] {
  const violations: string[] = [];
  const read = readDescriptor(adapter);
  if (read.descriptor === undefined) {
    violations.push(read.error ?? "descriptor must be an object");
    return violations;
  }
  const raw = read.descriptor.capabilities;
  if (!Array.isArray(raw)) {
    violations.push("capabilities must be an array");
    return violations;
  }
  const capabilities = new Map<string, { optional: boolean }>();
  for (const entry of raw) {
    if (isRecord(entry) && typeof entry.id === "string") {
      capabilities.set(entry.id, { optional: entry.optional === true });
    }
  }
  const hasInvoke = readInvoke(adapter).fn !== undefined;
  const hasStream = readStream(adapter).fn !== undefined;
  const chat = capabilities.get("chat.completion");
  if ((hasInvoke || hasStream) && chat === undefined) {
    violations.push('adapter implements invoke/stream but does not declare "chat.completion"');
  }
  if (chat !== undefined && chat.optional) {
    violations.push('capability "chat.completion" must not be marked optional');
  }
  const streaming = capabilities.get("streaming");
  if (streaming !== undefined && !streaming.optional && !hasStream) {
    violations.push('capability "streaming" is declared non-optional but stream() is not implemented');
  }
  return violations;
}

function validateModelRef(value: unknown, label: string): string[] {
  const violations: string[] = [];
  if (!isRecord(value)) {
    violations.push(label + " must be an object");
    return violations;
  }
  if (!isNonEmptyString(value.providerId)) violations.push(label + ".providerId must be a non-empty string");
  if (!isNonEmptyString(value.modelId)) violations.push(label + ".modelId must be a non-empty string");
  if (value.variant !== undefined && !isNonEmptyString(value.variant)) {
    violations.push(label + ".variant must be a non-empty string when present");
  }
  return violations;
}

function validateToolCall(value: unknown, label: string): string[] {
  const violations: string[] = [];
  if (!isRecord(value)) {
    violations.push(label + " must be an object");
    return violations;
  }
  if (!isNonEmptyString(value.id)) violations.push(label + ".id must be a non-empty string");
  if (!isNonEmptyString(value.name)) violations.push(label + ".name must be a non-empty string");
  if (!isRecord(value.arguments)) violations.push(label + ".arguments must be an object");
  return violations;
}

function validateResponseShape(value: unknown, label: string): string[] {
  const violations: string[] = [];
  if (!isRecord(value)) {
    violations.push(label + " must be an object");
    return violations;
  }
  if (typeof value.content !== "string") violations.push(label + ".content must be a string");
  if (
    typeof value.finishReason !== "string" ||
    !(ProviderFinishReasons as readonly string[]).includes(value.finishReason)
  ) {
    violations.push(label + ".finishReason must be one of " + ProviderFinishReasons.join(", "));
  }
  if (value.usage !== undefined) {
    if (!isRecord(value.usage)) {
      violations.push(label + ".usage must be an object when present");
    } else {
      for (const key of USAGE_KEYS) {
        const metric = value.usage[key];
        if (metric !== undefined && (typeof metric !== "number" || !Number.isFinite(metric) || metric < 0)) {
          violations.push(label + ".usage." + key + " must be a non-negative finite number when present");
        }
      }
    }
  }
  if (value.toolCalls !== undefined) {
    if (!Array.isArray(value.toolCalls)) {
      violations.push(label + ".toolCalls must be an array when present");
    } else {
      value.toolCalls.forEach((call, index) => {
        violations.push(...validateToolCall(call, label + ".toolCalls[" + String(index) + "]"));
      });
    }
  }
  if (value.model !== undefined) {
    violations.push(...validateModelRef(value.model, label + ".model"));
  }
  return violations;
}

function validateErrorFrame(value: unknown, label: string): string[] {
  const violations: string[] = [];
  if (!isRecord(value)) {
    violations.push(label + " must be an object");
    return violations;
  }
  if (!isNonEmptyString(value.message)) violations.push(label + ".message must be a non-empty string");
  if (
    value.category !== undefined &&
    !(typeof value.category === "string" && (ProviderErrorCategories as readonly string[]).includes(value.category))
  ) {
    violations.push(label + ".category must be a ProviderErrorCategory when present");
  }
  if (value.retryable !== undefined && typeof value.retryable !== "boolean") {
    violations.push(label + ".retryable must be a boolean when present");
  }
  return violations;
}

function resolveTimeout(value: number | undefined): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  return DEFAULT_CHECK_TIMEOUT_MS;
}

function resolveRequest(adapter: unknown, options: ProviderConformanceOptions): ProviderRequest {
  const provided = options.request;
  if (isRecord(provided)) return provided as unknown as ProviderRequest;
  const read = readDescriptor(adapter);
  const id = read.descriptor !== undefined ? read.descriptor.id : undefined;
  const providerId = typeof id === "string" && id.length > 0 ? id : "conformance.provider";
  return {
    model: { providerId, modelId: "conformance" },
    messages: [{ role: "user", content: "conformance probe" }],
  };
}

/** Races a promise against a budget timer; rejects with a timeout-category ProviderError. */
async function runWithBudget<T>(operation: () => Promise<T>, budgetMs: number, label: string): Promise<T> {
  const promise = Promise.resolve().then(operation);
  promise.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new ProviderError("conformance " + label + " exceeded " + String(budgetMs) + "ms budget", {
          retryable: false,
          details: { category: "timeout", budgetMs, label },
        }),
      );
    }, budgetMs);
    timer.unref?.();
  });
  timeout.catch(() => undefined);
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function checkInvokeContract(
  adapter: unknown,
  request: ProviderRequest,
  timeoutMs: number,
): Promise<{ outcome: CheckOutcome; response?: ProviderResponse }> {
  const read = readInvoke(adapter);
  if (read.error !== undefined) return { outcome: { ok: false, detail: read.error } };
  if (read.fn === undefined) return { outcome: { ok: true, detail: "invoke not implemented (optional)" } };
  const fn = read.fn;
  const target = adapter as ProviderAdapter;
  let response: unknown;
  try {
    response = await runWithBudget(
      () => Promise.resolve(fn.call(target, request, { timeoutMs })),
      timeoutMs,
      "invoke",
    );
  } catch (error) {
    return { outcome: { ok: false, detail: describeError(error) } };
  }
  const violations = validateResponseShape(response, "response");
  if (violations.length > 0) return { outcome: { ok: false, detail: violations.join("; ") } };
  return { outcome: { ok: true }, response: response as ProviderResponse };
}

async function checkStreamContract(
  adapter: unknown,
  request: ProviderRequest,
  timeoutMs: number,
  expectStreaming: boolean,
  invokeResult: ProviderResponse | undefined,
): Promise<CheckOutcome> {
  const read = readStream(adapter);
  if (read.error !== undefined) return { ok: false, detail: read.error };
  if (read.fn === undefined) {
    if (expectStreaming) return { ok: false, detail: "expectStreaming is set but stream() is not implemented" };
    return { ok: true, detail: "stream not implemented (optional)" };
  }
  const fn = read.fn;
  const target = adapter as ProviderAdapter;
  const events: unknown[] = [];
  try {
    await runWithBudget(
      async () => {
        const iterable = fn.call(target, request, { timeoutMs });
        for await (const event of iterable as AsyncIterable<ProviderStreamEvent>) {
          events.push(event as unknown);
        }
      },
      timeoutMs,
      "stream",
    );
  } catch (error) {
    return { ok: false, detail: describeError(error) };
  }

  const violations: string[] = [];
  if (events.length === 0) {
    violations.push("stream yielded no events");
    return violationCheck(violations);
  }
  const first = events[0];
  if (!isRecord(first) || first.type !== "start") {
    violations.push('first stream frame must be "start"');
  }

  let doneIndex = -1;
  let errorIndex = -1;
  let terminalIndex = -1;
  let deltaCount = 0;
  let doneResponse: unknown;

  for (let index = 0; index < events.length; index += 1) {
    const frame = events[index];
    const path = "frames[" + String(index) + "]";
    if (!isRecord(frame)) {
      violations.push(path + " must be an object");
      continue;
    }
    const type = frame.type;
    if (typeof type !== "string" || !STREAM_EVENT_TYPES.includes(type)) {
      violations.push(path + ".type is not a valid stream event type");
      continue;
    }
    if (terminalIndex !== -1) {
      violations.push(path + " appears after the terminal frame at index " + String(terminalIndex));
    }
    if (type === "start") {
      if (frame.model !== undefined) violations.push(...validateModelRef(frame.model, path + ".model"));
    } else if (type === "delta") {
      deltaCount += 1;
      if (typeof frame.text !== "string") violations.push(path + ".text must be a string");
    } else if (type === "tool-call") {
      violations.push(...validateToolCall(frame.toolCall, path + ".toolCall"));
    } else if (type === "done") {
      if (doneIndex !== -1) violations.push(path + " repeats the done frame");
      doneIndex = index;
      if (terminalIndex === -1) terminalIndex = index;
      doneResponse = frame.response;
      violations.push(...validateResponseShape(frame.response, path + ".response"));
    } else if (type === "error") {
      if (errorIndex !== -1) violations.push(path + " repeats the error frame");
      errorIndex = index;
      if (terminalIndex === -1) terminalIndex = index;
      violations.push(...validateErrorFrame(frame.error, path + ".error"));
    }
  }

  if (doneIndex === -1 && errorIndex === -1) {
    violations.push('stream must terminate with a "done" or "error" frame');
  }
  if (doneIndex !== -1 && errorIndex === -1) {
    if (invokeResult !== undefined && doneResponse !== undefined && !isDeepStrictEqual(doneResponse, invokeResult)) {
      violations.push("done.response must deep-equal the invoke response");
    }
    const expectedContent =
      invokeResult !== undefined
        ? invokeResult.content
        : isRecord(doneResponse) && typeof doneResponse.content === "string"
          ? doneResponse.content
          : "";
    if (expectedContent.length > 0 && deltaCount === 0) {
      violations.push('stream with non-empty content must emit at least one "delta" frame');
    }
  }
  return violationCheck(violations);
}

async function checkTimeoutProbe(
  adapter: unknown,
  request: ProviderRequest,
  budgetMs: number,
): Promise<CheckOutcome> {
  const read = readInvoke(adapter);
  if (read.error !== undefined) return { ok: false, detail: read.error };
  if (read.fn === undefined) return { ok: true, detail: "invoke not implemented (optional)" };
  const fn = read.fn;
  const target = adapter as ProviderAdapter;
  const controller = new AbortController();
  const graceMs = Math.max(10, Math.min(Math.floor(budgetMs), 50));
  const startedAt = Date.now();
  const options: ProviderInvokeOptions = { timeoutMs: budgetMs, signal: controller.signal };
  const operation = Promise.resolve().then(() => fn.call(target, request, options));
  operation.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Promise<{ kind: "pending" }>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "pending" }), budgetMs + graceMs);
    timer.unref?.();
  });
  const settled = operation.then(
    (response) => ({ kind: "resolved" as const, response }),
    (error: unknown) => ({ kind: "rejected" as const, error }),
  );
  const outcome = await Promise.race([settled, pending]);
  if (timer !== undefined) clearTimeout(timer);

  if (outcome.kind === "resolved") {
    const violations = validateResponseShape(outcome.response, "response");
    if (violations.length > 0) return { ok: false, detail: violations.join("; ") };
    return { ok: true, detail: "completed within " + String(budgetMs) + "ms" };
  }
  if (outcome.kind === "rejected") {
    const error = outcome.error;
    if (error instanceof ProviderError && error.details?.category === "timeout") {
      return { ok: true, detail: "rejected with ProviderError category timeout" };
    }
    const category =
      error instanceof ProviderError ? String(error.details?.category ?? "unknown") : "non-provider-error";
    return {
      ok: false,
      detail: "invoke failed with category " + category + " instead of timeout: " + describeError(error),
    };
  }
  controller.abort(
    new ProviderError("conformance timeout probe expired", {
      retryable: false,
      details: { category: "timeout", budgetMs },
    }),
  );
  const elapsed = Date.now() - startedAt;
  return {
    ok: false,
    detail:
      "invoke did not settle within the " +
      String(budgetMs) +
      "ms timeout budget (observed " +
      String(elapsed) +
      "ms)",
  };
}

async function checkDeterminism(
  adapter: unknown,
  request: ProviderRequest,
  timeoutMs: number,
  enabled: boolean,
): Promise<CheckOutcome> {
  if (!enabled) return { ok: true, detail: "skipped: expectDeterministic not enabled" };
  const read = readInvoke(adapter);
  if (read.error !== undefined) return { ok: false, detail: read.error };
  if (read.fn === undefined) return { ok: true, detail: "invoke not implemented (optional)" };
  const fn = read.fn;
  const target = adapter as ProviderAdapter;
  try {
    const first = await runWithBudget(
      () => Promise.resolve(fn.call(target, request, { timeoutMs })),
      timeoutMs,
      "determinism invoke 1",
    );
    const second = await runWithBudget(
      () => Promise.resolve(fn.call(target, request, { timeoutMs })),
      timeoutMs,
      "determinism invoke 2",
    );
    if (!isDeepStrictEqual(first, second)) {
      return { ok: false, detail: "two invokes with the same request returned different responses" };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, detail: describeError(error) };
  }
}

/**
 * Runs the provider adapter conformance catalogue against `adapter` in order:
 * `descriptor.shape`, `capability.coherence`, `invoke.contract`, `stream.contract`,
 * `timeout.probe`, `determinism`. Every check is isolated in try/catch; failures are
 * recorded on the report and this function never rejects.
 */
export async function checkProviderAdapter(
  adapter: ProviderAdapter,
  options: ProviderConformanceOptions = {},
): Promise<ConformanceReport> {
  const resolvedOptions: ProviderConformanceOptions = isRecord(options) ? options : {};
  const checks: ConformanceCheck[] = [];
  let adapterId: string | undefined;

  const record = (id: ProviderConformanceCheckId, outcome: CheckOutcome): void => {
    const check: ConformanceCheck = { id, ok: outcome.ok === true };
    if (outcome.detail !== undefined && outcome.detail.length > 0) check.detail = outcome.detail;
    checks.push(check);
  };
  const run = async (fn: () => CheckOutcome | Promise<CheckOutcome>): Promise<CheckOutcome> => {
    try {
      const outcome = await fn();
      if (isRecord(outcome) && typeof outcome.ok === "boolean") {
        const detail = outcome.detail;
        return typeof detail === "string" && detail.length > 0 ? { ok: outcome.ok, detail } : { ok: outcome.ok };
      }
      return { ok: false, detail: "check returned a malformed outcome" };
    } catch (error) {
      return { ok: false, detail: "check threw: " + describeError(error) };
    }
  };

  record(
    "descriptor.shape",
    await run(() => {
      const result = validateDescriptorShape(adapter);
      if (result.adapterId !== undefined) adapterId = result.adapterId;
      return violationCheck(result.violations);
    }),
  );
  record(
    "capability.coherence",
    await run(() => violationCheck(validateCapabilityCoherence(adapter))),
  );

  const timeoutMs = resolveTimeout(resolvedOptions.invokeTimeoutMs);
  const request = resolveRequest(adapter, resolvedOptions);
  let invokeResult: ProviderResponse | undefined;
  record(
    "invoke.contract",
    await run(async () => {
      const result = await checkInvokeContract(adapter, request, timeoutMs);
      if (result.response !== undefined) invokeResult = result.response;
      return result.outcome;
    }),
  );
  record(
    "stream.contract",
    await run(() =>
      checkStreamContract(adapter, request, timeoutMs, resolvedOptions.expectStreaming === true, invokeResult),
    ),
  );

  const probeBudget = resolvedOptions.probeTimeoutMs ?? resolvedOptions.invokeTimeoutMs;
  record(
    "timeout.probe",
    await run(() => {
      if (probeBudget === undefined) return { ok: true, detail: "skipped: probeTimeoutMs not set" };
      return checkTimeoutProbe(adapter, request, probeBudget);
    }),
  );
  record(
    "determinism",
    await run(() =>
      checkDeterminism(adapter, request, timeoutMs, resolvedOptions.expectDeterministic === true),
    ),
  );

  const report: ConformanceReport = { ok: checks.every((check) => check.ok), checks };
  if (adapterId !== undefined) report.adapterId = adapterId;
  return report;
}
