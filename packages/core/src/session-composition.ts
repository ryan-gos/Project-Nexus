import {
  ValidationError,
  type ModuleContext,
  type NexusModule,
  type SessionStore,
} from "@nexus/contracts";
import {
  Migrator,
  SqliteSessionStore,
  infrastructureMigrations,
  type Database,
} from "@nexus/infrastructure";
import type { KernelOptions, NexusKernel } from "./kernel.js";

/** Module descriptor id used by `createSessionStoreModule()`. */
export const SESSION_STORE_MODULE_ID = "nexus.core.sessions";

/**
 * Service key reserved for the session store (ADR-021). `createSessionStoreModule()`
 * registers the store under this key during `init` when the key is free.
 */
export const SESSION_STORE_SERVICE_KEY = "nexus.core.sessions";

/**
 * Options for `createSessionStoreModule()`. The module never creates, migrates
 * implicitly or closes the `Database`; the caller owns its lifecycle.
 */
export interface SessionStoreModuleOptions {
  /** Database wrapped in a `SqliteSessionStore` when `sessionStore` is not given. */
  database?: Database;
  /** Explicit store; skips `SqliteSessionStore` construction and needs no database. */
  sessionStore?: SessionStore;
  /** Clock override forwarded to `SqliteSessionStore` (ignored for an explicit store). */
  now?: () => string;
  /**
   * When `true`, `init` applies `infrastructureMigrations` through `Migrator`
   * on `database` and logs the applied/skipped migration ids. Defaults to `false`:
   * the caller is responsible for migrating the database before the store is used.
   */
  migrate?: boolean;
}

/** Additive options for `createKernelComposition()` (ADR-021). */
export interface CompositionOptions extends KernelOptions {
  /** Explicit session store to publish under `nexus.core.sessions`. */
  sessionStore?: SessionStore;
  /** Database for a `SqliteSessionStore`; ownership of migrate/close stays with the caller. */
  database?: Database;
  /**
   * Run `infrastructureMigrations` in the session module `init` when a `database`
   * is supplied. Defaults to `true` when `database` is given; ignored without one.
   */
  migrateSessions?: boolean;
  /**
   * Explicit session wiring flag. `false` disables wiring even when `database`
   * or `sessionStore` is supplied; `true` requires one of them.
   */
  sessions?: boolean;
  /**
   * Wire the kernel EventBus onto the kernel-owned ProviderRuntime so
   * `nexus.provider.request.*` events fire during invoke/stream (Wave 02-E,
   * ADR-024). Defaults to `true`; `false` leaves the runtime without an event
   * publisher so no provider events are emitted.
   */
  providerEvents?: boolean;
}

/**
 * Attaches the kernel EventBus to the kernel-owned ProviderRuntime in place
 * (Wave 02-E, ADR-024) unless `enabled` is `false`. Internal helper: no new
 * package export and no extra import (session-composition keeps only ./kernel.js).
 */
function wireProviderEvents(kernel: NexusKernel, enabled?: boolean): void {
  if (enabled === false) return;
  kernel.providerRuntime.attachEvents(kernel.events);
}

/**
 * Creates a `NexusModule` that publishes a session store under
 * `nexus.core.sessions` (ADR-021). The module does not own the `Database`:
 * it never opens, migrates implicitly or closes it. Pass `migrate: true` to
 * apply `infrastructureMigrations` during `init` (wrapped in the `Migrator`
 * per-migration transaction; failures propagate as `MigrationError`).
 */
export function createSessionStoreModule(options: SessionStoreModuleOptions): NexusModule {
  if (options === null || typeof options !== "object") {
    throw new ValidationError("createSessionStoreModule requires an options object", {
      details: { moduleId: SESSION_STORE_MODULE_ID },
    });
  }
  const sessionStore = options.sessionStore;
  const database = options.database;
  const now = options.now;
  const migrate = options.migrate ?? false;

  if (sessionStore === undefined && database === undefined) {
    throw new ValidationError("Session store module requires either a database or a sessionStore", {
      details: { moduleId: SESSION_STORE_MODULE_ID },
    });
  }
  if (migrate && database === undefined) {
    throw new ValidationError("Session store module migrate option requires a database", {
      details: { moduleId: SESSION_STORE_MODULE_ID, option: "migrate" },
    });
  }

  let store: SessionStore;
  if (sessionStore !== undefined) {
    store = sessionStore;
  } else if (database !== undefined) {
    store = new SqliteSessionStore(database, now === undefined ? {} : { now });
  } else {
    throw new ValidationError("Session store module requires either a database or a sessionStore", {
      details: { moduleId: SESSION_STORE_MODULE_ID },
    });
  }

  const migrationDb = database;
  return {
    descriptor: {
      id: SESSION_STORE_MODULE_ID,
      version: "1.0.0",
      description: "Session store: sessions, messages, checkpoints and resume over SQLite",
      provides: [SESSION_STORE_SERVICE_KEY],
    },
    async init(context: ModuleContext): Promise<void> {
      if (migrate && migrationDb !== undefined) {
        const migrator = new Migrator(migrationDb, infrastructureMigrations);
        const plan = await migrator.up();
        context.logger.info("session store migrations applied", {
          moduleId: context.moduleId,
          applied: plan.applied.map((record) => record.id),
          skipped: plan.skipped,
        });
      }
      if (!context.services.has(SESSION_STORE_SERVICE_KEY)) {
        context.services.register(SESSION_STORE_SERVICE_KEY, store);
      } else {
        context.logger.debug("session store service key already registered; keeping existing service", {
          moduleId: context.moduleId,
          serviceKey: SESSION_STORE_SERVICE_KEY,
        });
      }
    },
  };
}

/**
 * Registers the session store module on a kernel constructed by
 * `createKernelComposition()` when session inputs are present. Default-off:
 * nothing is registered when neither `sessionStore` nor `database` is given.
 */
export function registerSessionComposition(kernel: NexusKernel, options: CompositionOptions): void {
  wireProviderEvents(kernel, options.providerEvents);
  const sessionStore = options.sessionStore;
  const database = options.database;
  const migrateSessions = options.migrateSessions;
  const sessions = options.sessions;

  if (sessions === true && sessionStore === undefined && database === undefined) {
    throw new ValidationError("Composition option sessions: true requires a sessionStore or database", {
      details: { option: "sessions" },
    });
  }
  if (migrateSessions === true && database === undefined) {
    throw new ValidationError("Composition option migrateSessions: true requires a database", {
      details: { option: "migrateSessions" },
    });
  }
  if (sessions === false) return;
  if (sessionStore === undefined && database === undefined) return;
  kernel.register(
    createSessionStoreModule({
      sessionStore,
      database,
      migrate: database !== undefined && migrateSessions !== false,
    }),
  );
}

/**
 * Returns the session store published by the kernel under `nexus.core.sessions`,
 * or `undefined` when the session composition module has not initialized.
 */
export function getSessionStore(kernel: NexusKernel): SessionStore | undefined {
  return kernel.services.tryGet<SessionStore>(SESSION_STORE_SERVICE_KEY);
}
