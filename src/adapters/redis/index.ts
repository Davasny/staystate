import {
  ActorAlreadyExistsError,
  ActorConflictError,
  InvalidSnapshotError,
} from "@/errors.js";
import type { BoundMachine, MachineDefinition, Snapshot } from "@/types.js";
import { BoundMachineImpl } from "../bound-machine.js";

// ============================================================
// Redis Client Interface
// ============================================================

/**
 * Minimal Redis client interface for testability and flexibility.
 * Compatible with the official `redis` package v4+.
 *
 * `eval` (preferred) and `watch`/`multi` (fallback) are used for atomic
 * compare-and-swap saves and are optional only for backwards compatibility
 * with minimal clients — without them the adapter falls back to a
 * non-atomic check-then-set, which still detects stale writes that are
 * already visible when the save starts, but cannot prevent two truly
 * simultaneous writes from both passing the check.
 */
export interface RedisClientLike {
  get(key: string): Promise<string | null>;
  set(
    key: string,
    value: string,
    options?: { NX?: boolean; XX?: boolean },
  ): Promise<unknown>;
  eval?(
    script: string,
    options: { keys: string[]; arguments: string[] },
  ): Promise<unknown>;
  watch?(...keys: string[]): Promise<unknown>;
  unwatch?(...keys: string[]): Promise<unknown>;
  multi?(): {
    set(key: string, value: string): { exec(): Promise<unknown> };
  };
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
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw invalidSnapshot(id, "version must be a non-negative integer");
  }
  return value;
}

function storedVersion(id: string, raw: string): number {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw invalidSnapshot(id, "value is not valid JSON");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw invalidSnapshot(id, "value must be a JSON object");
  }
  return parseStoredVersion(id, (data as { version?: unknown }).version);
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

const COMPARE_AND_SWAP_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if current == false then return -1 end
local decoded = cjson.decode(current)
local version = decoded['version']
if version == nil then version = 0 end
if version ~= tonumber(ARGV[1]) then return version end
redis.call('SET', KEYS[1], ARGV[2])
return 'OK'
`;

// ============================================================
// Redis Adapter Implementation
// ============================================================

/**
 * Redis adapter that implements the Adapter interface.
 * Stores snapshots as JSON strings in Redis.
 *
 * Concurrency: creating uses `SET NX` (atomic create-if-absent, duplicate
 * ids raise `ActorAlreadyExistsError`). Saving a versioned snapshot uses
 * an atomic Lua compare-and-swap on the stored version, so a stale actor
 * raises `ActorConflictError` instead of overwriting newer state.
 * Snapshots without a version (legacy direct `save` calls) are written
 * unconditionally, as before.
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

    let data: unknown;
    try {
      data = JSON.parse(json);
    } catch {
      throw invalidSnapshot(id, "value is not valid JSON");
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw invalidSnapshot(id, "value must be a JSON object");
    }
    const record = data as Record<string, unknown>;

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
      errorMessage: record.errorMessage ?? "",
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
    if (result === null || result === 0 || result === false) {
      throw new ActorAlreadyExistsError(id);
    }

    return snapshot;
  }

  async save(snapshot: Snapshot<TContext, TStates>): Promise<void> {
    const serialized = serializeSnapshot(snapshot);

    // Legacy direct saves (no version, or the freshly-created version 0)
    // keep the previous unconditional behaviour.
    if (snapshot.version === undefined || snapshot.version === 0) {
      await this.client.set(snapshot.id, serialized);
      return;
    }

    const expectedVersion = snapshot.version - 1;

    if (
      await this.tryCompareAndSwap(snapshot.id, expectedVersion, serialized)
    ) {
      return;
    }

    // tryCompareAndSwap returns false only when it did not run at all
    // (client without eval/watch support); check-then-set is the fallback.
    const current = await this.client.get(snapshot.id);
    if (current === null) {
      throw new ActorConflictError(snapshot.id, expectedVersion);
    }
    const actualVersion = storedVersion(snapshot.id, current);
    if (actualVersion !== expectedVersion) {
      throw new ActorConflictError(snapshot.id, expectedVersion, actualVersion);
    }
    await this.client.set(snapshot.id, serialized);
  }

  /**
   * Attempt an atomic compare-and-swap. Returns true when the CAS path
   * ran (successfully, or by throwing `ActorConflictError`), and false
   * when the client offers no atomic primitive so the caller should fall
   * back to check-then-set.
   */
  private async tryCompareAndSwap(
    id: string,
    expectedVersion: number,
    serialized: string,
  ): Promise<boolean> {
    if (typeof this.client.eval === "function") {
      let result: unknown;
      try {
        result = await this.client.eval(COMPARE_AND_SWAP_SCRIPT, {
          keys: [id],
          arguments: [String(expectedVersion), serialized],
        });
      } catch {
        return false;
      }
      if (result === "OK") {
        return true;
      }
      if (typeof result === "number") {
        throw new ActorConflictError(
          id,
          expectedVersion,
          result === -1 ? undefined : result,
        );
      }
      throw new ActorConflictError(id, expectedVersion);
    }

    if (
      typeof this.client.watch === "function" &&
      typeof this.client.multi === "function"
    ) {
      try {
        await this.client.watch(id);
        const current = await this.client.get(id);
        if (current === null) {
          await this.client.unwatch?.(id);
          throw new ActorConflictError(id, expectedVersion);
        }
        const actualVersion = storedVersion(id, current);
        if (actualVersion !== expectedVersion) {
          await this.client.unwatch?.(id);
          throw new ActorConflictError(id, expectedVersion, actualVersion);
        }
        const execResult = await this.client.multi().set(id, serialized).exec();
        if (execResult === null) {
          throw new ActorConflictError(id, expectedVersion);
        }
        return true;
      } catch (error) {
        if (error instanceof ActorConflictError) {
          throw error;
        }
        return false;
      }
    }

    return false;
  }
}

// ============================================================
// Factory Function
// ============================================================

/**
 * Binds a machine definition to a Redis client, creating a BoundMachine
 * that can create, load, and persist actors.
 *
 * Creation is atomic (`SET NX`); versioned saves are atomic
 * compare-and-swaps, so concurrent writers get `ActorConflictError`
 * instead of silently overwriting each other.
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
