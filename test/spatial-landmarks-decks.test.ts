import assert from "node:assert/strict";
import test from "node:test";

import { summarizeVisitedDecks, type BlockReadSeam } from "../src/spatial/footprints.ts";

test("visited deck bands separate fortress floors and resolve walked stair access", () => {
  const visit = (x: number, y: number, z = 0) => ({
    dimension: "the_nether", position: { x, y, z }, visitedAt: 1, stale: false, fromPriorSession: false,
  });
  const floor = (y: number, x: number, z = 0) =>
    [0, 4, 8, 12].flatMap((offset) => [0, 1, 2].map((dx) => visit(x + offset + dx, y, z)));
  const shaft = Array.from({ length: 47 }, (_, index) => visit(0, 20 + index, 8));
  const steps = Array.from({ length: 6 }, (_, index) => visit(15 + index * 2, 68 + index));
  const longStairway = [
    ...floor(67, 0),
    ...[18, 23, 29, 38, 47, 55].map((x, index) => visit(x, 68 + index)),
    ...floor(74, 60),
  ];
  const obstructStair = (block: string): BlockReadSeam => (positions) => ({
    facts: positions.map(({ x, y, z }) => x === 38 && z === 0 && y >= 70 && y <= 72
      ? { status: "observed", block: y === 70 ? "minecraft:stone" : y === 71 ? block : "minecraft:air" }
      : { status: "unloaded", block: null }),
  });
  const options = { dimension: "the_nether", center: { x: 0, y: 67, z: 0 } };
  const cases = [
    {
      name: "stair steps and a deep shaft preserve three fortress decks",
      visits: [...shaft, ...steps, ...floor(61, 0, 8), ...floor(67, 0), visit(1, 64), ...floor(74, 28)],
      bands: [[67, 67, 68], [63, 60, 63], [72, 72, 74]],
      upperAccess: { x: 23, y: 72, z: 0 },
      mainAccess: { x: 15, y: 68, z: 0 },
    },
    ...[
      { name: "several intermediate buckets connect distant deck edges", readBlocks: undefined,
        upperAccess: { x: 60, y: 74, z: 0 } },
      ...["minecraft:stone", "minecraft:water"].map((block) => ({
        name: `${block} breaks the only chain of connector stances`,
        readBlocks: obstructStair(block),
        upperAccess: undefined,
      })),
    ].map((row) => ({
      ...row,
      visits: longStairway,
      bands: [[67, 67, 69], [74, 74, 74]],
      mainAccess: { x: 23, y: 69, z: 0 },
    })),
    {
      name: "missing stair footprints leave distant flat decks without access evidence",
      visits: [...floor(67, 0), ...floor(74, 28)],
      bands: [[67, 67, 67], [74, 74, 74]],
      upperAccess: undefined,
      mainAccess: undefined,
    },
    {
      name: "one flat stance per bucket still outweighs two stances in a stair bucket",
      center: { x: -1, y: 64, z: 0 },
      visits: [
        visit(-1, 64), visit(-1, 65), visit(0, 66),
        ...[0, 4, 8, 12].flatMap((x) => [visit(x, 61, 8), visit(x, 67), visit(x, 74)]),
      ],
      bands: [[66, 66, 67], [61, 61, 61], [74, 74, 74]],
      upperAccess: { x: 0, y: 74, z: 0 },
      mainAccess: { x: 0, y: 66, z: 0 },
    },
    {
      name: "four meters of undulation on one floor",
      visits: [...floor(67, 0), ...floor(69, 16), ...floor(71, 32)],
      bands: [],
      upperAccess: undefined,
      mainAccess: undefined,
    },
  ];
  for (const { name, visits, bands, upperAccess, mainAccess, ...query } of cases) {
    for (const ordered of [visits, [...visits].reverse()]) {
      const decks = summarizeVisitedDecks(ordered, { ...options, ...query });
      assert.deepEqual(decks.map(({ nearest, minY, maxY }) => [nearest.position.y, minY, maxY]), bands, name);
      assert.deepEqual(decks.find(({ maxY }) => maxY === 74)?.access, upperAccess, name);
      assert.deepEqual(decks.find(({ minY }) => minY === 67 || minY === 66)?.access, mainAccess, name);
    }
  }
});
