export class ActorAlreadyExistsError extends Error {
  constructor(id: string) {
    super(`Actor with id "${id}" already exists`);
    this.name = "ActorAlreadyExistsError";
  }
}

/**
 * Thrown on a stale-version write: adapters CAS on `version`, so only the
 * first writer wins. No auto-retry by staystate — reload and re-send.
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
 * Thrown when a persisted snapshot is malformed or invalid (bad JSON,
 * fields, dates, or unknown state). Snapshots merely missing newer
 * fields (`errorMessage`, `version`) load with defaults.
 */
export class InvalidSnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidSnapshotError";
  }
}

/**
 * Thrown when a table/client lacks required system fields (`id`, `state`,
 * `errorMessage`, `createdAt`, `updatedAt`, `version`).
 */
export class AdapterConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdapterConfigError";
  }
}

/**
 * Thrown for a structurally invalid machine definition or unbounded
 * chained entries.
 */
export class MachineDefinitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MachineDefinitionError";
  }
}
