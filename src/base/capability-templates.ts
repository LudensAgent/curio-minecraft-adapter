/**
 * Base templates for B09 navigation and B10 capability helpers.
 *
 * A template validates the caller's exact request, delegates to the owner's
 * navigation coordinator or capability surface, and projects the result into
 * a B05-shaped receipt plus a stable domain output. Targets, directions,
 * vehicles, portals and edit authorizations are always caller-supplied.
 */

import type { AdapterEffectDeclaration } from "@ludensagent/execution/contracts";
import { resolveOptionalSupportAndFace } from "../actions/targets.ts";
import type { MinecraftBlockFace } from "../actions/types.ts";
import { readBuildBatchStepPositions } from "../capabilities/editing.ts";
import {
  formatInspectBoxSwapHint,
  INSPECT_BOX_VOLUME_EXAMPLES,
  MAX_INSPECT_BOX_CELLS,
  MAX_INSPECT_BOX_DISTANCE,
} from "../capabilities/facts.ts";
import { DEFAULT_DRIVE_MAX_DURATION_MS } from "../capabilities/vehicle.ts";
import { OBSERVED_ENTITY_TYPES, type MinecraftObserveEntitiesRequest } from "../capabilities/types.ts";
import type {
  MinecraftBuildBatchRepositionPolicy,
  MinecraftBuildBatchStep,
  MinecraftCapabilities,
  MinecraftEngageTargetSpec,
  MinecraftShootEntityRequest,
  MinecraftSwimRequest,
} from "../capabilities/types.ts";
import { DEFAULT_NAVIGATION_LIMITS } from "../navigation/budget.ts";
import {
  MAX_NAVIGATION_EDIT_CAP,
  normalizeNavigationEditAuthorization,
} from "../navigation/edit-assist.ts";
import type {
  MinecraftNavigation,
  MinecraftNavigationEditAuthorization,
} from "../navigation/types.ts";
import type {
  MinecraftBaseActionOutcome,
  MinecraftBaseActionRequest,
} from "../operations/port.ts";
import type { MinecraftBaseTemplate } from "./templates.ts";
import {
  MinecraftBaseTemplateInputError,
  inputFail,
  optional,
  readArray,
  readDriveVehicleInput,
  readFiniteNumber,
  readInteger,
  readObject,
  readOptionalBoolean,
  readOptionalInteger,
  readOptionalMiningTool,
  readOptionalString,
  readPosition,
  readEnumString,
  readRequiredString,
  readVec3,
  requestOutput,
  validationOf,
  DIRECTIONS,
  FACES,
  type MinecraftBasePosition,
  readEntityId,
} from "./input.ts";
import {
  capabilityReceipt,
  unavailableReceipt,
  type CapabilityEnvironment,
  type CapabilityResultView,
} from "./capability-receipt.ts";

const NAVIGATION_MODES = ["walk", "step", "drop", "jump", "ladder"] as const;

const GRANT_AUTHORIZATION = [
  "L4 admission must grant the exact SkillRef before dispatch; the adapter does not read an authorization flag from inputs.",
] as const;
const LEDGER_RECOVERY = [
  "Read the durable B06 operation record by the exact L4 operationId; a recorded result is returned as-is.",
  "An unknown operation is never replayed by the adapter.",
] as const;
const SHARED_CANCELLATION = [
  "An AbortSignal is a cancellation request, not proof that the operation stopped.",
  "The adapter reports cancelled only after the operation stopped and the effect boundary was read; an unreadable boundary stays unknown.",
] as const;

export interface CapabilityTemplateBody {
  readonly navigation?: () => MinecraftNavigation | undefined;
  readonly capabilities?: () => MinecraftCapabilities | undefined;
  readonly environment?: () => CapabilityEnvironment;
  readonly now?: () => number;
}

interface CapabilityTemplateSpec<I> {
  readonly bindingKey: string;
  readonly implementationId: string;
  readonly operationName: string;
  readonly noun: string;
  readonly seam: "navigation" | "capabilities";
  readonly readOnly?: boolean;
  readonly preconditions: readonly string[];
  readonly inputConstraints: Readonly<Record<string, string>>;
  readonly evidence: readonly string[];
  readonly effects?: readonly { effectKey: string; description: string }[];
  readonly read: (inputs: Readonly<Record<string, unknown>>) => I;
  readonly run: (
    seam: MinecraftNavigation | MinecraftCapabilities,
    input: I,
    request: MinecraftBaseActionRequest
  ) => Promise<{
    readonly result: CapabilityResultView;
    readonly output: Record<string, unknown>;
    readonly effectsKnown?: boolean;
  }>;
  readonly declareEffects?: (
    input: I
  ) => readonly AdapterEffectDeclaration[];
}

function statusSemantics(noun: string) {
  return [
    {
      status: "completed" as const,
      meaning: `the ${noun} result measured the requested target state`,
    },
    {
      status: "rejected" as const,
      meaning:
        "no operation was dispatched: invalid input, missing owner seam, or a failed precondition/authorization",
    },
    {
      status: "failed" as const,
      meaning:
        "the operation ran but did not reach the requested target; the receipt carries the stop reason and the measured progress",
    },
    {
      status: "cancelled" as const,
      meaning:
        "cancellation stopped the operation and the readback did not confirm the target state",
    },
    {
      status: "unknown" as const,
      meaning:
        "the outcome could not be measured after dispatch; the operation is never replayed",
    },
  ];
}

function capabilityTemplate<I>(
  body: CapabilityTemplateBody,
  spec: CapabilityTemplateSpec<I>
): MinecraftBaseTemplate {
  return {
    bindingKey: spec.bindingKey,
    implementationId: spec.implementationId,
    implementationVersion: "1.0.0",
    ...(spec.readOnly === true ? { readOnly: true } : {}),
    operationName: spec.operationName,
    preconditions: spec.preconditions,
    effects: spec.effects ?? [],
    inputConstraints: spec.inputConstraints,
    authorization: GRANT_AUTHORIZATION,
    evidence: spec.evidence,
    statusSemantics: statusSemantics(spec.noun),
    partialEvidenceSemantics:
      "Measured progress without the target state is partial evidence; an unreadable outcome after dispatch stays unknown.",
    cancellation: SHARED_CANCELLATION,
    recovery: LEDGER_RECOVERY,
    validateInputs: (inputs) => validationOf(() => spec.read(inputs)),
    declareEffects: (inputs) => {
      try {
        return spec.declareEffects?.(spec.read(inputs)) ?? [];
      } catch (error) {
        if (error instanceof MinecraftBaseTemplateInputError) return [];
        throw error;
      }
    },
    async invoke(request): Promise<MinecraftBaseActionOutcome> {
      const input = spec.read(request.inputs);
      const seam =
        spec.seam === "navigation" ? body.navigation?.() : body.capabilities?.();
      const environment = body.environment?.();
      const now = body.now?.() ?? 0;
      if (seam === undefined || environment === undefined) {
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
          code: "spatial_unavailable",
          reason:
            seam === undefined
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
      const completed = await spec.run(seam, input, request);
      const receipt = capabilityReceipt({
        operationId: request.operationId,
        result: completed.result,
        environment,
        now,
        inputs: request.inputs,
        reservedEffects: request.reservedEffects,
        ...(completed.effectsKnown === undefined
          ? {}
          : { effectsKnown: completed.effectsKnown }),
      });
      return Object.freeze({
        receipt,
        output: Object.freeze({
          ...requestOutput(receipt),
          ...optional(receipt.stopReason ?? undefined, "stopReason"),
          ...optional(receipt.summary, "summary"),
          ...completed.output,
        }),
      });
    },
  };
}

/* ------------------------------------------------------------------ readers */

interface BudgetInput {
  readonly maxWallTimeMs?: number;
  readonly maxDistance?: number;
  readonly maxSegments?: number;
  readonly maxActions?: number;
  readonly maxSearchRuns?: number;
  readonly maxSearchNodes?: number;
  readonly maxSearchEdges?: number;
  readonly maxSurfaceReads?: number;
  readonly maxSections?: number;
  readonly maxVerifications?: number;
  readonly maxFrontierProbes?: number;
  readonly maxReplans?: number;
  readonly perSegmentTimeoutMs?: number;
}

const BUDGET_FIELDS = [
  "maxWallTimeMs",
  "maxDistance",
  "maxSegments",
  "maxActions",
  "maxSearchRuns",
  "maxSearchNodes",
  "maxSearchEdges",
  "maxSurfaceReads",
  "maxSections",
  "maxVerifications",
  "maxFrontierProbes",
  "maxReplans",
  "perSegmentTimeoutMs",
] as const;

function readBudget(value: unknown, field: string): BudgetInput {
  const raw = readObject(value, field, BUDGET_FIELDS, []);
  return Object.fromEntries(
    BUDGET_FIELDS.flatMap((key) => {
      const entry = readOptionalInteger(
        raw[key],
        `${field}.${key}`,
        1,
        10_000_000
      );
      if (entry === undefined) return [];
      // Accept maxSearchRuns for schema compatibility, but always use the
      // planner default (128) so callers cannot starve route search.
      if (key === "maxSearchRuns") return [];
      return [[key, entry]];
    })
  ) as BudgetInput;
}

interface ArrivalInput {
  readonly allowFrontier?: boolean;
  readonly kind: "exact" | "near" | "reach-block";
  readonly radius?: number;
  readonly metric?: "horizontal" | "3d";
}

function readArrival(value: unknown, field: string): ArrivalInput {
  const raw = readObject(
    value,
    field,
    ["kind", "radius", "metric", "allowFrontier"],
    ["kind"]
  );
  if (raw.kind !== "exact" && raw.kind !== "near" && raw.kind !== "reach-block") {
    inputFail(`${field}.kind`, "must be exact, near or reach-block");
  }
  const metric =
    raw.metric === undefined
      ? undefined
      : raw.metric === "horizontal" || raw.metric === "3d"
        ? raw.metric
        : inputFail(`${field}.metric`, "must be horizontal or 3d");
  const allowFrontier = readOptionalBoolean(raw.allowFrontier, `${field}.allowFrontier`);
  return {
    kind: raw.kind,
    ...(allowFrontier === undefined ? {} : { allowFrontier }),
    ...(raw.radius === undefined
      ? {}
      : { radius: readFiniteNumber(raw.radius, `${field}.radius`, 0, 64) }),
    ...(metric === undefined ? {} : { metric }),
  };
}

type TravelTargetInput =
  | {
      readonly kind: "feet" | "cell";
      readonly position: { readonly x: number; readonly y: number; readonly z: number };
    }
  | {
      readonly kind: "reach-block";
      readonly position: { readonly x: number; readonly y: number; readonly z: number };
      readonly expectedBlock?: string;
    };

function readNavigationEditAuthorization(
  value: unknown,
  field: string
): MinecraftNavigationEditAuthorization | undefined {
  const raw = readObject(
    value,
    field,
    ["dig", "place", "maxEdits", "bridgeItems", "placeItem", "tool", "avoidHazards"],
    []
  );
  const dig = readOptionalBoolean(raw.dig, `${field}.dig`);
  const place = readOptionalBoolean(raw.place, `${field}.place`);
  if (dig !== true && place !== true) {
    return undefined;
  }
  const maxEdits =
    readOptionalInteger(
      raw.maxEdits,
      `${field}.maxEdits`,
      1,
      MAX_NAVIGATION_EDIT_CAP
    ) ?? 4;
  const bridgeItems =
    raw.bridgeItems === undefined
      ? undefined
      : readArray(raw.bridgeItems, `${field}.bridgeItems`, 1, 8).map(
          (entry, index) =>
            readRequiredString(entry, `${field}.bridgeItems[${index}]`)
        );
  const tool =
    raw.tool === undefined
      ? undefined
      : (() => {
          const entry = readObject(
            raw.tool,
            `${field}.tool`,
            ["item", "inventorySlot"],
            ["item"]
          );
          return {
            item: readRequiredString(entry.item, `${field}.tool.item`),
            ...(entry.inventorySlot === undefined
              ? {}
              : {
                  inventorySlot: readInteger(
                    entry.inventorySlot,
                    `${field}.tool.inventorySlot`,
                    0,
                    45
                  ),
                }),
          };
        })();
  const avoidHazards = readOptionalBoolean(
    raw.avoidHazards,
    `${field}.avoidHazards`
  );
  const parsed: MinecraftNavigationEditAuthorization = {
    ...(dig === undefined ? {} : { dig }),
    ...(place === undefined ? {} : { place }),
    maxEdits,
    ...(bridgeItems === undefined ? {} : { bridgeItems }),
    ...optional(readOptionalString(raw.placeItem, `${field}.placeItem`), "placeItem"),
    ...(tool === undefined ? {} : { tool }),
    ...(avoidHazards === undefined ? {} : { avoidHazards }),
  };
  const checked = normalizeNavigationEditAuthorization(parsed);
  if (typeof checked === "string") {
    inputFail(field, checked);
  }
  return parsed;
}

interface TravelInput {
  readonly target: TravelTargetInput;
  readonly arrival?: ArrivalInput;
  readonly allowedModes?: readonly string[];
  readonly targetSource?: {
    readonly kind: string;
    readonly ref?: string;
    readonly revision?: string;
  };
  readonly budget?: BudgetInput;
  readonly editAuthorization?: MinecraftNavigationEditAuthorization;
  readonly stopOnHostileDistance?: number;
}

function readOptionalStopOnHostileDistance(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 2 || value > 16) {
    inputFail("inputs.stopOnHostileDistance", "must be a finite number in [2, 16]");
  }
  return value;
}

function readTravelInput(
  inputs: Readonly<Record<string, unknown>>
): TravelInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["target", "arrival", "allowedModes", "targetSource", "budget", "editAuthorization", "stopOnHostileDistance"],
    ["target"]
  );
  const target = readObject(
    raw.target,
    "inputs.target",
    ["kind", "position", "expectedBlock"],
    ["kind", "position"]
  );
  if (
    target.kind !== "feet" &&
    target.kind !== "cell" &&
    target.kind !== "reach-block"
  ) {
    inputFail("inputs.target.kind", "must be feet, cell or reach-block");
  }
  const rawPosition = readVec3(target.position, "inputs.target.position");
  const position =
    target.kind === "cell" || target.kind === "reach-block"
      ? {
          x: Math.floor(rawPosition.x),
          y: Math.floor(rawPosition.y),
          z: Math.floor(rawPosition.z),
        }
      : rawPosition;
  const expectedBlock = readOptionalString(
    target.expectedBlock,
    "inputs.target.expectedBlock"
  );
  const targetSource =
    raw.targetSource === undefined
      ? undefined
      : (() => {
          const source = readObject(
            raw.targetSource,
            "inputs.targetSource",
            ["kind", "ref", "revision"],
            ["kind"]
          );
          return {
            kind: readRequiredString(source.kind, "inputs.targetSource.kind"),
            ...(source.ref === undefined
              ? {}
              : {
                  ref: readRequiredString(source.ref, "inputs.targetSource.ref"),
                }),
            ...(source.revision === undefined
              ? {}
              : {
                  revision: readRequiredString(
                    source.revision,
                    "inputs.targetSource.revision"
                  ),
                }),
          };
        })();
  const rawArrival =
    raw.arrival === undefined ? undefined : readArrival(raw.arrival, "inputs.arrival");
  // Normalize compatible target/arrival pairings so callers do not trip on
  // redundant pair syntax or minor radius/decimal mismatches:
  //   - `{ target: { kind: "cell" }, arrival: { kind: "reach-block" } }` -> target.kind = "reach-block"
  //   - `{ target: { kind: "reach-block" }, arrival: undefined | near | exact }` -> arrival.kind = "reach-block"
  //   - `{ arrival: { kind: "exact", radius > 0 } }` -> `{ kind: "near", radius, metric }`
  //   - `{ arrival: { kind: "near" } }` without radius -> radius = 1
  //   - `{ target: { kind: "feet" } }` without arrival -> `{ kind: "near", radius: 0.5, metric: "3d" }`
  const normalizedTargetKind =
    target.kind === "cell" && rawArrival?.kind === "reach-block"
      ? "reach-block"
      : target.kind;
  const frontierOption = rawArrival?.allowFrontier === undefined ? {} : { allowFrontier: rawArrival.allowFrontier };
  let arrival: ArrivalInput | undefined =
    normalizedTargetKind === "reach-block" &&
    (rawArrival === undefined ||
      rawArrival.kind === "near" ||
      rawArrival.kind === "exact")
      ? {
          kind: "reach-block",
          ...frontierOption,
          ...(rawArrival?.radius !== undefined && rawArrival.radius > 0
            ? { radius: rawArrival.radius }
            : {}),
        }
      : rawArrival;
  if ((normalizedTargetKind === "reach-block") !== (arrival?.kind === "reach-block")) {
    inputFail(
      "inputs.arrival.kind",
      "a reach-block target and arrival must be supplied together"
    );
  }
  if (arrival?.kind === "exact" && arrival.radius !== undefined) {
    arrival =
      arrival.radius > 0
        ? {
            kind: "near",
            radius: arrival.radius,
            metric: arrival.metric ?? "3d",
            ...frontierOption,
          }
        : { kind: "exact", ...frontierOption };
  }
  if (arrival?.kind === "near" && arrival.radius === undefined) {
    arrival = {
      kind: "near",
      radius: 1,
      ...frontierOption,
      ...(arrival.metric === undefined ? {} : { metric: arrival.metric }),
    };
  }
  if (normalizedTargetKind === "feet" && arrival === undefined) {
    arrival = { kind: "near", radius: 0.5, metric: "3d" };
  }
  if (
    arrival?.kind === "reach-block" &&
    arrival.radius !== undefined &&
    arrival.radius <= 0
  ) {
    inputFail("inputs.arrival.radius", "must be a positive finite number");
  }
  const editAuthorization =
    raw.editAuthorization === undefined
      ? undefined
      : readNavigationEditAuthorization(
          raw.editAuthorization,
          "inputs.editAuthorization"
        );
  return {
    target:
      normalizedTargetKind === "reach-block"
        ? {
            kind: "reach-block",
            position,
            ...(expectedBlock === undefined ? {} : { expectedBlock }),
          }
        : { kind: normalizedTargetKind, position },
    ...(arrival === undefined ? {} : { arrival }),
    ...(raw.allowedModes === undefined
      ? {}
      : {
          allowedModes: readArray(
            raw.allowedModes,
            "inputs.allowedModes",
            1,
            5
          ).map((entry, index) =>
            readEnumString(
              entry,
              `inputs.allowedModes[${index}]`,
              NAVIGATION_MODES
            )
          ),
        }),
    ...(targetSource === undefined ? {} : { targetSource }),
    ...(raw.budget === undefined
      ? {}
      : { budget: readBudget(raw.budget, "inputs.budget") }),
    ...(editAuthorization === undefined ? {} : { editAuthorization }),
    ...(raw.stopOnHostileDistance === undefined
      ? {}
      : { stopOnHostileDistance: readOptionalStopOnHostileDistance(raw.stopOnHostileDistance) }),
  };
}

interface ExploreInput {
  readonly direction: string;
  readonly distance: number;
  readonly origin?: { readonly x: number; readonly y: number; readonly z: number };
  readonly maxLateral: number;
  readonly maxDescent?: number;
  readonly descend?: boolean;
  readonly maxAscent?: number;
  readonly stop?: {
    readonly kind: string;
    readonly target?: string;
    readonly maxDistance?: number;
  };
  readonly allowedModes?: readonly string[];
  readonly unknownFrontierPolicy?: string;
  readonly budget?: BudgetInput;
  readonly editAuthorization?: MinecraftNavigationEditAuthorization;
  readonly stopOnHostileDistance?: number;
}

const DIRECTION_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  n: "N",
  north: "N",
  ne: "NE",
  northeast: "NE",
  "north-east": "NE",
  e: "E",
  east: "E",
  se: "SE",
  southeast: "SE",
  "south-east": "SE",
  s: "S",
  south: "S",
  sw: "SW",
  southwest: "SW",
  "south-west": "SW",
  w: "W",
  west: "W",
  nw: "NW",
  northwest: "NW",
  "north-west": "NW",
});

function readCompassDirection(value: unknown, field: string): string {
  if (typeof value === "string") {
    const canonical = DIRECTION_ALIASES[value.trim().toLowerCase()];
    if (canonical !== undefined) return canonical;
  }
  return readEnumString(value, field, DIRECTIONS);
}

function readExploreInput(
  inputs: Readonly<Record<string, unknown>>
): ExploreInput {
  const raw = readObject(
    inputs,
    "inputs",
    [
      "direction",
      "distance",
      "origin",
      "maxLateral",
      "maxDescent",
      "descend",
      "maxAscent",
      "stop",
      "allowedModes",
      "unknownFrontierPolicy",
      "budget",
      "editAuthorization",
      "stopOnHostileDistance",
    ],
    ["direction", "distance"]
  );
  const distance = readFiniteNumber(
    raw.distance,
    "inputs.distance",
    0,
    2048
  );
  if (distance <= 0) {
    inputFail("inputs.distance", "must be greater than 0 and at most 2048");
  }
  const descend = readOptionalBoolean(raw.descend, "inputs.descend");
  const maxAscent = raw.maxAscent === undefined
    ? undefined
    : readFiniteNumber(raw.maxAscent, "inputs.maxAscent", 0, 128);
  const stop =
    raw.stop === undefined
      ? undefined
      : (() => {
          const value = readObject(
            raw.stop,
            "inputs.stop",
            ["kind", "target", "maxDistance"],
            ["kind"]
          );
          const kind = readEnumString(value.kind, "inputs.stop.kind", [
            "distance",
            "until-visible",
          ]);
          if (kind === "distance") return { kind };
          const stopTarget = readRequiredString(
            value.target,
            "inputs.stop.target"
          );
          if (stopTarget.length > 64) {
            inputFail("inputs.stop.target", "must be 1-64 characters");
          }
          const maxDistance =
            value.maxDistance === undefined
              ? undefined
              : readFiniteNumber(
                  value.maxDistance,
                  "inputs.stop.maxDistance",
                  0,
                  128
                );
          if (maxDistance !== undefined && maxDistance <= 0) {
            inputFail(
              "inputs.stop.maxDistance",
              "must be greater than 0 and at most 128"
            );
          }
          return {
            kind,
            target: stopTarget,
            ...(maxDistance === undefined ? {} : { maxDistance }),
          };
        })();
  const editAuthorization =
    raw.editAuthorization === undefined
      ? undefined
      : readNavigationEditAuthorization(
          raw.editAuthorization,
          "inputs.editAuthorization"
        );
  return {
    direction: readCompassDirection(raw.direction, "inputs.direction"),
    distance,
    maxLateral:
      raw.maxLateral === undefined
        ? 8
        : readFiniteNumber(raw.maxLateral, "inputs.maxLateral", 0, 128),
    ...(raw.origin === undefined
      ? {}
      : { origin: readVec3(raw.origin, "inputs.origin") }),
    ...(raw.maxDescent === undefined
      ? {}
      : {
          maxDescent: readFiniteNumber(
            raw.maxDescent,
            "inputs.maxDescent",
            0,
            128
          ),
        }),
    // Navigation uses descend=true only for unrestricted descent.
    ...(descend === undefined || (descend && raw.maxDescent !== undefined)
      ? {}
      : { descend }),
    ...(maxAscent === undefined ? {} : { maxAscent }),
    ...(stop === undefined ? {} : { stop }),
    ...(raw.allowedModes === undefined
      ? {}
      : {
          allowedModes: readArray(
            raw.allowedModes,
            "inputs.allowedModes",
            1,
            5
          ).map((entry, index) =>
            readEnumString(
              entry,
              `inputs.allowedModes[${index}]`,
              NAVIGATION_MODES
            )
          ),
        }),
    ...(raw.unknownFrontierPolicy === undefined
      ? {}
      : {
          unknownFrontierPolicy: readEnumString(
            raw.unknownFrontierPolicy,
            "inputs.unknownFrontierPolicy",
            ["probe", "stop"]
          ),
        }),
    ...(raw.budget === undefined
      ? {}
      : { budget: readBudget(raw.budget, "inputs.budget") }),
    ...(editAuthorization === undefined ? {} : { editAuthorization }),
    ...(raw.stopOnHostileDistance === undefined
      ? {}
      : { stopOnHostileDistance: readOptionalStopOnHostileDistance(raw.stopOnHostileDistance) }),
  };
}

type ApproachTargetInput =
  | { readonly kind: "cell"; readonly position: MinecraftBasePosition }
  | {
      readonly kind: "feet";
      readonly position: { readonly x: number; readonly y: number; readonly z: number };
    }
  | {
      readonly kind: "entity";
      readonly entityId: number;
      readonly expectedName?: string;
    };

interface ApproachInput {
  readonly target: ApproachTargetInput;
  readonly arrival?: ArrivalInput;
  readonly budget?: BudgetInput;
}

function readApproachInput(
  inputs: Readonly<Record<string, unknown>>
): ApproachInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["target", "arrival", "budget"],
    ["target"]
  );
  const target = readObject(
    raw.target,
    "inputs.target",
    ["kind", "entityId", "position", "expectedName"],
    ["kind"]
  );
  let parsed: ApproachTargetInput;
  if (target.kind === "cell") {
    parsed = {
      kind: "cell",
      position: readPosition(target.position, "inputs.target.position"),
    };
  } else if (target.kind === "feet") {
    parsed = {
      kind: "feet",
      position: readVec3(target.position, "inputs.target.position"),
    };
  } else if (target.kind === "entity") {
    parsed = {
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
    };
  } else {
    return inputFail("inputs.target.kind", "must be cell, feet or entity");
  }
  const arrival =
    raw.arrival === undefined
      ? undefined
      : readArrival(raw.arrival, "inputs.arrival");
  if (arrival !== undefined && arrival.kind !== "exact" && arrival.kind !== "near") {
    inputFail("inputs.arrival.kind", "must be exact or near");
  }
  if (
    arrival?.kind === "near" &&
    (arrival.radius === undefined || arrival.radius <= 0 || arrival.radius > 8)
  ) {
    inputFail("inputs.arrival.radius", "must be greater than 0 and at most 8");
  }
  if (arrival?.kind === "exact" && arrival.radius !== undefined) {
    inputFail("inputs.arrival.radius", "an exact arrival does not take a radius");
  }
  return {
    target: parsed,
    ...(arrival === undefined ? {} : { arrival }),
    ...(raw.budget === undefined
      ? {}
      : { budget: readBudget(raw.budget, "inputs.budget") }),
  };
}

interface DescendInput {
  readonly target: MinecraftBasePosition;
  readonly maxDrop: number;
  readonly maxDurationMs?: number;
}

function readDescendInput(
  inputs: Readonly<Record<string, unknown>>
): DescendInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["target", "maxDrop", "maxDurationMs"],
    ["target", "maxDrop"]
  );
  return {
    target: readPosition(raw.target, "inputs.target"),
    maxDrop: readInteger(raw.maxDrop, "inputs.maxDrop", 1, 16),
    ...(raw.maxDurationMs === undefined
      ? {}
      : {
          maxDurationMs: readInteger(
            raw.maxDurationMs,
            "inputs.maxDurationMs",
            200,
            30_000
          ),
        }),
  };
}

interface RetreatInput {
  readonly fromEntityId?: number;
  readonly fromPosition?: { readonly x: number; readonly y: number; readonly z: number };
  readonly distance?: number;
  readonly maxDurationMs?: number;
  readonly sprint?: boolean;
}

function readRetreatInput(
  inputs: Readonly<Record<string, unknown>>
): RetreatInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["fromEntityId", "fromPosition", "distance", "maxDurationMs", "sprint"],
    []
  );
  if (raw.fromEntityId === undefined && raw.fromPosition === undefined) {
    inputFail("inputs", "fromEntityId or fromPosition is required");
  }
  return {
    ...(raw.fromEntityId === undefined
      ? {}
      : { fromEntityId: readEntityId(raw.fromEntityId, "inputs.fromEntityId") }),
    ...(raw.fromPosition === undefined
      ? {}
      : { fromPosition: readVec3(raw.fromPosition, "inputs.fromPosition") }),
    ...(raw.distance === undefined
      ? {}
      : { distance: readFiniteNumber(raw.distance, "inputs.distance", 2, 24) }),
    ...(raw.maxDurationMs === undefined
      ? {}
      : {
          maxDurationMs: readInteger(
            raw.maxDurationMs,
            "inputs.maxDurationMs",
            400,
            15_000
          ),
        }),
    ...(raw.sprint === undefined
      ? {}
      : { sprint: readOptionalBoolean(raw.sprint, "inputs.sprint") }),
  };
}

function readSwimInput(inputs: Readonly<Record<string, unknown>>): Omit<MinecraftSwimRequest, "signal"> {
  const raw = readObject(
    inputs,
    "inputs",
    [
      "mode",
      "target",
      "maxDurationMs",
      "maxActions",
      "maxDistance",
      "minOxygen",
      "holdSurface",
      "maxHoldMs",
    ],
    ["mode"]
  );
  if (
    raw.mode !== "water_point" &&
    raw.mode !== "dry_shore" &&
    raw.mode !== "surface"
  ) {
    inputFail("inputs.mode", "must be water_point, dry_shore or surface");
  }
  const holdSurface = readOptionalBoolean(raw.holdSurface, "inputs.holdSurface");
  if (raw.mode === "dry_shore" && holdSurface === true) {
    inputFail("inputs.holdSurface", "dry_shore cannot be combined with holdSurface: true");
  }
  const maxHoldMs = readOptionalInteger(raw.maxHoldMs, "inputs.maxHoldMs", 1_000, 120_000);
  const target =
    raw.target === undefined ? undefined : readVec3(raw.target, "inputs.target");
  if (raw.mode === "surface" && target !== undefined) {
    inputFail("inputs.target", "surface mode does not accept a target");
  }
  if (raw.mode !== "surface" && target === undefined) {
    inputFail(
      "inputs.target",
      'water_point and dry_shore require a target: { x, y, z } (for dry_shore, pass the dry air standing cell above solid ground, not the solid block itself; use mode: "surface" without a target to rise to air)'
    );
  }
  return {
    mode: raw.mode,
    ...(holdSurface === undefined ? {} : { holdSurface }),
    ...(maxHoldMs === undefined ? {} : { maxHoldMs }),
    ...(target === undefined ? {} : { target }),
    ...(raw.maxDurationMs === undefined
      ? {}
      : {
          maxDurationMs: readInteger(
            raw.maxDurationMs,
            "inputs.maxDurationMs",
            1_000,
            20_000
          ),
        }),
    ...(raw.maxActions === undefined
      ? {}
      : {
          maxActions: readInteger(raw.maxActions, "inputs.maxActions", 1, 64),
        }),
    ...(raw.maxDistance === undefined
      ? {}
      : {
          maxDistance: readFiniteNumber(
            raw.maxDistance,
            "inputs.maxDistance",
            1,
            64
          ),
        }),
    ...(raw.minOxygen === undefined
      ? {}
      : {
          minOxygen: readInteger(raw.minOxygen, "inputs.minOxygen", 0, 19),
        }),
  };
}

interface FindItemInput {
  readonly item: string;
  readonly count?: number;
  readonly maxContainers?: number;
}

function readFindItemInput(
  inputs: Readonly<Record<string, unknown>>
): FindItemInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["item", "count", "maxContainers"],
    ["item"]
  );
  const item = readRequiredString(raw.item, "inputs.item");
  const count = readOptionalInteger(raw.count, "inputs.count", 1, 2_304);
  const maxContainers = readOptionalInteger(
    raw.maxContainers,
    "inputs.maxContainers",
    1,
    32
  );
  return {
    item,
    ...(count === undefined ? {} : { count }),
    ...(maxContainers === undefined ? {} : { maxContainers }),
  };
}

const SPATIAL_CATEGORIES = [
  "all",
  "station",
  "container",
  "resource",
  "place",
] as const;

const SPATIAL_QUERY_MODES = ["anchors", "deepest", "farthest", "coverage"] as const;
const SPATIAL_QUERY_DIMENSIONS = ["overworld", "the_nether", "the_end"] as const;

interface SpatialQueryInput {
  readonly mode?: (typeof SPATIAL_QUERY_MODES)[number];
  readonly dimension?: (typeof SPATIAL_QUERY_DIMENSIONS)[number];
  readonly category?: (typeof SPATIAL_CATEGORIES)[number];
  readonly query?: string;
  readonly minCount?: number;
  readonly maxDistance?: number;
  readonly limit?: number;
  readonly center?: { readonly x: number; readonly y: number; readonly z: number };
  readonly maxHorizontalDistance?: number;
  readonly maxY?: number;
  readonly direction?: (typeof DIRECTIONS)[number];
  readonly origin?: { readonly x: number; readonly y: number; readonly z: number };
  readonly coneHalfAngleDeg?: number;
  readonly yBand?: { readonly min?: number; readonly max?: number };
  readonly excludeFluids?: boolean;
  readonly bounds?: {
    readonly minX: number;
    readonly maxX: number;
    readonly minZ: number;
    readonly maxZ: number;
  };
  readonly cellSize?: number;
}

function readSpatialQueryInput(
  inputs: Readonly<Record<string, unknown>>
): SpatialQueryInput {
  const raw = readObject(
    inputs,
    "inputs",
    [
      "mode",
      "dimension",
      "category",
      "query",
      "minCount",
      "maxDistance",
      "limit",
      "center",
      "maxHorizontalDistance",
      "maxY",
      "direction",
      "origin",
      "coneHalfAngleDeg",
      "yBand",
      "excludeFluids",
      "bounds",
      "cellSize",
    ],
    []
  );
  const mode =
    raw.mode === undefined
      ? undefined
      : (readEnumString(
          raw.mode,
          "inputs.mode",
          SPATIAL_QUERY_MODES
        ) as SpatialQueryInput["mode"]);
  const dimension =
    raw.dimension === undefined
      ? undefined
      : (readEnumString(
          raw.dimension,
          "inputs.dimension",
          SPATIAL_QUERY_DIMENSIONS
        ) as SpatialQueryInput["dimension"]);
  const category =
    raw.category === undefined
      ? undefined
      : (readEnumString(
          raw.category,
          "inputs.category",
          SPATIAL_CATEGORIES
        ) as SpatialQueryInput["category"]);
  const query = readOptionalString(raw.query, "inputs.query");
  const minCount = readOptionalInteger(raw.minCount, "inputs.minCount", 1, 4096);
  const maxDistance =
    raw.maxDistance === undefined
      ? undefined
      : readFiniteNumber(raw.maxDistance, "inputs.maxDistance", 1, 512);
  const limit = readOptionalInteger(raw.limit, "inputs.limit", 1, 32);
  const center =
    raw.center === undefined ? undefined : readVec3(raw.center, "inputs.center");
  const maxHorizontalDistance =
    raw.maxHorizontalDistance === undefined
      ? undefined
      : readFiniteNumber(
          raw.maxHorizontalDistance,
          "inputs.maxHorizontalDistance",
          1,
          512
        );
  const maxY =
    raw.maxY === undefined
      ? undefined
      : readFiniteNumber(raw.maxY, "inputs.maxY", -64, 320);
  const direction =
    raw.direction === undefined
      ? undefined
      : (readEnumString(
          raw.direction,
          "inputs.direction",
          DIRECTIONS
        ) as SpatialQueryInput["direction"]);
  if (mode === "farthest" && direction === undefined) {
    inputFail(
      "inputs.direction",
      'mode "farthest" requires direction (N/NE/E/SE/S/SW/W/NW)'
    );
  }
  const origin =
    raw.origin === undefined ? undefined : readVec3(raw.origin, "inputs.origin");
  const coneHalfAngleDeg =
    raw.coneHalfAngleDeg === undefined
      ? undefined
      : readFiniteNumber(raw.coneHalfAngleDeg, "inputs.coneHalfAngleDeg", 5, 90);
  const yBand =
    raw.yBand === undefined
      ? undefined
      : (() => {
          const band = readObject(raw.yBand, "inputs.yBand", ["min", "max"], []);
          const min =
            band.min === undefined
              ? undefined
              : readFiniteNumber(band.min, "inputs.yBand.min", -64, 320);
          const max =
            band.max === undefined
              ? undefined
              : readFiniteNumber(band.max, "inputs.yBand.max", -64, 320);
          if (min !== undefined && max !== undefined && min > max) {
            inputFail("inputs.yBand", "min must be <= max");
          }
          return {
            ...(min === undefined ? {} : { min }),
            ...(max === undefined ? {} : { max }),
          };
        })();
  const excludeFluids = readOptionalBoolean(
    raw.excludeFluids,
    "inputs.excludeFluids"
  );
  const bounds =
    raw.bounds === undefined
      ? undefined
      : (() => {
          const box = readObject(
            raw.bounds,
            "inputs.bounds",
            ["minX", "maxX", "minZ", "maxZ"],
            ["minX", "maxX", "minZ", "maxZ"]
          );
          const minX = readFiniteNumber(box.minX, "inputs.bounds.minX", -30_000_000, 30_000_000);
          const maxX = readFiniteNumber(box.maxX, "inputs.bounds.maxX", -30_000_000, 30_000_000);
          const minZ = readFiniteNumber(box.minZ, "inputs.bounds.minZ", -30_000_000, 30_000_000);
          const maxZ = readFiniteNumber(box.maxZ, "inputs.bounds.maxZ", -30_000_000, 30_000_000);
          if (minX > maxX || minZ > maxZ) {
            inputFail("inputs.bounds", "minX <= maxX and minZ <= maxZ required");
          }
          if (maxX - minX > 1024 || maxZ - minZ > 1024) {
            inputFail("inputs.bounds", "span must not exceed 1024 blocks per axis");
          }
          return { minX, maxX, minZ, maxZ };
        })();
  const cellSize = readOptionalInteger(raw.cellSize, "inputs.cellSize", 16, 256);
  return {
    ...(mode === undefined ? {} : { mode }),
    ...(dimension === undefined ? {} : { dimension }),
    ...(category === undefined ? {} : { category }),
    ...(query === undefined ? {} : { query }),
    ...(minCount === undefined ? {} : { minCount }),
    ...(maxDistance === undefined ? {} : { maxDistance }),
    ...(limit === undefined ? {} : { limit }),
    ...(center === undefined ? {} : { center }),
    ...(maxHorizontalDistance === undefined ? {} : { maxHorizontalDistance }),
    ...(maxY === undefined ? {} : { maxY }),
    ...(direction === undefined ? {} : { direction }),
    ...(origin === undefined ? {} : { origin }),
    ...(coneHalfAngleDeg === undefined ? {} : { coneHalfAngleDeg }),
    ...(yBand === undefined ? {} : { yBand }),
    ...(excludeFluids === undefined ? {} : { excludeFluids }),
    ...(bounds === undefined ? {} : { bounds }),
    ...(cellSize === undefined ? {} : { cellSize }),
  };
}

const SPATIAL_MARK_PLACE_ACTIONS = ["set", "remove"] as const;

interface SpatialMarkPlaceInput {
  readonly name: string;
  readonly action?: "set" | "remove";
  readonly position?: { readonly x: number; readonly y: number; readonly z: number };
  readonly note?: string;
}

function readSpatialMarkPlaceInput(
  inputs: Readonly<Record<string, unknown>>
): SpatialMarkPlaceInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["name", "action", "position", "note"],
    ["name"]
  );
  if (typeof raw.name !== "string") {
    inputFail("inputs.name", "must be a non-empty string");
  }
  const name = raw.name.trim();
  if (name.length === 0 || name.length > 64) {
    inputFail("inputs.name", "must be 1..64 characters");
  }
  const action =
    raw.action === undefined
      ? undefined
      : (readEnumString(
          raw.action,
          "inputs.action",
          SPATIAL_MARK_PLACE_ACTIONS
        ) as SpatialMarkPlaceInput["action"]);
  const position =
    raw.position === undefined
      ? undefined
      : readVec3(raw.position, "inputs.position");
  let note: string | undefined;
  if (raw.note !== undefined) {
    if (typeof raw.note !== "string") {
      inputFail("inputs.note", "must be a string");
    }
    const trimmed = raw.note.trim();
    if (trimmed.length > 200) {
      inputFail("inputs.note", "must be at most 200 characters");
    }
    if (trimmed.length > 0) {
      note = trimmed;
    }
  }
  return {
    name,
    ...(action === undefined ? {} : { action }),
    ...(position === undefined ? {} : { position }),
    ...(note === undefined ? {} : { note }),
  };
}

interface PickupInput {
  readonly entityId: number;
  readonly budget?: BudgetInput;
  readonly confirmMs?: number;
}

function readPickupInput(
  inputs: Readonly<Record<string, unknown>>
): PickupInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["entityId", "budget", "confirmMs"],
    ["entityId"]
  );
  return {
    entityId: readEntityId(raw.entityId, "inputs.entityId"),
    ...(raw.budget === undefined
      ? {}
      : { budget: readBudget(raw.budget, "inputs.budget") }),
    ...(raw.confirmMs === undefined
      ? {}
      : {
          confirmMs: readInteger(raw.confirmMs, "inputs.confirmMs", 500, 5_000),
        }),
  };
}

interface HoldItemInput {
  readonly item: string;
  readonly inventorySlot?: number;
  readonly hand?: "main" | "off-hand";
  readonly durationMs: number;
  readonly timeoutMs?: number;
}

function readHoldItemInput(
  inputs: Readonly<Record<string, unknown>>
): HoldItemInput {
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

interface FishInput {
  readonly aim?: MinecraftBasePosition;
  readonly maxWaitMs?: number;
  readonly inventorySlot?: number;
}

function readFishInput(inputs: Readonly<Record<string, unknown>>): FishInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["aim", "maxWaitMs", "inventorySlot"],
    []
  );
  return {
    ...(raw.aim === undefined
      ? {}
      : { aim: readPosition(raw.aim, "inputs.aim") }),
    ...(raw.maxWaitMs === undefined
      ? {}
      : {
          maxWaitMs: readInteger(raw.maxWaitMs, "inputs.maxWaitMs", 1_000, 60_000),
        }),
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
  };
}

type EditAuthorizationInput = { readonly edit: true; readonly maxActions?: number };

function readEditAuthorization(value: unknown, field: string, maximum = 128): EditAuthorizationInput {
  const raw = readObject(value, field, ["edit", "maxActions"], ["edit"]);
  if (raw.edit !== true) inputFail(`${field}.edit`, "must be true");
  return {
    edit: true,
    ...(raw.maxActions === undefined
      ? {}
      : {
          maxActions: readInteger(raw.maxActions, `${field}.maxActions`, 1, maximum),
        }),
  };
}

interface ExcavateInput {
  readonly direction?: string;
  readonly mode: "tunnel" | "stairs_down" | "stairs_up" | "stairs" | "shaft_down";
  readonly length: number;
  readonly authorization: EditAuthorizationInput;
  readonly tool?: { readonly item: string; readonly inventorySlot?: number };
  readonly floorBlock?: { readonly item: string; readonly inventorySlot?: number };
  readonly stopOnBlocks?: readonly string[];
  readonly stopOnHostileDistance?: number;
}

interface BuildApplyBatchInput {
  readonly steps: readonly MinecraftBuildBatchStep[];
  readonly maxDurationMs?: number;
  readonly reposition?: MinecraftBuildBatchRepositionPolicy;
  readonly stopOnHostileDistance?: number;
}

function readBuildApplyBatchInput(
  inputs: Readonly<Record<string, unknown>>
): BuildApplyBatchInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["steps", "maxDurationMs", "reposition", "stopOnHostileDistance"],
    ["steps"]
  );
  const rawSteps = readArray(raw.steps, "inputs.steps", 1, 48);
  const expandedSteps = Array.from(rawSteps, (entry, idx) => {
    const field = `inputs.steps[${idx}]`;
    const obj = readObject(
      entry,
      field,
      [
        "kind",
        "position",
        "positions",
        "item",
        "inventorySlot",
        "support",
        "face",
        "expectedPlacedBlock",
        "sneak",
        "expectedBlock",
        "tool",
      ],
      ["kind"]
    );
    return readBuildBatchStepPositions(obj, field, readPosition, inputFail)
      .map((position) => ({ field, obj, position }));
  }).flat();
  if (expandedSteps.length > 48) {
    inputFail("inputs.steps", "must expand to at most 48 caller-selected edits");
  }
  const steps = expandedSteps.map(({ field, obj, position }): MinecraftBuildBatchStep => {
    const kind = obj.kind;
    if (kind === "place") {
      if (obj.tool !== undefined) {
        inputFail(
          field,
          'kind="place" does not accept tool; pass top-level item/inventorySlot instead'
        );
      }
      const item = readRequiredString(obj.item, `${field}.item`);
      const inventorySlot = readOptionalInteger(
        obj.inventorySlot,
        `${field}.inventorySlot`,
        0,
        45
      );
      let support =
        obj.support === undefined
          ? undefined
          : readPosition(obj.support, `${field}.support`);
      let face =
        obj.face === undefined
          ? undefined
          : (readEnumString(obj.face, `${field}.face`, FACES) as
              | "up"
              | "down"
              | "north"
              | "south"
              | "east"
              | "west");
      if (support === undefined && face !== undefined) {
        const offset =
          face === "up"
            ? [0, 1, 0]
            : face === "down"
              ? [0, -1, 0]
              : face === "east"
                ? [1, 0, 0]
                : face === "west"
                  ? [-1, 0, 0]
                  : face === "south"
                    ? [0, 0, 1]
                    : [0, 0, -1];
        support = {
          x: position.x - offset[0]!,
          y: position.y - offset[1]!,
          z: position.z - offset[2]!,
        };
      } else if (support !== undefined && face === undefined) {
        const dx = position.x - support.x;
        const dy = position.y - support.y;
        const dz = position.z - support.z;
        if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) !== 1) {
          inputFail(
            `${field}.support`,
            "support must be orthogonally adjacent to position when face is omitted"
          );
        }
        face =
          dy === 1
            ? "up"
            : dy === -1
              ? "down"
              : dx === 1
                ? "east"
                : dx === -1
                  ? "west"
                  : dz === 1
                    ? "south"
                    : "north";
      }
      const expectedPlacedBlock = readOptionalString(
        obj.expectedPlacedBlock,
        `${field}.expectedPlacedBlock`
      );
      const sneak = readOptionalBoolean(obj.sneak, `${field}.sneak`);
      return {
        kind: "place",
        position,
        item,
        ...(inventorySlot === undefined ? {} : { inventorySlot }),
        ...(support === undefined ? {} : { support }),
        ...(face === undefined ? {} : { face }),
        ...(expectedPlacedBlock === undefined ? {} : { expectedPlacedBlock }),
        ...(sneak === undefined ? {} : { sneak }),
      };
    }
    if (kind === "mine") {
      if (obj.item !== undefined || obj.inventorySlot !== undefined) {
        inputFail(
          field,
          'kind="mine" does not accept top-level item/inventorySlot; pass tool: { item, inventorySlot? } instead'
        );
      }
      const expectedBlock = readOptionalString(
        obj.expectedBlock,
        `${field}.expectedBlock`
      );
      const tool =
        obj.tool === undefined
          ? undefined
          : (() => {
              const t = readObject(
                obj.tool,
                `${field}.tool`,
                ["item", "inventorySlot"],
                ["item"]
              );
              const tSlot = readOptionalInteger(
                t.inventorySlot,
                `${field}.tool.inventorySlot`,
                0,
                45
              );
              return {
                item: readRequiredString(t.item, `${field}.tool.item`),
                ...(tSlot === undefined ? {} : { inventorySlot: tSlot }),
              };
            })();
      return {
        kind: "mine",
        position,
        ...(expectedBlock === undefined ? {} : { expectedBlock }),
        ...(tool === undefined ? {} : { tool }),
      };
    }
    if (kind === "use_item") {
      if (obj.tool !== undefined) {
        inputFail(
          field,
          'kind="use_item" does not accept tool; pass top-level item/inventorySlot instead'
        );
      }
      const item = readRequiredString(obj.item, `${field}.item`);
      const inventorySlot = readOptionalInteger(
        obj.inventorySlot,
        `${field}.inventorySlot`,
        0,
        45
      );
      const expectedBlock = readOptionalString(
        obj.expectedBlock,
        `${field}.expectedBlock`
      );
      const face =
        obj.face === undefined
          ? undefined
          : (readEnumString(obj.face, `${field}.face`, FACES) as
              | "up"
              | "down"
              | "north"
              | "south"
              | "east"
              | "west");
      return {
        kind: "use_item",
        position,
        item,
        ...(inventorySlot === undefined ? {} : { inventorySlot }),
        ...(expectedBlock === undefined ? {} : { expectedBlock }),
        ...(face === undefined ? {} : { face }),
      };
    }
    inputFail(`${field}.kind`, "must be place, mine, or use_item");
  });
  const maxDurationMs = readOptionalInteger(
    raw.maxDurationMs,
    "inputs.maxDurationMs",
    500,
    120_000
  );
  const reposition: MinecraftBuildBatchRepositionPolicy | undefined =
    raw.reposition === undefined
      ? undefined
      : (() => {
          const obj = readObject(
            raw.reposition,
            "inputs.reposition",
            ["maxMoves", "vantages", "maxMoveDistance"],
            ["maxMoves"]
          );
          const maxMoves = readInteger(
            obj.maxMoves,
            "inputs.reposition.maxMoves",
            1,
            8
          );
          const vantages =
            obj.vantages === undefined
              ? undefined
              : readArray(obj.vantages, "inputs.reposition.vantages", 1, 8).map(
                  (entry, index) =>
                    readPosition(entry, `inputs.reposition.vantages[${index}]`)
                );
          const maxMoveDistance = readOptionalInteger(
            obj.maxMoveDistance,
            "inputs.reposition.maxMoveDistance",
            1,
            16
          );
          return {
            maxMoves,
            ...(vantages === undefined ? {} : { vantages }),
            ...(maxMoveDistance === undefined ? {} : { maxMoveDistance }),
          };
        })();
  const stopOnHostileDistance = readOptionalStopOnHostileDistance(
    raw.stopOnHostileDistance
  );
  return {
    steps,
    ...(maxDurationMs === undefined ? {} : { maxDurationMs }),
    ...(reposition === undefined ? {} : { reposition }),
    ...(stopOnHostileDistance === undefined ? {} : { stopOnHostileDistance }),
  };
}

function readExcavateInput(
  inputs: Readonly<Record<string, unknown>>
): ExcavateInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["direction", "mode", "length", "authorization", "tool", "floorBlock", "stopOnBlocks", "stopOnHostileDistance"],
    ["mode", "length"]
  );
  if (
    raw.mode !== "tunnel" &&
    raw.mode !== "stairs_down" &&
    raw.mode !== "stairs_up" &&
    raw.mode !== "stairs" &&
    raw.mode !== "shaft_down"
  ) {
    inputFail(
      "inputs.mode",
      'must be tunnel, stairs_down (descending -1 Y/step), stairs_up (ascending +1 Y/step), stairs, or shaft_down (vertical -1 Y/step beneath feet)'
    );
  }
  const direction =
    raw.mode === "shaft_down" && raw.direction === undefined
      ? undefined
      : readEnumString(raw.direction, "inputs.direction", DIRECTIONS);
  if (raw.mode !== "tunnel" && raw.mode !== "shaft_down" && (direction === undefined || direction.length !== 1)) {
    inputFail("inputs.direction", "stairs_down and stairs_up require cardinal directions N, E, S, W");
  }
  const tool = readOptionalMiningTool(raw.tool);
  const floorBlock =
    raw.floorBlock === undefined
      ? undefined
      : (() => {
          const value = readObject(
            raw.floorBlock,
            "inputs.floorBlock",
            ["item", "inventorySlot"],
            ["item"]
          );
          return {
            item: readRequiredString(value.item, "inputs.floorBlock.item"),
            ...(value.inventorySlot === undefined
              ? {}
              : {
                  inventorySlot: readInteger(
                    value.inventorySlot,
                    "inputs.floorBlock.inventorySlot",
                    0,
                    45
                  ),
                }),
          };
        })();
  const stopOnBlocks =
    raw.stopOnBlocks === undefined
      ? undefined
      : (() => {
          if (!Array.isArray(raw.stopOnBlocks) || raw.stopOnBlocks.length > 16) {
            inputFail("inputs.stopOnBlocks", "must be an array of at most 16 block names");
          }
          return raw.stopOnBlocks.map((entry, idx) =>
            readRequiredString(entry, `inputs.stopOnBlocks[${idx}]`)
          );
        })();
  return {
    ...(direction === undefined ? {} : { direction }),
    mode: raw.mode,
    length: readInteger(raw.length, "inputs.length", 1, 32),
    authorization:
      raw.authorization === undefined
        ? { edit: true }
        : readEditAuthorization(raw.authorization, "inputs.authorization", 256),
    ...(tool === undefined ? {} : { tool }),
    ...(floorBlock === undefined ? {} : { floorBlock }),
    ...(stopOnBlocks === undefined ? {} : { stopOnBlocks }),
    ...(raw.stopOnHostileDistance === undefined
      ? {}
      : { stopOnHostileDistance: readOptionalStopOnHostileDistance(raw.stopOnHostileDistance) }),
  };
}

interface PillarInput {
  readonly item: string;
  readonly inventorySlot?: number;
  readonly steps?: number;
}

function readPillarInput(
  inputs: Readonly<Record<string, unknown>>
): PillarInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["item", "inventorySlot", "steps"],
    ["item"]
  );
  return {
    item: readRequiredString(raw.item, "inputs.item"),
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
    ...(raw.steps === undefined
      ? {}
      : { steps: readInteger(raw.steps, "inputs.steps", 1, 4) }),
  };
}

interface GatherInput {
  readonly block: string;
  readonly count?: number;
  readonly maxRadius?: number;
  readonly matureOnly?: boolean;
  readonly tool?: { readonly item: string; readonly inventorySlot?: number };
  readonly collectDrops?: boolean;
  readonly stopOnHostileDistance?: number;
}

function readGatherInput(
  inputs: Readonly<Record<string, unknown>>
): GatherInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["block", "count", "maxRadius", "matureOnly", "tool", "collectDrops", "stopOnHostileDistance"],
    ["block"]
  );
  const tool = readOptionalMiningTool(raw.tool);
  const matureOnly = readOptionalBoolean(raw.matureOnly, "inputs.matureOnly");
  const collectDrops = readOptionalBoolean(
    raw.collectDrops,
    "inputs.collectDrops"
  );
  return {
    block: readRequiredString(raw.block, "inputs.block"),
    ...(raw.count === undefined
      ? {}
      : { count: readInteger(raw.count, "inputs.count", 1, 16) }),
    ...(raw.maxRadius === undefined
      ? {}
      : { maxRadius: readInteger(raw.maxRadius, "inputs.maxRadius", 1, 16) }),
    ...(matureOnly === undefined ? {} : { matureOnly }),
    ...(tool === undefined ? {} : { tool }),
    ...(collectDrops === undefined ? {} : { collectDrops }),
    ...(raw.stopOnHostileDistance === undefined
      ? {}
      : { stopOnHostileDistance: readOptionalStopOnHostileDistance(raw.stopOnHostileDistance) }),
  };
}

function readPlantInput(inputs: Readonly<Record<string, unknown>>) {
  const raw = readObject(inputs, "inputs",
    ["item", "positions", "count", "maxRadius", "minSpacing", "inventorySlot", "stopOnHostileDistance"], ["item"]);
  const positions = raw.positions === undefined ? undefined
    : readArray(raw.positions, "inputs.positions", 1, 16).map((value, i) => readPosition(value, `inputs.positions[${i}]`));
  const count = readOptionalInteger(raw.count, "inputs.count", 1, positions?.length ?? 16) ?? positions?.length ?? 1;
  return {
    item: readRequiredString(raw.item, "inputs.item"),
    count,
    positions,
    maxRadius: readOptionalInteger(raw.maxRadius, "inputs.maxRadius", 1, 16),
    minSpacing: readOptionalInteger(raw.minSpacing, "inputs.minSpacing", 0, 8),
    inventorySlot: readOptionalInteger(raw.inventorySlot, "inputs.inventorySlot", 0, 45),
    stopOnHostileDistance: readOptionalStopOnHostileDistance(raw.stopOnHostileDistance),
  };
}

interface PlaceTorchInput {
  readonly position: MinecraftBasePosition;
  readonly support?: MinecraftBasePosition;
  readonly face?: string;
  readonly authorization: EditAuthorizationInput;
  readonly inventorySlot?: number;
}

function readPlaceTorchInput(
  inputs: Readonly<Record<string, unknown>>
): PlaceTorchInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["position", "support", "face", "authorization", "inventorySlot"],
    ["position", "authorization"]
  );
  const position = readPosition(raw.position, "inputs.position");
  const rawSupport =
    raw.support === undefined
      ? undefined
      : readPosition(raw.support, "inputs.support");
  const rawFace =
    raw.face === undefined
      ? undefined
      : (readEnumString(raw.face, "inputs.face", FACES) as MinecraftBlockFace);
  const resolvedPair = resolveOptionalSupportAndFace(position, rawSupport, rawFace);
  if (!resolvedPair.ok) {
    throw new TypeError(`inputs.support ${resolvedPair.reason}`);
  }
  const support = resolvedPair.hasPair ? resolvedPair.support : undefined;
  const face = resolvedPair.hasPair ? resolvedPair.face : undefined;
  return {
    position,
    ...(support !== undefined ? { support } : {}),
    ...(face !== undefined ? { face } : {}),
    authorization: readEditAuthorization(
      raw.authorization,
      "inputs.authorization"
    ),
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
  };
}

interface InspectBoxInput {
  readonly min: MinecraftBasePosition;
  readonly max: MinecraftBasePosition;
  readonly includeEmpty?: boolean;
  readonly includeProperties?: boolean;
}

function readInspectBoxInput(
  inputs: Readonly<Record<string, unknown>>
): InspectBoxInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["min", "max", "includeEmpty", "includeProperties"],
    ["min", "max"]
  );
  const min = readPosition(raw.min, "inputs.min");
  const max = readPosition(raw.max, "inputs.max");
  const inverted = (["x", "y", "z"] as const)
    .filter((axis) => min[axis] > max[axis])
    .map((axis) => `${axis}: min ${min[axis]} > max ${max[axis]}`);
  if (inverted.length > 0) {
    inputFail(
      "inputs.min",
      `inputs.min must be <= inputs.max on every axis (inverted: ${inverted.join(", ")}); ${formatInspectBoxSwapHint(min, max)}`
    );
  }
  const dx = max.x - min.x + 1;
  const dy = max.y - min.y + 1;
  const dz = max.z - min.z + 1;
  const volume = dx * dy * dz;
  if (volume > MAX_INSPECT_BOX_CELLS) {
    inputFail(
      "inputs",
      `inputs box volume ${volume} (${dx}x${dy}x${dz} inclusive: max - min + 1) exceeds maximum ${MAX_INSPECT_BOX_CELLS} cells ` +
      `(e.g. ${INSPECT_BOX_VOLUME_EXAMPLES})`
    );
  }
  const includeEmpty = readOptionalBoolean(raw.includeEmpty, "inputs.includeEmpty");
  const includeProperties = readOptionalBoolean(
    raw.includeProperties,
    "inputs.includeProperties"
  );
  return {
    min,
    max,
    ...(includeEmpty === undefined ? {} : { includeEmpty }),
    ...(includeProperties === undefined ? {} : { includeProperties }),
  };
}

interface EngageEntityInput {
  /** Single caller-selected target; mutually exclusive with `targets`. */
  readonly entityId?: number;
  /** Ordered caller-selected targets; mutually exclusive with `entityId`. */
  readonly targets?: readonly MinecraftEngageTargetSpec[];
  readonly onTargetUnavailable?: "stop" | "skip";
  readonly expectedName?: string;
  readonly tool?: { readonly item: string; readonly inventorySlot?: number };
  readonly maxSwings?: number;
  readonly maxDurationMs?: number;
  readonly minHealth?: number;
  readonly useOffHandShield?: boolean;
}

function readEngageEntityInput(
  inputs: Readonly<Record<string, unknown>>
): EngageEntityInput {
  const raw = readObject(
    inputs,
    "inputs",
    [
      "entityId",
      "targets",
      "onTargetUnavailable",
      "expectedName",
      "tool",
      "maxSwings",
      "maxDurationMs",
      "minHealth",
      "useOffHandShield",
    ],
    []
  );
  const hasEntityId = raw.entityId !== undefined;
  const hasTargets = raw.targets !== undefined;
  if (hasEntityId && hasTargets) {
    inputFail("inputs", "provide either entityId or targets, not both");
  }
  if (!hasEntityId && !hasTargets) {
    inputFail("inputs", "either entityId or targets is required");
  }
  if (hasTargets && raw.expectedName !== undefined) {
    inputFail(
      "inputs.expectedName",
      "expectedName cannot be combined with targets; set expectedName on each target entry"
    );
  }
  const tool =
    raw.tool === undefined
      ? undefined
      : (() => {
          const value = readObject(
            raw.tool,
            "inputs.tool",
            ["item", "inventorySlot"],
            ["item"]
          );
          return {
            item: readRequiredString(value.item, "inputs.tool.item"),
            ...(value.inventorySlot === undefined
              ? {}
              : {
                  inventorySlot: readInteger(
                    value.inventorySlot,
                    "inputs.tool.inventorySlot",
                    0,
                    45
                  ),
                }),
          };
        })();
  const expectedName =
    raw.expectedName === undefined
      ? undefined
      : readRequiredString(raw.expectedName, "inputs.expectedName");
  const targets = hasTargets
    ? (() => {
        const seen = new Set<number>();
        return readArray(raw.targets, "inputs.targets", 1, 8).map(
          (entry, index): MinecraftEngageTargetSpec => {
            const field = `inputs.targets[${index}]`;
            const value = readObject(
              entry,
              field,
              ["entityId", "expectedName", "maxSwings"],
              ["entityId"]
            );
            const entityId = readEntityId(value.entityId, `${field}.entityId`);
            if (seen.has(entityId)) {
              inputFail("inputs.targets", `duplicate entityId ${entityId}`);
            }
            seen.add(entityId);
            return {
              entityId,
              ...optional(
                readOptionalString(value.expectedName, `${field}.expectedName`),
                "expectedName"
              ),
              ...optional(
                readOptionalInteger(value.maxSwings, `${field}.maxSwings`, 1, 12),
                "maxSwings"
              ),
            };
          }
        );
      })()
    : undefined;
  const onTargetUnavailable =
    raw.onTargetUnavailable === undefined
      ? undefined
      : (readEnumString(
          raw.onTargetUnavailable,
          "inputs.onTargetUnavailable",
          ["stop", "skip"]
        ) as "stop" | "skip");
  const maxSwings = readOptionalInteger(
    raw.maxSwings,
    "inputs.maxSwings",
    1,
    32
  );
  const maxDurationMs = readOptionalInteger(
    raw.maxDurationMs,
    "inputs.maxDurationMs",
    1_000,
    30_000
  );
  const minHealth =
    raw.minHealth === undefined
      ? undefined
      : readFiniteNumber(raw.minHealth, "inputs.minHealth", 0, 19);
  const useOffHandShield = readOptionalBoolean(raw.useOffHandShield, "inputs.useOffHandShield");
  return {
    ...(hasEntityId
      ? { entityId: readEntityId(raw.entityId, "inputs.entityId") }
      : {}),
    ...(targets === undefined ? {} : { targets }),
    ...(onTargetUnavailable === undefined ? {} : { onTargetUnavailable }),
    ...(expectedName === undefined ? {} : { expectedName }),
    ...(tool === undefined ? {} : { tool }),
    ...(maxSwings === undefined ? {} : { maxSwings }),
    ...(maxDurationMs === undefined ? {} : { maxDurationMs }),
    ...(minHealth === undefined ? {} : { minHealth }),
    ...(useOffHandShield === undefined ? {} : { useOffHandShield }),
  };
}

function readShootEntityInput(
  inputs: Readonly<Record<string, unknown>>
): Omit<MinecraftShootEntityRequest, "delegationId" | "signal"> {
  const raw = readObject(
    inputs,
    "inputs",
    ["entityId", "expectedName", "weapon", "maxShots", "maxDurationMs", "chargeMs", "minHealth", "requireLineOfSight"],
    ["entityId", "weapon"]
  );
  const weapon = readObject(raw.weapon, "inputs.weapon", ["item", "inventorySlot"], ["item"]);
  const item = readRequiredString(weapon.item, "inputs.weapon.item").replace(/^minecraft:/, "");
  if (item !== "bow" && item !== "crossbow" && item !== "snowball" && item !== "egg") {
    inputFail("inputs.weapon.item", "must be bow, crossbow, snowball or egg");
  }
  return {
    entityId: readEntityId(raw.entityId, "inputs.entityId"),
    weapon: { item, ...optional(readOptionalInteger(weapon.inventorySlot, "inputs.weapon.inventorySlot", 0, 45), "inventorySlot") },
    ...optional(readOptionalString(raw.expectedName, "inputs.expectedName"), "expectedName"),
    ...optional(readOptionalInteger(raw.maxShots, "inputs.maxShots", 1, 8), "maxShots"),
    ...optional(readOptionalInteger(raw.maxDurationMs, "inputs.maxDurationMs", 1_000, 15_000), "maxDurationMs"),
    ...optional(readOptionalInteger(raw.chargeMs, "inputs.chargeMs", 200, 1_500), "chargeMs"),
    ...optional(raw.minHealth === undefined ? undefined : readFiniteNumber(raw.minHealth, "inputs.minHealth", 0, 19), "minHealth"),
    ...optional(readOptionalBoolean(raw.requireLineOfSight, "inputs.requireLineOfSight"), "requireLineOfSight"),
  };
}

interface MountInput {
  readonly entityId: number;
  readonly expectedName?: string;
  readonly maxDistance?: number;
  readonly timeoutMs?: number;
}

interface PlaceVehicleInput {
  readonly item: string;
  readonly inventorySlot?: number;
  readonly target: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly expectedBlock?: string;
  };
  readonly timeoutMs?: number;
}

function readPlaceVehicleInput(
  inputs: Readonly<Record<string, unknown>>
): PlaceVehicleInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["item", "inventorySlot", "target", "timeoutMs"],
    ["item", "target"]
  );
  const targetObj = readObject(
    raw.target,
    "inputs.target",
    ["x", "y", "z", "expectedBlock"],
    ["x", "y", "z"]
  );
  return {
    item: readRequiredString(raw.item, "inputs.item"),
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
    target: {
      x: readInteger(targetObj.x, "inputs.target.x", -30_000_000, 30_000_000),
      y: readInteger(targetObj.y, "inputs.target.y", -2048, 2048),
      z: readInteger(targetObj.z, "inputs.target.z", -30_000_000, 30_000_000),
      ...(targetObj.expectedBlock === undefined
        ? {}
        : {
            expectedBlock: readRequiredString(
              targetObj.expectedBlock,
              "inputs.target.expectedBlock"
            ),
          }),
    },
    ...(raw.timeoutMs === undefined
      ? {}
      : {
          timeoutMs: readInteger(raw.timeoutMs, "inputs.timeoutMs", 1, 10_000),
        }),
  };
}

function readMountInput(
  inputs: Readonly<Record<string, unknown>>
): MountInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["entityId", "expectedName", "maxDistance", "timeoutMs"],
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
    ...(raw.maxDistance === undefined
      ? {}
      : {
          maxDistance: readFiniteNumber(
            raw.maxDistance,
            "inputs.maxDistance",
            1,
            6
          ),
        }),
    ...(raw.timeoutMs === undefined
      ? {}
      : {
          timeoutMs: readInteger(raw.timeoutMs, "inputs.timeoutMs", 500, 10_000),
        }),
  };
}

interface ActivatePortalInput {
  readonly frame: MinecraftBasePosition;
  readonly expectedFrameBlock: string;
  readonly portalCell: MinecraftBasePosition;
  readonly expectedPortal: string;
  readonly item: string;
  readonly inventorySlot?: number;
}

function readActivatePortalInput(
  inputs: Readonly<Record<string, unknown>>
): ActivatePortalInput {
  const raw = readObject(
    inputs,
    "inputs",
    [
      "frame",
      "expectedFrameBlock",
      "portalCell",
      "expectedPortal",
      "item",
      "inventorySlot",
    ],
    ["frame", "expectedFrameBlock", "portalCell", "expectedPortal", "item"]
  );
  return {
    frame: readPosition(raw.frame, "inputs.frame"),
    expectedFrameBlock: readRequiredString(
      raw.expectedFrameBlock,
      "inputs.expectedFrameBlock"
    ),
    portalCell: readPosition(raw.portalCell, "inputs.portalCell"),
    expectedPortal: readEnumString(
      raw.expectedPortal,
      "inputs.expectedPortal",
      ["nether_portal", "end_portal"]
    ),
    item: readRequiredString(raw.item, "inputs.item"),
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
  };
}

interface TraversePortalInput {
  readonly entrance: MinecraftBasePosition;
  readonly expectedBlock: string;
  readonly maxWaitMs?: number;
}

function readTraversePortalInput(
  inputs: Readonly<Record<string, unknown>>
): TraversePortalInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["entrance", "expectedBlock", "maxWaitMs"],
    ["entrance", "expectedBlock"]
  );
  return {
    entrance: readPosition(raw.entrance, "inputs.entrance"),
    expectedBlock: readEnumString(
      raw.expectedBlock,
      "inputs.expectedBlock",
      ["nether_portal", "end_portal", "end_gateway"]
    ),
    ...(raw.maxWaitMs === undefined
      ? {}
      : {
          maxWaitMs: readInteger(raw.maxWaitMs, "inputs.maxWaitMs", 1_000, 60_000),
        }),
  };
}

interface GlideInput {
  readonly target: { readonly x: number; readonly y: number; readonly z: number };
  readonly arrivalRadius?: number;
  readonly rockets?: { readonly allow: boolean; readonly max: number };
  readonly maxDurationMs?: number;
}

function readGlideInput(inputs: Readonly<Record<string, unknown>>): GlideInput {
  const raw = readObject(
    inputs,
    "inputs",
    ["target", "arrivalRadius", "rockets", "maxDurationMs"],
    ["target"]
  );
  const rockets =
    raw.rockets === undefined
      ? undefined
      : (() => {
          const value = readObject(
            raw.rockets,
            "inputs.rockets",
            ["allow", "max"],
            ["allow", "max"]
          );
          const allow = readOptionalBoolean(value.allow, "inputs.rockets.allow");
          if (allow === undefined) inputFail("inputs.rockets.allow", "is required");
          return {
            allow,
            max: readInteger(value.max, "inputs.rockets.max", 0, 64),
          };
        })();
  return {
    target: readVec3(raw.target, "inputs.target"),
    ...(raw.arrivalRadius === undefined
      ? {}
      : {
          arrivalRadius: readFiniteNumber(
            raw.arrivalRadius,
            "inputs.arrivalRadius",
            1,
            16
          ),
        }),
    ...(rockets === undefined ? {} : { rockets }),
    ...(raw.maxDurationMs === undefined
      ? {}
      : {
          maxDurationMs: readInteger(
            raw.maxDurationMs,
            "inputs.maxDurationMs",
            1_000,
            120_000
          ),
        }),
  };
}

/* --------------------------------------------------------------- templates */

function selfPosition(
  result: { readonly position: { readonly x: number; readonly y: number; readonly z: number } | null }
): Record<string, unknown> {
  return result.position === null ? {} : { position: result.position };
}

const NEAR_END_FRACTION = 0.6;
const NEAR_END_PERCENT = Math.round(NEAR_END_FRACTION * 100);

/**
 * Schedules one wall-time fact when a long delegation passes most of its
 * budget. It starts no work, changes no target and proves no outcome; the
 * Agent may ignore it. The returned cleanup cancels the timer.
 */
function scheduleNearEnd(
  request: MinecraftBaseActionRequest,
  budgetMs: number,
  delegation: string,
  claimNearEnd?: () => boolean
): () => void {
  const report = request.reportProgress;
  if (report === undefined) return () => undefined;
  const timer = setTimeout(() => {
    if (claimNearEnd !== undefined && !claimNearEnd()) return;
    // A late or rejected fact is already recorded by the ledger's diagnostic;
    // it must never surface as a delegation failure. No `fraction` here:
    // elapsed wall time is not measured route progress.
    void report({
      important: true,
      stage: "near_end",
      summary: `${delegation} is still running after ${NEAR_END_PERCENT}% of its ${budgetMs} ms wall-time budget`,
    }).catch(() => undefined);
  }, Math.max(1, Math.floor(budgetMs * NEAR_END_FRACTION)));
  timer.unref();
  return () => clearTimeout(timer);
}

/**
 * Clears the near-end timer whenever the delegation settles. `finally` runs
 * on resolution, rejection and cancellation.
 */
function withNearEnd<T>(
  request: MinecraftBaseActionRequest,
  budgetMs: number,
  delegation: string,
  settle: Promise<T>
): Promise<T> {
  const stop = scheduleNearEnd(request, budgetMs, delegation);
  return settle.finally(stop);
}

/**
 * Coordinates progress-based and wall-time fallback `near_end` reporting so a
 * navigation delegation emits at most one `near_end` milestone fact.
 */
function withNavigationNearEnd<T>(
  request: MinecraftBaseActionRequest,
  budgetMs: number,
  delegation: string,
  run: (
    onProgress:
      | ((progress: { readonly stage: "near_end"; readonly fraction: number; readonly summary: string }) => void)
      | undefined
  ) => Promise<T>
): Promise<T> {
  const report = request.reportProgress;
  if (report === undefined) {
    return run(undefined);
  }
  let sent = false;
  const claimNearEnd = (): boolean => {
    if (sent) return false;
    sent = true;
    return true;
  };
  const stop = scheduleNearEnd(request, budgetMs, delegation, claimNearEnd);
  const onProgress = (progress: {
    readonly stage: "near_end";
    readonly fraction: number;
    readonly summary: string;
  }): void => {
    if (!claimNearEnd()) return;
    stop();
    void report({
      important: true,
      stage: progress.stage,
      fraction: progress.fraction,
      summary: progress.summary,
    }).catch(() => undefined);
  };
  return run(onProgress).finally(stop);
}

export function createCapabilityTemplates(
  body: CapabilityTemplateBody
): readonly MinecraftBaseTemplate[] {
  return Object.freeze([
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/travel_to",
      implementationId: "minecraft.base.travel_to",
      operationName: "Travel to an exact target",
      noun: "travel",
      seam: "navigation",
      preconditions: [
        "the target and arrival rule are caller-supplied",
        "the spatial backend exposes observed voxel evidence for the route",
        "pure-voxel walking always runs first; editAuthorization.dig clears thin local obstacles (<=4 blocks) and stops with solid_terrain_ahead on continuous solid rock; editAuthorization.place bridges gaps",
        "editAuthorization.maxEdits (1-128) caps total edits (primarily for gap bridging); continuous tunneling or shaft excavation belongs to block.excavate",
      ],
      inputConstraints: {
        target: "feet/cell/reach-block position",
        arrival:
          "exact (no radius) | near (required radius) | reach-block (target must be reach-block)",
        allowedModes: "walk/step/drop/jump/ladder subset",
        budget: "optional bounded counters (omit for defaults; maxSearchRuns always uses default 128)",
        editAuthorization:
          "optional { dig?, place?, maxEdits (1-128, primarily for bridging; dig stops on continuous solid rock), bridgeItems? (1-8) or placeItem? (one item when place=true), tool?, avoidHazards? }",
        stopOnHostileDistance:
          "optional distance [2, 16] blocks; stops cleanly with observed_hostile when an unobstructed hostile approaches",
      },
      evidence: [
        "per-segment action receipts and route verification",
        "the final measured position and remaining distance",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readTravelInput,
      declareEffects: (input) =>
        input.editAuthorization?.dig === true ||
        input.editAuthorization?.place === true
          ? [
              {
                effectKey: "block:edit",
                amount: input.editAuthorization.maxEdits ?? 1,
              },
            ]
          : [],
      run: async (surface, input, request) => {
        const navigation = (surface as MinecraftNavigation);
        const result = await withNavigationNearEnd(
          request,
          input.budget?.maxWallTimeMs ??
            DEFAULT_NAVIGATION_LIMITS.maxWallTimeMs,
          "travel_to delegation",
          (onProgress) =>
            navigation.travelTo({
              delegationId: request.operationId,
              target: input.target as never,
              ...(input.arrival === undefined
                ? {}
                : { arrival: input.arrival as never }),
              ...(input.allowedModes === undefined
                ? {}
                : { allowedModes: input.allowedModes as never }),
              ...(input.targetSource === undefined
                ? {}
                : { targetSource: input.targetSource }),
              ...(input.budget === undefined
                ? {}
                : { budget: input.budget as never }),
              ...(input.editAuthorization === undefined
                ? {}
                : { editAuthorization: input.editAuthorization }),
              ...(input.stopOnHostileDistance === undefined
                ? {}
                : { stopOnHostileDistance: input.stopOnHostileDistance }),
              ...(request.signal === undefined ? {} : { signal: request.signal }),
              ...(onProgress === undefined ? {} : { onProgress }),
            })
        );
        return {
          result: result as CapabilityResultView,
          output: {
            ...(result.lastPosition === null
              ? {}
              : { position: result.lastPosition }),
            ...(result.progress.travelledDistance === undefined
              ? {}
              : { travelledDistance: result.progress.travelledDistance }),
            ...(result.progress.remainingDistance === null
              ? {}
              : { remainingDistance: result.progress.remainingDistance }),
            segmentCount: result.segments.length,
            ...(result.arrivedAt === undefined ? {} : { arrivedAt: result.arrivedAt }),
            ...(result.nearestFrontier == null ? {} : {
              nearestFrontier: {
                position: result.nearestFrontier.position,
                remainingDistance: result.nearestFrontier.remainingDistance,
                ...(result.nearestFrontier.reason === undefined ? {} : { reason: result.nearestFrontier.reason }),
              },
            }),
            ...(result.blockerKind === undefined ? {} : { blockerKind: result.blockerKind }),
            ...(result.nearbyDoorway === undefined ? {} : { nearbyDoorway: result.nearbyDoorway }),
            ...(result.nearestCorridorEntry === undefined ? {} : { nearestCorridorEntry: result.nearestCorridorEntry }),
            ...(result.nearestShaftEntry === undefined ? {} : { nearestShaftEntry: result.nearestShaftEntry }),
          },
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/explore_toward",
      implementationId: "minecraft.base.explore_toward",
      operationName: "Explore along one frozen bearing",
      noun: "exploration",
      seam: "navigation",
      preconditions: [
        "the bearing, distance, lateral tolerance and stop rule are caller-supplied",
        "the spatial backend exposes observed voxel evidence",
        "pure-voxel walking always runs first; local digging or bridging runs only when editAuthorization explicitly enables it with maxEdits (and bridgeItems or placeItem for placing)",
        "editAuthorization.dig clears thin local obstacles along the bearing; continuous tunneling or shaft excavation belongs to block.excavate",
      ],
      inputConstraints: {
        direction: "N/NE/E/SE/S/SW/W/NW",
        distance: "(0, 2048] blocks",
        maxLateral: "[0, 128] blocks",
        maxDescent: "[0, 128] blocks below start Y (default 8, explicit cap takes precedence over descend)",
        descend: "optional boolean (true allows unrestricted descent when maxDescent is omitted)",
        maxAscent: "[0, 128] blocks",
        stop: "distance | until-visible(target 1–64 chars, maxDistance (0, 128])",
        unknownFrontierPolicy: "probe | stop",
        budget: "bounded counters",
        editAuthorization:
          "optional { dig?, place?, maxEdits (1-128), bridgeItems? (1-8) or placeItem? (one item when place=true), tool?, avoidHazards? }",
        stopOnHostileDistance:
          "optional distance [2, 16] blocks; stops cleanly with observed_hostile when an unobstructed hostile approaches",
      },
      evidence: [
        "per-segment action receipts and measured cells",
        "the final along/lateral measurement and sighting",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readExploreInput,
      declareEffects: (input) =>
        input.editAuthorization?.dig === true ||
        input.editAuthorization?.place === true
          ? [
              {
                effectKey: "block:edit",
                amount: input.editAuthorization.maxEdits ?? 1,
              },
            ]
          : [],
      run: async (surface, input, request) => {
        const navigation = (surface as MinecraftNavigation);
        const result = await withNavigationNearEnd(
          request,
          input.budget?.maxWallTimeMs ??
            DEFAULT_NAVIGATION_LIMITS.maxWallTimeMs,
          "explore_toward delegation",
          (onProgress) =>
            navigation.exploreToward({
              delegationId: request.operationId,
              direction: input.direction as never,
              distance: input.distance,
              maxLateral: input.maxLateral,
              ...(input.origin === undefined ? {} : { origin: input.origin }),
              ...(input.maxDescent === undefined
                ? {}
                : { maxDescent: input.maxDescent }),
              ...(input.descend === undefined ? {} : { descend: input.descend }),
              ...(input.maxAscent === undefined ? {} : { maxAscent: input.maxAscent }),
              ...(input.stop === undefined ? {} : { stop: input.stop as never }),
              ...(input.allowedModes === undefined
                ? {}
                : { allowedModes: input.allowedModes as never }),
              ...(input.unknownFrontierPolicy === undefined
                ? {}
                : {
                    unknownFrontierPolicy:
                      input.unknownFrontierPolicy as never,
                  }),
              ...(input.budget === undefined
                ? {}
                : { budget: input.budget as never }),
              ...(input.editAuthorization === undefined
                ? {}
                : { editAuthorization: input.editAuthorization }),
              ...(input.stopOnHostileDistance === undefined
                ? {}
                : { stopOnHostileDistance: input.stopOnHostileDistance }),
              ...(request.signal === undefined ? {} : { signal: request.signal }),
              ...(onProgress === undefined ? {} : { onProgress }),
            })
        );
        return {
          result: result as CapabilityResultView,
          output: {
            ...(result.lastPosition === null
              ? {}
              : { position: result.lastPosition }),
            along: result.progress.along,
            lateral: result.progress.lateral,
            changedCells: result.progress.changedCells,
            frontierProbes: result.progress.frontierProbes,
            ...(result.blockerKind === undefined ? {} : { blockerKind: result.blockerKind }),
            ...(result.nearbyDoorway === undefined ? {} : { nearbyDoorway: result.nearbyDoorway }),
            ...(result.nearestCorridorEntry === undefined ? {} : { nearestCorridorEntry: result.nearestCorridorEntry }),
            ...(result.nearestShaftEntry === undefined ? {} : { nearestShaftEntry: result.nearestShaftEntry }),
          },
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/approach",
      implementationId: "minecraft.base.approach",
      operationName: "Approach one exact target",
      noun: "approach",
      seam: "capabilities",
      preconditions: [
        "the target entity id or exact point is caller-supplied",
        "visibility rules are not upgraded to remembered targets",
      ],
      inputConstraints: {
        target: "cell | feet | entity id",
        arrival: "exact | near(radius)",
        budget: "bounded counters",
      },
      evidence: [
        "the navigation result with measured distance",
        "the target identity used for the approach",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readApproachInput,
      run: async (surface, input, request) => {
        const capabilities = (surface as MinecraftCapabilities);
        const result = await capabilities.approach({
          delegationId: request.operationId,
          target: input.target as never,
          ...(input.arrival === undefined
            ? {}
            : { arrival: input.arrival as never }),
          ...(input.budget === undefined
            ? {}
            : { budget: input.budget as never }),
          ...(request.signal === undefined
            ? {}
            : { signal: request.signal }),
        });
        return {
          result: result as CapabilityResultView,
          output: {
            ...selfPosition(result),
            ...(result.distanceToTarget === null
              ? {}
              : { distanceToTarget: result.distanceToTarget }),
            ...(result.targetEntityId === null
              ? {}
              : { targetEntityId: result.targetEntityId }),
            ...(result.targetEvidence === null
              ? {}
              : { targetEvidence: result.targetEvidence }),
          },
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/descend",
      implementationId: "minecraft.base.descend",
      operationName: "Descend to one exact landing cell",
      noun: "descent",
      seam: "capabilities",
      preconditions: [
        "the landing cell and maximum drop are caller-supplied",
        "the body is grounded and the drop path is observed",
      ],
      inputConstraints: {
        target: "integer x/y/z",
        maxDrop: "1–16 blocks",
        maxDurationMs: "100–30000 ms",
      },
      evidence: [
        "the measured start/end position and support block",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readDescendInput,
      run: async (surface, input, request) => {
        const result = await (surface as MinecraftCapabilities).descend({
          target: input.target,
          maxDrop: input.maxDrop,
          ...(input.maxDurationMs === undefined
            ? {}
            : { maxDurationMs: input.maxDurationMs }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        return {
          result: result as CapabilityResultView,
          output: {
            ...selfPosition(result),
            ...(result.dropAchieved === null
              ? {}
              : { dropAchieved: result.dropAchieved }),
            ...(result.landingCell === null
              ? {}
              : { landingCell: result.landingCell }),
          },
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/retreat",
      implementationId: "minecraft.base.retreat",
      operationName: "Retreat horizontally away from an entity or position",
      noun: "retreat",
      seam: "capabilities",
      preconditions: [
        "at least one of fromEntityId or fromPosition is caller-supplied",
        "the body is online and its position is measurable",
      ],
      inputConstraints: {
        fromEntityId: "optional entity id (compatible with reflex $event payload.entityId); at least one of fromEntityId or fromPosition is required",
        fromPosition: "optional {x,y,z} coordinate (compatible with reflex $event payload.position); may be supplied alone or alongside fromEntityId as fallback when the entity is occluded or gone",
        distance: "2–24 blocks (default 6)",
        maxDurationMs: "400–15000 ms (default 4000)",
        sprint: "boolean (default true)",
      },
      evidence: [
        "the measured start/end position, distance achieved, and distance from origin",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readRetreatInput,
      run: async (surface, input, request) => {
        const result = await (surface as MinecraftCapabilities).retreat({
          ...(input.fromEntityId === undefined
            ? {}
            : { fromEntityId: input.fromEntityId }),
          ...(input.fromPosition === undefined
            ? {}
            : { fromPosition: input.fromPosition }),
          ...(input.distance === undefined ? {} : { distance: input.distance }),
          ...(input.maxDurationMs === undefined
            ? {}
            : { maxDurationMs: input.maxDurationMs }),
          ...(input.sprint === undefined ? {} : { sprint: input.sprint }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        return {
          result: result as CapabilityResultView,
          output: {
            ...selfPosition(result),
            ...(result.distanceAchieved === null
              ? {}
              : { distanceAchieved: result.distanceAchieved }),
            ...(result.distanceFromOrigin === null
              ? {}
              : { distanceFromOrigin: result.distanceFromOrigin }),
          },
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/swim",
      implementationId: "minecraft.base.swim",
      operationName: "Swim one bounded leg",
      noun: "swim",
      seam: "capabilities",
      preconditions: [
        "the mode, target and bounds are caller-supplied",
        "the body and water state are observable",
      ],
      inputConstraints: {
        mode: "water_point | dry_shore | surface",
        target: "vec3 (required for water_point/dry_shore)",
        maxDistance: "1–64 blocks",
        minOxygen: "0–19 minimum oxygen floor for water_point and dry_shore; ignored for surface",
        holdSurface: "boolean. Defaults to true for surface and water_point. Pass false to sink or dive without holding. dry_shore rejects true.",
        maxHoldMs: "1,000–120,000 ms (default 60,000)",
      },
      evidence: [
        "the measured positions and oxygen facts",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readSwimInput,
      run: async (surface, input, request) => {
        const result = await (surface as MinecraftCapabilities).swim({
          ...input,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        return {
          result: result as CapabilityResultView,
          output: {
            ...selfPosition(result),
            ...(result.inWater === null ? {} : { inWater: result.inWater }),
            ...(typeof result.floating === "boolean" ? { floating: result.floating } : {}),
            mode: result.mode,
          },
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/pickup",
      implementationId: "minecraft.base.pickup",
      operationName: "Pick up one exact dropped item",
      noun: "pickup",
      seam: "capabilities",
      preconditions: [
        "the dropped-item entity id is caller-supplied",
        "the inventory and entity readback are observable",
      ],
      inputConstraints: {
        entityId: "non-negative integer",
        budget: "bounded counters",
        confirmMs: "500–5000 ms",
      },
      evidence: [
        "the navigation result and inventory readback",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readPickupInput,
      run: async (surface, input, request) => {
        const result = await (surface as MinecraftCapabilities).pickup({
          delegationId: request.operationId,
          entityId: input.entityId,
          ...(input.budget === undefined
            ? {}
            : { budget: input.budget as never }),
          ...(input.confirmMs === undefined
            ? {}
            : { confirmMs: input.confirmMs }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        return {
          result: result as CapabilityResultView,
          output: {
            ...selfPosition(result),
            ...(result.item === null ? {} : { item: result.item }),
            ...(result.collected === null
              ? {}
              : { collected: result.collected }),
            ...(result.pickupObserved === null
              ? {}
              : { pickupObserved: result.pickupObserved }),
          },
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/hold_item",
      implementationId: "minecraft.base.hold_item",
      operationName: "Sustain one exact item use",
      noun: "held item use",
      seam: "capabilities",
      preconditions: [
        "the exact item and bounded duration are caller-supplied",
        "the item and optional slot exist",
      ],
      inputConstraints: {
        item: "inventory item name",
        inventorySlot: "0–45",
        hand: 'optional "main" | "off-hand" (defaults to off-hand when equipped in slot 45)',
        durationMs: "50–30000 ms",
        timeoutMs: "1–32000 ms",
      },
      evidence: [
        "the B05 receipt with before/after held-item or off-hand facts",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readHoldItemInput,
      run: async (surface, input, request) => {
        const result = await (surface as MinecraftCapabilities).holdItem({
          item: input.item,
          durationMs: input.durationMs,
          ...(input.inventorySlot === undefined
            ? {}
            : { inventorySlot: input.inventorySlot }),
          ...(input.hand === undefined ? {} : { hand: input.hand }),
          ...(input.timeoutMs === undefined
            ? {}
            : { timeoutMs: input.timeoutMs }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        return {
          result: result as CapabilityResultView,
          output: {
            ...(result.item === null ? {} : { item: result.item }),
            ...(result.durationMs === null
              ? {}
              : { durationMs: result.durationMs }),
          },
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/fish_once",
      implementationId: "minecraft.base.fish_once",
      operationName: "Cast once, wait for an observed bite, and reel in",
      noun: "fishing cast",
      seam: "capabilities",
      preconditions: [
        "the aim cell is optional and caller-supplied (must be water when supplied; omitting aim casts along current facing)",
        "a fishing rod is equipped or supplied by slot",
      ],
      inputConstraints: {
        aim: "integer x/y/z (optional; omitting aim casts along current facing without auto-finding water)",
        maxWaitMs: "1000–60000 ms (default 25000 ms)",
        inventorySlot: "0–45",
      },
      evidence: [
        "the B05 receipt for one cast, bobber landing verification (failing fast with bobber_not_in_water if settled out of water), observed MC 1.20.1 bite signal, and reel-in",
        "observed bobber water environment facts (openSky, 5x4x5 openWater) and positive inventory delta after reeling in; no catch is fabricated when none is observed",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readFishInput,
      run: async (surface, input, request) => {
        const result = await (surface as MinecraftCapabilities).fishOnce({
          ...(input.aim === undefined ? {} : { aim: input.aim }),
          ...(input.maxWaitMs === undefined
            ? {}
            : { maxWaitMs: input.maxWaitMs }),
          ...(input.inventorySlot === undefined
            ? {}
            : { inventorySlot: input.inventorySlot }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        return {
          result: result as CapabilityResultView,
          output: {
            usePerformed: result.usePerformed,
            ...(result.aim === null ? {} : { aim: result.aim }),
            ...(result.bobberPos == null ? {} : { bobberPos: result.bobberPos }),
            ...(result.bobberInWater == null
              ? {}
              : { bobberInWater: result.bobberInWater }),
            ...(result.bobberBlock == null
              ? {}
              : { bobberBlock: result.bobberBlock }),
            ...(result.openSky == null ? {} : { openSky: result.openSky }),
            ...(result.openWater == null ? {} : { openWater: result.openWater }),
          },
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/excavate",
      implementationId: "minecraft.base.excavate",
      operationName: "Excavate one bounded run",
      noun: "excavation",
      seam: "capabilities",
      preconditions: [
        "the direction, mode and length are caller-supplied",
        "the caller explicitly authorizes edits and a maximum action count",
        "an explicitly named tool must be available in inventory",
        'omit tool to keep self.held_item, or pass { item: "empty" } to dig bare-handed',
      ],
      inputConstraints: {
        direction: "N/NE/E/SE/S/SW/W/NW (optional for shaft_down)",
        mode: "tunnel (level) | stairs_down (down one, alias stairs) | stairs_up (up one) | shaft_down (vertical dig directly beneath feet, -1 Y/step). Stairs require N, E, S or W.",
        length: "1–32 cells",
        authorization: "edit=true with optional maxActions (1–256)",
        tool: 'optional { item, inventorySlot? } for an exact inventory item (slot 0–45), or { item: "empty", inventorySlot? } to dig bare-handed (empty hotbar slot 36–44 if supplied); omission keeps self.held_item',
        floorBlock: "optional caller-authorized block { item, inventorySlot? } placed under air/water gaps (never lava)",
        stopOnBlocks: "optional array of up to 16 block names or '*' wildcards (e.g. 'lava', 'water', '*_ore'); stops cleanly when any is physically exposed along the shaft",
        stopOnHostileDistance: "optional distance [2, 16] blocks; stops cleanly with observed_hostile when an unobstructed hostile approaches",
      },
      effects: [
        {
          effectKey: "block:edit",
          description: "one block edit per excavated cell, bounded by length",
        },
      ],
      evidence: [
        "per-cell B05 receipts and world readback",
        "the planned/residual cell counts",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readExcavateInput,
      declareEffects: (input) => [
        { effectKey: "block:edit", amount: input.length },
      ],
      run: async (surface, input, request) => {
        const result = await (surface as MinecraftCapabilities).excavate({
          ...(input.direction === undefined ? {} : { direction: input.direction as never }),
          mode: input.mode,
          length: input.length,
          authorization: input.authorization,
          ...(input.tool === undefined ? {} : { tool: input.tool }),
          ...(input.floorBlock === undefined ? {} : { floorBlock: input.floorBlock }),
          ...(input.stopOnBlocks === undefined
            ? {}
            : { stopOnBlocks: input.stopOnBlocks }),
          ...(input.stopOnHostileDistance === undefined
            ? {}
            : { stopOnHostileDistance: input.stopOnHostileDistance }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        const minedCells = Array.isArray(result.cells) ? result.cells : [];
        const actionCount = result.actions?.length ?? 0;
        const effectsKnown =
          result.status === "completed" ||
          result.status === "blocked" ||
          result.status === "rejected" ||
          ((result.status === "partial" || result.status === "cancelled") &&
            result.afterCaptureId !== null) ||
          (result.status !== "unknown" && actionCount === 0);
        return {
          result: result as CapabilityResultView,
          output: {
            ...(result.startCell === null ? {} : { startCell: result.startCell }),
            planned: result.planned,
            residual: result.residual,
            stepsCompleted: result.stepsCompleted,
            cellsMined: minedCells.length,
            ...(minedCells.length === 0
              ? {}
              : { lastCell: minedCells[minedCells.length - 1] }),
            ...(result.localProfile === undefined ? {} : { localProfile: result.localProfile }),
          },
          effectsKnown,
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/pillar",
      implementationId: "minecraft.base.pillar",
      operationName: "Pillar straight upward by jumping and placing under feet",
      noun: "pillar ascent",
      seam: "capabilities",
      preconditions: [
        "the exact placeable item is supplied by the caller and exists in inventory",
        "the player is on solid ground with air headroom at y+2 before each step",
      ],
      inputConstraints: {
        item: "exact inventory item name",
        inventorySlot: "0–45",
        steps: "1–4 vertical blocks (default 1)",
      },
      effects: [
        {
          effectKey: "block:edit",
          description: "one block placed beneath feet per completed step",
        },
      ],
      evidence: [
        "per-step B05 pillar_step receipts with block and feet-height readback",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readPillarInput,
      declareEffects: (input) => [
        { effectKey: "block:edit", amount: input.steps ?? 1 },
        { effectKey: `item:${input.item}`, amount: input.steps ?? 1 },
      ],
      run: async (surface, input, request) => {
        const steps = input.steps ?? 1;
        const result = await (surface as MinecraftCapabilities).pillar({
          item: input.item,
          steps,
          authorization: { edit: true, maxActions: 2 * steps },
          ...(input.inventorySlot === undefined
            ? {}
            : { inventorySlot: input.inventorySlot }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        return {
          result: result as CapabilityResultView,
          output: {
            item: result.item,
            requestedSteps: result.requestedSteps,
            stepsCompleted: result.stepsCompleted,
            ...(result.endPosition === null ? {} : { position: result.endPosition }),
            ...(result.consumed === null ? {} : { consumed: result.consumed }),
          },
          effectsKnown:
            result.status === "completed" ||
            result.status === "blocked" ||
            result.status === "rejected" ||
            result.afterCaptureId !== null,
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/gather",
      implementationId: "minecraft.base.gather",
      operationName: "Gather observed blocks of one exact type",
      noun: "block gathering",
      seam: "capabilities",
      preconditions: [
        "the exact target block name is supplied by the caller",
        "only already-loaded blocks matching the exact name within maxRadius are targeted",
        'omit tool to keep self.held_item, including shears, without switching',
        'tool: { item: "empty" } explicitly clears the main hand for each dig',
      ],
      inputConstraints: {
        block: "exact Minecraft block name (e.g. oak_log, birch_log, stone, iron_ore)",
        count: "1–16 blocks (default 1)",
        maxRadius: "1–16 blocks (default 10)",
        matureOnly: "optional boolean to skip immature age-staged crops (breaking immature wheat/beetroots/pitcher_crop yields only seeds/pods and 0 crop; immature carrots/potatoes/nether_wart/cocoa yield only 1x with no multiplication)",
        tool: 'optional { item, inventorySlot? } for an exact inventory item (slot 0–45), or { item: "empty", inventorySlot? } to dig bare-handed (empty hotbar slot 36–44 if supplied for the first dig); omission keeps self.held_item',
        collectDrops: "boolean (default true)",
        stopOnHostileDistance: "optional distance [2, 16] blocks; stops cleanly with observed_hostile when an unobstructed hostile approaches",
      },
      effects: [
        {
          effectKey: "block:edit",
          description: "up to count observed target blocks mined",
        },
      ],
      evidence: [
        "per-block B05 mine_cell receipts and measured inventory deltas",
        "vacatedSupportCells lists observed farmland or soul sand below freshly mined cells with an empty cell above",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readGatherInput,
      declareEffects: (input) => [
        { effectKey: "block:edit", amount: input.count ?? 1 },
      ],
      run: async (surface, input, request) => {
        const count = input.count ?? 1;
        const result = await (surface as MinecraftCapabilities).gather({
          block: input.block,
          count,
          ...(input.maxRadius === undefined ? {} : { maxRadius: input.maxRadius }),
          ...(input.matureOnly === undefined ? {} : { matureOnly: input.matureOnly }),
          ...(input.tool === undefined ? {} : { tool: input.tool }),
          ...(input.collectDrops === undefined
            ? {}
            : { collectDrops: input.collectDrops }),
          ...(input.stopOnHostileDistance === undefined
            ? {}
            : { stopOnHostileDistance: input.stopOnHostileDistance }),
          authorization: { edit: true, maxActions: Math.min(64, count * 4) },
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        return {
          result: result as CapabilityResultView,
          output: {
            block: result.block,
            requestedCount: result.requestedCount,
            minedCount: result.minedCount,
            vacatedSupportCells: result.vacatedSupportCells.map(({ x, y, z }) => ({ x, y, z })),
            collected: Object.entries(result.collectedItems).map(
              ([item, count]) => ({ item, count })
            ),
          },
          effectsKnown:
            result.status === "completed" ||
            result.status === "blocked" ||
            result.status === "rejected" ||
            result.afterCaptureId !== null,
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/plant",
      implementationId: "minecraft.base.plant",
      operationName: "Plant one exact item",
      noun: "planting",
      seam: "capabilities",
      preconditions: ["the requested item is in inventory", "the plant cell is empty and its substrate is suitable"],
      inputConstraints: {
        item: "exact Minecraft planting item",
        positions: "optional 1–16 integer support or plant cells, including block.gather vacatedSupportCells",
        count: "1–16, up to the number of supplied positions (defaults to their length or 1)",
        maxRadius: "scan radius 1–16 blocks (default 10)",
        minSpacing: "horizontal Chebyshev distance 0–8 blocks from same-family growth (default 0)",
        inventorySlot: "optional exact source slot 0–45 for the first planting",
        stopOnHostileDistance: "optional distance 2–16 blocks",
      },
      effects: [{ effectKey: "block:edit", description: "up to count plant cells" }],
      evidence: ["target block readback and corresponding support coordinates", "measured inventory decrease for the selected item"],
      read: readPlantInput,
      declareEffects: ({ count }) => [{ effectKey: "block:edit", amount: count }],
      run: async (surface, input, request) => {
        const result = await (surface as MinecraftCapabilities).plant({
          ...input,
          authorization: { edit: true, maxActions: Math.min(64, input.count * 4) },
          signal: request.signal,
        });
        const { item, requestedCount, plantedCount, plantedCells, usedSupportCells, consumedCount } = result;
        return { result, output: { item, requestedCount, plantedCount, plantedCells, usedSupportCells, consumedCount } };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/place_torch",
      implementationId: "minecraft.base.place_torch",
      operationName: "Place one exact torch",
      noun: "torch placement",
      seam: "capabilities",
      preconditions: [
        "the cell, support and face are caller-supplied",
        "the caller explicitly authorizes edits",
      ],
      inputConstraints: {
        position: "integer x/y/z",
        support: "optional integer x/y/z (omit both support and face to auto-select a visible floor/wall support, or supply either one to derive the orthogonal partner)",
        face: "optional up/down/north/south/east/west",
        authorization: "edit=true with optional maxActions",
        inventorySlot: "0–45",
      },
      effects: [
        {
          effectKey: "block:edit",
          description: "one block identity change at the exact target cell",
        },
      ],
      evidence: [
        "the B05 receipt with target-cell readback",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readPlaceTorchInput,
      declareEffects: () => [{ effectKey: "block:edit", amount: 1 }],
      run: async (surface, input, request) => {
        const result = await (surface as MinecraftCapabilities).placeTorch({
          position: input.position,
          ...(input.support === undefined ? {} : { support: input.support }),
          ...(input.face === undefined ? {} : { face: input.face as never }),
          authorization: input.authorization,
          ...(input.inventorySlot === undefined
            ? {}
            : { inventorySlot: input.inventorySlot }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        return {
          result: result as CapabilityResultView,
          output: {
            placed: result.placed,
            alreadySatisfied: result.alreadySatisfied,
          },
          effectsKnown:
            result.status !== "unknown" &&
            (result.alreadySatisfied ||
              result.placed ||
              result.afterCaptureId !== null ||
              (result.actions?.length ?? 0) === 0),
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/place_vehicle",
      implementationId: "minecraft.base.place_vehicle",
      operationName: "Place a boat or raft onto a caller-supplied water or solid block",
      noun: "vehicle placement",
      seam: "capabilities",
      preconditions: [
        "the boat or raft item and exact target block are caller-supplied",
        "the target is a reachable water or solid block with room for the boat or raft",
      ],
      inputConstraints: {
        item: "boat or raft item name (for example oak_boat, birch_boat, bamboo_raft)",
        inventorySlot: "integer 0..45",
        target: "{ x, y, z, expectedBlock? } integer block coordinates",
        timeoutMs: "1–10000 ms",
      },
      evidence: [
        "the B05 use_item receipt and spawned boat entity readback",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readPlaceVehicleInput,
      run: async (surface, input, request) => {
        const result = await (surface as MinecraftCapabilities).placeVehicle({
          item: input.item,
          ...(input.inventorySlot === undefined
            ? {}
            : { inventorySlot: input.inventorySlot }),
          target: input.target,
          ...(input.timeoutMs === undefined
            ? {}
            : { timeoutMs: input.timeoutMs }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        return {
          result: result as CapabilityResultView,
          output: {
            item: result.item,
            ...selfPosition(result),
            ...(result.spawnedEntityId === null
              ? {}
              : { spawnedEntityId: result.spawnedEntityId }),
          },
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/mount_vehicle",
      implementationId: "minecraft.base.mount_vehicle",
      operationName: "Mount one exact vehicle, including a boat or raft",
      noun: "mount",
      seam: "capabilities",
      preconditions: [
        "the vehicle entity id is caller-supplied",
        "the body is within the caller's distance bound",
      ],
      inputConstraints: {
        entityId: "non-negative integer",
        expectedName: "observed entity name",
        maxDistance: "1–6 blocks",
        timeoutMs: "1–30000 ms",
      },
      evidence: [
        "the B05 receipt and vehicle readback",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readMountInput,
      run: async (surface, input, request) => {
        const result = await (surface as MinecraftCapabilities).mountVehicle({
          entityId: input.entityId,
          ...(input.expectedName === undefined
            ? {}
            : { expectedName: input.expectedName }),
          ...(input.maxDistance === undefined
            ? {}
            : { maxDistance: input.maxDistance }),
          ...(input.timeoutMs === undefined
            ? {}
            : { timeoutMs: input.timeoutMs }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        return {
          result: result as CapabilityResultView,
          output: {
            entityId: input.entityId,
            ...(result.riding === null ? {} : { riding: result.riding }),
          },
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/drive_vehicle",
      implementationId: "minecraft.base.drive_vehicle",
      operationName: "Drive or row a mounted vehicle along exact waypoints or one caller-supplied bearing",
      noun: "drive",
      seam: "capabilities",
      preconditions: [
        "exactly one of an ordered route or a caller-supplied direction + distance",
        "the body is riding the vehicle",
      ],
      inputConstraints: {
        route: "1–32 ordered vec3 waypoints; mutually exclusive with direction + distance",
        direction: "N | NE | E | SE | S | SW | W | NW; requires distance",
        distance: "1–256 blocks; requires direction",
        arrivalRadius: "0.5–4 blocks",
        maxDurationMs: "1–120000 ms",
        maxActions: "1–200",
      },
      evidence: [
        "per-waypoint measured progress and vehicle readback",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readDriveVehicleInput,
      run: async (surface, input, request) => {
        const result = await withNearEnd(
          request,
          input.maxDurationMs ?? DEFAULT_DRIVE_MAX_DURATION_MS,
          "drive_vehicle delegation",
          (surface as MinecraftCapabilities).driveVehicle({
            ...(input.route === undefined ? {} : { route: input.route }),
            ...(input.direction === undefined
              ? {}
              : { direction: input.direction }),
            ...(input.distance === undefined ? {} : { distance: input.distance }),
            ...(input.arrivalRadius === undefined
              ? {}
              : { arrivalRadius: input.arrivalRadius }),
            ...(input.maxDurationMs === undefined
              ? {}
              : { maxDurationMs: input.maxDurationMs }),
            ...(input.maxActions === undefined
              ? {}
              : { maxActions: input.maxActions }),
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          })
        );
        return {
          result: result as CapabilityResultView,
          output: {
            ...selfPosition(result),
            waypointsReached: result.waypointsReached,
            waypointsTotal: result.waypointsTotal,
            ...(result.distanceTravelled === null
              ? {}
              : { distanceTravelled: result.distanceTravelled }),
          },
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/activate_portal",
      implementationId: "minecraft.base.activate_portal",
      operationName: "Ignite one exact portal frame",
      noun: "portal activation",
      seam: "capabilities",
      preconditions: [
        "the frame, interior cell and ignition item are caller-supplied",
        "the frame and portal cells are observable",
      ],
      inputConstraints: {
        frame: "integer x/y/z",
        expectedFrameBlock: "observed block name",
        portalCell: "integer x/y/z",
        expectedPortal: "nether_portal | end_portal",
        item: "inventory item name",
        inventorySlot: "0–45",
      },
      effects: [
        {
          effectKey: "block:edit",
          description: "one portal block created at the exact interior cell",
        },
      ],
      evidence: [
        "the B05 receipt with portal-cell readback",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readActivatePortalInput,
      declareEffects: () => [{ effectKey: "block:edit", amount: 1 }],
      run: async (surface, input, request) => {
        const result = await (surface as MinecraftCapabilities).activatePortal({
          frame: input.frame,
          expectedFrameBlock: input.expectedFrameBlock,
          portalCell: input.portalCell,
          expectedPortal: input.expectedPortal as never,
          item: input.item,
          ...(input.inventorySlot === undefined
            ? {}
            : { inventorySlot: input.inventorySlot }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        return {
          result: result as CapabilityResultView,
          output: {
            ...(result.portalBefore === null
              ? {}
              : { portalBefore: result.portalBefore }),
            ...(result.portalAfter === null
              ? {}
              : { portalAfter: result.portalAfter }),
          },
          effectsKnown:
            result.status !== "unknown" &&
            (result.portalAfter !== null ||
              result.afterCaptureId !== null ||
              (result.actions?.length ?? 0) === 0),
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/traverse_portal",
      implementationId: "minecraft.base.traverse_portal",
      operationName: "Traverse one exact portal block",
      noun: "portal traversal",
      seam: "capabilities",
      preconditions: [
        "the entrance block is caller-supplied and observed",
        "the transition waits within the caller's bound",
      ],
      inputConstraints: {
        entrance: "integer x/y/z",
        expectedBlock: "portal kind",
        maxWaitMs: "1000–60000 ms",
      },
      evidence: [
        "the measured dimension transition with source epochs",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readTraversePortalInput,
      run: async (surface, input, request) => {
        const result = await (surface as MinecraftCapabilities).traversePortal({
          entrance: input.entrance,
          expectedBlock: input.expectedBlock as never,
          ...(input.maxWaitMs === undefined
            ? {}
            : { maxWaitMs: input.maxWaitMs }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        return {
          result: result as CapabilityResultView,
          output: {
            ...(result.transition == null
              ? {}
              : {
                  fromDimension: result.transition.fromDimension,
                  toDimension: result.transition.toDimension,
                }),
          },
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/glide",
      implementationId: "minecraft.base.glide",
      operationName: "Glide toward an exact target",
      noun: "glide",
      seam: "capabilities",
      preconditions: [
        "the target and arrival radius are caller-supplied",
        "rocket use requires explicit allow=true and a maximum",
      ],
      inputConstraints: {
        target: "vec3",
        arrivalRadius: "1–16 blocks",
        rockets: "{allow, max}",
        maxDurationMs: "100–120000 ms",
      },
      evidence: [
        "the measured positions, landed/crashed facts and rocket count",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readGlideInput,
      run: async (surface, input, request) => {
        const result = await (surface as MinecraftCapabilities).glide({
          target: input.target,
          ...(input.arrivalRadius === undefined
            ? {}
            : { arrivalRadius: input.arrivalRadius }),
          ...(input.rockets === undefined ? {} : { rockets: input.rockets }),
          ...(input.maxDurationMs === undefined
            ? {}
            : { maxDurationMs: input.maxDurationMs }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        return {
          result: result as CapabilityResultView,
          output: {
            ...selfPosition(result),
            landed: result.landed,
            crashed: result.crashed,
            ...(result.distanceToTarget === null
              ? {}
              : { distanceToTarget: result.distanceToTarget }),
          },
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/find_item",
      implementationId: "minecraft.base.find_item",
      operationName: "Locate an item across backpack and observed containers",
      noun: "item lookup",
      seam: "capabilities",
      readOnly: true,
      preconditions: [
        "item is a non-empty item name or substring",
        "only live backpack slots, previously opened/operated containers, and previously seen container anchors are queried",
      ],
      inputConstraints: {
        item: 'non-empty item name/substring (e.g. iron_ingot, coal, pickaxe), or "*"/"all" for a full remembered-storage inventory',
        count: "optional target quantity 1–2304 for sufficiency reporting",
        maxContainers: "optional max container matches 1–32 (default 10)",
      },
      evidence: [
        "live backpack readback, host container ledger snapshots with stale flags, and observed container anchors",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readFindItemInput,
      run: async (surface, input, request) => {
        const result = await (surface as MinecraftCapabilities).findItem({
          item: input.item,
          ...(input.count === undefined ? {} : { count: input.count }),
          ...(input.maxContainers === undefined
            ? {}
            : { maxContainers: input.maxContainers }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        return {
          result: result as CapabilityResultView,
          output: {
            query: result.query,
            ...(result.requestedCount === null
              ? {}
              : { requestedCount: result.requestedCount }),
            ...(result.backpackCount === null
              ? {}
              : { backpackCount: result.backpackCount }),
            knownContainerTotal: result.knownContainerTotal,
            otherDimensionContainerTotal: result.otherDimensionContainerTotal,
            containers: result.containers.map((entry) => ({
              blockName: entry.blockName,
              position: entry.position,
              dimension: entry.dimension,
              ...(entry.distance === null ? {} : { distance: entry.distance }),
              count: entry.count,
              items: entry.items,
              stale: entry.stale,
              ...(entry.fromPriorSession === undefined
                ? {}
                : { fromPriorSession: entry.fromPriorSession }),
              observedAt: entry.observedAt,
              ...(entry.sufficient === undefined
                ? {}
                : { sufficient: entry.sufficient }),
            })),
            unopenedContainers: result.unopenedContainers.map((entry) => ({
              label: entry.label,
              position: entry.position,
              ...(entry.distance === null ? {} : { distance: entry.distance }),
              stale: entry.stale,
              observedAt: entry.observedAt,
            })),
          },
          effectsKnown: true,
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/spatial_query",
      implementationId: "minecraft.base.spatial_query",
      operationName: "Query remembered stations, beds, containers, resources, and passive animals/villagers",
      noun: "spatial query",
      seam: "capabilities",
      readOnly: true,
      preconditions: [
        "spatial memory is initialized and open",
        "only previously observed anchors and previously visited grounded footprints are returned (no unseen world scanning)",
      ],
      inputConstraints: {
        mode: "anchors (default) | deepest (nearby lowest visited grounded points) | farthest (farthest visited points along caller-chosen direction) | coverage (2D observed voxel chunk coverage, largest unobserved blank regions, and compact ASCII map)",
        dimension: "optional target dimension (overworld | the_nether | the_end); defaults to current dimension",
        category: "all | station | container | resource | place (default all, anchors mode; place includes waypoints and remembered passive animals/villagers/iron golems)",
        query: "optional non-empty substring filter on block, place, or tracked mob species label in anchors mode (e.g. crafting_table, iron_ore, sheep, villager, animals)",
        minCount: "optional minimum observed block count per anchor, integer 1–4096 (anchors mode)",
        maxDistance: "optional maximum 3D distance 1–512 blocks from center (or current feet)",
        limit: "optional maximum anchors, points, or blank gaps 1–32 (default 16 for anchors, 5 for deepest/farthest/coverage; coverage caps at 16)",
        center: "optional {x,y,z} reference center for anchors, deepest, and coverage modes (defaults to current feet; omitting bounds builds a symmetric box around center/feet)",
        maxHorizontalDistance: "optional horizontal radius 1–512 blocks for deepest mode (default 64) or coverage half-span when bounds is omitted (default 256)",
        maxY: "optional upper Y filter [-64, 320] for deepest mode",
        direction: "required for farthest mode: N/NE/E/SE/S/SW/W/NW",
        origin: "optional {x,y,z} origin for farthest mode (defaults to current feet)",
        coneHalfAngleDeg: "optional cone half-angle 5–90 degrees for farthest mode (default 35)",
        yBand: "optional { min?, max? } vertical band [-64, 320] for farthest mode",
        excludeFluids: "optional boolean (default true) for deepest/farthest modes",
        bounds: "optional { minX, maxX, minZ, maxZ } horizontal box for coverage mode (max 1024 blocks per axis; omit to center symmetrically around center/feet)",
        cellSize: "optional integer 16–256 blocks per 2D grid cell for coverage mode (default 64)",
      },
      evidence: [
        "observed spatial anchor facts, visited footprint coordinates, or 2D observed voxel chunk coverage and unobserved blank regions",
        'R=6 and R=16 resource areas omit position and report precision: "approximate", approximateCenter, samplePosition (closest observed member), approximateRadius, observedCount, patchCount, span, and note',
        "Filtered anchor queries may report nearestFrontier as a reachable endpoint or a bounded remembered route frontier",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readSpatialQueryInput,
      run: async (surface, input, request) => {
        const result = await (surface as MinecraftCapabilities).querySpatial({
          ...(input.mode === undefined ? {} : { mode: input.mode }),
          ...(input.dimension === undefined ? {} : { dimension: input.dimension }),
          ...(input.category === undefined ? {} : { category: input.category }),
          ...(input.query === undefined ? {} : { query: input.query }),
          ...(input.minCount === undefined ? {} : { minCount: input.minCount }),
          ...(input.maxDistance === undefined
            ? {}
            : { maxDistance: input.maxDistance }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
          ...(input.center === undefined ? {} : { center: input.center }),
          ...(input.maxHorizontalDistance === undefined
            ? {}
            : { maxHorizontalDistance: input.maxHorizontalDistance }),
          ...(input.maxY === undefined ? {} : { maxY: input.maxY }),
          ...(input.direction === undefined
            ? {}
            : { direction: input.direction }),
          ...(input.origin === undefined ? {} : { origin: input.origin }),
          ...(input.coneHalfAngleDeg === undefined
            ? {}
            : { coneHalfAngleDeg: input.coneHalfAngleDeg }),
          ...(input.yBand === undefined ? {} : { yBand: input.yBand }),
          ...(input.excludeFluids === undefined
            ? {}
            : { excludeFluids: input.excludeFluids }),
          ...(input.bounds === undefined ? {} : { bounds: input.bounds }),
          ...(input.cellSize === undefined ? {} : { cellSize: input.cellSize }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        return {
          result: result as CapabilityResultView,
          output: {
            mode: result.mode,
            category: result.category,
            ...(result.query === null ? {} : { query: result.query }),
            dimension: result.dimension,
            truncated: result.truncated,
            anchors: result.anchors.map((anchor) => ({
              category: anchor.category,
              label: anchor.label,
              ...(anchor.position === undefined ? {} : { position: anchor.position }),
              ...(anchor.precision === undefined ? {} : { precision: anchor.precision }),
              ...(anchor.samplePosition === undefined ? {} : { samplePosition: anchor.samplePosition }),
              ...(anchor.nearestFrontier === undefined ? {} : { nearestFrontier: anchor.nearestFrontier }),
              ...(anchor.nearestCorridor === undefined ? {} : { nearestCorridor: anchor.nearestCorridor }),
              ...(anchor.approximateCenter === undefined ? {} : { approximateCenter: anchor.approximateCenter }),
              ...(anchor.approximateRadius === undefined ? {} : { approximateRadius: anchor.approximateRadius }),
              ...(anchor.observedCount === undefined ? {} : { observedCount: anchor.observedCount }),
              ...(anchor.patchCount === undefined ? {} : { patchCount: anchor.patchCount }),
              ...(anchor.span === undefined ? {} : { span: anchor.span }),
              ...(anchor.note === undefined ? {} : { note: anchor.note }),
              ...(anchor.distance === null ? {} : { distance: anchor.distance }),
              observedAt: anchor.observedAt,
              stale: anchor.stale,
              ...(anchor.origin === undefined ? {} : { origin: anchor.origin }),
            })),
            ...(result.points === undefined
              ? {}
              : {
                  points: result.points.map((point) => ({
                    position: point.position,
                    horizontalDistance: point.horizontalDistance,
                    distance3d: point.distance3d,
                    ...(point.along === undefined ? {} : { along: point.along }),
                    ...(point.lateral === undefined
                      ? {}
                      : { lateral: point.lateral }),
                    surfaceState: point.surfaceState,
                    ...(point.adjacentUnknown == null
                      ? {}
                      : { adjacentUnknown: point.adjacentUnknown }),
                    visitedAt: point.visitedAt,
                  })),
                }),
            ...(result.corridorEntries === undefined || result.corridorEntries.length === 0
              ? {}
              : {
                  corridorEntries: result.corridorEntries.map((entry) => ({
                    entry: entry.entry,
                    distance: entry.distance,
                    minY: entry.minY,
                    maxY: entry.maxY,
                    hits: entry.hits,
                  })),
                }),
            ...(result.coverage === undefined
              ? {}
              : {
                  coverage: {
                    bounds: result.coverage.bounds,
                    observedChunks: result.coverage.observedChunks,
                    totalChunks: result.coverage.totalChunks,
                    coveragePct: result.coverage.coveragePct,
                    gridCellBlocks: result.coverage.gridCellBlocks,
                    gridRows: [...result.coverage.gridRows],
                    legend: result.coverage.legend,
                    largestGaps: result.coverage.largestGaps.map((gap) => ({
                      bounds: gap.bounds,
                      center: gap.center,
                      chunks: gap.chunks,
                      areaBlocks: gap.areaBlocks,
                      ...(gap.distance === undefined ? {} : { distance: gap.distance }),
                      ...(gap.bearing === undefined ? {} : { bearing: gap.bearing }),
                      ...(gap.nearestVisited === undefined
                        ? {}
                        : { nearestVisited: gap.nearestVisited }),
                    })),
                  },
                }),
          },
          effectsKnown: true,
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/spatial_mark_place",
      implementationId: "minecraft.base.spatial_mark_place",
      operationName: "Save or remove a named waypoint in 3D spatial memory",
      noun: "spatial waypoint bookmark",
      seam: "capabilities",
      readOnly: false,
      preconditions: [
        "spatial memory is initialized and open",
        "only persists the Agent-chosen label, coordinates, and optional note; never moves the player or chooses destinations",
      ],
      inputConstraints: {
        name: "required non-empty waypoint label (1–64 characters)",
        action: "optional set (default, save or update waypoint) | remove (mark waypoint gone)",
        position: "optional {x,y,z} coordinate for set (defaults to current player feet)",
        note: "optional short note (up to 200 characters) returned by spatial.query(category=\"place\")",
      },
      evidence: [
        "the persisted waypoint outcome (created, updated, removed, not_found), dimension, coordinates, note, and checkpoint persistence flag",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readSpatialMarkPlaceInput,
      run: async (surface, input) => {
        const result = await (surface as MinecraftCapabilities).markPlace({
          name: input.name,
          ...(input.action === undefined ? {} : { action: input.action }),
          ...(input.position === undefined ? {} : { position: input.position }),
          ...(input.note === undefined ? {} : { note: input.note }),
        });
        return {
          result,
          output: {
            action: result.action,
            outcome: result.outcome,
            name: result.name,
            dimension: result.dimension,
            ...(result.position === null ? {} : { position: result.position }),
            ...(result.note === null ? {} : { note: result.note }),
            ...(result.observedAt === null ? {} : { observedAt: result.observedAt }),
            persisted: result.persisted,
          },
          effectsKnown: true,
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/entity_observe",
      implementationId: "minecraft.base.entity_observe",
      operationName: "Observe nearby entities",
      noun: "entity observation", seam: "capabilities", readOnly: true,
      preconditions: ["a current online snapshot is available"],
      inputConstraints: {
        filterType: "all (default), hostile, passive, player, item or other",
        nameContains: "case-insensitive name substring, up to 128 characters",
        maxDistance: "1–96 blocks (default 32), within the snapshot's perception range",
        limit: "1–32 entities (default 16)",
      },
      evidence: ["current snapshot entities sorted by distance then id; totalObserved counts all observed entities before filtering"],
      read: (inputs): MinecraftObserveEntitiesRequest => {
        const raw = readObject(inputs, "inputs", ["filterType", "nameContains", "maxDistance", "limit"], []);
        const { nameContains } = raw;
        if (nameContains !== undefined && (typeof nameContains !== "string" || nameContains.length > 128)) {
          inputFail("inputs.nameContains", "must be a string of at most 128 characters");
        }
        return {
          filterType: raw.filterType === undefined ? undefined :
            readEnumString(raw.filterType, "inputs.filterType", OBSERVED_ENTITY_TYPES) as MinecraftObserveEntitiesRequest["filterType"],
          nameContains, maxDistance: raw.maxDistance === undefined ? undefined : readFiniteNumber(raw.maxDistance, "inputs.maxDistance", 1, 96),
          limit: readOptionalInteger(raw.limit, "inputs.limit", 1, 32),
        };
      },
      run: async (surface, input) => {
        const result = (surface as MinecraftCapabilities).observeEntities(input);
        const { playerPosition, dimension, totalObserved, truncated, entities } = result;
        return { result, output: result.status === "completed" ? {
          ...optional(playerPosition ?? undefined, "playerPosition"), ...optional(dimension ?? undefined, "dimension"),
          totalObserved, truncated,
          entities: entities.map(({ barrier: _barrier, baby: _baby, offHandItem: _off, mainHandItem: _main, ...entity }) => entity),
        } : {}, effectsKnown: true };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/player_status",
      implementationId: "minecraft.base.player_status",
      operationName: "Read current player status",
      noun: "player status", seam: "capabilities", readOnly: true,
      preconditions: ["a bound owner provides connection state and current player observations"],
      inputConstraints: {},
      evidence: ["one snapshot of connection, position, vitals, usable slots, carried food, hands and armor"],
      read: (inputs) => readObject(inputs, "inputs", [], []),
      run: async (surface) => {
        const result = (surface as MinecraftCapabilities).playerStatus();
        const { online, position, dimension, biome, health, maxHealth, food, saturation, oxygen, emptyInventorySlots,
          carriedEdibleItems, carriedFoodTotals, mainHand, offHand, armor } = result;
        return {
          result: result as CapabilityResultView,
          output: Object.fromEntries(Object.entries({ online, blocking: result.blocking ?? null, floating: result.floating ?? null, position, dimension, biome: biome ?? null, health, maxHealth, food, saturation,
            oxygen, emptyInventorySlots, carriedEdibleItems, carriedFoodTotals: carriedFoodTotals ?? null, mainHand, offHand, armor }).filter(([, value]) => value !== null)),
          effectsKnown: true,
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/inspect_box",
      implementationId: "minecraft.base.inspect_box",
      operationName: "Inspect physically visible blocks in a bounded 3D box",
      noun: "box inspection",
      seam: "capabilities",
      readOnly: true,
      preconditions: [
        `min <= max on every axis and inclusive volume ((max.x-min.x+1)*(max.y-min.y+1)*(max.z-min.z+1)) is at most ${MAX_INSPECT_BOX_CELLS} cells (e.g. ${INSPECT_BOX_VOLUME_EXAMPLES})`,
        `box center is within ${MAX_INSPECT_BOX_DISTANCE} blocks of the player's eyes`,
        "physical 3D line of sight is enforced; occluded cells never reveal block identity",
      ],
      inputConstraints: {
        min: "integer x/y/z lower corner (inclusive)",
        max: `integer x/y/z upper corner (inclusive; (dx)*(dy)*(dz) <= ${MAX_INSPECT_BOX_CELLS}, e.g. room 12x8x10 = 960)`,
        includeEmpty: "optional boolean (default true)",
        includeProperties: "optional boolean for age/moisture/lit/open/etc. (default true)",
      },
      evidence: [
        "per-cell visibility status (observed, occluded, not_loaded), block name, empty flag and filtered properties",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readInspectBoxInput,
      run: async (surface, input) => {
        const result = (surface as MinecraftCapabilities).inspectBox({
          min: input.min,
          max: input.max,
          ...(input.includeEmpty === undefined ? {} : { includeEmpty: input.includeEmpty }),
          ...(input.includeProperties === undefined
            ? {}
            : { includeProperties: input.includeProperties }),
        });
        return {
          result: result as CapabilityResultView,
          output: {
            min: result.min,
            max: result.max,
            dimension: result.dimension,
            counts: result.counts,
            cells: result.cells.map((cell) => ({
              position: cell.position,
              status: cell.status,
              ...(cell.block === undefined ? {} : { block: cell.block }),
              ...(cell.empty === undefined ? {} : { empty: cell.empty }),
              ...(cell.properties === undefined ? {} : { properties: cell.properties }),
            })),
          },
          effectsKnown: true,
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/engage_entity",
      implementationId: "minecraft.base.engage_entity",
      operationName: "Close distance and strike caller-selected entities in order",
      noun: "melee engagement",
      seam: "capabilities",
      preconditions: [
        "entityId or an ordered targets list (1–8) is explicitly selected by the caller and currently observed",
        "optional tool is equipped only when explicitly requested (never auto-selected)",
        "targets are attempted strictly in the caller's order; onTargetUnavailable stop|skip applies only to a target that is temporarily unavailable",
        "never selects, reorders or switches to an unlisted target and stops on target loss, navigation block, minHealth, maxSwings, timeout or cancellation",
      ],
      inputConstraints: {
        entityId: "non-negative integer or minecraft:entity:<id>; mutually exclusive with targets",
        targets: "optional ordered array of 1–8 { entityId, expectedName?, maxSwings? 1–12 }; mutually exclusive with entityId and top-level expectedName",
        onTargetUnavailable: 'optional "stop" | "skip" for a temporarily unavailable target (default "skip")',
        expectedName: "optional non-empty entity name guard (single-target only)",
        tool: "optional { item, inventorySlot? }; omitted keeps the current main-hand item (or empty hand)",
        maxSwings: "optional integer 1–32 total swings (default 8 for entityId, up to 32 across targets)",
        maxDurationMs: "optional integer 1000–30000 ms (default 10000 for entityId, up to 30000 across targets)",
        minHealth: "optional number 0–19 early-stop safety floor",
        useOffHandShield: "optional boolean (default false), requires a shield already equipped in off-hand (slot 45)",
      },
      evidence: [
        "swings, hitsConfirmed, targetRemoved, finalDistance, finalHealth, observed heldItem and action receipts",
        "per-target targetResults (status, stopReason, swings, hitsConfirmed, targetRemoved, finalDistance) for multi-target calls",
        "shieldRaises and observed shieldWearDelta when off-hand guard is authorized",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readEngageEntityInput,
      run: async (surface, input, request) => {
        const result = await (surface as MinecraftCapabilities).engageEntity({
          delegationId: request.operationId,
          ...(input.entityId === undefined ? {} : { entityId: input.entityId }),
          ...(input.targets === undefined ? {} : { targets: input.targets }),
          ...(input.onTargetUnavailable === undefined ? {} : { onTargetUnavailable: input.onTargetUnavailable }),
          ...(input.expectedName === undefined ? {} : { expectedName: input.expectedName }),
          ...(input.tool === undefined ? {} : { tool: input.tool }),
          ...(input.maxSwings === undefined ? {} : { maxSwings: input.maxSwings }),
          ...(input.maxDurationMs === undefined ? {} : { maxDurationMs: input.maxDurationMs }),
          ...(input.minHealth === undefined ? {} : { minHealth: input.minHealth }),
          ...(input.useOffHandShield === undefined ? {} : { useOffHandShield: input.useOffHandShield }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        return {
          result: result as CapabilityResultView,
          output: {
            entityId: result.entityId,
            ...(result.expectedName === null ? {} : { expectedName: result.expectedName }),
            swings: result.swings,
            hitsConfirmed: result.hitsConfirmed,
            targetRemoved: result.targetRemoved,
            ...(result.diagnostics.length > 0 && { diagnostics: result.diagnostics }),
            ...(result.finalDistance === null ? {} : { finalDistance: result.finalDistance }),
            ...(result.finalHealth === null ? {} : { finalHealth: result.finalHealth }),
            ...(typeof result.heldItem === "string" ? { heldItem: result.heldItem } : {}),
            ...(result.shieldRaises === undefined ? {} : { shieldRaises: result.shieldRaises }),
            ...(result.shieldWearDelta === undefined ? {} : { shieldWearDelta: result.shieldWearDelta }),
            ...(result.targetResults === undefined
              ? {}
              : {
                  targetResults: result.targetResults.map((outcome) => ({
                    entityId: outcome.entityId,
                    ...(outcome.expectedName === null
                      ? {}
                      : { expectedName: outcome.expectedName }),
                    status: outcome.status,
                    ...(outcome.stopReason === null
                      ? {}
                      : { stopReason: outcome.stopReason }),
                    summary: outcome.summary,
                    swings: outcome.swings,
                    hitsConfirmed: outcome.hitsConfirmed,
                    targetRemoved: outcome.targetRemoved,
                    ...(outcome.finalDistance === null
                      ? {}
                      : { finalDistance: outcome.finalDistance }),
                  })),
                }),
          },
          effectsKnown: result.status !== "unknown",
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/shoot_entity",
      implementationId: "minecraft.base.shoot_entity",
      operationName: "Aim and fire at one caller-selected entity",
      noun: "ranged shot",
      seam: "capabilities",
      preconditions: [
        "The selected entity must be currently observed within 64 blocks",
        "Requires the selected weapon, and carried arrows for bow or crossbow",
        "The adapter remains in place and stops when the selected target or weapon becomes unavailable",
      ],
      inputConstraints: {
        entityId: "non-negative integer or minecraft:entity:<id>",
        expectedName: "optional entity name guard",
        weapon: "{ item: bow, crossbow, snowball or egg, inventorySlot?: integer 0–45 }",
        maxShots: "optional integer 1–8 (default 3)",
        maxDurationMs: "optional integer 1000–15000 (default 10000)",
        chargeMs: "optional integer 200–1500 (bow default 1050, crossbow default 1300)",
        minHealth: "optional number 0–19 early-stop health floor",
        requireLineOfSight: "optional boolean (default true); the target must still be observed when false",
      },
      evidence: [
        "Observed discharge count, net ammo depletion, tracking removal, final distance and player health",
        "Target removal is based on tracking and does not establish a projectile hit",
        "The durable operation record carries the underlying action receipt references",
      ],
      read: readShootEntityInput,
      run: async (surface, input, request) => {
        const result = await (surface as MinecraftCapabilities).shootEntity({
          ...input,
          delegationId: request.operationId,
          signal: request.signal,
        });
        return {
          result,
          output: {
            entityId: result.entityId,
            shotsFired: result.shotsFired,
            ...optional(result.ammoConsumed ?? undefined, "ammoConsumed"),
            targetRemoved: result.targetRemoved,
            ...optional(result.finalDistance ?? undefined, "finalDistance"),
            ...optional(result.finalHealth ?? undefined, "finalHealth"),
            ...(result.diagnostics.length > 0 && { diagnostics: result.diagnostics }),
          },
          effectsKnown: result.status !== "unknown",
        };
      },
    }),
    capabilityTemplate(body, {
      bindingKey: "minecraft-mineflayer/base/build_apply_batch",
      implementationId: "minecraft.base.build_apply_batch",
      operationName: "Execute a bounded caller-selected batch of cell edits",
      noun: "build batch",
      seam: "capabilities",
      preconditions: [
        "the caller supplies 1 to 48 explicit cell edits in order after expanding any positions arrays",
        "stationary by default (no walking); when opt-in reposition is supplied, executes only bounded non-editing walks to safe nearby vantages without altering targets, substituting items/tools, editing terrain to pathfind, or engaging hostiles",
        "stops immediately on the first blocker, missing item/tool, approaching hostile (when stopOnHostileDistance is set), move/time budget limit, or cancellation",
      ],
      inputConstraints: {
        steps: "1–48 ordered cell edits after expansion. Each step has kind place|mine|use_item and exactly one of position: {x,y,z} or positions: [{x,y,z}, ...]. Omit support on multi-cell place steps. Specify face to derive a support for each cell or omit face for automatic attachment. Pass tool:{item,inventorySlot?} on mine. Set sneak:true on place to ledge-bridge. Use expectedBlock on mine/use_item for strict block-type guarding.",
        maxDurationMs: "optional integer 500–120000 ms (default 20000 stationary, 60000 with reposition)",
        reposition: "optional { maxMoves: 1..8, vantages?: [{x,y,z}] (1..8), maxMoveDistance?: 1..16 (default 12) } authorizing bounded non-editing walks to safe nearby vantages",
        stopOnHostileDistance: "optional finite number 2–16 blocks; stops cleanly with observed_hostile when an unobstructed hostile approaches",
      },
      effects: [
        {
          effectKey: "block:edit",
          description: "one block:edit declared per expanded cell edit",
        },
      ],
      evidence: [
        "per-step action receipts, readback block names, completedCount, failedIndex, movesUsed (when repositioning), and stepOutcomes[]",
        "the durable B06 operation record keyed by the L4 operationId",
      ],
      read: readBuildApplyBatchInput,
      declareEffects: (input) => [
        { effectKey: "block:edit", amount: input.steps.length },
      ],
      run: async (surface, input, request) => {
        const result = await (surface as MinecraftCapabilities).applyBuildBatch({
          steps: input.steps,
          ...(input.maxDurationMs === undefined
            ? {}
            : { maxDurationMs: input.maxDurationMs }),
          ...(input.reposition === undefined
            ? {}
            : { reposition: input.reposition }),
          ...(input.stopOnHostileDistance === undefined
            ? {}
            : { stopOnHostileDistance: input.stopOnHostileDistance }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        return {
          result: result as CapabilityResultView,
          output: {
            requestedSteps: result.requestedSteps,
            completedCount: result.completedCount,
            ...(result.failedIndex === null ? {} : { failedIndex: result.failedIndex }),
            ...(result.movesUsed === undefined ? {} : { movesUsed: result.movesUsed }),
            stepOutcomes: result.stepOutcomes.map((step) => ({
              index: step.index,
              kind: step.kind,
              position: step.position,
              status: step.status,
              alreadySatisfied: step.alreadySatisfied,
              ...(step.stopReason === null ? {} : { stopReason: step.stopReason }),
              ...(step.observedBlock === null ? {} : { observedBlock: step.observedBlock }),
            })),
          },
          effectsKnown: result.status !== "unknown",
        };
      },
    }),
  ]);
}
