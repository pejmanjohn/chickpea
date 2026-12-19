/**
 * Minimal ambient declaration for 'cloudflare:workers', scoped to exactly the
 * surface src/cloudflare.ts uses. The alternative — @cloudflare/workers-types —
 * injects a full global DOM-overlapping type universe into the NODE tsc run
 * (this repo typechecks both lanes in one pass), so we declare the handful of
 * shapes we touch instead. The real module exists only on the Cloudflare
 * target; the node build never imports src/cloudflare.ts at runtime.
 *
 * Shapes follow the Workers runtime API (verified against the DO-store spike
 * and the SELECT changes()/rowsWritten probe, 2026-07-06).
 */
declare module 'cloudflare:workers' {
  /**
   * Ambient bindings available to this Worker. Kept local to this declaration
   * because the Node and Cloudflare lanes share one TypeScript project.
   */
  interface WorkerEnv {
    AI: import('@flue/runtime/cloudflare/workers-ai').CloudflareAIBinding;
    // `wrangler types --include-runtime false` generates ASSETS: Fetcher.
    // Import its module-scoped type without adding Workers globals to Node.
    ASSETS: import('@cloudflare/workers-types').Fetcher;
    /** The secret egress script, on Chickpea Cloud and the Amber and Cobalt lanes only. */
    SECRET_EGRESS?: import('../src/secret-egress/contract.ts').SecretEgressBinding;
  }

  const env: WorkerEnv;

  /** An object passed by reference across a service binding: its methods are called remotely. */
  abstract class RpcTarget {}

  /** A Worker's default export when other Workers call its methods over a service binding. */
  abstract class WorkerEntrypoint<Env = unknown> {
    protected env: Env;
    fetch?(request: Request): Response | Promise<Response>;
  }

  /** One row from `SqlStorage.exec` — column name to SQLite value. */
  type SqlRow = Record<string, string | number | ArrayBuffer | null>;

  interface SqlStorageCursor {
    toArray(): SqlRow[];
    /** Each row as its values in column order, stepping the statement one row at a time. */
    raw(): IterableIterator<Array<SqlRow[string]>>;
    readonly columnNames: string[];
    /** Exactly one row or it throws — use only for queries that guarantee it. */
    one(): SqlRow;
    /**
     * Rows written so far by this statement. NOT SQLite `changes()`: it counts
     * index writes too (a single INSERT into a table with a PRIMARY KEY
     * reports 2) — measured, which is why the StateDb adapter derives
     * `changes` from `SELECT changes()` instead.
     */
    rowsWritten: number;
    rowsRead: number;
  }

  interface SqlStorage {
    /** Synchronous inside a DO; bindings use `?` placeholders. */
    exec(query: string, ...bindings: unknown[]): SqlStorageCursor;
    /** The database's size in bytes: tables, indexes, key-value storage and free pages. */
    readonly databaseSize: number;
  }

  interface DurableObjectStorage {
    sql: SqlStorage;
    /** Observe pending write confirmation where the storage adapter supports it. */
    sync?(): Promise<void>;
    /** Synchronous transaction; rolls back when `fn` throws. */
    transactionSync<T>(fn: () => T): T;
    /**
     * Arm the object's single alarm for `scheduledTime` (epoch ms). Awaiting it
     * makes the alarm durable before the caller returns — the turn-relay ack
     * depends on that (the enqueued job survives even if the acking invocation
     * dies the instant after). Only one alarm exists at a time; a later call
     * overwrites the pending time.
     */
    setAlarm(scheduledTime: number): Promise<void>;
    /** The currently-armed alarm time (epoch ms), or null if none. */
    getAlarm(): Promise<number | null>;
    /** Cancel the pending alarm, if any. */
    deleteAlarm(): Promise<void>;
    /** Key-value entries in key order; `startAfter` resumes after one key. */
    list(options?: { startAfter?: string; limit?: number }): Promise<Map<string, unknown>>;
    /** One key-value entry, or undefined. */
    get(key: string): Promise<unknown>;
    /** Write one key-value entry. */
    put(key: string, value: unknown): Promise<void>;
    /**
     * Delete every SQL table and key-value entry, and (at compatibility date
     * 2026-02-24 or later) the alarm.
     */
    deleteAll(): Promise<void>;
    /** SQLite PITR APIs, checked against @cloudflare/workers-types 5.20260820.1. */
    getCurrentBookmark(): Promise<string>;
    getBookmarkForTime(timestamp: number | Date): Promise<string>;
    onNextSessionRestoreBookmark(bookmark: string): Promise<string>;
  }

  interface DurableObjectState {
    storage: DurableObjectStorage;
    /** `name` is the name the object was addressed by, also in its alarms. */
    id: { toString(): string; readonly name?: string };
    /** Runs `fn` before the object handles any other event. */
    blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
    /** Reset this object immediately, applying any scheduled restore on its next session. */
    abort(reason?: string): void;
  }

  /** Metadata the platform passes to `alarm()` about the current invocation. */
  interface DurableObjectAlarmInfo {
    /** True when this alarm firing is a platform retry of a prior throw. */
    isRetry: boolean;
    /** Zero on the first firing; increments on each at-least-once retry. */
    retryCount: number;
  }

  abstract class DurableObject<Env = unknown> {
    protected ctx: DurableObjectState;
    protected env: Env;
    constructor(ctx: DurableObjectState, env: Env);
    /** Optional alarm handler; the platform invokes it when the alarm fires. */
    alarm?(alarmInfo?: DurableObjectAlarmInfo): void | Promise<void>;
  }
}
