export class ActorAlreadyExistsError extends Error {
  constructor(id: string) {
    super(`Actor with id "${id}" already exists`);
    this.name = "ActorAlreadyExistsError";
  }
}

/**
 * Thrown when a write is based on a stale snapshot version.
 *
 * Built-in adapters perform an atomic compare-and-swap on the snapshot
 * `version`: a save only succeeds when the stored version is exactly one
 * less than the version being written. When two actors were loaded from the
 * same version, only the first writer wins; the other receives this error
 * instead of silently overwriting the first writer's state. No automatic
 * retry is attempted by machin — reload the actor and re-send explicitly.
 */
export class ActorConflictError extends Error {
  readonly id: string;
  readonly expectedVersion: number | undefined;
  readonly actualVersion: number | undefined;

  constructor(id: string, expectedVersion?: number, actualVersion?: number) {
    super(
      `Actor with id "${id}" was modified concurrently` +
        (expectedVersion !== undefined
          ? ` (expected version ${expectedVersion}` +
            (actualVersion !== undefined
              ? `, found version ${actualVersion}`
              : "") +
            ")"
          : "") +
        ". Reload the actor and re-send the event.",
    );
    this.name = "ActorConflictError";
    this.id = id;
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

/**
 * Thrown when a persisted snapshot cannot be trusted: malformed JSON,
 * missing/invalid system fields, invalid dates, or a state that is not part
 * of the machine definition. Older snapshots that merely lack newer fields
 * (`errorMessage`, `version`) are not invalid — they load with defaults.
 */
export class InvalidSnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidSnapshotError";
  }
}

/**
 * Thrown when an adapter is bound to a table/client that does not provide
 * the required system fields (for Drizzle tables: `id`, `state`,
 * `errorMessage`, `createdAt`, `updatedAt`, `version`).
 */
export class AdapterConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdapterConfigError";
  }
}

/**
 * Thrown when a machine definition is structurally invalid at runtime
 * (for example a transition targeting an unknown state), or when entry
 * execution loops through unbounded chained entries.
 */
export class MachineDefinitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MachineDefinitionError";
  }
}
