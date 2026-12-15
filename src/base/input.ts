/**
 * Shared, strict input readers for trusted Base templates.
 *
 * The L6 contract DSL cannot express enums, ranges or per-target shapes, so
 * every template validates its inputs here before any SDK call. Readers reject
 * unknown fields, wrong types and out-of-range values with a field-labelled
 * error; `validationOf` turns those into the coded pre-dispatch result.
 */

import type { MinecraftActionResult } from "../actions/types.ts";
import type {
  MinecraftBaseInputValidation,
} from "../operations/port.ts";

export interface MinecraftBasePosition {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export type MinecraftBaseFace =
  | "up"
  | "down"
  | "north"
  | "south"
  | "east"
  | "west";

export type MinecraftBaseDirection =
  | "N"
  | "NE"
  | "E"
  | "SE"
  | "S"
  | "SW"
  | "W"
  | "NW";

export interface MinecraftSlotRefInput {
  readonly namespace: "window" | "player";
  readonly slot: number;
}

export interface MinecraftItemConstraintInput {
  readonly name: string;
  readonly count?: number;
  readonly metadata?: number;
  readonly nbtHash?: string;
  readonly durabilityUsed?: number;
  readonly customName?: string;
  readonly potion?: string;
  readonly enchants?: readonly string[];
}

export interface MinecraftContainerInput {
  readonly position: MinecraftBasePosition;
  readonly expectedBlock: string;
}

export const FACES: readonly MinecraftBaseFace[] = [
  "up",
  "down",
  "north",
  "south",
  "east",
  "west",
];
export const DIRECTIONS: readonly MinecraftBaseDirection[] = [
  "N",
  "NE",
  "E",
  "SE",
  "S",
  "SW",
  "W",
  "NW",
];

export class MinecraftBaseTemplateInputError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(`${field}: ${message}`);
    this.name = "MinecraftBaseTemplateInputError";
    this.field = field;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function inputFail(field: string, message: string): never {
  throw new MinecraftBaseTemplateInputError(field, message);
}

export function readObject(
  value: unknown,
  field: string,
  allowed: readonly string[],
  required: readonly string[]
): Record<string, unknown> {
  if (!isRecord(value)) inputFail(field, "must be an object");
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      inputFail(`${field}.${key}`, "is not a supported input");
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) inputFail(`${field}.${key}`, "is required");
  }
  return value;
}

export function readPosition(
  value: unknown,
  field: string
): MinecraftBasePosition {
  const raw = readObject(value, field, ["x", "y", "z"], ["x", "y", "z"]);
  const read = (key: "x" | "y" | "z"): number => {
    const entry = raw[key];
    if (typeof entry !== "number" || !Number.isInteger(entry)) {
      inputFail(`${field}.${key}`, "must be an integer coordinate");
    }
    return entry;
  };
  return { x: read("x"), y: read("y"), z: read("z") };
}

export function readVec3(
  value: unknown,
  field: string
): { readonly x: number; readonly y: number; readonly z: number } {
  const raw = readObject(value, field, ["x", "y", "z"], ["x", "y", "z"]);
  const read = (key: "x" | "y" | "z"): number => {
    const entry = raw[key];
    if (typeof entry !== "number" || !Number.isFinite(entry)) {
      inputFail(`${field}.${key}`, "must be a finite number");
    }
    return entry;
  };
  return { x: read("x"), y: read("y"), z: read("z") };
}

export function readRequiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    inputFail(field, "must be a non-empty string");
  }
  return value;
}

export function readOptionalString(
  value: unknown,
  field: string
): string | undefined {
  if (value === undefined) return undefined;
  return readRequiredString(value, field);
}

export function readEnumString(
  value: unknown,
  field: string,
  allowed: readonly string[]
): string {
  const read = readRequiredString(value, field);
  if (!allowed.includes(read)) {
    inputFail(field, `must be one of ${allowed.join(", ")}`);
  }
  return read;
}

export function readOptionalBoolean(
  value: unknown,
  field: string
): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") inputFail(field, "must be a boolean");
  return value;
}

export function readOptionalInteger(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number
): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    inputFail(field, `must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

export function readOptionalMiningTool(value: unknown) {
  if (value === undefined) return undefined;
  const raw = readObject(value, "inputs.tool", ["item", "inventorySlot"], ["item"]);
  const item = readRequiredString(raw.item, "inputs.tool.item");
  const minimum = item === "empty" ? 36 : 0;
  const maximum = item === "empty" ? 44 : 45;
  const inventorySlot = readOptionalInteger(raw.inventorySlot, "inputs.tool.inventorySlot", minimum, maximum);
  return inventorySlot === undefined ? { item } : { item, inventorySlot };
}

export function readInteger(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number
): number {
  const read = readOptionalInteger(value, field, minimum, maximum);
  if (read === undefined) inputFail(field, "is required");
  return read;
}

/**
 * Accepts the world-fact entity form (`minecraft:entity:<id>` or `<id>`) and
 * a plain non-negative integer, so an entity read from world facts can be used
 * directly. The returned id is the numeric SDK entity id.
 */
export function readEntityId(value: unknown, field: string): number {
  if (typeof value === "number") {
    return readInteger(value, field, 0, Number.MAX_SAFE_INTEGER);
  }
  if (typeof value === "string") {
    const match = /^(?:minecraft:entity:)?(\d+)$/.exec(value);
    if (match !== null) {
      const id = Number(match[1]);
      if (Number.isSafeInteger(id)) {
        return id;
      }
    }
  }
  inputFail(
    field,
    "must be an entity id: a non-negative integer or minecraft:entity:<id>"
  );
}

export function readFiniteNumber(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number
): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < minimum ||
    value > maximum
  ) {
    inputFail(field, `must be a number between ${minimum} and ${maximum}`);
  }
  return value;
}

export function readArray(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number
): readonly unknown[] {
  if (!Array.isArray(value)) inputFail(field, "must be an array");
  if (value.length < minimum || value.length > maximum) {
    inputFail(field, `must contain between ${minimum} and ${maximum} entries`);
  }
  return value;
}

export interface MinecraftBaseDriveInput {
  /** Ordered caller-supplied waypoints; mutually exclusive with direction + distance. */
  readonly route?: readonly {
    readonly x: number;
    readonly y: number;
    readonly z: number;
  }[];
  /** Caller-supplied compass bearing; requires distance. */
  readonly direction?: MinecraftBaseDirection;
  /** Bearing distance in blocks (1-256); requires direction. */
  readonly distance?: number;
  readonly arrivalRadius?: number;
  readonly maxDurationMs?: number;
  readonly maxActions?: number;
}

/**
 * Accepts exactly one target form: an ordered route or one caller-supplied
 * compass bearing plus distance. The reader never fills in a missing direction
 * or distance, and it rejects a request that supplies both forms or neither.
 */
export function readDriveVehicleInput(
  inputs: Readonly<Record<string, unknown>>
): MinecraftBaseDriveInput {
  const raw = readObject(
    inputs,
    "inputs",
    [
      "route",
      "direction",
      "distance",
      "arrivalRadius",
      "maxDurationMs",
      "maxActions",
    ],
    []
  );
  const hasRoute = raw.route !== undefined;
  const hasDirection = raw.direction !== undefined;
  const hasDistance = raw.distance !== undefined;
  if (hasRoute && (hasDirection || hasDistance)) {
    inputFail(
      "inputs",
      "route and direction + distance are mutually exclusive; provide exactly one"
    );
  }
  const arrivalRadius =
    raw.arrivalRadius === undefined
      ? undefined
      : readFiniteNumber(raw.arrivalRadius, "inputs.arrivalRadius", 0.5, 4);
  const maxDurationMs =
    raw.maxDurationMs === undefined
      ? undefined
      : readInteger(raw.maxDurationMs, "inputs.maxDurationMs", 1_000, 120_000);
  const maxActions =
    raw.maxActions === undefined
      ? undefined
      : readInteger(raw.maxActions, "inputs.maxActions", 1, 200);
  if (hasRoute) {
    return {
      route: readArray(raw.route, "inputs.route", 1, 32).map((entry, index) =>
        readVec3(entry, `inputs.route[${index}]`)
      ),
      ...(arrivalRadius === undefined ? {} : { arrivalRadius }),
      ...(maxDurationMs === undefined ? {} : { maxDurationMs }),
      ...(maxActions === undefined ? {} : { maxActions }),
    };
  }
  if (!hasDirection) {
    inputFail(
      hasDistance ? "inputs.direction" : "inputs",
      hasDistance
        ? "is required with distance"
        : "provide either route or direction + distance"
    );
  }
  if (!hasDistance) {
    inputFail("inputs.distance", "is required with direction");
  }
  return {
    direction: readEnumString(
      raw.direction,
      "inputs.direction",
      DIRECTIONS
    ) as MinecraftBaseDirection,
    distance: readFiniteNumber(raw.distance, "inputs.distance", 1, 256),
    ...(arrivalRadius === undefined ? {} : { arrivalRadius }),
    ...(maxDurationMs === undefined ? {} : { maxDurationMs }),
    ...(maxActions === undefined ? {} : { maxActions }),
  };
}

export function readSlotRef(
  value: unknown,
  field: string
): MinecraftSlotRefInput {
  const raw = readObject(
    value,
    field,
    ["namespace", "slot"],
    ["namespace", "slot"]
  );
  if (raw.namespace !== "window" && raw.namespace !== "player") {
    inputFail(`${field}.namespace`, "must be window or player");
  }
  return {
    namespace: raw.namespace,
    slot: readInteger(raw.slot, `${field}.slot`, 0, 200),
  };
}

export function readItemConstraint(
  value: unknown,
  field: string
): MinecraftItemConstraintInput {
  const raw = readObject(
    value,
    field,
    [
      "name",
      "count",
      "metadata",
      "nbtHash",
      "durabilityUsed",
      "customName",
      "potion",
      "enchants",
    ],
    ["name"]
  );
  const enchants =
    raw.enchants === undefined
      ? undefined
      : readArray(raw.enchants, `${field}.enchants`, 0, 32).map(
          (entry, index) =>
            readRequiredString(entry, `${field}.enchants[${index}]`)
        );
  return {
    name: readRequiredString(raw.name, `${field}.name`),
    ...(raw.count === undefined
      ? {}
      : { count: readInteger(raw.count, `${field}.count`, 0, 64 * 64) }),
    ...(raw.metadata === undefined
      ? {}
      : { metadata: readInteger(raw.metadata, `${field}.metadata`, 0, 65535) }),
    ...(raw.nbtHash === undefined
      ? {}
      : { nbtHash: readRequiredString(raw.nbtHash, `${field}.nbtHash`) }),
    ...(raw.durabilityUsed === undefined
      ? {}
      : {
          durabilityUsed: readInteger(
            raw.durabilityUsed,
            `${field}.durabilityUsed`,
            0,
            100_000
          ),
        }),
    ...(raw.customName === undefined
      ? {}
      : { customName: readRequiredString(raw.customName, `${field}.customName`) }),
    ...(raw.potion === undefined
      ? {}
      : { potion: readRequiredString(raw.potion, `${field}.potion`) }),
    ...(enchants === undefined ? {} : { enchants }),
  };
}

export function readContainer(
  value: unknown,
  field: string
): MinecraftContainerInput {
  const raw = readObject(
    value,
    field,
    ["position", "expectedBlock"],
    ["position", "expectedBlock"]
  );
  return {
    position: readPosition(raw.position, `${field}.position`),
    expectedBlock: readRequiredString(
      raw.expectedBlock,
      `${field}.expectedBlock`
    ),
  };
}

export function validationOf(
  read: () => unknown
): MinecraftBaseInputValidation {
  try {
    read();
    return { ok: true };
  } catch (error) {
    if (error instanceof MinecraftBaseTemplateInputError) {
      return {
        ok: false,
        code: "invalid_input",
        message: error.message,
        field: error.field,
      };
    }
    throw error;
  }
}

export function optional<T>(
  value: T | undefined,
  key: string
): Record<string, T> {
  return value === undefined ? {} : { [key]: value };
}

export function readObservedBlock(
  receipt: MinecraftActionResult,
  target: string
): string | undefined {
  let observed: string | undefined;
  for (const effect of receipt.observedEffects) {
    if (effect.kind !== "block.identity" || effect.target !== target) continue;
    if (!isRecord(effect.observed)) continue;
    const name = effect.observed.name;
    if (typeof name === "string" && name.length > 0) observed = name;
  }
  return observed;
}

export function readSelfPosition(
  receipt: MinecraftActionResult
): Record<string, unknown> | undefined {
  for (const effect of receipt.observedEffects) {
    if (effect.kind !== "self.position") continue;
    if (isRecord(effect.observed)) return effect.observed;
  }
  return undefined;
}

/**
 * The stable part every Base output carries: admission, start and the
 * effect-boundary fact stay separate from completion, and evidence refs stay
 * attached.
 */
export function requestOutput(
  receipt: MinecraftActionResult
): Record<string, unknown> {
  return {
    status: receipt.status,
    accepted: receipt.acceptedAt !== null,
    started: receipt.startedAt !== null,
    observedOutcome: receipt.observedOutcome,
    attribution: receipt.attribution,
    effectsKnown: receipt.effectsKnown,
    evidenceRefs: [...receipt.evidenceRefs],
  };
}
