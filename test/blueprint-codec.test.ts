import assert from "node:assert/strict";
import test from "node:test";

import { MINECRAFT_BLUEPRINT_CODEC, type SpatialBlueprintCell } from "../src/blueprint-codec.ts";

const { encode, decode } = MINECRAFT_BLUEPRINT_CODEC;
const blueprint = {
  blueprintId: "approach",
  title: "Portal approach",
  bounds: { min: { x: -2, y: 65, z: 1 }, max: { x: 0, y: 65, z: 1 } },
};
const cell = { ...blueprint.bounds.min, expect: "cobblestone", properties: { waterlogged: false } };

test("v1 schematics round-trip subgrade separately from identical architectural blocks", () => {
  const cells = [cell, { ...cell, x: -1, role: "subgrade" }, { ...cell, x: 0, role: "subgrade" }] as const;
  const bytes = encode({ ...blueprint, cells });
  const { schemaVersion, palette, layers } = JSON.parse(new TextDecoder().decode(bytes));
  assert.equal(schemaVersion, 1);
  assert.deepEqual(palette, [
    { name: "ludens:unspecified" },
    { name: "minecraft:cobblestone", properties: { waterlogged: false } },
    { name: "minecraft:cobblestone", properties: { waterlogged: false }, role: "subgrade" },
  ]);
  assert.deepEqual(layers, [{ y: 65, runs: [[1, 1], [2, 2]] }]);
  assert.deepEqual(decode(bytes), { ...blueprint, cells });
});

function v1Schematic(entry: { readonly name: string; readonly role?: unknown }) {
  return {
    schemaVersion: 1,
    format: "minecraft.palette-rle.v1",
    blueprintId: blueprint.blueprintId,
    title: blueprint.title,
    origin: [-2, 65, 1],
    size: [3, 1, 1],
    palette: [{ name: "ludens:unspecified" }, entry],
    layers: [{ y: 65, runs: [[1, 1], [0, 2]] }],
  };
}

const decodeSchematic = (json: unknown) => decode(new TextEncoder().encode(JSON.stringify(json)));

test("reads legacy v1 schematic entries with no role", () => {
  assert.deepEqual(decodeSchematic(v1Schematic({ name: "minecraft:air" })), {
    ...blueprint,
    cells: [{ x: -2, y: 65, z: 1, expect: "empty" }],
  });
});

test("rejects malformed or empty subgrade cells at both codec boundaries", () => {
  const cases = [
    ["invalid label", "cobblestone", "handcrafted"],
    ["null role", "cobblestone", null],
    ["empty", "empty", "subgrade"],
    ["unqualified air", "air", "subgrade"],
    ["qualified air", "minecraft:air", "subgrade"],
    ["unspecified marker", "ludens:unspecified", "subgrade"],
  ] as const;
  for (const [label, expect, role] of cases) {
    assert.throws(() => encode({ ...blueprint, cells: [{ ...cell, expect, role } as SpatialBlueprintCell] }), /role/, label);
    assert.throws(() => decodeSchematic(v1Schematic({ name: expect, role })), /role/, label);
  }
  const unused = v1Schematic({ name: "minecraft:dirt", role: "invalid" });
  assert.throws(() => decodeSchematic({ ...unused, layers: [] }), /role/);
});

test("palette identity preserves the block, typed state and role together", () => {
  const cells = [
    { ...cell, expect: "example:block", properties: { facing: "north", stage: 1 }, role: "subgrade" },
    { ...cell, x: -1, expect: "example:block", properties: { stage: 1, facing: "north" }, role: "subgrade" },
    { ...cell, x: 0, expect: "example:block", properties: { stage: "1", facing: "north" }, role: "subgrade" },
  ] as const;
  const bytes = encode({ ...blueprint, cells });
  const { layers } = JSON.parse(new TextDecoder().decode(bytes));
  assert.deepEqual(layers, [{ y: 65, runs: [[1, 2], [2, 1]] }]);
  assert.deepEqual(decode(bytes), { ...blueprint, cells });
});

test("rejects invalid v1 palette and coordinate data", () => {
  const schematic = v1Schematic({ name: "minecraft:dirt" });
  const cases = [
    [null, /corrupt .* schematic payload/],
    [{ ...schematic, schemaVersion: 2 }, /corrupt .* schematic payload/],
    [{ ...schematic, size: [0, 1, 1] }, /origin\/size/],
    [{ ...schematic, palette: [null] }, /corrupt palette entry/],
    [{ ...schematic, layers: [null] }, /corrupt layer entry/],
    [{ ...schematic, layers: [{ y: 65, runs: [[1, 0]] }] }, /corrupt RLE run/],
    [{ ...schematic, layers: [{ y: 65, runs: [[-1, 1]] }] }, /index .* out of range/],
    [{ ...schematic, layers: [{ y: 65, runs: [[2, 1]] }] }, /index .* out of range/],
    [{ ...schematic, layers: [{ y: 65, runs: [[1, 4]] }] }, /exceeds layer area/],
  ] as const;
  for (const [input, error] of cases) assert.throws(() => decodeSchematic(input), error);
  assert.throws(() => encode({ ...blueprint, cells: [{ ...cell, x: 1 }] }), /outside schematic bounds/);
});

test("v1 distinguishes explicit empty cells from unspecified coordinates across layers", () => {
  const bounds = { ...blueprint.bounds, max: { x: 0, y: 66, z: 1 } };
  const cells = [{ x: 0, y: 65, z: 1, expect: "empty" }, { ...cell, y: 66 }];
  assert.deepEqual(decode(encode({ ...blueprint, bounds, cells: [...cells].reverse() })), { ...blueprint, bounds, cells });
});
