/**
 * Base templates for the remaining B05/B07 action primitives.
 *
 * Each template validates a closed input shape, dispatches exactly one bounded
 * action through the owner's action port, and projects the action receipt into
 * a stable domain output. Nothing here chooses a target, item, slot, price,
 * route, replacement tool or follow-up action.
 */

import type { AdapterEffectDeclaration } from "@ludensagent/execution/contracts";

import { DEFLECT_DEFAULT_INTERCEPT_DISTANCE, DEFLECT_MAX_INTERCEPT_DISTANCE } from "../actions/deflect-guard.ts";
import { validateChatSendMessage } from "../actions/primitives.ts";
import type {
  MinecraftActionPort,
  MinecraftActionResult,
  MinecraftShieldGuardActionRequest,
  MinecraftDeflectGuardActionRequest,
} from "../actions/types.ts";
import type {
  MinecraftBaseActionOutcome,
  MinecraftBaseActionRequest,
} from "../operations/port.ts";
import type { MinecraftCapabilities } from "../capabilities/types.ts";
import {
  capabilityReceipt,
  unavailableReceipt,
  type CapabilityEnvironment,
  type CapabilityResultView,
} from "./capability-receipt.ts";
import type { MinecraftBaseTemplate } from "./templates.ts";
import {
  DIRECTIONS,
  MinecraftBaseTemplateInputError,
  inputFail,
  isRecord,
  optional,
  readArray,
  readContainer,
  readFiniteNumber,
  readInteger,
  readItemConstraint,
  readObject,
  readOptionalBoolean,
  readOptionalInteger,
  readOptionalString,
  readPosition,
  readEnumString,
  readRequiredString,
  readSlotRef,
  readVec3,
  requestOutput,
  validationOf,
  type MinecraftBaseDirection,
  type MinecraftBasePosition,
  type MinecraftContainerInput,
  type MinecraftItemConstraintInput,
  type MinecraftSlotRefInput,
  readEntityId,
} from "./input.ts";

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

type StatusSemantic = MinecraftBaseTemplate["statusSemantics"][number];

function standardStatusSemantics(noun: string): readonly StatusSemantic[] {
  return [
    {
      status: "completed",
      meaning: `the action receipt reports completion for the exact caller-supplied ${noun}`,
    },
    {
      status: "rejected",
      meaning:
        "no SDK action was dispatched: invalid input, unreadable target, stale window or a precondition failed",
    },
    {
      status: "failed",
      meaning:
        "the SDK call was attempted but the requested ${noun} effect was not confirmed; the receipt carries the stop reason",
    },
    {
      status: "cancelled",
      meaning:
        "cancellation stopped the action and the readback did not confirm a change",
    },
    {
      status: "unknown",
      meaning:
        "the post-state could not be read after dispatch; the operation is never replayed",
    },
  ];
}

interface ActionTemplateSpec<I> {
  readonly bindingKey: string;
  readonly implementationId: string;
  readonly implementationVersion?: string;
  readonly operationName: string;
  readonly noun: string;
  readonly preconditions: readonly string[];
  readonly inputConstraints: Readonly<Record<string, string>>;
  readonly evidence: readonly string[];
  readonly effects?: readonly { effectKey: string; description: string }[];
  readonly read: (inputs: Readonly<Record<string, unknown>>) => I;
  readonly invoke: (
    input: I,
    request: MinecraftBaseActionRequest,
    actions: MinecraftActionPort
  ) => Promise<MinecraftActionResult>;
  readonly output: (
    input: I,
    receipt: MinecraftActionResult
  ) => Record<string, unknown>;
  readonly declareEffects?: (
    input: I
  ) => readonly AdapterEffectDeclaration[];
}

function actionTemplate<I>(
  actions: MinecraftActionPort,
  spec: ActionTemplateSpec<I>
): MinecraftBaseTemplate {
  return {
    bindingKey: spec.bindingKey,
    implementationId: spec.implementationId,
    implementationVersion: spec.implementationVersion ?? "1.0.0",
    operationName: spec.operationName,
    preconditions: spec.preconditions,
    effects: spec.effects ?? [],
    inputConstraints: spec.inputConstraints,
    authorization: GRANT_AUTHORIZATION,
    evidence: spec.evidence,
    statusSemantics: standardStatusSemantics(spec.noun),
    partialEvidenceSemantics:
      "A dispatched action with an unreadable post-state stays unknown; missing consumption or progress is never reported as zero.",
    cancellation: SHARED_CANCELLATION,
    recovery: LEDGER_RECOVERY,
    validateInputs: (inputs) => validationOf(() => spec.read(inputs)),
    declareEffects: (inputs) => {
      try {
        const input = spec.read(inputs);
        return spec.declareEffects?.(input) ?? [];
      } catch (error) {
        if (error instanceof MinecraftBaseTemplateInputError) return [];
        throw error;
      }
    },
    async invoke(request): Promise<MinecraftBaseActionOutcome> {
      const input = spec.read(request.inputs);
      const receipt = await spec.invoke(input, request, actions);
      return Object.freeze({
        receipt,
        output: Object.freeze({
          ...requestOutput(receipt),
          ...optional(receipt.stopReason ?? undefined, "stopReason"),
          ...optional(receipt.summary, "summary"),
          ...spec.output(input, receipt),
        }),
      });
    },
  };
}

function signalOf(
  request: MinecraftBaseActionRequest
): { readonly signal?: AbortSignal } {
  return request.signal === undefined ? {} : { signal: request.signal };
}

const TIMEOUT = (maximum: number): string => `1–${maximum} ms`;

/* ------------------------------------------------------------------- look */

interface LookInput {
  readonly yaw?: number;
  readonly direction?: MinecraftBaseDirection;
  readonly target?: MinecraftBasePosition;
  readonly pitch?: number;
  readonly timeoutMs?: number;
}

function readLookInput(inputs: Readonly<Record<string, unknown>>): LookInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["yaw", "direction", "target", "pitch", "timeoutMs"],
    []
  );
  const hasYaw = raw.yaw !== undefined;
  const hasDirection = raw.direction !== undefined;
  const hasTarget = raw.target !== undefined;
  const selectorCount = Number(hasYaw) + Number(hasDirection) + Number(hasTarget);
  if (selectorCount !== 1) {
    inputFail("inputs", "provide exactly one of yaw, direction, or target");
  }
  if (hasTarget && raw.pitch !== undefined) {
    inputFail("inputs.pitch", "cannot be combined with target (target sets both yaw and pitch)");
  }
  return {
    ...(hasYaw
      ? { yaw: readFiniteNumber(raw.yaw, "inputs.yaw", -Math.PI * 4, Math.PI * 4) }
      : {}),
    ...(hasDirection
      ? {
          direction: readEnumString(
            raw.direction,
            "inputs.direction",
            DIRECTIONS
          ) as MinecraftBaseDirection,
        }
      : {}),
    ...(hasTarget ? { target: readVec3(raw.target, "inputs.target") } : {}),
    ...(raw.pitch === undefined
      ? {}
      : {
          pitch: readFiniteNumber(
            raw.pitch,
            "inputs.pitch",
            -Math.PI / 2,
            Math.PI / 2
          ),
        }),
    ...(raw.timeoutMs === undefined
      ? {}
      : { timeoutMs: readInteger(raw.timeoutMs, "inputs.timeoutMs", 1, 8_000) }),
  };
}

/* ------------------------------------------------------------- press keys */

const CONTROL_KEYS = [
  "forward",
  "back",
  "left",
  "right",
  "jump",
  "sprint",
  "sneak",
] as const;

interface PressKeysInput {
  readonly keys: Readonly<Record<string, boolean>>;
  readonly durationMs: number;
  readonly timeoutMs?: number;
}

function readPressKeysInput(
  inputs: Readonly<Record<string, unknown>>
): PressKeysInput {
  const raw = readObject(inputs, "inputs", ["keys", "durationMs", "timeoutMs"], [
    "keys",
    "durationMs",
  ]);
  const keys = readObject(raw.keys, "inputs.keys", CONTROL_KEYS, []);
  const pressed = Object.fromEntries(
    CONTROL_KEYS.flatMap((key) => {
      const value = readOptionalBoolean(keys[key], `inputs.keys.${key}`);
      return value === undefined ? [] : [[key, value]];
    })
  );
  if (!Object.values(pressed).some((value) => value === true)) {
    inputFail("inputs.keys", "at least one key must be true");
  }
  return {
    keys: pressed,
    durationMs: readInteger(raw.durationMs, "inputs.durationMs", 50, 10_000),
    ...(raw.timeoutMs === undefined
      ? {}
      : { timeoutMs: readInteger(raw.timeoutMs, "inputs.timeoutMs", 1, 12_000) }),
  };
}

/* ---------------------------------------------------------- walk waypoints */

interface WalkWaypointsInput {
  readonly waypoints: readonly MinecraftBasePosition[];
  readonly allowStepUp?: boolean;
  readonly allowStepDown?: boolean;
  readonly maxDurationMs?: number;
  readonly timeoutMs?: number;
}

function readWalkWaypointsInput(
  inputs: Readonly<Record<string, unknown>>
): WalkWaypointsInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["waypoints", "allowStepUp", "allowStepDown", "maxDurationMs", "timeoutMs"],
    ["waypoints"]
  );
  // Absolute feet positions: the bounded walk primitive accepts continuous
  // decimals, so the Skill entry must not reject them.
  const waypoints = readArray(raw.waypoints, "inputs.waypoints", 1, 16).map(
    (entry, index) => readVec3(entry, `inputs.waypoints[${index}]`)
  );
  return {
    waypoints,
    ...optional(readOptionalBoolean(raw.allowStepUp, "inputs.allowStepUp"), "allowStepUp"),
    ...optional(readOptionalBoolean(raw.allowStepDown, "inputs.allowStepDown"), "allowStepDown"),
    ...(raw.maxDurationMs === undefined
      ? {}
      : {
          maxDurationMs: readInteger(
            raw.maxDurationMs,
            "inputs.maxDurationMs",
            100,
            5_000
          ),
        }),
    ...(raw.timeoutMs === undefined
      ? {}
      : { timeoutMs: readInteger(raw.timeoutMs, "inputs.timeoutMs", 1, 8_000) }),
  };
}

/* ---------------------------------------------------------------- interact */

type InteractTargetInput =
  | { readonly kind: "block"; readonly position: MinecraftBasePosition; readonly expectedBlock?: string }
  | { readonly kind: "entity"; readonly entityId: number; readonly expectedName?: string };

interface InteractInput {
  readonly target: InteractTargetInput;
  readonly item: string | null;
  readonly inventorySlot?: number;
  readonly timeoutMs?: number;
}

function readInteractInput(
  inputs: Readonly<Record<string, unknown>>
): InteractInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["target", "item", "emptyHand", "inventorySlot", "timeoutMs"],
    ["target"]
  );
  const target = readObject(
    raw.target,
    "inputs.target",
    ["kind", "position", "expectedBlock", "entityId", "expectedName"],
    ["kind"]
  );
  const emptyHand = readOptionalBoolean(raw.emptyHand, "inputs.emptyHand");
  const item = readOptionalString(raw.item, "inputs.item");
  if ((item === undefined) === (emptyHand !== true)) {
    inputFail("inputs.item", "supply exactly one of item or emptyHand=true");
  }
  const timeoutMs = raw.timeoutMs === undefined
    ? undefined
    : readInteger(raw.timeoutMs, "inputs.timeoutMs", 1, 10_000);
  if (target.kind === "block") {
    return {
      target: {
        kind: "block",
        position: readPosition(target.position, "inputs.target.position"),
        ...(target.expectedBlock === undefined
          ? {}
          : {
              expectedBlock: readRequiredString(
                target.expectedBlock,
                "inputs.target.expectedBlock"
              ),
            }),
      },
      item: emptyHand === true ? null : item!,
      ...(raw.inventorySlot === undefined
        ? {}
        : {
            inventorySlot: readInteger(
              raw.inventorySlot,
              "inputs.inventorySlot",
              0,
              45
            ),
          }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    };
  }
  if (target.kind === "entity") {
    return {
      target: {
        kind: "entity",
        entityId: readEntityId(target.entityId, "inputs.target.entityId"),
        ...(target.expectedName === undefined
          ? {}
          : {
              expectedName: readRequiredString(
                target.expectedName,
                "inputs.target.expectedName"
              ),
            }),
      },
      item: emptyHand === true ? null : item!,
      ...(raw.inventorySlot === undefined
        ? {}
        : {
            inventorySlot: readInteger(
              raw.inventorySlot,
              "inputs.inventorySlot",
              0,
              45
            ),
          }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    };
  }
  return inputFail("inputs.target.kind", "must be block or entity");
}

/* ---------------------------------------------------------------- use item */

interface UseItemInput {
  readonly item: string;
  readonly inventorySlot?: number;
  readonly target:
    | { readonly kind: "self" }
    | {
        readonly kind: "block";
        readonly position: MinecraftBasePosition;
        readonly expectedBlock?: string;
      };
  readonly timeoutMs?: number;
}

function readUseItemInput(
  inputs: Readonly<Record<string, unknown>>
): UseItemInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["item", "inventorySlot", "target", "timeoutMs"],
    ["item", "target"]
  );
  const target = readObject(
    raw.target,
    "inputs.target",
    ["kind", "position", "expectedBlock"],
    ["kind"]
  );
  const parsedTarget =
    target.kind === "self"
      ? ({ kind: "self" } as const)
      : target.kind === "block"
        ? {
            kind: "block" as const,
            position: readPosition(target.position, "inputs.target.position"),
            ...(target.expectedBlock === undefined
              ? {}
              : {
                  expectedBlock: readRequiredString(
                    target.expectedBlock,
                    "inputs.target.expectedBlock"
                  ),
                }),
          }
        : inputFail("inputs.target.kind", "must be self or block");
  return {
    item: readRequiredString(raw.item, "inputs.item"),
    target: parsedTarget,
    ...(raw.inventorySlot === undefined
      ? {}
      : {
          inventorySlot: readInteger(
            raw.inventorySlot,
            "inputs.inventorySlot",
            0,
            45
          ),
        }),
    ...(raw.timeoutMs === undefined
      ? {}
      : { timeoutMs: readInteger(raw.timeoutMs, "inputs.timeoutMs", 1, 10_000) }),
  };
}

/* ----------------------------------------------------------- use item hold */

interface UseItemHoldInput {
  readonly item: string;
  readonly inventorySlot?: number;
  readonly hand?: "main" | "off-hand";
  readonly durationMs: number;
  readonly timeoutMs?: number;
}

function readUseItemHoldInput(
  inputs: Readonly<Record<string, unknown>>
): UseItemHoldInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["item", "inventorySlot", "hand", "durationMs", "timeoutMs"],
    ["item", "durationMs"]
  );
  const hand =
    raw.hand === undefined
      ? undefined
      : (readEnumString(raw.hand, "inputs.hand", ["main", "off-hand"]) as
          | "main"
          | "off-hand");
  return {
    item: readRequiredString(raw.item, "inputs.item"),
    durationMs: readInteger(raw.durationMs, "inputs.durationMs", 50, 30_000),
    ...(raw.inventorySlot === undefined
      ? {}
      : {
          inventorySlot: readInteger(
            raw.inventorySlot,
            "inputs.inventorySlot",
            0,
            45
          ),
        }),
    ...(hand === undefined ? {} : { hand }),
    ...(raw.timeoutMs === undefined
      ? {}
      : { timeoutMs: readInteger(raw.timeoutMs, "inputs.timeoutMs", 1, 32_000) }),
  };
}

/* ------------------------------------------------------------- hit entity */

interface HitEntityInput {
  readonly entityId: number;
  readonly expectedName?: string;
  readonly timeoutMs?: number;
}

function readHitEntityInput(
  inputs: Readonly<Record<string, unknown>>
): HitEntityInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["entityId", "expectedName", "timeoutMs"],
    ["entityId"]
  );
  return {
    entityId: readEntityId(raw.entityId, "inputs.entityId"),
    ...(raw.expectedName === undefined
      ? {}
      : {
          expectedName: readRequiredString(
            raw.expectedName,
            "inputs.expectedName"
          ),
        }),
    ...(raw.timeoutMs === undefined
      ? {}
      : { timeoutMs: readInteger(raw.timeoutMs, "inputs.timeoutMs", 1, 5_000) }),
  };
}

/* ------------------------------------------------------------------ equip */

interface EquipInput {
  readonly item: string;
  readonly destination: string;
  readonly inventorySlot?: number;
  readonly timeoutMs?: number;
}

const EQUIPMENT_DESTINATIONS = [
  "hand",
  "off-hand",
  "head",
  "torso",
  "legs",
  "feet",
] as const;

function readEquipInput(
  inputs: Readonly<Record<string, unknown>>
): EquipInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["item", "destination", "inventorySlot", "timeoutMs"],
    ["item", "destination"]
  );
  if (!EQUIPMENT_DESTINATIONS.includes(raw.destination as never)) {
    inputFail(
      "inputs.destination",
      `must be one of ${EQUIPMENT_DESTINATIONS.join(", ")}`
    );
  }
  const item = readRequiredString(raw.item, "inputs.item");
  if (item === "empty" && raw.destination !== "hand" && raw.inventorySlot !== undefined) {
    inputFail("inputs.inventorySlot", "applies only to destination hand when item is empty");
  }
  const inventorySlot = readOptionalInteger(
    raw.inventorySlot, "inputs.inventorySlot", item === "empty" ? 36 : 0, item === "empty" ? 44 : 45
  );
  return {
    item,
    destination: raw.destination as string,
    ...(inventorySlot === undefined ? {} : { inventorySlot }),
    ...(raw.timeoutMs === undefined
      ? {}
      : { timeoutMs: readInteger(raw.timeoutMs, "inputs.timeoutMs", 1, 5_000) }),
  };
}

/* --------------------------------------------------------------- dismount */

interface DismountInput {
  readonly timeoutMs?: number;
  readonly recover?: boolean;
  readonly recoverTimeoutMs?: number;
}

function readDismountInput(
  inputs: Readonly<Record<string, unknown>>
): DismountInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["timeoutMs", "recover", "recoverTimeoutMs"],
    []
  );
  return {
    ...(raw.timeoutMs === undefined
      ? {}
      : { timeoutMs: readInteger(raw.timeoutMs, "inputs.timeoutMs", 1, 5_000) }),
    ...(raw.recover === undefined
      ? {}
      : { recover: readOptionalBoolean(raw.recover, "inputs.recover")! }),
    ...(raw.recoverTimeoutMs === undefined
      ? {}
      : {
          recoverTimeoutMs: readInteger(
            raw.recoverTimeoutMs,
            "inputs.recoverTimeoutMs",
            1_000,
            15_000
          ),
        }),
  };
}

/* ---------------------------------------------------------------- respawn */

interface RespawnInput {
  readonly timeoutMs?: number;
}

function readRespawnInput(
  inputs: Readonly<Record<string, unknown>>
): RespawnInput {
  const raw = readObject(inputs, "inputs", ["timeoutMs"], []);
  return raw.timeoutMs === undefined
    ? {}
    : { timeoutMs: readInteger(raw.timeoutMs, "inputs.timeoutMs", 1, 15_000) };
}

/* ----------------------------------------------------------- window click */

interface WindowClickInput {
  readonly slot: MinecraftSlotRefInput;
  readonly button: number;
  readonly mode: number;
  readonly expectedItem?: MinecraftItemConstraintInput;
  readonly timeoutMs?: number;
}

function readWindowClickInput(
  inputs: Readonly<Record<string, unknown>>
): WindowClickInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["slot", "button", "mode", "expectedItem", "timeoutMs"],
    ["slot", "button", "mode"]
  );
  return {
    slot: readSlotRef(raw.slot, "inputs.slot"),
    button: readInteger(raw.button, "inputs.button", 0, 1),
    mode: readInteger(raw.mode, "inputs.mode", 0, 4),
    ...(raw.expectedItem === undefined
      ? {}
      : {
          expectedItem: readItemConstraint(
            raw.expectedItem,
            "inputs.expectedItem"
          ),
        }),
    ...(raw.timeoutMs === undefined
      ? {}
      : { timeoutMs: readInteger(raw.timeoutMs, "inputs.timeoutMs", 1, 10_000) }),
  };
}

/* --------------------------------------------------------------- transfer */

interface TransferInput {
  readonly source: MinecraftSlotRefInput;
  readonly destination: MinecraftSlotRefInput;
  readonly count: number;
  readonly item?: MinecraftItemConstraintInput;
  readonly container?: MinecraftContainerInput;
  readonly cursorReturnSlot?: MinecraftSlotRefInput;
  readonly closeContainer?: boolean;
  readonly timeoutMs?: number;
}

function readTransferInput(
  inputs: Readonly<Record<string, unknown>>
): TransferInput {
  const raw = readObject(
    inputs,
    "inputs",
    [
      "source",
      "destination",
      "count",
      "item",
      "container",
      "cursorReturnSlot",
      "closeContainer",
      "timeoutMs",
    ],
    ["source", "destination", "count"]
  );
  return {
    source: readSlotRef(raw.source, "inputs.source"),
    destination: readSlotRef(raw.destination, "inputs.destination"),
    count: readInteger(raw.count, "inputs.count", 1, 64 * 64),
    ...(raw.item === undefined
      ? {}
      : { item: readItemConstraint(raw.item, "inputs.item") }),
    ...(raw.container === undefined
      ? {}
      : { container: readContainer(raw.container, "inputs.container") }),
    ...(raw.cursorReturnSlot === undefined
      ? {}
      : {
          cursorReturnSlot: readSlotRef(
            raw.cursorReturnSlot,
            "inputs.cursorReturnSlot"
          ),
        }),
    ...(raw.closeContainer === undefined
      ? {}
      : {
          closeContainer: readOptionalBoolean(
            raw.closeContainer,
            "inputs.closeContainer"
          )!,
        }),
    ...(raw.timeoutMs === undefined
      ? {}
      : { timeoutMs: readInteger(raw.timeoutMs, "inputs.timeoutMs", 1, 30_000) }),
  };
}

/* ------------------------------------------------------------------- toss */

interface TossInput {
  readonly slot: MinecraftSlotRefInput;
  readonly count: number;
  readonly item?: MinecraftItemConstraintInput;
  readonly timeoutMs?: number;
}

function readTossInput(inputs: Readonly<Record<string, unknown>>): TossInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["slot", "count", "item", "timeoutMs"],
    ["slot", "count"]
  );
  return {
    slot: readSlotRef(raw.slot, "inputs.slot"),
    count: readInteger(raw.count, "inputs.count", 1, 64 * 64),
    ...(raw.item === undefined
      ? {}
      : { item: readItemConstraint(raw.item, "inputs.item") }),
    ...(raw.timeoutMs === undefined
      ? {}
      : { timeoutMs: readInteger(raw.timeoutMs, "inputs.timeoutMs", 1, 10_000) }),
  };
}

/* ------------------------------------------------------------------ merge */

interface MergeInput {
  readonly sources: readonly MinecraftSlotRefInput[];
  readonly destination: MinecraftSlotRefInput;
  readonly item: MinecraftItemConstraintInput;
  readonly container?: MinecraftContainerInput;
  readonly closeContainer?: boolean;
  readonly timeoutMs?: number;
}

function readMergeInput(inputs: Readonly<Record<string, unknown>>): MergeInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["sources", "destination", "item", "container", "closeContainer", "timeoutMs"],
    ["sources", "destination", "item"]
  );
  return {
    sources: readArray(raw.sources, "inputs.sources", 1, 36).map(
      (entry, index) => readSlotRef(entry, `inputs.sources[${index}]`)
    ),
    destination: readSlotRef(raw.destination, "inputs.destination"),
    item: readItemConstraint(raw.item, "inputs.item"),
    ...(raw.container === undefined
      ? {}
      : { container: readContainer(raw.container, "inputs.container") }),
    ...(raw.closeContainer === undefined
      ? {}
      : {
          closeContainer: readOptionalBoolean(
            raw.closeContainer,
            "inputs.closeContainer"
          )!,
        }),
    ...(raw.timeoutMs === undefined
      ? {}
      : { timeoutMs: readInteger(raw.timeoutMs, "inputs.timeoutMs", 1, 30_000) }),
  };
}

/* ---------------------------------------------------------------- furnace */

type FurnaceStepInput =
  | {
      readonly kind: "put_input" | "put_fuel";
      readonly source?: MinecraftSlotRefInput;
      readonly count: number;
      readonly item: MinecraftItemConstraintInput;
    }
  | {
      readonly kind: "wait_output";
      readonly item?: MinecraftItemConstraintInput;
      readonly count?: number;
      readonly timeoutMs?: number;
    }
  | {
      readonly kind: "take_output" | "take_input" | "take_fuel";
      readonly destination?: MinecraftSlotRefInput;
      readonly count?: number;
      readonly item?: MinecraftItemConstraintInput;
    };

interface FurnaceInput {
  readonly position: MinecraftBasePosition;
  readonly expectedBlock: string;
  readonly steps: readonly FurnaceStepInput[];
  readonly closeContainer?: boolean;
  readonly timeoutMs?: number;
}

function readFurnaceStep(
  value: unknown,
  field: string
): FurnaceStepInput {
  const raw = readObject(
    value,
    field,
    ["kind", "source", "count", "item", "destination", "timeoutMs"],
    ["kind"]
  );
  if (raw.kind === "put_input" || raw.kind === "put_fuel") {
    if (
      typeof raw.item !== "object" ||
      raw.item === null ||
      Array.isArray(raw.item)
    ) {
      return inputFail(
        `${field}.item`,
        'must be an object like { name: "raw_iron" } (with sibling field count and optional source: { namespace: "player", slot })'
      );
    }
    const parsedItem = readItemConstraint(raw.item, `${field}.item`);
    const count = readInteger(
      raw.count !== undefined ? raw.count : parsedItem.count,
      `${field}.count`,
      1,
      64 * 64
    );
    const item =
      raw.count === undefined && parsedItem.count !== undefined
        ? (({ count: _ignored, ...rest }) => rest)(parsedItem)
        : parsedItem;
    return {
      kind: raw.kind,
      ...(raw.source === undefined
        ? {}
        : { source: readSlotRef(raw.source, `${field}.source`) }),
      count,
      item,
    };
  }
  if (raw.kind === "wait_output") {
    return {
      kind: "wait_output",
      ...(raw.item === undefined
        ? {}
        : { item: readItemConstraint(raw.item, `${field}.item`) }),
      ...(raw.count === undefined
        ? {}
        : { count: readInteger(raw.count, `${field}.count`, 1, 64 * 64) }),
      ...(raw.timeoutMs === undefined
        ? {}
        : { timeoutMs: readInteger(raw.timeoutMs, `${field}.timeoutMs`, 1_000, 120_000) }),
    };
  }
  if (
    raw.kind === "take_output" ||
    raw.kind === "take_input" ||
    raw.kind === "take_fuel"
  ) {
    return {
      kind: raw.kind,
      ...(raw.destination === undefined
        ? {}
        : { destination: readSlotRef(raw.destination, `${field}.destination`) }),
      ...(raw.count === undefined
        ? {}
        : { count: readInteger(raw.count, `${field}.count`, 1, 64 * 64) }),
      ...(raw.item === undefined
        ? {}
        : { item: readItemConstraint(raw.item, `${field}.item`) }),
    };
  }
  return inputFail(`${field}.kind`, "is not a supported furnace step");
}

function readFurnaceInput(
  inputs: Readonly<Record<string, unknown>>
): FurnaceInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["position", "expectedBlock", "steps", "closeContainer", "timeoutMs"],
    ["position", "steps"]
  );
  return {
    position: readPosition(raw.position, "inputs.position"),
    expectedBlock:
      raw.expectedBlock === undefined
        ? "furnace"
        : readEnumString(raw.expectedBlock, "inputs.expectedBlock", [
            "furnace",
            "blast_furnace",
            "smoker",
          ]),
    steps: readArray(raw.steps, "inputs.steps", 1, 32).map((entry, index) =>
      readFurnaceStep(entry, `inputs.steps[${index}]`)
    ),
    ...(raw.closeContainer === undefined
      ? {}
      : {
          closeContainer: readOptionalBoolean(
            raw.closeContainer,
            "inputs.closeContainer"
          )!,
        }),
    ...(raw.timeoutMs === undefined
      ? {}
      : { timeoutMs: readInteger(raw.timeoutMs, "inputs.timeoutMs", 1, 120_000) }),
  };
}

/* ---------------------------------------------------------------- brewing */

interface BrewingInput {
  readonly position: MinecraftBasePosition;
  readonly expectedBlock: "brewing_stand";
  readonly steps: readonly Record<string, unknown>[];
  readonly closeContainer?: boolean;
  readonly timeoutMs?: number;
}

function readBrewingStep(
  value: unknown,
  field: string
): Record<string, unknown> {
  const raw = readObject(
    value,
    field,
    ["kind", "slot", "source", "destination", "count", "item", "timeoutMs"],
    ["kind"]
  );
  if (raw.kind === "inspect") {
    return { kind: "inspect" };
  }
  if (raw.kind === "put_fuel" || raw.kind === "put_ingredient") {
    if (
      typeof raw.item !== "object" ||
      raw.item === null ||
      Array.isArray(raw.item)
    ) {
      return inputFail(
        `${field}.item`,
        raw.kind === "put_fuel"
          ? 'must be an object like { name: "blaze_powder" } (with sibling field count and optional source: { namespace: "player", slot })'
          : 'must be an object like { name: "nether_wart" } (with sibling field count and optional source: { namespace: "player", slot })'
      );
    }
    const parsedItem = readItemConstraint(raw.item, `${field}.item`);
    const count = readInteger(
      raw.count !== undefined ? raw.count : parsedItem.count,
      `${field}.count`,
      1,
      64
    );
    const item =
      raw.count === undefined && parsedItem.count !== undefined
        ? (({ count: _ignored, ...rest }) => rest)(parsedItem)
        : parsedItem;
    return {
      kind: raw.kind,
      ...(raw.source === undefined
        ? {}
        : { source: readSlotRef(raw.source, `${field}.source`) }),
      count,
      item,
    };
  }
  if (raw.kind === "put_bottle") {
    if (
      typeof raw.item !== "object" ||
      raw.item === null ||
      Array.isArray(raw.item)
    ) {
      return inputFail(
        `${field}.item`,
        'must be an object like { name: "potion", potion: "water" }'
      );
    }
    if (raw.count !== undefined) {
      const bottleCount = readInteger(raw.count, `${field}.count`, 1, 64);
      if (bottleCount !== 1) {
        inputFail(
          `${field}.count`,
          "brewing_stand bottle slots hold at most 1 item per slot; omit count or pass 1"
        );
      }
    }
    const item = readItemConstraint(raw.item, `${field}.item`);
    return {
      kind: "put_bottle",
      ...(raw.slot === undefined
        ? {}
        : { slot: readInteger(raw.slot, `${field}.slot`, 0, 2) }),
      ...(raw.source === undefined
        ? {}
        : { source: readSlotRef(raw.source, `${field}.source`) }),
      item,
    };
  }
  if (raw.kind === "wait_brew") {
    return {
      kind: "wait_brew",
      ...(raw.slot === undefined
        ? {}
        : { slot: readInteger(raw.slot, `${field}.slot`, 0, 2) }),
      ...(raw.item === undefined
        ? {}
        : { item: readItemConstraint(raw.item, `${field}.item`) }),
      ...(raw.timeoutMs === undefined
        ? {}
        : { timeoutMs: readInteger(raw.timeoutMs, `${field}.timeoutMs`, 1_000, 60_000) }),
    };
  }
  if (raw.kind === "take_bottle") {
    if (raw.count !== undefined) {
      const bottleCount = readInteger(raw.count, `${field}.count`, 1, 64);
      if (bottleCount !== 1) {
        inputFail(
          `${field}.count`,
          "brewing_stand bottle slots hold at most 1 item per slot; omit count or pass 1"
        );
      }
    }
    return {
      kind: "take_bottle",
      ...(raw.slot === undefined
        ? {}
        : { slot: readInteger(raw.slot, `${field}.slot`, 0, 2) }),
      ...(raw.destination === undefined
        ? {}
        : { destination: readSlotRef(raw.destination, `${field}.destination`) }),
      ...(raw.item === undefined
        ? {}
        : { item: readItemConstraint(raw.item, `${field}.item`) }),
    };
  }
  if (raw.kind === "take_ingredient" || raw.kind === "take_fuel") {
    return {
      kind: raw.kind,
      ...(raw.destination === undefined
        ? {}
        : { destination: readSlotRef(raw.destination, `${field}.destination`) }),
      ...(raw.count === undefined
        ? {}
        : { count: readInteger(raw.count, `${field}.count`, 1, 64) }),
      ...(raw.item === undefined
        ? {}
        : { item: readItemConstraint(raw.item, `${field}.item`) }),
    };
  }
  return inputFail(`${field}.kind`, "is not a supported brewing step");
}

function readBrewingInput(
  inputs: Readonly<Record<string, unknown>>
): BrewingInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["position", "expectedBlock", "steps", "closeContainer", "timeoutMs"],
    ["position", "steps"]
  );
  return {
    position: readPosition(raw.position, "inputs.position"),
    expectedBlock:
      raw.expectedBlock === undefined
        ? "brewing_stand"
        : (readEnumString(raw.expectedBlock, "inputs.expectedBlock", [
            "brewing_stand",
          ]) as "brewing_stand"),
    steps: readArray(raw.steps, "inputs.steps", 1, 32).map((entry, index) =>
      readBrewingStep(entry, `inputs.steps[${index}]`)
    ),
    ...(raw.closeContainer === undefined
      ? {}
      : {
          closeContainer: readOptionalBoolean(
            raw.closeContainer,
            "inputs.closeContainer"
          )!,
        }),
    ...(raw.timeoutMs === undefined
      ? {}
      : { timeoutMs: readInteger(raw.timeoutMs, "inputs.timeoutMs", 1, 120_000) }),
  };
}

/* ------------------------------------------------------------------ trade */

const TRADE_OFFER_FIELDS = ["input", "second", "output", "price"];

interface TradeInput {
  readonly entityId: number;
  readonly expectedName?: string;
  readonly offerIndex: number;
  readonly times: number;
  readonly expectedOffer: {
    readonly input: MinecraftItemConstraintInput;
    readonly second?: MinecraftItemConstraintInput;
    readonly output: MinecraftItemConstraintInput;
    readonly price?: number;
  };
  readonly timeoutMs?: number;
}

function readTradeInput(inputs: Readonly<Record<string, unknown>>): TradeInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["entityId", "expectedName", "offerIndex", "times", "expectedOffer", "timeoutMs"],
    ["entityId", "offerIndex", "times", "expectedOffer"]
  );
  const offer = readObject(
    raw.expectedOffer,
    "inputs.expectedOffer",
    TRADE_OFFER_FIELDS,
    ["input", "output"]
  );
  return {
    entityId: readEntityId(raw.entityId, "inputs.entityId"),
    ...(raw.expectedName === undefined
      ? {}
      : {
          expectedName: readRequiredString(
            raw.expectedName,
            "inputs.expectedName"
          ),
        }),
    offerIndex: readInteger(raw.offerIndex, "inputs.offerIndex", 0, 1_000),
    times: readInteger(raw.times, "inputs.times", 1, 64),
    expectedOffer: {
      input: readItemConstraint(offer.input, "inputs.expectedOffer.input"),
      output: readItemConstraint(offer.output, "inputs.expectedOffer.output"),
      ...(offer.second === undefined
        ? {}
        : {
            second: readItemConstraint(
              offer.second,
              "inputs.expectedOffer.second"
            ),
          }),
      ...(offer.price === undefined
        ? {}
        : {
            price: readInteger(
              offer.price,
              "inputs.expectedOffer.price",
              0,
              64 * 64
            ),
          }),
    },
    ...(raw.timeoutMs === undefined
      ? {}
      : { timeoutMs: readInteger(raw.timeoutMs, "inputs.timeoutMs", 1, 120_000) }),
  };
}

/* ------------------------------------------------------------------ anvil */

interface AnvilInput {
  readonly position: MinecraftBasePosition;
  readonly expectedBlock: string;
  readonly input: MinecraftSlotRefInput;
  readonly second?: MinecraftSlotRefInput;
  readonly rename?: string;
  readonly destination?: MinecraftSlotRefInput;
  readonly expectedResult?: MinecraftItemConstraintInput;
  readonly maxXpLevels?: number;
  readonly previewOnly?: boolean;
  readonly timeoutMs?: number;
}

function readAnvilInput(inputs: Readonly<Record<string, unknown>>): AnvilInput {
  const raw = readObject(
    inputs,
    "inputs",
    [
      "position",
      "expectedBlock",
      "input",
      "second",
      "rename",
      "destination",
      "expectedResult",
      "maxXpLevels",
      "previewOnly",
      "timeoutMs",
    ],
    ["position", "expectedBlock", "input"]
  );
  const previewOnly = readOptionalBoolean(raw.previewOnly, "inputs.previewOnly");
  if (previewOnly !== true && raw.destination === undefined) {
    inputFail("inputs.destination", "must be supplied unless previewOnly is true");
  }
  return {
    position: readPosition(raw.position, "inputs.position"),
    expectedBlock: readEnumString(raw.expectedBlock, "inputs.expectedBlock", [
      "anvil",
      "chipped_anvil",
      "damaged_anvil",
    ]),
    input: readSlotRef(raw.input, "inputs.input"),
    ...(raw.destination === undefined
      ? {}
      : { destination: readSlotRef(raw.destination, "inputs.destination") }),
    ...(raw.second === undefined
      ? {}
      : { second: readSlotRef(raw.second, "inputs.second") }),
    ...(raw.rename === undefined
      ? {}
      : { rename: readRequiredString(raw.rename, "inputs.rename") }),
    ...(raw.expectedResult === undefined
      ? {}
      : {
          expectedResult: readItemConstraint(
            raw.expectedResult,
            "inputs.expectedResult"
          ),
        }),
    ...(raw.maxXpLevels === undefined
      ? {}
      : {
          maxXpLevels: readInteger(
            raw.maxXpLevels,
            "inputs.maxXpLevels",
            0,
            100
          ),
        }),
    ...(previewOnly === undefined ? {} : { previewOnly }),
    ...(raw.timeoutMs === undefined
      ? {}
      : { timeoutMs: readInteger(raw.timeoutMs, "inputs.timeoutMs", 1, 30_000) }),
  };
}

/* ---------------------------------------------------------------- enchant */

interface EnchantInput {
  readonly position: MinecraftBasePosition;
  readonly expectedBlock: string;
  readonly item: MinecraftSlotRefInput;
  readonly lapis?: MinecraftSlotRefInput;
  readonly option?: number;
  readonly destination?: MinecraftSlotRefInput;
  readonly expectedEnchantment?: string;
  readonly maxXpLevels?: number;
  readonly previewOnly?: boolean;
  readonly timeoutMs?: number;
}

function readEnchantInput(
  inputs: Readonly<Record<string, unknown>>
): EnchantInput {
  const raw = readObject(
    inputs,
    "inputs",
    [
      "position",
      "expectedBlock",
      "item",
      "lapis",
      "option",
      "destination",
      "expectedEnchantment",
      "maxXpLevels",
      "previewOnly",
      "timeoutMs",
    ],
    ["position", "expectedBlock", "item"]
  );
  const previewOnly = readOptionalBoolean(raw.previewOnly, "inputs.previewOnly");
  if (previewOnly !== true) {
    if (raw.lapis === undefined) {
      inputFail("inputs.lapis", "must be supplied unless previewOnly is true");
    }
    if (raw.option === undefined) {
      inputFail("inputs.option", "must be supplied unless previewOnly is true");
    }
    if (raw.destination === undefined) {
      inputFail("inputs.destination", "must be supplied unless previewOnly is true");
    }
  }
  return {
    position: readPosition(raw.position, "inputs.position"),
    expectedBlock: readEnumString(raw.expectedBlock, "inputs.expectedBlock", [
      "enchanting_table",
    ]),
    item: readSlotRef(raw.item, "inputs.item"),
    ...(raw.lapis === undefined ? {} : { lapis: readSlotRef(raw.lapis, "inputs.lapis") }),
    ...(raw.option === undefined
      ? {}
      : { option: readInteger(raw.option, "inputs.option", 0, 2) }),
    ...(raw.destination === undefined
      ? {}
      : { destination: readSlotRef(raw.destination, "inputs.destination") }),
    ...(raw.expectedEnchantment === undefined
      ? {}
      : {
          expectedEnchantment: readRequiredString(
            raw.expectedEnchantment,
            "inputs.expectedEnchantment"
          ),
        }),
    ...(raw.maxXpLevels === undefined
      ? {}
      : {
          maxXpLevels: readInteger(
            raw.maxXpLevels,
            "inputs.maxXpLevels",
            0,
            100
          ),
        }),
    ...(previewOnly === undefined ? {} : { previewOnly }),
    ...(raw.timeoutMs === undefined
      ? {}
      : { timeoutMs: readInteger(raw.timeoutMs, "inputs.timeoutMs", 1, 30_000) }),
  };
}

/* ------------------------------------------------------------------ craft */

interface CraftInput {
  readonly result: MinecraftItemConstraintInput;
  readonly executions: number;
  readonly table?: MinecraftContainerInput;
  readonly materials?: readonly MinecraftItemConstraintInput[];
  readonly sourceSlots?: readonly MinecraftSlotRefInput[];
  readonly destination?: MinecraftSlotRefInput;
  readonly recipeFingerprint?: string;
  readonly closeContainer?: boolean;
  readonly timeoutMs?: number;
}

function readCraftInput(inputs: Readonly<Record<string, unknown>>): CraftInput {
  const raw = readObject(
    inputs,
    "inputs",
    [
      "result",
      "executions",
      "table",
      "materials",
      "sourceSlots",
      "destination",
      "recipeFingerprint",
      "closeContainer",
      "timeoutMs",
    ],
    ["result"]
  );
  const table =
    raw.table === undefined
      ? undefined
      : (() => {
          const t = readObject(
            raw.table,
            "inputs.table",
            ["position", "expectedBlock"],
            ["position"]
          );
          return {
            position: readPosition(t.position, "inputs.table.position"),
            expectedBlock:
              t.expectedBlock === undefined
                ? "crafting_table"
                : readRequiredString(t.expectedBlock, "inputs.table.expectedBlock"),
          };
        })();
  return {
    result: readItemConstraint(raw.result, "inputs.result"),
    executions:
      raw.executions === undefined
        ? 1
        : readInteger(raw.executions, "inputs.executions", 1, 64),
    ...(raw.destination === undefined
      ? {}
      : { destination: readSlotRef(raw.destination, "inputs.destination") }),
    ...(table === undefined ? {} : { table }),
    ...(raw.materials === undefined
      ? {}
      : {
          materials: readArray(raw.materials, "inputs.materials", 1, 16).map(
            (entry, index) =>
              readItemConstraint(entry, `inputs.materials[${index}]`)
          ),
        }),
    ...(raw.sourceSlots === undefined
      ? {}
      : {
          sourceSlots: readArray(
            raw.sourceSlots,
            "inputs.sourceSlots",
            1,
            36
          ).map((entry, index) =>
            readSlotRef(entry, `inputs.sourceSlots[${index}]`)
          ),
        }),
    ...(raw.recipeFingerprint === undefined
      ? {}
      : {
          recipeFingerprint: readRequiredString(
            raw.recipeFingerprint,
            "inputs.recipeFingerprint"
          ),
        }),
    ...(raw.closeContainer === undefined
      ? {}
      : {
          closeContainer: readOptionalBoolean(
            raw.closeContainer,
            "inputs.closeContainer"
          )!,
        }),
    ...(raw.timeoutMs === undefined
      ? {}
      : { timeoutMs: readInteger(raw.timeoutMs, "inputs.timeoutMs", 1, 120_000) }),
  };
}

/* ------------------------------------------------------------- templates */

const POSITION_OF_SELF = (
  receipt: MinecraftActionResult
): Record<string, unknown> => {
  const effect = (receipt.observedEffects ?? []).find(
    (entry) => entry.kind === "self.position"
  );
  const observed = effect?.observed;
  if (!isRecord(observed)) return {};
  const point = isRecord(observed.end) ? observed.end : observed;
  if (
    typeof point.x !== "number" ||
    typeof point.y !== "number" ||
    typeof point.z !== "number"
  ) {
    return {};
  }
  return { position: { x: point.x, y: point.y, z: point.z } };
};

export interface ActionTemplateExtras {
  readonly capabilities?: () => MinecraftCapabilities | undefined;
  readonly environment?: () => CapabilityEnvironment;
  readonly now?: () => number;
}

export function createActionTemplates(
  actions: MinecraftActionPort,
  extras?: ActionTemplateExtras
): readonly MinecraftBaseTemplate[] {
  return Object.freeze([
    actionTemplate(actions, {
      bindingKey: "minecraft-mineflayer/base/look",
      implementationId: "minecraft.base.look",
      implementationVersion: "1.0.1",
      operationName: "Turn to exact angles",
      noun: "view angles",
      preconditions: ["the body is connected and its view is readable"],
      inputConstraints: {
        yaw: "finite radians (Mineflayer: 0=N/-Z, +PI/2=W/-X, +-PI=S/+Z, -PI/2=E/+X; atan2(-dx,-dz)); mutually exclusive with direction and target",
        direction: "N | NE | E | SE | S | SW | W | NW; mutually exclusive with yaw and target",
        target: "world {x, y, z} point to aim at from eye position; mutually exclusive with yaw, direction, and pitch",
        pitch: "radians in [-PI/2, PI/2] (negative looks down, positive looks up); defaults to 0 with yaw/direction; disallowed with target",
        timeoutMs: TIMEOUT(8_000),
      },
      evidence: [
        "the B05 action receipt with observed yaw/pitch readback and compass facing",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readLookInput,
      invoke: (input, request) =>
        actions.look({
          ...(input.yaw === undefined ? {} : { yaw: input.yaw }),
          ...(input.direction === undefined ? {} : { direction: input.direction }),
          ...(input.target === undefined ? {} : { target: input.target }),
          ...(input.pitch === undefined ? {} : { pitch: input.pitch }),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          ...signalOf(request),
        }),
      output: (_input, receipt) => {
        const pose = receipt.observedEffects.find(
          (effect) =>
            effect.kind === "self.pose" &&
            isRecord(effect.observed)
        )?.observed as Readonly<Record<string, unknown>> | undefined;
        const yaw = typeof pose?.yaw === "number" ? pose.yaw : receipt.inputs.yaw;
        const pitch = typeof pose?.pitch === "number" ? pose.pitch : receipt.inputs.pitch;
        return {
          ...(typeof yaw === "number" ? { yaw } : {}),
          ...(typeof pitch === "number" ? { pitch } : {}),
        };
      },
    }),
    actionTemplate(actions, {
      bindingKey: "minecraft-mineflayer/base/press_keys",
      implementationId: "minecraft.base.press_keys",
      operationName: "Hold exact control keys",
      noun: "control keys",
      preconditions: [
        "the body is connected and control state is readable",
        "at least one allowlisted key is requested for a bounded duration",
      ],
      inputConstraints: {
        keys: "forward/back/left/right/jump/sprint/sneak booleans",
        durationMs: "50–10000 ms",
        timeoutMs: TIMEOUT(12_000),
      },
      evidence: [
        "the B05 action receipt with control release readback",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readPressKeysInput,
      invoke: (input, request) =>
        actions.pressKeys({
          keys: input.keys as never,
          durationMs: input.durationMs,
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          ...signalOf(request),
        }),
      output: (_input, receipt) => ({
        ...POSITION_OF_SELF(receipt),
        ...(receipt.controlState === null
          ? {}
          : { keysReleased: receipt.controlState.releaseConfirmed === true }),
      }),
    }),
    actionTemplate(actions, {
      bindingKey: "minecraft-mineflayer/base/walk_waypoints",
      implementationId: "minecraft.base.walk_waypoints",
      operationName: "Walk bounded feet waypoints",
      noun: "waypoints",
      preconditions: [
        "the body is grounded and its position is readable",
        "waypoints stay at the start height unless the corresponding one-block step direction is enabled",
      ],
      inputConstraints: {
        waypoints: "1–16 absolute feet positions",
        allowStepUp: "permit verified one-block ascents (default false)",
        allowStepDown: "permit verified one-block descents (default false)",
        maxDurationMs: "100–5000 ms",
        timeoutMs: TIMEOUT(8_000),
      },
      evidence: [
        "the B05 action receipt with measured waypoint progress",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readWalkWaypointsInput,
      invoke: (input, request) =>
        actions.walkWaypoints({
          ...input,
          ...signalOf(request),
        }),
      output: (input, receipt) => ({
        ...POSITION_OF_SELF(receipt),
        ...(receipt.waypointProgress === undefined
          ? {}
          : {
              reached: receipt.waypointProgress.reached,
              total: receipt.waypointProgress.total,
            }),
        ...(receipt.waypointProgress === undefined
          ? { total: input.waypoints.length }
          : {}),
      }),
    }),
    actionTemplate(actions, {
      bindingKey: "minecraft-mineflayer/base/interact",
      implementationId: "minecraft.base.interact",
      operationName: "Interact with one exact target",
      noun: "interaction",
      preconditions: [
        "the target block or entity is loaded and readable",
        "the supplied item is held exactly or the hand is explicitly empty",
      ],
      inputConstraints: {
        target: "block position or entity id",
        item: "item name, or emptyHand=true",
        inventorySlot: "0–45",
        timeoutMs: TIMEOUT(10_000),
      },
      evidence: [
        "the B05 action receipt bound to the exact target",
        "before/after target readback when observable",
        "a single entity right-click with verification limited to immediate window, leash, or inventory readback",
        "entity interaction does not wait for delayed world drops such as items dropped after piglin barter inspection",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readInteractInput,
      invoke: (input, request) =>
        actions.interact({
          target: input.target,
          item: input.item,
          ...(input.inventorySlot === undefined
            ? {}
            : { inventorySlot: input.inventorySlot }),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          ...signalOf(request),
        }),
      output: (input) => ({
        targetKind: input.target.kind,
        ...(input.target.kind === "block"
          ? { position: input.target.position }
          : { entityId: input.target.entityId }),
      }),
    }),
    actionTemplate(actions, {
      bindingKey: "minecraft-mineflayer/base/use_item",
      implementationId: "minecraft.base.use_item",
      operationName: "Use one exact item",
      noun: "item use",
      preconditions: [
        "the supplied item and optional slot exist",
        "the target is self or a loaded, readable block (supports bucket scoop on water/lava source blocks and water_bucket/lava_bucket pour onto a solid face or into an empty cell with adjacent solid support)",
        "placing a boat or raft requires a reachable water or solid ground block target with room for the vehicle",
      ],
      inputConstraints: {
        item: "inventory item name (including bucket, water_bucket, lava_bucket)",
        inventorySlot: "0–45",
        target: "self or exact block position (water or solid ground for a boat or raft; water/lava source cell for bucket; solid surface or empty cell with adjacent support for water_bucket/lava_bucket)",
        timeoutMs: TIMEOUT(10_000),
      },
      evidence: [
        "the B05 action receipt bound to the exact item and target",
        "observable inventory or target readback",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readUseItemInput,
      invoke: (input, request) =>
        actions.useItem({
          item: input.item,
          target: input.target,
          ...(input.inventorySlot === undefined
            ? {}
            : { inventorySlot: input.inventorySlot }),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          ...signalOf(request),
        }),
      output: (input, receipt) => {
        const spawned = receipt.observedEffects.find(
          (entry) => entry.kind === "entity.spawned"
        )?.observed;
        const spawnedEntityId =
          isRecord(spawned) &&
          typeof spawned.id === "number" &&
          Number.isInteger(spawned.id)
            ? spawned.id
            : undefined;
        return {
          item: input.item,
          ...POSITION_OF_SELF(receipt),
          ...(spawnedEntityId === undefined ? {} : { spawnedEntityId }),
        };
      },
    }),
    actionTemplate(actions, {
      bindingKey: "minecraft-mineflayer/base/use_item_hold",
      implementationId: "minecraft.base.use_item_hold",
      operationName: "Hold one exact item in use",
      noun: "held item use",
      preconditions: [
        "the supplied item and optional slot exist",
        "the hold duration is bounded",
      ],
      inputConstraints: {
        item: "inventory item name",
        inventorySlot: "0–45",
        hand: 'optional "main" | "off-hand" (defaults to off-hand when equipped in slot 45, e.g. shield blocking)',
        durationMs: "50–30000 ms",
        timeoutMs: TIMEOUT(32_000),
      },
      evidence: [
        "the B05 action receipt with before/after held-item or off-hand readback",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readUseItemHoldInput,
      invoke: (input, request) =>
        actions.useItemHold({
          item: input.item,
          durationMs: input.durationMs,
          ...(input.inventorySlot === undefined
            ? {}
            : { inventorySlot: input.inventorySlot }),
          ...(input.hand === undefined ? {} : { hand: input.hand }),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          ...signalOf(request),
        }),
      output: (input) => ({ item: input.item, durationMs: input.durationMs }),
    }),
    actionTemplate(actions, {
      bindingKey: "minecraft-mineflayer/base/shield_guard",
      implementationId: "minecraft.base.shield_guard",
      operationName: "Raise or lower a sustained shield",
      noun: "shield posture",
      preconditions: ["raising requires an equipped or uniquely identifiable shield in the selected slot or inventory"],
      inputConstraints: {
        state: "raise starts a guard immediately; lower releases it",
        hand: "off-hand (default) or main",
        inventorySlot: "optional explicit shield slot 0–45 on raise",
        maxDurationMs: "1000–120000 ms on raise (default 60000)",
      },
      evidence: ["tracked shield posture; lowering reports held duration and durability used when both readings are available"],
      read: (inputs): MinecraftShieldGuardActionRequest => {
        const raw = readObject(inputs, "inputs", ["state", "hand", "inventorySlot", "maxDurationMs"], ["state"]);
        return {
          state: readEnumString(raw.state, "inputs.state", ["raise", "lower"]) as "raise" | "lower",
          hand: raw.hand === undefined ? undefined : readEnumString(raw.hand, "inputs.hand", ["off-hand", "main"]) as "main" | "off-hand",
          inventorySlot: readOptionalInteger(raw.inventorySlot, "inputs.inventorySlot", 0, 45),
          maxDurationMs: readOptionalInteger(raw.maxDurationMs, "inputs.maxDurationMs", 1_000, 120_000),
        };
      },
      invoke: (input, request) => actions.shieldGuard({ ...input, ...signalOf(request) }),
      output: (input, receipt) => {
        const facts = receipt.observedEffects.find((effect) => effect.kind === "self.shield_guard")?.observed;
        return { state: input.state, ...(isRecord(facts) && facts) };
      },
    }),
    actionTemplate(actions, {
      bindingKey: "minecraft-mineflayer/base/deflect_projectile",
      implementationId: "minecraft.base.deflect_projectile",
      implementationVersion: "2.0.1",
      operationName: `Arm or release a background Ghast-fireball guard for up to 120 seconds. While armed, the guard predicts when an incoming large fireball is about to enter reach (${DEFLECT_DEFAULT_INTERCEPT_DISTANCE} blocks by default) and strikes if the line of sight is clear.`,
      noun: "deflection guard posture",
      preconditions: [
        "A tracked incoming large fireball must be within intercept distance or be predicted to enter it within a tick, with a clear line of sight",
        "A return target guides aim only while tracked",
      ],
      inputConstraints: {
        state: "Required \"hold\" arms immediately; \"release\" disarms and reports the last interval.",
        maxDurationMs: "Optional integer 1000..120000 ms on hold. Default 60000.",
        aimMode: "Optional \"return_to_sender\" (default) aims toward the observed return target or reverses incoming motion. \"away\" redirects upward at 30 degrees.",
        returnTargetEntityId: "Optional non-negative integer or minecraft:entity:<id> used as the return aim while observed.",
        maxDeflections: "Optional integer 1..16. Release once this many deflections are confirmed. Omit to run without a count limit.",
        minHealth: "Optional number 0..19. Release when observed player health is at or below this floor.",
        maxInterceptDistance: `Optional number 2..${DEFLECT_MAX_INTERCEPT_DISTANCE} blocks for large fireballs. Default ${DEFLECT_DEFAULT_INTERCEPT_DISTANCE}.`,
      },
      evidence: [
        "Hold confirms the guard is armed. Release reports held time, unique incoming fireballs, attacks, confirmed deflections, and release reason",
        "Confirmation uses a trajectory change away from the player or tracking removal without an observed health drop",
        "Cancel the hold signal or call release to stop further strikes. A strike already sent may still take effect",
      ],
      effects: [
        { effectKey: "self.deflect_guard", description: "Arm or disarm the background guard" },
        { effectKey: "self.pose", description: "Rotate to redirect an incoming large fireball within intercept reach" },
        { effectKey: "entity.attack", description: "Strike that large fireball" },
      ],
      read: (inputs): MinecraftDeflectGuardActionRequest => {
        const raw = readObject(inputs, "inputs",
          ["state", "maxDurationMs", "aimMode", "returnTargetEntityId", "maxDeflections", "minHealth", "maxInterceptDistance"],
          ["state"]);
        return {
          state: readEnumString(raw.state, "inputs.state", ["hold", "release"]) as MinecraftDeflectGuardActionRequest["state"],
          maxDurationMs: readOptionalInteger(raw.maxDurationMs, "inputs.maxDurationMs", 1_000, 120_000),
          aimMode: raw.aimMode === undefined ? undefined : readEnumString(raw.aimMode, "inputs.aimMode",
            ["return_to_sender", "away"]) as MinecraftDeflectGuardActionRequest["aimMode"],
          returnTargetEntityId: raw.returnTargetEntityId === undefined ? undefined :
            readEntityId(raw.returnTargetEntityId, "inputs.returnTargetEntityId"),
          maxDeflections: readOptionalInteger(raw.maxDeflections, "inputs.maxDeflections", 1, 16),
          minHealth: raw.minHealth === undefined ? undefined : readFiniteNumber(raw.minHealth, "inputs.minHealth", 0, 19),
          maxInterceptDistance: raw.maxInterceptDistance === undefined ? undefined :
            readFiniteNumber(raw.maxInterceptDistance, "inputs.maxInterceptDistance", 2, DEFLECT_MAX_INTERCEPT_DISTANCE),
        };
      },
      invoke: (input, request) => {
        if (!actions.deflectGuard) inputFail("inputs.state", "the action port does not support deflection guards");
        return actions.deflectGuard({ ...input, ...signalOf(request) });
      },
      output: (input, receipt) => {
        const facts = receipt.observedEffects.find((effect) => effect.kind === "self.deflect_guard")?.observed;
        return { state: input.state, ...(isRecord(facts) && facts) };
      },
    }),
    actionTemplate(actions, {
      bindingKey: "minecraft-mineflayer/base/hit_entity",
      implementationId: "minecraft.base.hit_entity",
      operationName: "Hit one exact entity",
      noun: "attack",
      preconditions: [
        "the target entity is loaded and its identity is readable",
        "when expectedName is supplied it matches before the attack",
      ],
      inputConstraints: {
        entityId: "non-negative integer",
        expectedName: "observed entity name",
        timeoutMs: TIMEOUT(5_000),
      },
      evidence: [
        "the B05 action receipt for one attack",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readHitEntityInput,
      invoke: (input, request) =>
        actions.hitEntity({
          entityId: input.entityId,
          ...(input.expectedName === undefined
            ? {}
            : { expectedName: input.expectedName }),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          ...signalOf(request),
        }),
      output: (input) => ({ entityId: input.entityId }),
    }),
    actionTemplate(actions, {
      bindingKey: "minecraft-mineflayer/base/equip",
      implementationId: "minecraft.base.equip",
      operationName: "Equip an exact item or clear an equipment slot",
      noun: "equipment",
      preconditions: [
        'the supplied inventory item and optional source slot exist',
        'item: "empty" clears hand via an empty hotbar slot or unequip, or unequips off-hand or armor into inventory',
        "the destination slot is one of hand/off-hand/head/torso/legs/feet",
      ],
      inputConstraints: {
        item: 'inventory item name or "empty" to clear the destination',
        destination: "hand | off-hand | head | torso | legs | feet",
        inventorySlot: 'optional source slot 0–45 for an item; with "empty", only an unoccupied hotbar slot 36–44 for destination hand',
        timeoutMs: TIMEOUT(5_000),
      },
      evidence: [
        "the B05 action receipt with destination-slot readback",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readEquipInput,
      invoke: (input, request) =>
        actions.equip({
          item: input.item,
          destination: input.destination as never,
          ...(input.inventorySlot === undefined
            ? {}
            : { inventorySlot: input.inventorySlot }),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          ...signalOf(request),
        }),
      output: (input) => ({ item: input.item, destination: input.destination }),
    }),
    (() => {
      const baseDismount = actionTemplate(actions, {
        bindingKey: "minecraft-mineflayer/base/dismount",
        implementationId: "minecraft.base.dismount",
        operationName: "Dismount the current vehicle (optionally recovering a boat or raft)",
        noun: "dismount",
        preconditions: [
          "the body is riding a vehicle",
          "recover=true applies only to a dismounted boat or raft within hit reach",
        ],
        inputConstraints: {
          timeoutMs: TIMEOUT(5_000),
          recover: "optional boolean; when true, break and pick up a dismounted boat/raft",
          recoverTimeoutMs: "optional integer 1000..15000 ms (default 8000)",
        },
        evidence: [
          "the B05 action receipt with vehicle readback",
          "when recover=true, hit/pickup receipts and carried boat inventory delta",
          "the durable B06 operation record keyed by the L4 operationId",
        ],
        read: readDismountInput,
        invoke: (input, request) =>
          actions.dismount({
            ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
            ...signalOf(request),
          }),
        output: (_input, receipt) => POSITION_OF_SELF(receipt),
      });
      return {
        ...baseDismount,
        async invoke(request: MinecraftBaseActionRequest): Promise<MinecraftBaseActionOutcome> {
          const input = readDismountInput(request.inputs);
          if (input.recover !== true) {
            return baseDismount.invoke(request);
          }
          const capabilities = extras?.capabilities?.();
          const environment = extras?.environment?.();
          const now = extras?.now?.() ?? 0;
          if (capabilities === undefined || environment === undefined) {
            const receipt = unavailableReceipt({
              operationId: request.operationId,
              environment:
                environment ?? {
                  worldIdentity: "unbound",
                  worldGeneration: "unbound",
                  dimension: "unbound",
                  sourceEpoch: 0,
                  environmentRevision: "unbound",
                  ownerId: "unbound",
                },
              now,
              code: "capability_unavailable",
              reason:
                capabilities === undefined
                  ? "the owner does not expose this capability seam"
                  : "the adapter environment is not bound",
            });
            return Object.freeze({
              receipt,
              output: Object.freeze({
                ...requestOutput(receipt),
                ...optional(receipt.stopReason ?? undefined, "stopReason"),
                ...optional(receipt.summary, "summary"),
              }),
            });
          }
          const result = await capabilities.dismountVehicle({
            ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
            recover: true,
            ...(input.recoverTimeoutMs === undefined
              ? {}
              : { recoverTimeoutMs: input.recoverTimeoutMs }),
            ...signalOf(request),
          });
          const receipt = capabilityReceipt({
            operationId: request.operationId,
            inputs: request.inputs,
            reservedEffects: request.reservedEffects,
            result: result as CapabilityResultView,
            environment,
            now,
          });
          return Object.freeze({
            receipt,
            output: Object.freeze({
              ...requestOutput(receipt),
              ...optional(receipt.stopReason ?? undefined, "stopReason"),
              ...optional(receipt.summary, "summary"),
              ...(result.position === null ? {} : { position: result.position }),
              ...(result.dismounted === null ? {} : { dismounted: result.dismounted }),
              recovered: result.recovered,
              ...(result.vehicleEntityId === null
                ? {}
                : { vehicleEntityId: result.vehicleEntityId }),
              ...(result.recoveredItem === null
                ? {}
                : { recoveredItem: result.recoveredItem }),
            }),
          });
        },
      };
    })(),
    actionTemplate(actions, {
      bindingKey: "minecraft-mineflayer/base/respawn",
      implementationId: "minecraft.base.respawn",
      operationName: "Respawn the player after death",
      noun: "respawn",
      preconditions: ["the player is dead (health=0)"],
      inputConstraints: { timeoutMs: TIMEOUT(15_000) },
      evidence: [
        "the B05 action receipt with recovered health and respawn position readback",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readRespawnInput,
      invoke: (input, request) => {
        if (typeof actions.respawn !== "function") {
          throw new Error("the action port does not support explicit respawn");
        }
        return actions.respawn({
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          ...signalOf(request),
        });
      },
      output: (_input, receipt) => POSITION_OF_SELF(receipt),
    }),
    {
      ...actionTemplate(actions, {
        bindingKey: "minecraft-mineflayer/base/chat_send",
        implementationId: "minecraft.base.chat_send",
        operationName: "chat_send",
        noun: "public chat dispatch",
        preconditions: [
          "the player is alive and the transport supports public chat",
          "at least 2,500 ms since the last dispatch and 15,000 ms to repeat the last dispatched text",
        ],
        inputConstraints: {
          message: "1–256 Unicode code points after trimming, with no control, newline or section-sign formatting characters and no leading ASCII or fullwidth slash",
        },
        effects: [{ effectKey: "chat.send", description: "send one public chat message" }],
        evidence: [
          "the B05 transport dispatch receipt with the submitted text",
          "the durable B06 operation record keyed by the L4 operationId",
        ],
        read: (inputs) => {
          const { message } = readObject(inputs, "inputs", ["message"], ["message"]);
          const validated = validateChatSendMessage(message);
          if (validated.stopReason !== undefined) inputFail("message", validated.summary);
          return validated.trimmed;
        },
        invoke: (message, request) => {
          if (typeof actions.chatSend !== "function") {
            throw new Error("the action port does not support public chat");
          }
          return actions.chatSend({ message, ...signalOf(request) });
        },
        output: (_message, receipt) => optional(receipt.sentMessage, "sentMessage"),
        declareEffects: () => [{ effectKey: "chat.send", amount: 1 }],
      }),
      statusSemantics: [
        { status: "completed", meaning: "the SDK returned after dispatching the supplied public chat text" },
        { status: "rejected", meaning: "the stop reason describes the failed precondition before any SDK chat call" },
        { status: "failed", meaning: "the SDK chat call threw and delivery is unknown" },
        { status: "cancelled", meaning: "cancellation stopped the action before the SDK chat call" },
        { status: "unknown", meaning: "the final transport effect could not be verified" },
      ],
      partialEvidenceSemantics:
        "Dispatch does not confirm that the server accepted the message or that any player received, read, or agreed with it.",
      cancellation: [
        "An AbortSignal can prevent dispatch while the action is waiting to start. Dispatch cannot be undone.",
      ],
    },
    actionTemplate(actions, {
      bindingKey: "minecraft-mineflayer/base/window_click",
      implementationId: "minecraft.base.window_click",
      operationName: "Apply one exact window click",
      noun: "window click",
      preconditions: [
        "a window is open and the slot is readable",
        "when expectedItem is supplied the slot must match before the click",
      ],
      inputConstraints: {
        slot: "{namespace: window|player, slot}",
        button: "0–1",
        mode: "0–4",
        expectedItem: "observed item constraint",
        timeoutMs: TIMEOUT(10_000),
      },
      evidence: [
        "the B05 action receipt with window facts",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readWindowClickInput,
      invoke: (input, request) =>
        actions.windowClick({
          slot: input.slot,
          button: input.button as 0 | 1,
          mode: input.mode as 0 | 1 | 2 | 3 | 4,
          ...(input.expectedItem === undefined
            ? {}
            : { expectedItem: input.expectedItem }),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          ...signalOf(request),
        }),
      output: (_input, receipt) => ({
        ...(receipt.window?.windowId === undefined
          ? {}
          : { windowId: receipt.window.windowId }),
      }),
    }),
    actionTemplate(actions, {
      bindingKey: "minecraft-mineflayer/base/transfer",
      implementationId: "minecraft.base.transfer",
      operationName: "Transfer an exact item count",
      noun: "transfer",
      preconditions: [
        "the exact source and destination slots are readable",
        "when a container is supplied it is open or opens at the exact position",
      ],
      inputConstraints: {
        source: "{namespace, slot}",
        destination: "{namespace, slot}",
        count: "1–4096",
        item: "observed item constraint",
        container: "exact block position plus expectedBlock",
        cursorReturnSlot: "{namespace, slot}",
        closeContainer: "boolean",
        timeoutMs: TIMEOUT(30_000),
      },
      evidence: [
        "the B05 action receipt with slot-level window evidence",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readTransferInput,
      invoke: (input, request) =>
        actions.transfer({
          source: input.source,
          destination: input.destination,
          count: input.count,
          ...(input.item === undefined ? {} : { item: input.item }),
          ...(input.container === undefined ? {} : { container: input.container }),
          ...(input.cursorReturnSlot === undefined
            ? {}
            : { cursorReturnSlot: input.cursorReturnSlot }),
          ...(input.closeContainer === undefined
            ? {}
            : { closeContainer: input.closeContainer }),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          ...signalOf(request),
        }),
      output: (_input, receipt) => ({
        ...(receipt.window?.windowId === undefined
          ? {}
          : { windowId: receipt.window.windowId }),
      }),
    }),
    actionTemplate(actions, {
      bindingKey: "minecraft-mineflayer/base/toss",
      implementationId: "minecraft.base.toss",
      operationName: "Toss an exact item count",
      noun: "toss",
      preconditions: [
        "the exact slot is readable",
        "the requested count is exact and bounded",
      ],
      inputConstraints: {
        slot: "{namespace, slot}",
        count: "1–4096",
        item: "observed item constraint",
        timeoutMs: TIMEOUT(10_000),
      },
      evidence: [
        "the B05 action receipt with inventory readback",
        "the requested stack enters the world as a dropped item entity. Inventory readback confirms the decrease in the specified slot. The ground entity itself is unverified",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readTossInput,
      invoke: (input, request) =>
        actions.toss({
          slot: input.slot,
          count: input.count,
          ...(input.item === undefined ? {} : { item: input.item }),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          ...signalOf(request),
        }),
      output: (input) => ({
        ...(input.item === undefined ? {} : { item: input.item.name }),
        count: input.count,
      }),
    }),
    actionTemplate(actions, {
      bindingKey: "minecraft-mineflayer/base/merge",
      implementationId: "minecraft.base.merge",
      operationName: "Merge one exact item into a slot",
      noun: "merge",
      preconditions: [
        "all explicit source slots and the destination are readable",
        "the supplied item identity matches every moved stack",
      ],
      inputConstraints: {
        sources: "1–36 explicit slots",
        destination: "{namespace, slot}",
        item: "observed item constraint",
        container: "exact block position plus expectedBlock",
        closeContainer: "boolean",
        timeoutMs: TIMEOUT(30_000),
      },
      evidence: [
        "the B05 action receipt with slot-level window evidence",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readMergeInput,
      invoke: (input, request) =>
        actions.merge({
          sources: input.sources,
          destination: input.destination,
          item: input.item,
          ...(input.container === undefined ? {} : { container: input.container }),
          ...(input.closeContainer === undefined
            ? {}
            : { closeContainer: input.closeContainer }),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          ...signalOf(request),
        }),
      output: (_input, receipt) => ({
        ...(receipt.window?.windowId === undefined
          ? {}
          : { windowId: receipt.window.windowId }),
      }),
    }),
    actionTemplate(actions, {
      bindingKey: "minecraft-mineflayer/base/repair_items",
      implementationId: "minecraft.base.repair_items",
      operationName: "Combine two damaged tools in the 2x2 inventory crafting grid",
      noun: "item repair",
      preconditions: [
        "no external container window is open and the 2x2 inventory crafting grid is empty",
        "both caller-specified player slots hold the exact same damageable item with at least one damaged",
        "enchanted items require explicit allowStripEnchantments=true",
      ],
      inputConstraints: {
        item: "exact damageable Minecraft item name (e.g. stone_pickaxe, iron_chestplate)",
        firstSlot: '{ namespace: "player", slot: 5–45 } (5–8 armor, 9–44 inventory/hotbar, 45 off-hand)',
        secondSlot: '{ namespace: "player", slot: 5–45 } (distinct from firstSlot)',
        destination: 'optional { namespace: "player", slot: 5–45 } (armor 5–8 must match item)',
        allowStripEnchantments: "optional boolean (default false)",
        timeoutMs: TIMEOUT(15_000),
      },
      evidence: [
        "the B05 action receipt with before/after durability and window readback",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: (inputs) => {
        const raw = readObject(
          inputs,
          "inputs",
          [
            "item",
            "firstSlot",
            "secondSlot",
            "destination",
            "allowStripEnchantments",
            "timeoutMs",
          ],
          ["item", "firstSlot", "secondSlot"]
        );
        const readPlayerSlot = (value: unknown, field: string, minSlot: number, maxSlot: number) => {
          const slotRef = readSlotRef(value, field);
          if (slotRef.namespace !== "player") {
            inputFail(`${field}.namespace`, 'must be "player"');
          }
          if (slotRef.slot < minSlot || slotRef.slot > maxSlot) {
            inputFail(`${field}.slot`, `must be an integer between ${minSlot} and ${maxSlot}`);
          }
          return slotRef;
        };
        const firstSlot = readPlayerSlot(raw.firstSlot, "inputs.firstSlot", 5, 45);
        const secondSlot = readPlayerSlot(raw.secondSlot, "inputs.secondSlot", 5, 45);
        if (firstSlot.slot === secondSlot.slot) {
          inputFail("inputs.secondSlot", "must differ from firstSlot");
        }
        const destination =
          raw.destination === undefined
            ? undefined
            : readPlayerSlot(raw.destination, "inputs.destination", 5, 45);
        const allowStripEnchantments = readOptionalBoolean(
          raw.allowStripEnchantments,
          "inputs.allowStripEnchantments"
        );
        return {
          item: readRequiredString(raw.item, "inputs.item"),
          firstSlot,
          secondSlot,
          ...(destination === undefined ? {} : { destination }),
          ...(allowStripEnchantments === undefined ? {} : { allowStripEnchantments }),
          ...(raw.timeoutMs === undefined
            ? {}
            : { timeoutMs: readInteger(raw.timeoutMs, "inputs.timeoutMs", 1, 15_000) }),
        };
      },
      invoke: (input, request) => {
        if (typeof actions.repair !== "function") {
          throw new Error("the action runtime does not expose repair()");
        }
        return actions.repair({
          item: input.item,
          firstSlot: input.firstSlot,
          secondSlot: input.secondSlot,
          ...(input.destination === undefined ? {} : { destination: input.destination }),
          ...(input.allowStripEnchantments === undefined
            ? {}
            : { allowStripEnchantments: input.allowStripEnchantments }),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          ...signalOf(request),
        });
      },
      output: (input, receipt) => {
        const durEffect = receipt.observedEffects.find(
          (entry) => entry.kind === "item.repair_durability"
        );
        const detail =
          durEffect !== undefined &&
          typeof durEffect.observed === "object" &&
          durEffect.observed !== null
            ? (durEffect.observed as Record<string, unknown>)
            : null;
        return {
          item: input.item,
          ...(detail !== null && typeof detail.durabilityAfter === "number"
            ? { durabilityAfter: detail.durabilityAfter }
            : {}),
          ...(detail !== null && typeof detail.maxDurability === "number"
            ? { maxDurability: detail.maxDurability }
            : {}),
          ...(detail !== null && typeof detail.enchantmentsCleared === "boolean"
            ? { enchantmentsCleared: detail.enchantmentsCleared }
            : {}),
        };
      },
    }),
    actionTemplate(actions, {
      bindingKey: "minecraft-mineflayer/base/furnace",
      implementationId: "minecraft.base.furnace",
      operationName: "Operate one exact furnace",
      noun: "furnace operation",
      preconditions: [
        "the exact furnace block matches expectedBlock and is in reach",
        "every step names its exact source/destination slots and item constraints",
      ],
      inputConstraints: {
        position: "integer x/y/z",
        expectedBlock: "optional; furnace (default) | blast_furnace | smoker",
        steps:
          '1–32 steps: { kind: "put_input"|"put_fuel", item: { name }, count, source?: { namespace: "player", slot } } | { kind: "wait_output", item?: { name }, count? (defaults to immediate next take_output count, or 1), timeoutMs? } | { kind: "take_output", destination?: { namespace: "player", slot }, item?: { name }, count? }',
        closeContainer: "boolean",
        timeoutMs: TIMEOUT(120_000),
      },
      evidence: [
        "the B05 action receipt with furnace window evidence per step",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readFurnaceInput,
      invoke: (input, request) =>
        actions.furnace({
          position: input.position,
          expectedBlock: input.expectedBlock as never,
          steps: input.steps as never,
          ...(input.closeContainer === undefined
            ? {}
            : { closeContainer: input.closeContainer }),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          ...signalOf(request),
        }),
      output: (input) => ({ position: input.position }),
    }),
    actionTemplate(actions, {
      bindingKey: "minecraft-mineflayer/base/brewing",
      implementationId: "minecraft.base.brewing",
      operationName: "Run caller-specified brewing stand steps",
      noun: "brewing operation",
      preconditions: [
        "the exact brewing_stand block matches expectedBlock and is in reach",
        "each step explicitly supplies the requested item, slot, count, or wait bound",
      ],
      inputConstraints: {
        position: "integer x/y/z",
        expectedBlock: "optional; brewing_stand (default)",
        steps:
          '1–32 steps: { kind: "inspect" } | { kind: "put_fuel"|"put_ingredient", item: { name, potion? }, count, source? } | { kind: "put_bottle", slot?: 0..2, item: { name, potion? }, source? } | { kind: "wait_brew", slot?: 0..2, item?: { name, potion? }, timeoutMs?: 1000..60000 } | { kind: "take_bottle", slot?: 0..2, item?, destination? } | { kind: "take_ingredient"|"take_fuel", item?, count?, destination? }',
        closeContainer: "boolean",
        timeoutMs: TIMEOUT(120_000),
      },
      evidence: [
        "the B05 action receipt with brewing_stand window and progress telemetry per step",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readBrewingInput,
      invoke: (input, request) => {
        if (typeof actions.brewing !== "function") {
          throw new Error("the action runtime does not expose brewing()");
        }
        return actions.brewing({
          position: input.position,
          expectedBlock: input.expectedBlock,
          steps: input.steps as never,
          ...(input.closeContainer === undefined
            ? {}
            : { closeContainer: input.closeContainer }),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          ...signalOf(request),
        });
      },
      output: (input) => ({ position: input.position }),
    }),
    actionTemplate(actions, {
      bindingKey: "minecraft-mineflayer/base/trade",
      implementationId: "minecraft.base.trade",
      operationName: "Execute one exact trade offer",
      noun: "trade",
      preconditions: [
        "only villager and wandering_trader entities expose minecraft:merchant trade windows and offer slots",
        "piglin bartering has no merchant GUI or offer list",
        "the exact merchant entity is loaded and its offers are readable",
        "the live offer still matches the caller-supplied expectation",
      ],
      inputConstraints: {
        entityId: "non-negative integer",
        expectedName: "observed entity name",
        offerIndex: "0–1000",
        times: "1–64",
        expectedOffer: "input/second/output item constraints and optional price",
        timeoutMs: TIMEOUT(120_000),
      },
      evidence: [
        "the B05 action receipt with trade window evidence",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readTradeInput,
      invoke: (input, request) =>
        actions.trade({
          entityId: input.entityId,
          ...(input.expectedName === undefined
            ? {}
            : { expectedName: input.expectedName }),
          offerIndex: input.offerIndex,
          times: input.times,
          expectedOffer: input.expectedOffer,
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          ...signalOf(request),
        }),
      output: (input) => ({
        entityId: input.entityId,
        offerIndex: input.offerIndex,
      }),
    }),
    actionTemplate(actions, {
      bindingKey: "minecraft-mineflayer/base/anvil",
      implementationId: "minecraft.base.anvil",
      operationName: "Operate one exact anvil",
      noun: "anvil operation",
      preconditions: [
        "the exact anvil block matches expectedBlock and is in reach",
        "the authorized XP level bound is respected",
        "explicit worn armor (5–8) or off-hand (45) inputs require 1 free slot in 9–44 for temporary unequip/re-equip staging; if interrupted, the item's observed slot is reported",
      ],
      inputConstraints: {
        position: "integer x/y/z",
        expectedBlock: "anvil | chipped_anvil | damaged_anvil",
        input: "{namespace, slot} (player 9–44, or equipped 5–8/45 auto-staged via 1 free slot)",
        second: "{namespace, slot} (player 9–44, or equipped 5–8/45 auto-staged via 1 free slot)",
        rename: "string",
        destination: "{namespace, slot} (player 9–44, matching armor 5–8, or 45; optional when previewOnly=true)",
        expectedResult: "observed item constraint",
        maxXpLevels: "0–100",
        previewOnly: "optional boolean (inspect output and XP cost without spending)",
        timeoutMs: TIMEOUT(30_000),
      },
      evidence: [
        "the B05 action receipt with anvil window evidence",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readAnvilInput,
      invoke: (input, request) =>
        actions.anvil({
          position: input.position,
          expectedBlock: input.expectedBlock as never,
          input: input.input,
          ...(input.destination === undefined ? {} : { destination: input.destination }),
          ...(input.second === undefined ? {} : { second: input.second }),
          ...(input.rename === undefined ? {} : { rename: input.rename }),
          ...(input.expectedResult === undefined
            ? {}
            : { expectedResult: input.expectedResult }),
          ...(input.maxXpLevels === undefined
            ? {}
            : { maxXpLevels: input.maxXpLevels }),
          ...(input.previewOnly === undefined ? {} : { previewOnly: input.previewOnly }),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          ...signalOf(request),
        }),
      output: (input) => ({ position: input.position }),
    }),
    actionTemplate(actions, {
      bindingKey: "minecraft-mineflayer/base/enchant",
      implementationId: "minecraft.base.enchant",
      operationName: "Operate one exact enchanting table",
      noun: "enchanting operation",
      preconditions: [
        "the exact enchanting table matches expectedBlock and is in reach",
        "either previewOnly=true or option (0–2), lapis (player 9–44), destination, and maxXpLevels are supplied",
        "an explicit worn armor (5–8) or off-hand (45) item requires 1 free slot in 9–44 for temporary unequip/re-equip staging; if interrupted, the item's observed slot is reported",
      ],
      inputConstraints: {
        position: "integer x/y/z",
        expectedBlock: "enchanting_table",
        item: "{namespace, slot} (player 9–44, or equipped 5–8/45 auto-staged via 1 free slot)",
        lapis: "{namespace, slot} (player 9–44; optional when previewOnly=true)",
        option: "0–2 (optional when previewOnly=true)",
        destination: "{namespace, slot} (player 9–44, matching armor 5–8, or 45; optional when previewOnly=true)",
        expectedEnchantment: "enchantment id",
        maxXpLevels: "0–100",
        previewOnly: "optional boolean (inspect 3 table options without spending)",
        timeoutMs: TIMEOUT(30_000),
      },
      evidence: [
        "the B05 action receipt with enchanting window evidence",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readEnchantInput,
      invoke: (input, request) =>
        actions.enchant({
          position: input.position,
          expectedBlock: input.expectedBlock as never,
          item: input.item,
          ...(input.lapis === undefined ? {} : { lapis: input.lapis }),
          ...(input.option === undefined ? {} : { option: input.option as 0 | 1 | 2 }),
          ...(input.destination === undefined ? {} : { destination: input.destination }),
          ...(input.expectedEnchantment === undefined
            ? {}
            : { expectedEnchantment: input.expectedEnchantment }),
          ...(input.maxXpLevels === undefined
            ? {}
            : { maxXpLevels: input.maxXpLevels }),
          ...(input.previewOnly === undefined ? {} : { previewOnly: input.previewOnly }),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          ...signalOf(request),
        }),
      output: (input) => ({ position: input.position }),
    }),
    actionTemplate(actions, {
      bindingKey: "minecraft-mineflayer/base/craft",
      implementationId: "minecraft.base.craft",
      operationName: "Execute one exact crafting recipe",
      noun: "crafting",
      preconditions: [
        "the exact result identity and executions are supplied",
        "when materials/slots/table are supplied they are readable and still match",
      ],
      inputConstraints: {
        result: "observed item constraint",
        executions: "1–64",
        table: "exact block position plus expectedBlock",
        materials: "0–16 item constraints",
        sourceSlots: "0–36 explicit slots",
        destination: "{namespace, slot}",
        recipeFingerprint: "recipe identity when ambiguous",
        closeContainer: "boolean",
        timeoutMs: TIMEOUT(120_000),
      },
      evidence: [
        "the B05 action receipt with crafting window evidence",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readCraftInput,
      invoke: (input, request) =>
        actions.craft({
          result: input.result,
          executions: input.executions,
          ...(input.destination === undefined
            ? {}
            : { destination: input.destination }),
          ...(input.table === undefined ? {} : { table: input.table }),
          ...(input.materials === undefined
            ? {}
            : { materials: input.materials }),
          ...(input.sourceSlots === undefined
            ? {}
            : { sourceSlots: input.sourceSlots }),
          ...(input.recipeFingerprint === undefined
            ? {}
            : { recipeFingerprint: input.recipeFingerprint }),
          ...(input.closeContainer === undefined
            ? {}
            : { closeContainer: input.closeContainer }),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          ...signalOf(request),
        }),
      output: (_input, receipt) => POSITION_OF_SELF(receipt),
    }),
  ]);
}
