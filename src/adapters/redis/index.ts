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
 * Minimal MULTI/EXEC transaction returned by `multi()` on an isolated
 * connection. `set` returns the transaction itself for chaining; `exec`
 * resolves with the queued replies — for our single SET that must be
 * exactly `["OK"]` — or signals an aborted transaction (see
 * `RedisIsolatedClientLike`). Any other resolved reply is unverifiable
 * and is rejected rather than treated as a successful commit.
 */
export interface RedisMultiLike {
  set(key: string, value: string): RedisMultiLike;
  exec(): Promise<unknown>;
}

/**
 * A connection dedicated to a single save transaction.
 *
 * `WATCH` state lives on the connection, so a watched key can never be
 * used on a connection shared with other code: concurrent commands would
 * corrupt the transaction. Every save therefore runs on an isolated
 * connection obtained from `RedisClientLike.duplicate()`, used once and
 * then closed.
 *
 * When a watched key changes before `EXEC`, the transaction aborts:
 * clients either resolve `exec()` with `null` (RESP2 null array) or
 * reject with a watch error (the official `redis` client throws
 * `WatchError`). Both mean "someone else saved first" and are reported
 * as `ActorConflictError` — the save is never silently replayed.
 *
 * `connect` should be called before use (when present) and one of
 * `close` / `quit` / `destroy` / `disconnect` should exist so the
 * adapter can release the connection after the save, including after
 * failures. The official `redis` client provides all of them.
 *
 * A fresh duplicate does not inherit the shared client's `"error"`
 * listener, and an EventEmitter `"error"` event with no listener
 * crashes the process. When the connection supports `on`, the adapter
 * therefore attaches its own `"error"` listener before connecting:
 * errors during WATCH or a reconnect are recorded and abort the save
 * before anything can commit unguarded, instead of being lost.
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
 * Minimal Redis client interface for testability and flexibility.
 * Compatible with the official `redis` package v4+ client returned by
 * `createClient().connect()` — pass that client straight to
 * `withRedis(machine, { client })`.
 *
 * Writes are atomic and require two capabilities:
 *
 * - `set(key, value, { NX: true })` for create-if-absent: creation is a
 *   single `SET … NX` command, so exactly one concurrent creator wins.
 * - `duplicate()` for saves: each save duplicates the shared client,
 *   connects the duplicate, and runs WATCH → GET → version check →
 *   MULTI/EXEC compare-and-swap on that isolated connection only, then
 *   closes it. The shared connection itself never watches.
 *
 * There is deliberately no non-atomic fallback — no GET/SET
 * check-then-set. A get/set-only client loads snapshots fine but rejects
 * writes with `AdapterConfigError` before anything is written.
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
  /**
   * State names of the bound machine, used to validate loaded snapshots.
   * `withRedis` supplies these automatically; direct `RedisAdapter`
   * construction should pass them too.
   */
  validStates?: readonly string[];
}

// ============================================================
// Serialized Snapshot Type
// ============================================================

/**
 * Snapshot as stored in Redis (Dates serialized as ISO strings).
 * `version` and `errorMessage` may be absent in snapshots written by
 * older versions; they load with defaults (`0` and `""`).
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
 * The version a `save` writes: the snapshot's version is the *new* stored
 * version, so it must be at least 1 (version 0 is the freshly-created
 * state and has no predecessor to compare-and-swap against — saving it
 * would reset/overwrite without a version bump). A legacy snapshot with
 * no version at all is treated as the successor of version 0, which
 * upgrades a pre-version stored snapshot exactly once.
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

/**
 * Release an isolated connection after a save, whatever its outcome.
 * Best-effort: close gracefully when possible, otherwise quit, destroy,
 * or disconnect — and never mask the save's own result or error with a
 * cleanup failure.
 */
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
      // Fall through to the next, more forceful, way of releasing
      // the connection.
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
 * Whether an `exec()` rejection means the watched key changed and the
 * transaction aborted, as opposed to a genuine operational failure
 * (which must propagate unchanged). The official `redis` client throws
 * `WatchError` ("One (or more) of the watched keys has been changed",
 * also raised when the connection was re-established after WATCH);
 * other clients surface the same abort differently, so match the name
 * and the known messages.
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
 * Best-effort re-read of the stored version after an aborted EXEC, purely
 * to report the conflicting (`actual`) version. Never throws: an aborted
 * transaction is a conflict regardless of what can still be read.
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

/**
 * Contexts are persisted as JSON, so they must round-trip through JSON
 * unchanged: no functions, `undefined`, symbols, bigints, non-finite
 * numbers, Dates or class instances, and no cycles. Failing loudly here
 * beats silently dropping or corrupting fields at save time.
 */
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
 * Redis adapter that implements the Adapter interface.
 * Stores snapshots as JSON strings in Redis.
 *
 * Concurrency: creation is a single atomic `SET … NX` on the shared
 * client (duplicate ids raise `ActorAlreadyExistsError`). Saving is a
 * compare-and-swap on the stored version done with optimistic locking:
 * the adapter duplicates the shared client, connects that isolated
 * connection, then runs WATCH → GET → version check → MULTI/EXEC, and
 * always closes the isolated connection afterwards (including after
 * failures). The shared connection never carries WATCH state. A stale
 * writer — version mismatch at GET time, or an aborted EXEC because the
 * key changed between WATCH and EXEC — gets `ActorConflictError`; the
 * aborted transaction is never retried or replayed automatically.
 *
 * Operational errors from the client propagate unchanged — there is no
 * non-atomic fallback. `save` expects the successor version (at least
 * 1; see `versionToWrite`), so stale writers never overwrite newer
 * state. Each save opens one short-lived duplicate connection; that is
 * the cost of keeping WATCH state off the shared client.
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
      // An error event during WATCH (e.g. the connection dropped and
      // reconnected, losing the watch) must not let the save proceed on
      // an unguarded connection.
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
        // Abandon the watch cleanly; closing the connection in the
        // `finally` of withIsolatedClient would clear it too, but an
        // explicit UNWATCH keeps the transaction state tidy.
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

      // Last guard before EXEC: no error event may have occurred since
      // the version check. The SET is only queued locally at this
      // point, so aborting here cannot commit anything.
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
      // Only one verifiable success shape exists: EXEC resolving with
      // exactly one reply, the official client's `OK` for our SET.
      // Anything else (non-array, wrong length, per-command error
      // entries handled below, other values) cannot prove the guarded
      // write committed, so it is rejected instead of being treated as
      // success.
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
      // An error event during EXEC itself also voids verification: the
      // reply arrived, but the connection may have been re-established
      // mid-transaction, so the guard cannot be proven intact.
      assertNoClientError();
    });
  }

  /**
   * Run `run` on a fresh isolated connection duplicated from the shared
   * client, connecting it first and always closing it afterwards —
   * including when connecting, watching, or executing fails, and when
   * the duplicated client turns out not to support transactions.
   * Cleanup failures never mask the outcome of `run`.
   *
   * Safety guards applied here:
   *
   * - A `duplicate()` that returns the shared client itself is refused
   *   before the connection is used or closed — watching or closing it
   *   would corrupt or tear down the shared connection.
   * - When the duplicate supports `on`, an `"error"` listener is
   *   attached before `connect()` (a fresh duplicate does not inherit
   *   the shared client's listener, and an unhandled `"error"` event
   *   crashes the process). Later errors are recorded; `run` asserts
   *   none occurred before committing. Errors seen before the watch
   *   starts (transient connect/reconnect noise) are cleared once
   *   `connect()` succeeds, since no transaction state exists yet.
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
      // Attaching the listener is best-effort protection for clients
      // whose `on` behaves unexpectedly; command failures still
      // propagate through the awaited calls below.
    }

    try {
      assertIsolatedClient(isolated);
      if (typeof isolated.connect === "function") {
        await isolated.connect();
        // Connected successfully and no watch exists yet: pre-watch
        // transient errors cannot endanger the transaction guard.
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
 * Creation is an atomic `SET … NX` and saves are optimistic-locking
 * compare-and-swaps (WATCH/MULTI/EXEC on a short-lived duplicate of the
 * client, so the shared connection never watches). Concurrent writers
 * get `ActorConflictError` instead of silently overwriting each other.
 * The client must support `set(..., { NX: true })` and `duplicate()`
 * (the official `redis` client does); a get/set-only client loads
 * snapshots but rejects writes with `AdapterConfigError`.
 *
 * @param machineDefinition - The machine definition created by machine()
 * @param config - Redis configuration with client instance
 * @returns A BoundMachine with createActor and getActor methods
 *
 * @example
 * ```ts
 * import { createClient } from 'redis';
 * import { withRedis } from 'machin/redis';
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
