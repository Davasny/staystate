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
 * Minimal Redis client interface for testability and flexibility.
 * Compatible with the official `redis` package v4+ (`client.eval(script,
 * { keys, arguments })`).
 *
 * `eval` is required for every write: creation is a Lua create-if-absent
 * and saves are a Lua compare-and-swap, so the check and the write are
 * atomic on the server. There is deliberately no non-atomic fallback —
 * no GET/SET check-then-set, and no WATCH/MULTI (unsafe on a connection
 * shared with other code, which would corrupt the transaction state).
 * A get/set-only client loads snapshots fine but rejects writes with
 * `AdapterConfigError` before anything is written.
 */
export interface RedisClientLike {
  get(key: string): Promise<string | null>;
  eval(
    script: string,
    options: { keys: string[]; arguments: string[] },
  ): Promise<unknown>;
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
  if (typeof client.eval !== "function") {
    throw new AdapterConfigError(
      "Redis client must support eval() (Lua scripting) for atomic creates " +
        "and compare-and-swap saves; get/set-only clients cannot be used for " +
        "writes because they would silently overwrite concurrent actors.",
    );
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

const CREATE_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('SET', KEYS[1], ARGV[1])
return 'OK'
`;

// Returns 'OK' on a successful swap, -1 when the key is missing, -2 when
// the stored value is not a snapshot object, or the stored version.
const COMPARE_AND_SWAP_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if current == false then return -1 end
local ok, decoded = pcall(cjson.decode, current)
if not ok or type(decoded) ~= 'table' then return -2 end
local version = decoded['version']
if version == nil then version = 0 end
if type(version) ~= 'number' then return -2 end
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
 * Concurrency: every write is a single atomic Lua script executed via
 * `eval`. Creation is create-if-absent (duplicate ids raise
 * `ActorAlreadyExistsError`); saving is a compare-and-swap on the stored
 * version (`ActorConflictError` for stale writers). Operational errors
 * from the client propagate unchanged — there is no non-atomic fallback.
 * `save` expects the successor version (at least 1; see
 * `versionToWrite`), so stale writers never overwrite newer state.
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
    const result = await this.client.eval(CREATE_SCRIPT, {
      keys: [id],
      arguments: [serialized],
    });
    if (result === 0) {
      throw new ActorAlreadyExistsError(id);
    }
    if (result !== "OK") {
      throw new Error(
        `Unexpected Redis reply while creating actor "${id}": ${String(result)}`,
      );
    }

    return snapshot;
  }

  async save(snapshot: Snapshot<TContext, TStates>): Promise<void> {
    assertAtomicClient(this.client);
    const newVersion = versionToWrite(snapshot.id, snapshot.version);
    const expectedVersion = newVersion - 1;
    const serialized = serializeSnapshot({ ...snapshot, version: newVersion });

    const result = await this.client.eval(COMPARE_AND_SWAP_SCRIPT, {
      keys: [snapshot.id],
      arguments: [String(expectedVersion), serialized],
    });
    if (result === "OK") {
      return;
    }
    if (result === -2) {
      throw invalidSnapshot(
        snapshot.id,
        "stored value is not a valid snapshot object",
      );
    }
    if (typeof result === "number") {
      throw new ActorConflictError(
        snapshot.id,
        expectedVersion,
        result === -1 ? undefined : result,
      );
    }
    throw new ActorConflictError(snapshot.id, expectedVersion);
  }
}

// ============================================================
// Factory Function
// ============================================================

/**
 * Binds a machine definition to a Redis client, creating a BoundMachine
 * that can create, load, and persist actors.
 *
 * Creation is an atomic Lua create-if-absent and saves are atomic Lua
 * compare-and-swaps (the client must support `eval`), so concurrent
 * writers get `ActorConflictError` instead of silently overwriting each
 * other.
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
