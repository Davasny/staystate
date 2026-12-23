import {
  ActorAlreadyExistsError,
  ActorConflictError,
  AdapterConfigError,
  InvalidSnapshotError,
} from "@/errors.js";
import type { BoundMachine, MachineDefinition, Snapshot } from "@/types.js";
import { BoundMachineImpl } from "../bound-machine.js";

// ============================================================
// Redis Client Interface
// ============================================================

/**
 * Transaction from `multi()` on an isolated connection. `exec()` must
 * resolve `["OK"]` for our single SET, or signal an aborted transaction.
 */
export interface RedisMultiLike {
  set(key: string, value: string): RedisMultiLike;
  exec(): Promise<unknown>;
}

/**
 * Connection dedicated to one save: WATCH state lives on the connection,
 * so saves duplicate the shared client, use it once, then close it.
 * Aborted EXEC (null reply or watch error) means a concurrent save won
 * and must surface as `ActorConflictError`, never a silent retry.
 * Needs `connect()` before use and a close/quit/destroy/disconnect to
 * release. If `on` exists, attach an `"error"` listener before
 * connecting (fresh duplicates don't inherit one; unhandled `"error"`
 * crashes the process) so mid-transaction errors abort the save.
 */
export interface RedisIsolatedClientLike {
  get(key: string): Promise<string | null>;
  watch(key: string): Promise<unknown>;
  unwatch?: () => Promise<unknown>;
  multi(): RedisMultiLike;
  on?: (event: string, listener: (error: unknown) => void) => unknown;
  connect?: () => Promise<unknown>;
  close?: () => Promise<unknown>;
  quit?: () => Promise<unknown>;
  destroy?: () => void;
  disconnect?: () => Promise<unknown>;
}

/**
 * Minimal client for `withRedis`: `set(key, value, { NX: true })` for
 * atomic creates and `duplicate()` for isolated WATCH/MULTI saves.
 * No non-atomic fallback — get/set-only clients reject writes with
 * `AdapterConfigError`.
 */
export interface RedisClientLike {
  get(key: string): Promise<string | null>;
  set(
    key: string,
    value: string,
    options?: { NX?: true },
  ): Promise<string | null>;
  duplicate(): RedisIsolatedClientLike;
}

// ============================================================
// Redis Adapter Configuration
// ============================================================

/**
 * Configuration for the Redis adapter.
 */
export interface RedisAdapterConfig {
  client: RedisClientLike;
  /** Bound machine's state names, used to validate loaded snapshots. */
  validStates?: readonly string[];
}

// ============================================================
// Serialized Snapshot Type
// ============================================================

/**
 * Snapshot as stored in Redis (Dates as ISO strings); absent
 * `errorMessage`/`version` load with defaults.
 */
interface SerializedSnapshot<TContext, TStates extends string> {
  id: string;
  state: TStates;
  errorMessage?: string;
  context: TContext;
  createdAt: string;
  updatedAt: string;
  version?: number;
}

// ============================================================
// Validation / Serialization Helpers
// ============================================================

function invalidSnapshot(id: string, reason: string): InvalidSnapshotError {
  return new InvalidSnapshotError(
    `Stored snapshot for actor "${id}" is invalid: ${reason}`,
  );
}

function parseStoredDate(id: string, field: string, value: unknown): Date {
  if (typeof value !== "string" && typeof value !== "number") {
    throw invalidSnapshot(id, `${field} must be an ISO date string`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw invalidSnapshot(id, `${field} is not a valid date`);
  }
  return date;
}

function parseStoredVersion(id: string, value: unknown): number {
  if (value === undefined || value === null) {
    return 0;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw invalidSnapshot(id, "version must be a non-negative safe integer");
  }
  return value;
}

function parseSnapshotObject(
  id: string,
  json: string,
): Record<string, unknown> {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    throw invalidSnapshot(id, "value is not valid JSON");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw invalidSnapshot(id, "value must be a JSON object");
  }
  return data as Record<string, unknown>;
}

/**
 * Version a `save` writes: must be ≥1 (0 is freshly created, with no
 * predecessor to CAS against); a missing version means successor of 0.
 */
function versionToWrite(id: string, version: number | undefined): number {
  if (version === undefined) {
    return 1;
  }
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new TypeError(
      `Snapshot version for actor "${id}" must be a non-negative safe integer`,
    );
  }
  if (version === 0) {
    throw new ActorConflictError(id);
  }
  return version;
}

function assertAtomicClient(client: RedisClientLike): void {
  if (
    typeof client?.get !== "function" ||
    typeof client?.set !== "function" ||
    typeof client?.duplicate !== "function"
  ) {
    throw new AdapterConfigError(
      "Redis client must support set(key, value, { NX: true }) for atomic " +
        "creates and duplicate() for isolated WATCH/MULTI compare-and-swap " +
        "saves (the duplicate must support watch(), multi(), connect() and " +
        "close()); get/set-only clients cannot be used for writes because " +
        "they would silently overwrite concurrent actors.",
    );
  }
}

function formatRedisReply(reply: unknown): string {
  try {
    return JSON.stringify(reply) ?? String(reply);
  } catch {
    return String(reply);
  }
}

function assertIsolatedClient(client: RedisIsolatedClientLike): void {
  if (
    !client ||
    typeof client.get !== "function" ||
    typeof client.watch !== "function" ||
    typeof client.multi !== "function"
  ) {
    throw new AdapterConfigError(
      "Redis client duplicate() must return an isolated connection " +
        "supporting watch(), get() and multi() (plus connect()/close() to " +
        "manage it) for atomic compare-and-swap saves.",
    );
  }
}

/** Release an isolated connection; cleanup never masks the save outcome. */
async function closeIsolatedClient(client: unknown): Promise<void> {
  if (!client || (typeof client !== "object" && typeof client !== "function")) {
    return;
  }
  const candidate = client as RedisIsolatedClientLike;
  const attempts: Array<(() => unknown) | undefined> = [
    candidate.close,
    candidate.quit,
    candidate.destroy,
    candidate.disconnect,
  ];
  for (const attempt of attempts) {
    if (typeof attempt !== "function") {
      continue;
    }
    try {
      await attempt.call(candidate);
      return;
    } catch {
      // Fall through to the next way of releasing the connection.
    }
  }
}

async function unwatchQuietly(client: RedisIsolatedClientLike): Promise<void> {
  try {
    if (typeof client.unwatch === "function") {
      await client.unwatch();
    }
  } catch {
    return;
  }
}

/**
 * Whether an `exec()` rejection means the watched key changed (vs. a
 * genuine failure, which propagates): match `WatchError` name/messages.
 */
function isWatchAbortedError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  if (error.name === "WatchError") {
    return true;
  }
  return /WatchError|watched keys? (?:has|have) been changed|watched key(?:s)?.*(?:changed|modified)|reconnected after WATCH|transaction aborted/i.test(
    error.message,
  );
}

/**
 * Best-effort re-read of the stored version after an aborted EXEC to
 * report the conflict; never throws.
 */
async function readActualVersion(
  client: RedisIsolatedClientLike,
  id: string,
): Promise<number | undefined> {
  try {
    const currentJson = await client.get(id);
    if (currentJson === null) {
      return undefined;
    }
    return parseStoredVersion(id, parseSnapshotObject(id, currentJson).version);
  } catch {
    return undefined;
  }
}

function toIsoString(field: string, value: Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new TypeError(`Snapshot ${field} must be a valid date`);
  }
  return date.toISOString();
}

/** Contexts persist as JSON: reject values that wouldn't round-trip. */
function assertJsonSafe(value: unknown, path: string, seen: Set<object>): void {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError(
        `Redis context must be JSON-safe: ${path} is not a finite number`,
      );
    }
    return;
  }
  if (typeof value !== "object") {
    throw new TypeError(
      `Redis context must be JSON-safe: ${path} has type ${typeof value}`,
    );
  }
  if (seen.has(value)) {
    throw new TypeError(
      `Redis context must be JSON-safe: ${path} contains a cycle`,
    );
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        assertJsonSafe(item, `${path}[${index}]`, seen);
      });
      return;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(
        `Redis context must be JSON-safe: ${path} is not a plain object or array (serialize Dates and class instances yourself before storing them)`,
      );
    }
    for (const [key, entryValue] of Object.entries(value)) {
      assertJsonSafe(entryValue, `${path}.${key}`, seen);
    }
  } finally {
    seen.delete(value);
  }
}

function serializeSnapshot<TContext, TStates extends string>(
  snapshot: Snapshot<TContext, TStates>,
): string {
  assertJsonSafe(snapshot.context, "context", new Set());
  const serialized: SerializedSnapshot<TContext, TStates> = {
    id: snapshot.id,
    state: snapshot.state,
    errorMessage: snapshot.errorMessage ?? "",
    context: snapshot.context,
    createdAt: toIsoString("createdAt", snapshot.createdAt),
    updatedAt: toIsoString("updatedAt", snapshot.updatedAt),
  };
  if (snapshot.version !== undefined) {
    serialized.version = snapshot.version;
  }
  return JSON.stringify(serialized);
}

// ============================================================
// Redis Adapter Implementation
// ============================================================

/**
 * Redis adapter storing snapshots as JSON. Create is atomic `SET … NX`;
 * save is a WATCH → GET → MULTI/EXEC compare-and-swap on a short-lived
 * duplicate (the shared connection never watches, and aborted EXECs are
 * never retried), so stale writers get `ActorConflictError`.
 */
export class RedisAdapter<TContext, TStates extends string> {
  private readonly client: RedisClientLike;
  private readonly validStates: readonly string[] | undefined;

  constructor(config: RedisAdapterConfig) {
    this.client = config.client;
    this.validStates = config.validStates;
  }

  async load(id: string): Promise<Snapshot<TContext, TStates> | null> {
    const json = await this.client.get(id);
    if (!json) {
      return null;
    }

    const record = parseSnapshotObject(id, json);

    if (typeof record.id !== "string" || record.id.length === 0) {
      throw invalidSnapshot(id, "id must be a non-empty string");
    }
    if (record.id !== id) {
      throw invalidSnapshot(
        id,
        `id mismatch: stored snapshot is for "${record.id}"`,
      );
    }
    if (typeof record.state !== "string" || record.state.length === 0) {
      throw invalidSnapshot(id, "state must be a non-empty string");
    }
    if (this.validStates && !this.validStates.includes(record.state)) {
      throw invalidSnapshot(id, `unknown state "${record.state}"`);
    }
    if (
      record.errorMessage !== undefined &&
      record.errorMessage !== null &&
      typeof record.errorMessage !== "string"
    ) {
      throw invalidSnapshot(id, "errorMessage must be a string");
    }
    if (!Object.hasOwn(record, "context")) {
      throw invalidSnapshot(id, "context is missing");
    }

    return {
      id: record.id,
      state: record.state as TStates,
      errorMessage: (record.errorMessage as string | null) ?? "",
      context: record.context as TContext,
      createdAt: parseStoredDate(id, "createdAt", record.createdAt),
      updatedAt: parseStoredDate(id, "updatedAt", record.updatedAt),
      version: parseStoredVersion(id, record.version),
    };
  }

  async create(
    id: string,
    state: TStates,
    context: TContext,
  ): Promise<Snapshot<TContext, TStates>> {
    assertAtomicClient(this.client);
    const now = new Date();

    const snapshot: Snapshot<TContext, TStates> = {
      id,
      state,
      errorMessage: "",
      context,
      createdAt: now,
      updatedAt: now,
      version: 0,
    };

    const serialized = serializeSnapshot(snapshot);
    const result = await this.client.set(id, serialized, { NX: true });
    if (result === "OK") {
      return snapshot;
    }
    if (result === null) {
      throw new ActorAlreadyExistsError(id);
    }
    throw new Error(
      `Unexpected Redis reply while creating actor "${id}": ${String(result)}`,
    );
  }

  async save(snapshot: Snapshot<TContext, TStates>): Promise<void> {
    assertAtomicClient(this.client);
    const newVersion = versionToWrite(snapshot.id, snapshot.version);
    const expectedVersion = newVersion - 1;
    const serialized = serializeSnapshot({ ...snapshot, version: newVersion });
    const id = snapshot.id;

    await this.withIsolatedClient(async (client, assertNoClientError) => {
      await client.watch(id);
      // Abort if the connection errored during WATCH (guard may be lost).
      assertNoClientError();

      let actualVersion: number;
      try {
        const currentJson = await client.get(id);
        if (currentJson === null) {
          throw new ActorConflictError(id, expectedVersion);
        }
        actualVersion = parseStoredVersion(
          id,
          parseSnapshotObject(id, currentJson).version,
        );
        if (actualVersion !== expectedVersion) {
          throw new ActorConflictError(id, expectedVersion, actualVersion);
        }
      } catch (error) {
        // Abandon the watch before rethrowing.
        await unwatchQuietly(client);
        throw error;
      }

      const transaction = client.multi();
      if (
        !transaction ||
        typeof transaction.set !== "function" ||
        typeof transaction.exec !== "function"
      ) {
        await unwatchQuietly(client);
        throw new AdapterConfigError(
          "Redis client duplicate() must return an isolated connection " +
            "whose multi() supports set() and exec() for atomic " +
            "compare-and-swap saves.",
        );
      }

      const queued = transaction.set(id, serialized);
      const execTarget =
        queued && typeof queued.exec === "function" ? queued : transaction;

      // Last guard before EXEC; SET is only queued, so aborting commits nothing.
      assertNoClientError();

      let result: unknown;
      try {
        result = await execTarget.exec();
      } catch (error) {
        if (isWatchAbortedError(error)) {
          throw new ActorConflictError(
            id,
            expectedVersion,
            await readActualVersion(client, id),
          );
        }
        throw error;
      }
      if (result === null) {
        // EXEC aborted: the watched key changed between WATCH and EXEC.
        throw new ActorConflictError(
          id,
          expectedVersion,
          await readActualVersion(client, id),
        );
      }
      // Only `["OK"]` proves the guarded write committed; reject else.
      if (!Array.isArray(result) || result.length !== 1) {
        throw new Error(
          `Unexpected Redis reply while saving actor "${id}": ` +
            `expected ["OK"], received ${formatRedisReply(result)}`,
        );
      }
      const [reply] = result;
      if (reply instanceof Error) {
        throw reply;
      }
      if (reply !== "OK") {
        throw new Error(
          `Unexpected Redis reply while saving actor "${id}": ` +
            `expected ["OK"], received ${formatRedisReply(result)}`,
        );
      }
      // An error event during EXEC also voids verification.
      assertNoClientError();
    });
  }

  /**
   * Run on a fresh duplicate connection, always closing it afterwards
   * (cleanup never masks `run`'s outcome). Refuses a duplicate that is
   * the shared client itself. Attaches an `"error"` listener before
   * `connect()` when possible; errors clear once connected (no watch
   * exists yet), and `run` must assert none occurred before committing.
   */
  private async withIsolatedClient<T>(
    run: (
      client: RedisIsolatedClientLike,
      assertNoClientError: () => void,
    ) => Promise<T>,
  ): Promise<T> {
    const isolated = this.client.duplicate();
    if ((isolated as unknown) === (this.client as unknown)) {
      throw new AdapterConfigError(
        "Redis client duplicate() returned the shared client itself; " +
          "saves require a distinct isolated connection so the shared " +
          "connection is never watched or closed by the adapter.",
      );
    }

    let clientError: unknown;
    let hasClientError = false;
    const assertNoClientError = (): void => {
      if (hasClientError) {
        throw clientError;
      }
    };
    try {
      if (
        isolated &&
        (typeof isolated === "object" || typeof isolated === "function") &&
        typeof isolated.on === "function"
      ) {
        isolated.on("error", (error: unknown) => {
          if (!hasClientError) {
            hasClientError = true;
            clientError = error;
          }
        });
      }
    } catch {
      // Listener attach is best-effort; command failures still propagate.
    }

    try {
      assertIsolatedClient(isolated);
      if (typeof isolated.connect === "function") {
        await isolated.connect();
        // Connected; no watch yet, so pre-watch errors are cleared.
        hasClientError = false;
        clientError = undefined;
      }
      return await run(isolated, assertNoClientError);
    } finally {
      await closeIsolatedClient(isolated);
    }
  }
}

// ============================================================
// Factory Function
// ============================================================

/**
 * Binds a machine definition to a Redis client, creating a BoundMachine
 * that can create, load, and persist actors.
 *
 * Creates are atomic `SET … NX`; saves are compare-and-swap on an
 * isolated duplicate connection, so concurrent writers get
 * `ActorConflictError`. Requires `set(..., { NX: true })` and
 * `duplicate()`; otherwise writes reject with `AdapterConfigError`.
 *
 * @param machineDefinition - The machine definition created by machine()
 * @param config - Redis configuration with client instance
 * @returns A BoundMachine with createActor and getActor methods
 *
 * @example
 * ```ts
 * import { createClient } from 'redis';
 * import { withRedis } from 'staystate/redis';
 *
 * const redis = await createClient().connect();
 *
 * const boundMachine = withRedis(subscriptionMachine, {
 *   client: redis,
 * });
 *
 * const actor = await boundMachine.createActor('sub_123', { stripeCustomerId: null });
 * // Stored at Redis key "sub_123" as JSON
 * ```
 */
export function withRedis<
  TContext,
  TStates extends string,
  TEvents extends string,
  TStateNodes,
>(
  machineDefinition: MachineDefinition<TContext, TStates, TEvents, TStateNodes>,
  config: RedisAdapterConfig,
): BoundMachine<TContext, TStates, TEvents, TStateNodes> {
  const adapter = new RedisAdapter<TContext, TStates>({
    ...config,
    validStates: Object.keys(
      machineDefinition.config.states as Record<string, unknown>,
    ),
  });
  return new BoundMachineImpl(machineDefinition, adapter);
}
