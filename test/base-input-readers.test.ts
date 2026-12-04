/**
 * E1: the shared Base input readers reject malformed values with a field label
 * and accept every declared optional shape.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  MinecraftBaseTemplateInputError,
  readArray,
  readContainer,
  readDriveVehicleInput,
  readInteger,
  readEnumString,
  readItemConstraint,
  readObservedBlock,
  readOptionalBoolean,
  readOptionalInteger,
  readPosition,
  readRequiredString,
  readSelfPosition,
  readSlotRef,
  readVec3,
  validationOf,
} from "../src/base/input.ts";
import type { MinecraftActionResult } from "../src/actions/types.ts";

function throwsField(run: () => unknown, field: string): void {
  assert.throws(
    run,
    (error: unknown) =>
      error instanceof MinecraftBaseTemplateInputError &&
      error.field.startsWith(field)
  );
}

test("position and vector readers reject non-numeric values", () => {
  throwsField(
    () => readPosition({ x: 1.5, y: 0, z: 0 }, "position"),
    "position.x"
  );
  throwsField(
    () => readVec3({ x: Number.NaN, y: 0, z: 0 }, "vec"),
    "vec.x"
  );
  assert.deepEqual(readVec3({ x: 1.5, y: 64, z: -2 }, "vec"), {
    x: 1.5,
    y: 64,
    z: -2,
  });
  throwsField(() => readRequiredString("", "name"), "name");
  assert.equal(readEnumString("walk", "mode", ["walk", "jump"]), "walk");
  throwsField(
    () => readEnumString("fly", "mode", ["walk", "jump"]),
    "mode"
  );
});

test("slot, item and container readers validate their closed shape", () => {
  throwsField(
    () => readSlotRef({ namespace: "other", slot: 1 }, "slot"),
    "slot.namespace"
  );
  throwsField(
    () => readSlotRef({ namespace: "player", slot: 999 }, "slot"),
    "slot.slot"
  );
  assert.deepEqual(readSlotRef({ namespace: "window", slot: 3 }, "slot"), {
    namespace: "window",
    slot: 3,
  });

  const item = readItemConstraint(
    {
      name: "sword",
      count: 1,
      metadata: 2,
      nbtHash: "hash",
      durabilityUsed: 3,
      customName: "Blade",
      enchants: ["sharpness"],
    },
    "item"
  );
  assert.deepEqual(item, {
    name: "sword",
    count: 1,
    metadata: 2,
    nbtHash: "hash",
    durabilityUsed: 3,
    customName: "Blade",
    enchants: ["sharpness"],
  });
  throwsField(
    () => readItemConstraint({ name: "sword", enchants: [1] }, "item"),
    "item.enchants[0]"
  );
  throwsField(
    () => readContainer({ position: { x: 0, y: 0, z: 0 } }, "box"),
    "box.expectedBlock"
  );
  assert.deepEqual(
    readContainer(
      {
        position: { x: 0, y: 64, z: 0 },
        expectedBlock: "chest",
      },
      "box"
    ),
    { position: { x: 0, y: 64, z: 0 }, expectedBlock: "chest" }
  );
});

test("drive reader accepts exactly one target form and rejects every mixture", () => {
  const waypoint = { x: 1, y: 64, z: 2 };
  assert.deepEqual(
    readDriveVehicleInput({
      route: [waypoint],
      arrivalRadius: 1,
      maxDurationMs: 2_000,
      maxActions: 4,
    }),
    {
      route: [waypoint],
      arrivalRadius: 1,
      maxDurationMs: 2_000,
      maxActions: 4,
    }
  );
  for (const direction of ["N", "NE", "E", "SE", "S", "SW", "W", "NW"]) {
    assert.deepEqual(readDriveVehicleInput({ direction, distance: 4 }), {
      direction,
      distance: 4,
    });
  }

  const rejected: Array<[string, Record<string, unknown>]> = [
    ["inputs", { route: [waypoint], direction: "E", distance: 4 }],
    ["inputs", { route: [waypoint], distance: 4 }],
    ["inputs", { route: [waypoint], direction: "E" }],
    ["inputs", {}],
    ["inputs.distance", { direction: "E" }],
    ["inputs.direction", { distance: 4 }],
    ["inputs.direction", { direction: "X", distance: 4 }],
    ["inputs.distance", { direction: "E", distance: 0 }],
    ["inputs.distance", { direction: "E", distance: 257 }],
    ["inputs.distance", { direction: "E", distance: Number.NaN }],
    ["inputs.route", { route: [] }],
    ["inputs.route", { route: "E" }],
    ["inputs.route[0].x", { route: [{ x: Number.NaN, y: 64, z: 0 }] }],
    ["inputs.arrivalRadius", { direction: "E", distance: 4, arrivalRadius: 0.4 }],
    ["inputs.maxActions", { direction: "E", distance: 4, maxActions: 201 }],
    ["inputs.unexpected", { direction: "E", distance: 4, unexpected: true }],
  ];
  for (const [field, inputs] of rejected) {
    throwsField(() => readDriveVehicleInput(inputs), field);
  }
});

test("array, integer and boolean readers reject out-of-range values", () => {
  throwsField(() => readArray("no", "items", 1, 2), "items");
  throwsField(() => readArray([], "items", 1, 2), "items");
  throwsField(() => readArray([1, 2, 3], "items", 1, 2), "items");
  throwsField(() => readInteger(undefined, "count", 1, 2), "count");
  throwsField(() => readOptionalInteger(1.5, "count", 1, 2), "count");
  assert.equal(readOptionalInteger(undefined, "count", 1, 2), undefined);
  throwsField(() => readOptionalBoolean("yes", "flag"), "flag");
  assert.equal(readOptionalBoolean(undefined, "flag"), undefined);
});

test("validationOf returns a coded result and rethrows real defects", () => {
  assert.deepEqual(
    validationOf(() => readRequiredString("", "name")),
    {
      ok: false,
      code: "invalid_input",
      message: "name: must be a non-empty string",
      field: "name",
    }
  );
  assert.deepEqual(validationOf(() => 1), { ok: true });
  const defect = new Error("boom");
  assert.throws(
    () =>
      validationOf(() => {
        throw defect;
      }),
    (error: unknown) => error === defect
  );
});

test("evidence readers ignore unrelated and malformed effects", () => {
  const receipt = {
    observedEffects: [
      { kind: "block.identity", target: "1,2,3", observed: { name: "stone" } },
      { kind: "block.identity", target: "4,5,6", observed: { name: "dirt" } },
      { kind: "block.identity", target: "1,2,3", observed: null },
      { kind: "self.position", observed: { end: { x: 1, y: 2, z: 3 } } },
      { kind: "self.position", observed: "bad" },
    ],
  } as unknown as MinecraftActionResult;
  assert.equal(readObservedBlock(receipt, "1,2,3"), "stone");
  assert.equal(readObservedBlock(receipt, "4,5,6"), "dirt");
  assert.deepEqual(readSelfPosition(receipt), { end: { x: 1, y: 2, z: 3 } });
  assert.equal(
    readSelfPosition({ observedEffects: [] } as unknown as MinecraftActionResult),
    undefined
  );
});
