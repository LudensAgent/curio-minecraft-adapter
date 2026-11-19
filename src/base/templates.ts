/**
 * The real Minecraft Base implementations for B12.
 *
 * Each template is one bounded B05 operation with a strict input shape, a
 * stable domain output and descriptive semantics for the generated manual.
 * Templates are addressed by their implementation triple; the five-field L4
 * identity is attached only after a trusted L6 registration exists.
 *
 * These implementations never select a target, tool, item, route or follow-up
 * action. Range, reach, world and hazard checks stay in the B05 primitive so
 * they produce a real receipt instead of a guessed failure.
 */

import type { AdapterEffectDeclaration } from "@ludens/execution/contracts";

import type {
  MinecraftActionPort,
  MinecraftActionResult,
} from "../actions/types.ts";
import type {
  MinecraftBaseActionOutcome,
  MinecraftBaseActionRequest,
  MinecraftBaseInputValidation,
} from "../operations/port.ts";

export type MinecraftBaseEffectSemantic = {
  readonly effectKey: string;
  readonly description: string;
};

export type MinecraftBaseStatusSemantic = {
  readonly status: "completed" | "rejected" | "failed" | "unknown" | "cancelled";
  readonly meaning: string;
};

/** Trusted adapter semantics projected into the B11 manual descriptor. */
export interface MinecraftBaseTemplateSemantics {
  readonly operationName: string;
  readonly preconditions: readonly string[];
  readonly effects: readonly MinecraftBaseEffectSemantic[];
  /**
   * Trusted per-input constraints the closed L6 schema cannot express (enums,
   * bounds). The implementation reader enforces them; the manual renders them.
   */
  readonly inputConstraints?: Readonly<Record<string, string>>;
  readonly authorization: readonly string[];
  readonly evidence: readonly string[];
  readonly statusSemantics: readonly MinecraftBaseStatusSemantic[];
  readonly partialEvidenceSemantics: string;
  readonly cancellation: readonly string[];
  readonly recovery: readonly string[];
}

export interface MinecraftBaseTemplate extends MinecraftBaseTemplateSemantics {
  readonly bindingKey: string;
  readonly implementationId: string;
  readonly implementationVersion: string;
  declareEffects?(
    inputs: Readonly<Record<string, unknown>>
  ): readonly AdapterEffectDeclaration[];
  validateInputs?(
    inputs: Readonly<Record<string, unknown>>
  ): MinecraftBaseInputValidation;
  invoke(request: MinecraftBaseActionRequest): Promise<MinecraftBaseActionOutcome>;
}

export interface MinecraftBaseTemplateBody {
  readonly actions: Pick<
    MinecraftActionPort,
    "mineCell" | "placeCell" | "moveStep"
  >;
}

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

export interface MinecraftBlockMineInput {
  readonly position: MinecraftBasePosition;
  readonly expectedBlock?: string;
  readonly expectedStateId?: number;
  readonly tool?: {
    readonly item: string;
    readonly inventorySlot?: number;
  };
  readonly timeoutMs?: number;
}

export interface MinecraftBlockPlaceInput {
  readonly position: MinecraftBasePosition;
  readonly item: string;
  readonly inventorySlot?: number;
  readonly support: MinecraftBasePosition;
  readonly face: MinecraftBaseFace;
  readonly expectedPlacedBlock?: string;
  readonly timeoutMs?: number;
}

export interface MinecraftMoveStepInput {
  readonly direction: MinecraftBaseDirection;
  readonly distance: number;
  readonly maxDurationMs?: number;
  readonly timeoutMs?: number;
}

export class MinecraftBaseTemplateInputError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(`${field}: ${message}`);
    this.name = "MinecraftBaseTemplateInputError";
    this.field = field;
  }
}

const FACES: readonly MinecraftBaseFace[] = [
  "up",
  "down",
  "north",
  "south",
  "east",
  "west",
];
const DIRECTIONS: readonly MinecraftBaseDirection[] = [
  "N",
  "NE",
  "E",
  "SE",
  "S",
  "SW",
  "W",
  "NW",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function inputFail(field: string, message: string): never {
  throw new MinecraftBaseTemplateInputError(field, message);
}

function readObject(
  value: unknown,
  field: string,
  allowed: readonly string[],
  required: readonly string[]
): Record<string, unknown> {
  if (!isRecord(value)) inputFail(field, "must be an object");
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) inputFail(`${field}.${key}`, "is not a supported input");
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) inputFail(`${field}.${key}`, "is required");
  }
  return value;
}

function readPosition(value: unknown, field: string): MinecraftBasePosition {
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

function readRequiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    inputFail(field, "must be a non-empty string");
  }
  return value;
}

function readOptionalString(
  value: unknown,
  field: string
): string | undefined {
  if (value === undefined) return undefined;
  return readRequiredString(value, field);
}

function readOptionalInteger(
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

function readFiniteNumber(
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

/** Strict shape/range check; unknown fields are rejected. */
export function readMinecraftBlockMineInput(
  inputs: Readonly<Record<string, unknown>>
): MinecraftBlockMineInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["position", "expectedBlock", "expectedStateId", "tool", "timeoutMs"],
    ["position"]
  );
  const tool =
    raw.tool === undefined
      ? undefined
      : (() => {
          const rawTool = readObject(
            raw.tool,
            "inputs.tool",
            ["item", "inventorySlot"],
            ["item"]
          );
          return {
            item: readRequiredString(rawTool.item, "inputs.tool.item"),
            ...(rawTool.inventorySlot === undefined
              ? {}
              : {
                  inventorySlot: readOptionalInteger(
                    rawTool.inventorySlot,
                    "inputs.tool.inventorySlot",
                    0,
                    45
                  )!,
                }),
          };
        })();
  const expectedBlock = readOptionalString(
    raw.expectedBlock,
    "inputs.expectedBlock"
  );
  const expectedStateId = readOptionalInteger(
    raw.expectedStateId,
    "inputs.expectedStateId",
    0,
    Number.MAX_SAFE_INTEGER
  );
  const timeoutMs = readOptionalInteger(
    raw.timeoutMs,
    "inputs.timeoutMs",
    1,
    30_000
  );
  return {
    position: readPosition(raw.position, "inputs.position"),
    ...(expectedBlock === undefined ? {} : { expectedBlock }),
    ...(expectedStateId === undefined ? {} : { expectedStateId }),
    ...(tool === undefined ? {} : { tool }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

export function readMinecraftBlockPlaceInput(
  inputs: Readonly<Record<string, unknown>>
): MinecraftBlockPlaceInput {
  const raw = readObject(
    inputs,
    "inputs",
    [
      "position",
      "item",
      "inventorySlot",
      "support",
      "face",
      "expectedPlacedBlock",
      "timeoutMs",
    ],
    ["position", "item", "support", "face"]
  );
  const item = readRequiredString(raw.item, "inputs.item");
  if (!FACES.includes(raw.face as MinecraftBaseFace)) {
    inputFail("inputs.face", `must be one of ${FACES.join(", ")}`);
  }
  const inventorySlot = readOptionalInteger(
    raw.inventorySlot,
    "inputs.inventorySlot",
    0,
    45
  );
  const expectedPlacedBlock = readOptionalString(
    raw.expectedPlacedBlock,
    "inputs.expectedPlacedBlock"
  );
  const timeoutMs = readOptionalInteger(
    raw.timeoutMs,
    "inputs.timeoutMs",
    1,
    10_000
  );
  return {
    position: readPosition(raw.position, "inputs.position"),
    item,
    support: readPosition(raw.support, "inputs.support"),
    face: raw.face as MinecraftBaseFace,
    ...(inventorySlot === undefined ? {} : { inventorySlot }),
    ...(expectedPlacedBlock === undefined ? {} : { expectedPlacedBlock }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

export function readMinecraftMoveStepInput(
  inputs: Readonly<Record<string, unknown>>
): MinecraftMoveStepInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["direction", "distance", "maxDurationMs", "timeoutMs"],
    ["direction", "distance"]
  );
  if (!DIRECTIONS.includes(raw.direction as MinecraftBaseDirection)) {
    inputFail("inputs.direction", `must be one of ${DIRECTIONS.join(", ")}`);
  }
  const maxDurationMs = readOptionalInteger(
    raw.maxDurationMs,
    "inputs.maxDurationMs",
    100,
    5_000
  );
  const timeoutMs = readOptionalInteger(
    raw.timeoutMs,
    "inputs.timeoutMs",
    1,
    8_000
  );
  return {
    direction: raw.direction as MinecraftBaseDirection,
    distance: readFiniteNumber(raw.distance, "inputs.distance", 0.25, 8),
    ...(maxDurationMs === undefined ? {} : { maxDurationMs }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

function validationOf(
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
      };
    }
    throw error;
  }
}

function readObservedBlock(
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

function readSelfPosition(
  receipt: MinecraftActionResult
): Record<string, unknown> | undefined {
  for (const effect of receipt.observedEffects) {
    if (effect.kind !== "self.position") continue;
    if (isRecord(effect.observed)) return effect.observed;
  }
  return undefined;
}

function optional<T>(value: T | undefined, key: string): Record<string, T> {
  return value === undefined ? {} : { [key]: value };
}

/**
 * The stable part every Base output carries: request admission, start and the
 * effect-boundary fact are separate from completion, and the receipt's
 * evidence refs stay attached.
 */
function requestOutput(receipt: MinecraftActionResult): Record<string, unknown> {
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

function outputForMine(
  receipt: MinecraftActionResult,
  input: MinecraftBlockMineInput
): Record<string, unknown> {
  const cell = `${input.position.x},${input.position.y},${input.position.z}`;
  return {
    ...requestOutput(receipt),
    position: input.position,
    ...optional(input.expectedBlock, "expectedBlock"),
    ...optional(readObservedBlock(receipt, cell), "observedBlock"),
    ...optional(receipt.stopReason ?? undefined, "stopReason"),
  };
}

function outputForPlace(
  receipt: MinecraftActionResult,
  input: MinecraftBlockPlaceInput
): Record<string, unknown> {
  const cell = `${input.position.x},${input.position.y},${input.position.z}`;
  const change = receipt.resourceChanges.find(
    (entry) => entry.item === input.item
  );
  const consumed =
    change === undefined || change.delta === null
      ? undefined
      : Math.max(0, -change.delta);
  return {
    ...requestOutput(receipt),
    position: input.position,
    item: input.item,
    ...optional(readObservedBlock(receipt, cell), "placedBlock"),
    ...optional(consumed, "consumed"),
    ...optional(receipt.stopReason ?? undefined, "stopReason"),
  };
}

function outputForStep(
  receipt: MinecraftActionResult,
  input: MinecraftMoveStepInput
): Record<string, unknown> {
  const observed = readSelfPosition(receipt);
  const end = observed?.end;
  const position =
    isRecord(end) &&
    typeof end.x === "number" &&
    typeof end.y === "number" &&
    typeof end.z === "number"
      ? { x: end.x, y: end.y, z: end.z }
      : undefined;
  return {
    ...requestOutput(receipt),
    requestedDistance: input.distance,
    ...optional(receipt.stopReason ?? undefined, "stopReason"),
    ...optional(
      typeof observed?.travelled === "number" ? observed.travelled : undefined,
      "travelled"
    ),
    ...optional(
      typeof observed?.progress === "number" ? observed.progress : undefined,
      "progress"
    ),
    ...optional(
      typeof observed?.lateral === "number" ? observed.lateral : undefined,
      "lateral"
    ),
    ...optional(position, "position"),
  };
}

const GRANT_AUTHORIZATION = [
  "L4 admission must grant the exact SkillRef before dispatch; the adapter does not read an authorization flag from inputs.",
] as const;

const LEDGER_RECOVERY = [
  "Read the durable B06 operation record by the exact L4 operationId; a recorded result is returned as-is.",
  "An unknown operation is never replayed by the adapter.",
] as const;

const SHARED_CANCELLATION = [
  "An AbortSignal is a cancellation request, not proof that the action stopped.",
  "The adapter reports cancelled only after the action stopped and the effect boundary was read; an unreadable boundary stays unknown.",
] as const;

export function createMinecraftBaseTemplates(
  body: MinecraftBaseTemplateBody
): readonly MinecraftBaseTemplate[] {
  if (body === null || typeof body !== "object" || body.actions === undefined) {
    throw new TypeError("a body with the B05 action port is required");
  }
  const { actions } = body;

  const mine: MinecraftBaseTemplate = {
    bindingKey: "minecraft-mineflayer/base/dig_block",
    implementationId: "minecraft.base.dig_block",
    implementationVersion: "1.0.0",
    operationName: "Mine one exact block",
    preconditions: [
      "the target cell is loaded and its block identity is readable",
      "when expectedBlock or expectedStateId is supplied, the observed block matches it before digging",
      "the block is diggable and within the adapter's reach limit",
      "when tool is supplied, the exact item and optional slot exist; the adapter equips only that item",
    ],
    effects: [
      {
        effectKey: "block:edit",
        description: "one block identity change at the exact target cell",
      },
    ],
    inputConstraints: {
      position: "integer x/y/z",
      expectedBlock: "observed block name",
      expectedStateId: "non-negative integer",
      tool: "item name plus optional 0–45 slot",
      timeoutMs: "1–30000 ms",
    },
    authorization: GRANT_AUTHORIZATION,
    evidence: [
      "the B05 action receipt bound to the exact target cell",
      "before and after block identity readback",
      "the durable B06 operation record keyed by the L4 operationId",
    ],
    statusSemantics: [
      {
        status: "completed",
        meaning:
          "the post-dig readback no longer contains the original block and the change is attributed to the exact target cell",
      },
      {
        status: "rejected",
        meaning:
          "no write was dispatched: invalid input, unloaded or unreadable target, target mismatch, out of reach or unbreakable",
      },
      {
        status: "failed",
        meaning:
          "a dig was attempted or the target was read back, but the requested removal was not confirmed; the receipt carries the stop reason",
      },
      {
        status: "cancelled",
        meaning:
          "cancellation stopped the action and the readback did not confirm a removal",
      },
      {
        status: "unknown",
        meaning:
          "the post-state could not be read or a non-air replacement appeared; the operation is never replayed",
      },
    ],
    partialEvidenceSemantics:
      "An interrupted or cancelled dig with an unreadable post-state stays unknown; missing consumption is never treated as zero.",
    cancellation: SHARED_CANCELLATION,
    recovery: LEDGER_RECOVERY,
    validateInputs: (inputs) => validationOf(() => readMinecraftBlockMineInput(inputs)),
    declareEffects: (inputs) => {
      try {
        readMinecraftBlockMineInput(inputs);
        return [{ effectKey: "block:edit", amount: 1 }];
      } catch (error) {
        // Malformed data is rejected by validateInputs with a coded result.
        // A non-input error is a defect and must not be hidden as "no effects".
        if (error instanceof MinecraftBaseTemplateInputError) return [];
        throw error;
      }
    },
    async invoke(request) {
      const input = readMinecraftBlockMineInput(request.inputs);
      const receipt = await actions.mineCell({
        position: input.position,
        ...(input.expectedBlock === undefined
          ? {}
          : { expectedBlock: input.expectedBlock }),
        ...(input.expectedStateId === undefined
          ? {}
          : { expectedStateId: input.expectedStateId }),
        ...(input.tool === undefined ? {} : { tool: input.tool }),
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      return Object.freeze({
        receipt,
        output: outputForMine(receipt, input),
      });
    },
  };

  const place: MinecraftBaseTemplate = {
    bindingKey: "minecraft-mineflayer/base/place_block",
    implementationId: "minecraft.base.place_block",
    implementationVersion: "1.0.0",
    operationName: "Place one exact block",
    preconditions: [
      "the target cell is loaded, readable and replaceable",
      "the support cell is loaded, readable and solid",
      "the supplied support face touches the target cell",
      "the supplied item and optional slot exist in the inventory",
      "the target cell is within the adapter's interaction reach and does not overlap the body",
    ],
    effects: [
      {
        effectKey: "block:edit",
        description: "one block identity change at the exact target cell",
      },
      {
        effectKey: "item:<item>",
        description:
          "the number of the supplied item that left the inventory, measured by readback",
      },
    ],
    inputConstraints: {
      position: "integer x/y/z",
      item: "inventory item name",
      inventorySlot: "0–45",
      support: "integer x/y/z",
      face: "up | down | north | south | east | west",
      expectedPlacedBlock: "observed block name",
      timeoutMs: "1–10000 ms",
    },
    authorization: GRANT_AUTHORIZATION,
    evidence: [
      "the B05 action receipt bound to the exact target cell, support and face",
      "before and after block identity readback",
      "the inventory delta readback for the supplied item",
      "the durable B06 operation record keyed by the L4 operationId",
    ],
    statusSemantics: [
      {
        status: "completed",
        meaning:
          "the target cell now holds the placed block, the expected block matches when supplied, and item consumption was measured",
      },
      {
        status: "rejected",
        meaning:
          "no write was dispatched: invalid input, support/face mismatch, unloaded or unreadable cells, occupied target, non-solid support, out of reach or body overlap",
      },
      {
        status: "failed",
        meaning:
          "placement was attempted but the target block did not change; the receipt carries the stop reason",
      },
      {
        status: "cancelled",
        meaning:
          "cancellation stopped the placement and the readback did not confirm a change",
      },
      {
        status: "unknown",
        meaning:
          "the post-state or inventory could not be read, or the placed identity did not match the expectation; consumption is not assumed to be zero",
      },
    ],
    partialEvidenceSemantics:
      "A visible block change with an unreadable or stale inventory keeps the effect boundary unknown; item consumption is never reported as zero.",
    cancellation: SHARED_CANCELLATION,
    recovery: LEDGER_RECOVERY,
    validateInputs: (inputs) =>
      validationOf(() => readMinecraftBlockPlaceInput(inputs)),
    declareEffects: (inputs) => {
      try {
        const input = readMinecraftBlockPlaceInput(inputs);
        return [
          { effectKey: "block:edit", amount: 1 },
          { effectKey: `item:${input.item}`, amount: 1 },
        ];
      } catch (error) {
        // Malformed data is rejected by validateInputs with a coded result.
        // A non-input error is a defect and must not be hidden as "no effects".
        if (error instanceof MinecraftBaseTemplateInputError) return [];
        throw error;
      }
    },
    async invoke(request) {
      const input = readMinecraftBlockPlaceInput(request.inputs);
      const receipt = await actions.placeCell({
        position: input.position,
        item: input.item,
        support: input.support,
        face: input.face,
        ...(input.inventorySlot === undefined
          ? {}
          : { inventorySlot: input.inventorySlot }),
        ...(input.expectedPlacedBlock === undefined
          ? {}
          : { expectedPlacedBlock: input.expectedPlacedBlock }),
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      return Object.freeze({
        receipt,
        output: outputForPlace(receipt, input),
      });
    },
  };

  const step: MinecraftBaseTemplate = {
    bindingKey: "minecraft-mineflayer/base/step",
    implementationId: "minecraft.base.step",
    implementationVersion: "1.0.0",
    operationName: "Take one bounded ground step",
    preconditions: [
      "the body is grounded and not riding a vehicle",
      "the body position is readable",
      "each observed step checks for lava/fire hazards and an unloaded or unsupported block ahead",
      "the distance is between 0.25 and 8 blocks and the control time is bounded",
    ],
    effects: [],
    inputConstraints: {
      direction: "N | NE | E | SE | S | SW | W | NW",
      distance: "0.25–8 blocks",
      maxDurationMs: "100–5000 ms",
      timeoutMs: "1–8000 ms",
    },
    authorization: GRANT_AUTHORIZATION,
    evidence: [
      "the B05 action receipt with start and end position readback",
      "the measured forward progress, lateral offset and end support block",
      "the control release report",
      "the durable B06 operation record keyed by the L4 operationId",
    ],
    statusSemantics: [
      {
        status: "completed",
        meaning:
          "forward progress reached the requested distance within tolerance, lateral deviation stayed bounded and the body ended grounded on a known support",
      },
      {
        status: "rejected",
        meaning:
          "no control was pressed: invalid input, unreadable position, body not grounded or riding a vehicle",
      },
      {
        status: "failed",
        meaning:
          "the step stopped early because of a hazard, edge, unloaded terrain, blockage, time limit or lateral deviation; the measured progress is reported",
      },
      {
        status: "cancelled",
        meaning:
          "cancellation stopped the step before measurable progress",
      },
      {
        status: "unknown",
        meaning:
          "the final position, support or grounded state could not be read, or a control release was unconfirmed",
      },
    ],
    partialEvidenceSemantics:
      "A step with measurable progress but no confirmed arrival is partial evidence, not arrival; an unreadable final state stays unknown.",
    cancellation: SHARED_CANCELLATION,
    recovery: LEDGER_RECOVERY,
    validateInputs: (inputs) => validationOf(() => readMinecraftMoveStepInput(inputs)),
    declareEffects: () => [],
    async invoke(request) {
      const input = readMinecraftMoveStepInput(request.inputs);
      const receipt = await actions.moveStep({
        direction: input.direction,
        distance: input.distance,
        ...(input.maxDurationMs === undefined
          ? {}
          : { maxDurationMs: input.maxDurationMs }),
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      return Object.freeze({
        receipt,
        output: outputForStep(receipt, input),
      });
    },
  };

  return Object.freeze([mine, place, step]);
}
