import { randomUUID } from "node:crypto";
import {
  CONTRACT_VERSION,
  CoreEventTypes,
  ErrorCodes,
  eventMatches,
  NexusError,
  toNexusError,
  type DiagnosticSink,
  type EventHandler,
  type EventOptions,
  type Logger,
  type ModuleEventPayload,
  type NexusEvent,
  type NexusEventBus,
  type Unsubscribe,
} from "@nexus/contracts";

interface Subscription {
  pattern: string;
  handler: EventHandler;
  once: boolean;
}

export interface EventBusOptions {
  source?: string;
  diagnostics?: DiagnosticSink;
  logger?: Logger;
  onError?: (error: NexusError, event: NexusEvent, pattern: string) => void;
}

export class EventBus implements NexusEventBus {
  private readonly subscriptions = new Set<Subscription>();
  private readonly source: string;
  private readonly diagnostics?: DiagnosticSink;
  private readonly logger?: Logger;
  private readonly onError?: (error: NexusError, event: NexusEvent, pattern: string) => void;

  constructor(options: EventBusOptions = {}) {
    this.source = options.source ?? "nexus.core";
    this.diagnostics = options.diagnostics;
    this.logger = options.logger;
    this.onError = options.onError;
  }

  on<T = unknown>(pattern: string, handler: EventHandler<T>): Unsubscribe {
    return this.add(pattern, handler as EventHandler, false);
  }

  once<T = unknown>(pattern: string, handler: EventHandler<T>): Unsubscribe {
    return this.add(pattern, handler as EventHandler, true);
  }

  off(pattern: string, handler: EventHandler): void {
    for (const subscription of this.subscriptions) {
      if (subscription.pattern === pattern && subscription.handler === handler) {
        this.subscriptions.delete(subscription);
      }
    }
  }

  listenerCount(pattern?: string): number {
    if (pattern === undefined) return this.subscriptions.size;
    let count = 0;
    for (const subscription of this.subscriptions) {
      if (subscription.pattern === pattern) count += 1;
    }
    return count;
  }

  async emit<T = unknown>(type: string, payload: T, options: EventOptions = {}): Promise<NexusEvent<T>> {
    if (type.trim().length === 0) {
      throw new NexusError("Event type must not be empty", { code: ErrorCodes.EVENT });
    }
    const event: NexusEvent<T> = {
      id: randomUUID(),
      type,
      source: options.source ?? this.source,
      timestamp: new Date().toISOString(),
      contractVersion: options.contractVersion ?? CONTRACT_VERSION,
      payload,
    };
    if (options.correlationId !== undefined) event.correlationId = options.correlationId;
    if (options.causationId !== undefined) event.causationId = options.causationId;
    await this.dispatch(event);
    return event;
  }

  async dispatch<T = unknown>(event: NexusEvent<T>): Promise<NexusEvent<T>> {
    const targets = [...this.subscriptions].filter((subscription) =>
      eventMatches(subscription.pattern, event.type),
    );
    for (const subscription of targets) {
      if (!this.subscriptions.has(subscription)) continue;
      if (subscription.once) this.subscriptions.delete(subscription);
      try {
        await subscription.handler(event);
      } catch (error) {
        this.reportError(error, event, subscription.pattern);
      }
    }
    return event;
  }

  private add(pattern: string, handler: EventHandler, once: boolean): Unsubscribe {
    if (pattern.trim().length === 0) {
      throw new NexusError("Event pattern must not be empty", { code: ErrorCodes.EVENT });
    }
    const subscription: Subscription = { pattern, handler, once };
    this.subscriptions.add(subscription);
    return () => {
      this.subscriptions.delete(subscription);
    };
  }

  private reportError(error: unknown, event: NexusEvent, pattern: string): void {
    const normalized = toNexusError(error, ErrorCodes.EVENT);
    this.logger?.error("event handler failed", {
      eventType: event.type,
      eventId: event.id,
      pattern,
      error: normalized,
    });
    this.diagnostics?.record({
      severity: "error",
      code: normalized.code,
      message: normalized.message,
      context: { eventType: event.type, eventId: event.id, pattern },
      error: normalized.toJSON(),
    });
    this.onError?.(normalized, event, pattern);
  }
}

export { CoreEventTypes };
export type { ModuleEventPayload };
