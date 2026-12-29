import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DatabaseError, ValidationError, toNexusError } from "@nexus/contracts";

export type SqlParameter = string | number | bigint | boolean | null | Uint8Array;

export type SqlParams = readonly SqlParameter[];

export interface QueryExecutionResult {
  changes: number;
  lastInsertRowid?: number;
}

/**
 * Storage abstraction. Modules depend on this interface, never on a concrete driver.
 * Dialect-specific SQL belongs in migrations / repositories, not in core modules.
 */
export interface Database {
  readonly dialect: string;
  exec(sql: string): Promise<void>;
  query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: SqlParams): Promise<T[]>;
  run(sql: string, params?: SqlParams): Promise<QueryExecutionResult>;
  transaction<T>(work: (tx: Database) => T | Promise<T>): Promise<T>;
  /**
   * Optional consistent read snapshot (additive, Wave 02-D ADR-023). Implementations that
   * support it run `work` against a read transaction (`BEGIN DEFERRED` for SQLite) so
   * multi-statement reads observe one snapshot. Callers fall back to `transaction` when absent.
   */
  readTransaction?<T>(work: (tx: Database) => T | Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface SqliteDatabaseOptions {
  /** File path or ":memory:" (default). */
  location?: string;
  /**
   * SQLite busy timeout in milliseconds applied via `PRAGMA busy_timeout` on open (default 0,
   * unchanged: fail immediately with SQLITE_BUSY when another connection holds the write lock).
   */
  busyTimeoutMs?: number;
  /**
   * When set, applies `PRAGMA foreign_keys = ON|OFF` on open. Omitted leaves the driver
   * default unchanged.
   */
  foreignKeys?: boolean;
}

/** Marks the async context of one transaction callback; `active` drops before COMMIT/ROLLBACK. */
interface TransactionScope {
  active: boolean;
}

/**
 * One SQLite connection. Operations issued on the same instance run one at a time in call order,
 * and a transaction holds the connection until it commits or rolls back (ADR-038).
 *
 * Calls made from inside a transaction callback (through `tx` or the instance itself) join that
 * transaction. A callback must not await work on this instance that was started from outside it:
 * that work is queued behind the transaction and neither side can finish.
 */
export class SqliteDatabase implements Database {
  readonly dialect = "sqlite";
  readonly location: string;
  private readonly handle: DatabaseSync;
  private readonly scopes = new AsyncLocalStorage<TransactionScope>();
  private queue: Promise<unknown> = Promise.resolve();
  private closing: Promise<void> | undefined;

  constructor(options: SqliteDatabaseOptions = {}) {
    const busyTimeoutMs = options.busyTimeoutMs;
    if (busyTimeoutMs !== undefined && (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0)) {
      throw new ValidationError('SqliteDatabase option "busyTimeoutMs" must be a non-negative integer', {
        details: { option: "busyTimeoutMs", value: busyTimeoutMs },
      });
    }
    const foreignKeys = options.foreignKeys;
    if (foreignKeys !== undefined && typeof foreignKeys !== "boolean") {
      throw new ValidationError('SqliteDatabase option "foreignKeys" must be a boolean', {
        details: { option: "foreignKeys", value: foreignKeys },
      });
    }
    this.location = options.location ?? ":memory:";
    let handle: DatabaseSync;
    try {
      if (this.location !== ":memory:") {
        mkdirSync(dirname(resolve(this.location)), { recursive: true });
      }
      handle = new DatabaseSync(this.location);
    } catch (error) {
      const normalized = toNexusError(error);
      throw new DatabaseError(`Unable to open SQLite database "${this.location}": ${normalized.message}`, {
        cause: error,
        details: { operation: "open", location: this.location },
      });
    }
    try {
      if (busyTimeoutMs !== undefined) handle.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
      if (foreignKeys !== undefined) handle.exec(`PRAGMA foreign_keys = ${foreignKeys ? "ON" : "OFF"}`);
    } catch (error) {
      try {
        handle.close();
      } catch {
        // Closing the half-configured handle is best-effort; the configuration error is primary.
      }
      const normalized = toNexusError(error);
      throw new DatabaseError(`Unable to configure SQLite database "${this.location}": ${normalized.message}`, {
        cause: error,
        details: { operation: "open", location: this.location },
      });
    }
    this.handle = handle;
  }

  async exec(sql: string): Promise<void> {
    return this.schedule(() => this.execNow(sql));
  }

  async query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: SqlParams = [],
  ): Promise<T[]> {
    const bound = snapshotParams(params);
    return this.schedule(() => this.queryNow<T>(sql, bound));
  }

  async run(sql: string, params: SqlParams = []): Promise<QueryExecutionResult> {
    const bound = snapshotParams(params);
    return this.schedule(() => this.runNow(sql, bound));
  }

  async transaction<T>(work: (tx: Database) => T | Promise<T>): Promise<T> {
    return this.begin("BEGIN IMMEDIATE", work);
  }

  /**
   * Runs `work` inside a deferred transaction (`BEGIN DEFERRED`), giving multi-statement
   * reads a single consistent snapshot. Queues and rejects nesting like `transaction`.
   */
  async readTransaction<T>(work: (tx: Database) => T | Promise<T>): Promise<T> {
    return this.begin("BEGIN DEFERRED", work);
  }

  /** Waits for operations already issued, then closes. Later calls on the instance are rejected. */
  async close(): Promise<void> {
    if (this.scopes.getStore()?.active === true) {
      throw new DatabaseError("Cannot close the database from inside a transaction");
    }
    if (this.closing !== undefined) return this.closing;
    this.closing = this.enqueue(() => {
      try {
        this.handle.close();
      } catch (error) {
        throw this.wrap("close", error);
      }
    });
    return this.closing;
  }

  /** Runs inline when called from the active transaction, otherwise waits for its turn. */
  private async schedule<T>(operation: () => T): Promise<T> {
    if (this.scopes.getStore()?.active === true) return operation();
    this.ensureOpen();
    return this.enqueue(operation);
  }

  private enqueue<T>(job: () => T | Promise<T>): Promise<T> {
    const result = this.queue.then(job);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async begin<T>(statement: string, work: (tx: Database) => T | Promise<T>): Promise<T> {
    if (this.scopes.getStore()?.active === true) {
      throw new DatabaseError("Nested transactions are not supported by SqliteDatabase");
    }
    this.ensureOpen();
    return this.enqueue(async () => {
      try {
        this.handle.exec(statement);
      } catch (error) {
        throw this.wrap("begin", error);
      }
      const scope: TransactionScope = { active: true };
      try {
        let result: T;
        try {
          result = await this.scopes.run(scope, async () => work(this.transactionHandle(scope)));
        } finally {
          scope.active = false;
        }
        try {
          this.handle.exec("COMMIT");
        } catch (error) {
          throw this.wrap("commit", error);
        }
        return result;
      } catch (error) {
        try {
          this.handle.exec("ROLLBACK");
        } catch {
          // The original error is more useful than a secondary rollback failure.
        }
        throw error instanceof Error ? error : new DatabaseError(String(error), { cause: error });
      }
    });
  }

  private transactionHandle(scope: TransactionScope): Database {
    const inside = <T>(operation: () => T): T => {
      if (!scope.active) throw new DatabaseError("Transaction handle is no longer active");
      return operation();
    };
    const nested = async (): Promise<never> =>
      inside(() => {
        throw new DatabaseError("Nested transactions are not supported by SqliteDatabase");
      });
    return {
      dialect: this.dialect,
      exec: async (sql) => inside(() => this.execNow(sql)),
      query: async <T extends Record<string, unknown>>(sql: string, params: SqlParams = []) =>
        inside(() => this.queryNow<T>(sql, params)),
      run: async (sql, params = []) => inside(() => this.runNow(sql, params)),
      transaction: nested,
      readTransaction: nested,
      close: async () => {
        throw new DatabaseError("Cannot close the database from a transaction handle");
      },
    };
  }

  private execNow(sql: string): void {
    try {
      this.handle.exec(sql);
    } catch (error) {
      throw this.wrap("exec", error, sql);
    }
  }

  private queryNow<T extends Record<string, unknown>>(sql: string, params: SqlParams): T[] {
    try {
      const statement = this.handle.prepare(sql);
      const rows = statement.all(...toDriverParams(params));
      return rows.map((row) => ({ ...row })) as T[];
    } catch (error) {
      throw this.wrap("query", error, sql);
    }
  }

  private runNow(sql: string, params: SqlParams): QueryExecutionResult {
    try {
      const statement = this.handle.prepare(sql);
      const result = statement.run(...toDriverParams(params));
      return {
        changes: Number(result.changes),
        lastInsertRowid: Number(result.lastInsertRowid),
      };
    } catch (error) {
      throw this.wrap("run", error, sql);
    }
  }

  private ensureOpen(): void {
    if (this.closing !== undefined) throw new DatabaseError("Database connection is closed");
  }

  private wrap(operation: string, error: unknown, sql?: string): DatabaseError {
    const normalized = toNexusError(error);
    return new DatabaseError(`SQLite ${operation} failed: ${normalized.message}`, {
      cause: error,
      details: sql === undefined ? { operation } : { operation, sql },
    });
  }
}

/** Copies parameters at call time: a queued statement must not see later caller mutation. */
function snapshotParams(params: SqlParams): SqlParams {
  return params.map((value) => (value instanceof Uint8Array ? new Uint8Array(value) : value));
}

function toDriverParams(params: SqlParams): (string | number | bigint | null | Uint8Array)[] {
  return params.map((value) => (typeof value === "boolean" ? (value ? 1 : 0) : value));
}
