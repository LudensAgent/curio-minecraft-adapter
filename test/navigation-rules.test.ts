import assert from "node:assert/strict";
import test from "node:test";

import type { NeighborRead } from "curio-minecraft-3d-memory";

import {
  createMinecraftNavigationRules,
  minecraftClimbProvider,
  minecraftCollisionShapeProvider,
  minecraftWalkJumpModel,
} from "../src/navigation/rules.ts";
import {
  COMPASS_BEARINGS,
  addVec,
  arrivalDistance,
  cellTargetStance,
  compassOfDelta,
  copyVec,
  distance3d,
  horizontalDistance,
  isFiniteVec3,
  project,
  round2,
  sameCell,
  yawToward,
} from "../src/navigation/coordinates.ts";

const NO_NEIGHBOURS: NeighborRead = {
  cell: (x, y, z) => ({ pos: { x, y, z }, kind: "unobserved" }),
};

function shape(name: string, properties: Record<string, string> = {}) {
  return minecraftCollisionShapeProvider.resolve(
    { name, properties },
    { x: 0, y: 0, z: 0 },
    NO_NEIGHBOURS
  );
}

test("the collision provider resolves air, liquids, cubes and partial shapes", () => {
  const air = shape("minecraft:air");
  assert.equal(air.kind, "shape");
  if (air.kind === "shape") assert.equal(air.shape.boxes.length, 0);

  const water = shape("water");
  assert.equal(water.kind, "shape");
  if (water.kind === "shape") assert.equal(water.shape.boxes.length, 0);

  const stone = shape("stone");
  assert.equal(stone.kind, "shape");
  if (stone.kind === "shape") {
    assert.deepEqual(stone.shape.boxes, [
      { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 },
    ]);
    assert.deepEqual(stone.shape.supportFaces, [
      { top: 1, minX: 0, minZ: 0, maxX: 1, maxZ: 1 },
    ]);
  }

  const slab = shape("oak_slab", { type: "bottom", waterlogged: "false" });
  assert.equal(slab.kind, "shape");
  if (slab.kind === "shape") {
    assert.equal(slab.shape.boxes.length, 1);
    assert.equal(slab.shape.boxes[0]?.maxY, 0.5);
    assert.equal(slab.shape.supportFaces[0]?.top, 0.5);
  }

  const stairs = shape("oak_stairs", {
    facing: "north",
    half: "bottom",
    shape: "straight",
    waterlogged: "false",
  });
  assert.equal(stairs.kind, "shape");
  if (stairs.kind === "shape") assert.equal(stairs.shape.boxes.length, 2);

  const torch = shape("torch");
  assert.equal(torch.kind, "shape");
  if (torch.kind === "shape") assert.equal(torch.shape.boxes.length, 0);
});

test("unknown, portal and malformed states stay capability gaps", () => {
  const unknown = shape("not_a_real_block");
  assert.equal(unknown.kind, "unsupported_shape");
  const portal = shape("nether_portal", { axis: "x" });
  assert.equal(portal.kind, "unsupported_shape");
  const malformed = minecraftCollisionShapeProvider.resolve(
    { name: "stone" } as never,
    { x: 0, y: 0, z: 0 },
    NO_NEIGHBOURS
  );
  assert.equal(malformed.kind, "unsupported_shape");
});

test("the jump model accepts only 0.6x1.8 same-height 1-2 block single-axis jumps", () => {
  const body = { feet: { x: 0, y: 0, z: 0 }, width: 0.6, height: 1.8, pose: "standing" as const };
  const supported = minecraftWalkJumpModel.resolve({
    from: { x: 0, y: 64, z: 0 },
    to: { x: 1, y: 64, z: 0 },
    body,
  });
  assert.equal(supported.kind, "supported");
  const wrongBody = minecraftWalkJumpModel.resolve({
    from: { x: 0, y: 64, z: 0 },
    to: { x: 1, y: 64, z: 0 },
    body: { ...body, width: 0.9 },
  });
  assert.equal(wrongBody.kind, "unsupported");
  const differentHeight = minecraftWalkJumpModel.resolve({
    from: { x: 0, y: 64, z: 0 },
    to: { x: 1, y: 65, z: 0 },
    body,
  });
  assert.equal(differentHeight.kind, "unsupported");
  const tooFar = minecraftWalkJumpModel.resolve({
    from: { x: 0, y: 64, z: 0 },
    to: { x: 4, y: 64, z: 0 },
    body,
  });
  assert.equal(tooFar.kind, "unsupported");
  const diagonal = minecraftWalkJumpModel.resolve({
    from: { x: 0, y: 64, z: 0 },
    to: { x: 2, y: 64, z: 2 },
    body,
  });
  assert.equal(diagonal.kind, "unsupported");
  const fractional = minecraftWalkJumpModel.resolve({
    from: { x: 0, y: 64, z: 0 },
    to: { x: 1.5, y: 64, z: 0 },
    body,
  });
  assert.equal(fractional.kind, "unsupported");
  const zero = minecraftWalkJumpModel.resolve({
    from: { x: 0, y: 64, z: 0 },
    to: { x: 0, y: 64, z: 0 },
    body,
  });
  assert.equal(zero.kind, "unsupported");
  const twoBlocks = minecraftWalkJumpModel.resolve({
    from: { x: 0, y: 64, z: 0 },
    to: { x: 2, y: 64, z: 0 },
    body,
  });
  assert.equal(twoBlocks.kind, "supported");
  // Fractional starts must not lose a valid 1- or 2-block jump to float noise.
  const fractionalOne = minecraftWalkJumpModel.resolve({
    from: { x: 0.17, y: 64, z: 0.5 },
    to: { x: 1.17, y: 64, z: 0.5 },
    body,
  });
  assert.equal(fractionalOne.kind, "supported");
  const fractionalTwo = minecraftWalkJumpModel.resolve({
    from: { x: 0.17, y: 64, z: 0.5 },
    to: { x: 2.17, y: 64, z: 0.5 },
    body,
  });
  assert.equal(fractionalTwo.kind, "supported");
});

test("the climb provider uses an explicit climbable set", () => {
  const body = { feet: { x: 0, y: 0, z: 0 }, width: 0.6, height: 1.8, pose: "standing" as const };
  const ladder = minecraftClimbProvider.resolve({
    cell: { x: 0, y: 64, z: 0 },
    state: { name: "minecraft:ladder", properties: {} },
    body,
  }, NO_NEIGHBOURS);
  assert.equal(ladder.kind, "regions");
  if (ladder.kind === "regions") {
    assert.deepEqual(ladder.regions, [{ minFeetY: 64, maxFeetY: 65 }]);
  }
  const stone = minecraftClimbProvider.resolve({
    cell: { x: 0, y: 64, z: 0 },
    state: { name: "stone", properties: {} },
    body,
  }, NO_NEIGHBOURS);
  assert.equal(stone.kind, "regions");
  if (stone.kind === "regions") assert.equal(stone.regions.length, 0);
  const wrongBody = minecraftClimbProvider.resolve({
    cell: { x: 0, y: 64, z: 0 },
    state: { name: "ladder", properties: {} },
    body: { ...body, height: 1.0 },
  }, NO_NEIGHBOURS);
  assert.equal(wrongBody.kind, "unsupported");
});

test("the rule set exposes versioned providers", () => {
  const rules = createMinecraftNavigationRules();
  assert.equal(rules.shapeProvider.version, "minecraft-1.20.1-blockstates/v1");
  assert.equal(rules.jumpModel?.version, "minecraft-java-1.20.1-standing-jump/v1");
  assert.equal(rules.climbProvider?.version, "minecraft-java-1.20.1-climbable/v1");
});

test("coordinate helpers preserve fractional feet and negative cells", () => {
  const point = { x: -1.3, y: 64.5, z: 2.7 };
  assert.equal(isFiniteVec3(point), true);
  assert.equal(isFiniteVec3({ x: 1, y: 2 }), false);
  assert.equal(isFiniteVec3(null), false);
  assert.deepEqual(copyVec(point), point);
  const added = addVec(point, { x: 1, y: -1, z: 2 });
  assert.ok(Math.abs(added.x + 0.3) < 1e-9);
  assert.equal(added.y, 63.5);
  assert.ok(Math.abs(added.z - 4.7) < 1e-9);
  assert.equal(round2(horizontalDistance(point, { x: 0, y: 0, z: 0 })), round2(Math.hypot(1.3, 2.7)));
  assert.equal(round2(distance3d(point, { x: 0, y: 0, z: 0 })), round2(Math.hypot(1.3, 64.5, 2.7)));
  assert.equal(project({ x: 0, y: 0, z: 0 }, { x: 1, z: 0 }, point).along, -1.3);
  assert.equal(project({ x: 0, y: 0, z: 0 }, { x: 1, z: 0 }, point).lateral, 2.7);
  assert.equal(
    cellTargetStance({ x: -3, z: 4, footY: 64 }, point).x,
    point.x + (-3 - Math.floor(point.x))
  );
  assert.equal(arrivalDistance({ x: 0, y: 64, z: 0 }, "horizontal", { x: 1.9, y: 70, z: 0 }), 1);
  assert.equal(round2(arrivalDistance({ x: 0, y: 64, z: 0 }, "3d", { x: 0, y: 66, z: 0 })), 2);
  assert.equal(sameCell(point, { x: -2.1, y: 64.4, z: 2.1 }), false);
  assert.equal(sameCell({ x: 0.1, y: 64, z: 0.2 }, { x: 0.9, y: 64.4, z: 0.3 }), true);
  assert.equal(round2(yawToward({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 })), round2(-Math.PI / 2));
});

test("compass deltas cover all eight directions and reject other moves", () => {
  const expectations: readonly [number, number, string][] = [
    [0, -1, "N"],
    [1, -1, "NE"],
    [1, 0, "E"],
    [1, 1, "SE"],
    [0, 1, "S"],
    [-1, 1, "SW"],
    [-1, 0, "W"],
    [-1, -1, "NW"],
  ];
  for (const [dx, dz, direction] of expectations) {
    assert.equal(compassOfDelta(dx, dz), direction);
  }
  assert.equal(compassOfDelta(0, 0), null);
  assert.equal(compassOfDelta(2, 0), null);
  assert.equal(compassOfDelta(0.5, 0), null);
  assert.deepEqual(COMPASS_BEARINGS.N, { x: 0, z: -1 });
});
