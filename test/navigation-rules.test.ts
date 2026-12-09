import assert from "node:assert/strict";
import test from "node:test";

import {
  VoxelMap,
  type NeighborRead,
} from "@ludensagent/minecraft-3d-memory";

import {
  createMinecraftNavigationRules,
  minecraftClimbProvider,
  minecraftCollisionShapeProvider,
  minecraftWalkJumpModel,
} from "../src/navigation/rules.ts";
import {
  searchRouteCandidate,
  verifyRouteTransition,
} from "../src/spatial/navigation.ts";
import type { SpatialReadRuntime } from "../src/spatial/read.ts";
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

  const namelessGate = shape("oak_fence_gate");
  assert.equal(namelessGate.kind, "shape");
  if (namelessGate.kind === "shape") {
    assert.equal(namelessGate.shape.boxes.length, 1);
    assert.equal(namelessGate.shape.boxes[0]?.maxY, 1.5);
  }
  const openGate = shape("oak_fence_gate", { facing: "east", open: "true" });
  assert.equal(openGate.kind, "shape");
  if (openGate.kind === "shape") assert.equal(openGate.shape.boxes.length, 0);
});

test("unknown, portal and malformed states stay capability gaps", () => {
  const unknown = shape("not_a_real_block");
  assert.equal(unknown.kind, "unsupported_shape");
  assert.match(unknown.detail, /cannot resolve a 1\.20\.1 collision shape for not_a_real_block/);
  const portal = shape("nether_portal", { axis: "x" });
  assert.equal(portal.kind, "unsupported_shape");
  assert.match(portal.detail, /land movement does not enter portal block nether_portal/);
  assert.doesNotMatch(portal.detail, /cannot resolve a 1\.20\.1 collision shape/);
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
  assert.equal(rules.shapeProvider.version, "minecraft-1.20.1-blockstates/v3");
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

test("protruding colliders project into the cell above without adding walkable tops or reading under full bases", () => {
  const cases: readonly {
    readonly label: string;
    readonly state: { readonly name: string; readonly properties: Record<string, string> };
    readonly below?: { readonly name: string; readonly properties: Record<string, string> };
    readonly expectedMinBoxes: number;
    readonly expectedMaxBoxY: number | null;
    readonly expectedSupportCount: number;
    readonly expectNeighborRead: boolean;
  }[] = [
    {
      label: "air above acacia_fence projects 0..0.5 collision without support face",
      state: { name: "air", properties: {} },
      below: { name: "acacia_fence", properties: { east: "true", west: "false", north: "false", south: "false", waterlogged: "false" } },
      expectedMinBoxes: 1,
      expectedMaxBoxY: 0.5,
      expectedSupportCount: 0,
      expectNeighborRead: true,
    },
    {
      label: "air above cobblestone_wall projects 0..0.5 collision",
      state: { name: "air", properties: {} },
      below: { name: "cobblestone_wall", properties: { up: "true", east: "none", west: "none", north: "none", south: "none", waterlogged: "false" } },
      expectedMinBoxes: 1,
      expectedMaxBoxY: 0.5,
      expectedSupportCount: 0,
      expectNeighborRead: true,
    },
    {
      label: "air above closed acacia_fence_gate projects 0..0.5 collision",
      state: { name: "air", properties: {} },
      below: { name: "acacia_fence_gate", properties: { facing: "north", open: "false", in_wall: "false", powered: "false" } },
      expectedMinBoxes: 1,
      expectedMaxBoxY: 0.5,
      expectedSupportCount: 0,
      expectNeighborRead: true,
    },
    {
      label: "air above open acacia_fence_gate stays empty",
      state: { name: "air", properties: {} },
      below: { name: "acacia_fence_gate", properties: { facing: "north", open: "true", in_wall: "false", powered: "false" } },
      expectedMinBoxes: 0,
      expectedMaxBoxY: null,
      expectedSupportCount: 0,
      expectNeighborRead: true,
    },
    {
      label: "air above piston_head(facing=down) projects 0..0.25 collision",
      state: { name: "air", properties: {} },
      below: { name: "piston_head", properties: { facing: "down", type: "normal", short: "false" } },
      expectedMinBoxes: 1,
      expectedMaxBoxY: 0.25,
      expectedSupportCount: 0,
      expectNeighborRead: true,
    },
    {
      label: "air above unobserved below stays empty without neighbor_gap",
      state: { name: "air", properties: {} },
      expectedMinBoxes: 0,
      expectedMaxBoxY: null,
      expectedSupportCount: 0,
      expectNeighborRead: true,
    },
    {
      label: "white_carpet above acacia_fence keeps carpet support and adds projected fence box",
      state: { name: "white_carpet", properties: {} },
      below: { name: "acacia_fence", properties: {} },
      expectedMinBoxes: 2,
      expectedMaxBoxY: 0.5,
      expectedSupportCount: 1,
      expectNeighborRead: true,
    },
    {
      label: "stone full cube skips y-1 neighbor read",
      state: { name: "stone", properties: {} },
      below: { name: "acacia_fence", properties: {} },
      expectedMinBoxes: 1,
      expectedMaxBoxY: 1,
      expectedSupportCount: 1,
      expectNeighborRead: false,
    },
    {
      label: "farmland full-footprint base skips y-1 neighbor read",
      state: { name: "farmland", properties: { moisture: "7" } },
      below: { name: "acacia_fence", properties: {} },
      expectedMinBoxes: 1,
      expectedMaxBoxY: 0.9375,
      expectedSupportCount: 1,
      expectNeighborRead: false,
    },
    {
      label: "dirt_path full-footprint base skips y-1 neighbor read",
      state: { name: "dirt_path", properties: {} },
      below: { name: "acacia_fence", properties: {} },
      expectedMinBoxes: 1,
      expectedMaxBoxY: 0.9375,
      expectedSupportCount: 1,
      expectNeighborRead: false,
    },
    {
      label: "bottom oak_slab covers lower half and skips y-1 neighbor read",
      state: { name: "oak_slab", properties: { type: "bottom", waterlogged: "false" } },
      below: { name: "acacia_fence", properties: {} },
      expectedMinBoxes: 1,
      expectedMaxBoxY: 0.5,
      expectedSupportCount: 1,
      expectNeighborRead: false,
    },
    {
      label: "bottom oak_stairs covers lower half and skips y-1 neighbor read",
      state: { name: "oak_stairs", properties: { facing: "north", half: "bottom", shape: "straight", waterlogged: "false" } },
      below: { name: "acacia_fence", properties: {} },
      expectedMinBoxes: 2,
      expectedMaxBoxY: 1,
      expectedSupportCount: 2,
      expectNeighborRead: false,
    },
  ];

  for (const tc of cases) {
    let neighborReads = 0;
    const read: NeighborRead = {
      cell(x, y, z) {
        neighborReads += 1;
        if (tc.below !== undefined && x === 85 && y === 64 && z === -218) {
          return { pos: { x, y, z }, kind: "observed", state: tc.below };
        }
        return { pos: { x, y, z }, kind: "unobserved" };
      },
    };
    const resolved = minecraftCollisionShapeProvider.resolve(tc.state, { x: 85, y: 65, z: -218 }, read);
    assert.equal(resolved.kind, "shape", tc.label);
    if (resolved.kind !== "shape") continue;
    assert.equal(neighborReads > 0, tc.expectNeighborRead, `${tc.label}: neighborReads=${neighborReads}`);
    assert.ok(resolved.shape.boxes.length >= tc.expectedMinBoxes, `${tc.label}: boxes=${resolved.shape.boxes.length}`);
    assert.equal(resolved.shape.supportFaces.length, tc.expectedSupportCount, `${tc.label}: supportFaces`);
    const maxY = resolved.shape.boxes.length === 0
      ? null
      : Math.max(...resolved.shape.boxes.map((box) => box.maxY));
    assert.equal(maxY, tc.expectedMaxBoxY, `${tc.label}: maxY=${maxY}`);
  }
});

test("route search and transition verification block protruding fence/gate corners, route around them, and attribute the true block", async () => {
  const now = 1_700_000_000_000;
  const worldId = "w-fence";
  const dim = "minecraft:overworld";
  const sessionId = "ses-fence";
  const rules = createMinecraftNavigationRules();

  function buildRuntime(
    overrides: Readonly<Record<string, { readonly name: string; readonly properties?: Record<string, string> }>>
  ): SpatialReadRuntime {
    const map = new VoxelMap(worldId);
    map.beginSession(sessionId);
    let seq = 1;
    const observations = [];
    for (let x = 83; x <= 88; x += 1) {
      for (let z = -221; z <= -216; z += 1) {
        for (let y = 63; y <= 68; y += 1) {
          const key = `${x},${y},${z}`;
          const override = overrides[key];
          const state = override !== undefined
            ? { name: override.name, properties: override.properties ?? {} }
            : y <= 64
              ? { name: "grass_block", properties: { snowy: "false" } }
              : { name: "air", properties: {} };
          observations.push({
            pos: { x, y, z },
            state,
            stateComplete: true,
            evidence: "seen" as const,
            observedAt: now,
            source: "vision" as const,
            sessionId,
            sequence: seq++,
            dim,
            worldId,
          });
        }
      }
    }
    map.observeBatch({ observations, unobserved: [] });
    return {
      map,
      manager: null,
      releasePins: () => undefined,
      maxPrepareBatchSections: 16,
      config: {
        databasePath: ":memory:",
        world: { worldId, generation: "gen-1", adapterWorldIdentity: worldId },
        backendWorldId: worldId,
        gameVersion: "1.20.1",
        providerId: "test-spatial",
        residency: undefined,
        timeoutMs: 5_000,
        staleRestoredEvidence: false,
      },
      sourceEpoch: 1,
      sessionId,
      staleRestoredEvidence: false,
    };
  }

  const body = (feet: { x: number; y: number; z: number }) => ({
    feet,
    width: 0.6,
    height: 1.8,
    pose: "standing" as const,
  });

  // Case 1: Live INC-053 geometry — diagonal walk past east-west pen fence acacia_fence at (85,64,-218)
  {
    const runtime = buildRuntime({
      "85,64,-218": {
        name: "acacia_fence",
        properties: { east: "true", west: "true", north: "false", south: "false", waterlogged: "false" },
      },
    });
    const from = { x: 85.45, y: 65, z: -218.57 };
    const to = { x: 86.45, y: 65, z: -217.6 };
    const verdict = await verifyRouteTransition(runtime, {
      dim,
      kind: "walk",
      from,
      to,
      body: body(from),
      rules,
      clock: () => now,
    });
    assert.equal(verdict.status, "BLOCKED", "diagonal walk clipping protruding acacia_fence must be BLOCKED");
    assert.equal(
      verdict.reasons[0]?.detail,
      "collision with acacia_fence at (85, 64, -218)",
      "collision reason must attribute acacia_fence at y-1 rather than air at y"
    );
    assert.deepEqual(verdict.reasons[0]?.cells, [{ x: 85, y: 64, z: -218 }]);

    const route = await searchRouteCandidate(runtime, {
      dim,
      target: to,
      arrival: { kind: "near", radius: 0.5, coordinates: "continuous" },
      body: body(from),
      rules,
      clock: () => now,
    });
    assert.equal(route.status, "FOUND", "searchRoute must find detour around protruding fence");
    const cutsDiagonal = route.transitions.some(
      (t) => Math.abs(t.to.x - t.from.x) > 0.5 && Math.abs(t.to.z - t.from.z) > 0.5
        && Math.floor(t.from.x) === 85 && Math.floor(t.from.z) === -219
        && Math.floor(t.to.x) === 86 && Math.floor(t.to.z) === -218
    );
    assert.equal(cutsDiagonal, false, "planned route must not cut diagonally across protruding fence");
  }

  // Case 2: Open acacia_fence_gate at (85,64,-218) allows the diagonal walk
  {
    const runtime = buildRuntime({
      "85,64,-218": {
        name: "acacia_fence_gate",
        properties: { facing: "north", open: "true", in_wall: "false", powered: "false" },
      },
    });
    const from = { x: 85.45, y: 65, z: -218.57 };
    const to = { x: 86.45, y: 65, z: -217.6 };
    const verdict = await verifyRouteTransition(runtime, {
      dim,
      kind: "walk",
      from,
      to,
      body: body(from),
      rules,
      clock: () => now,
    });
    assert.equal(verdict.status, "OPEN", "open fence gate must not block walking at y+1");
  }

  // Case 3: Closed acacia_fence_gate completely blocking enclosed 1-wide room at y=65 attributes gate at y-1
  {
    const overrides: Record<string, { name: string; properties?: Record<string, string> }> = {
      "85,64,-218": {
        name: "acacia_fence_gate",
        properties: { facing: "north", open: "false", in_wall: "false", powered: "false" },
      },
    };
    for (let x = 84; x <= 86; x += 1) {
      for (let z = -220; z <= -218; z += 1) {
        if (x === 85 && z === -219) continue;
        if (x === 85 && z === -218) continue;
        for (const y of [65, 66, 67]) {
          overrides[`${x},${y},${z}`] = { name: "stone" };
        }
      }
    }
    const runtime = buildRuntime(overrides);
    const from = { x: 85.5, y: 65, z: -218.5 };
    const to = { x: 85.5, y: 65, z: -216.5 };
    const route = await searchRouteCandidate(runtime, {
      dim,
      target: to,
      arrival: { kind: "near", radius: 0.5, coordinates: "continuous" },
      body: body(from),
      rules,
      clock: () => now,
    });
    assert.equal(route.status, "NO_PATH_IN_MEMORY", "closed fence gate protruding into 1-wide gap must yield NO_PATH_IN_MEMORY");
    const gateBoundary = route.boundaries.find((b) =>
      b.reason === "collision with acacia_fence_gate at (85, 64, -218)"
    );
    assert.ok(
      gateBoundary !== undefined,
      `expected boundary naming acacia_fence_gate at (85, 64, -218), got: ${JSON.stringify(route.boundaries.map((b) => b.reason))}`
    );

    // Also verify non-walk transition (1-block jump onto the protruding gate cell) attributes gate at y-1
    const jumpVerdict = await verifyRouteTransition(runtime, {
      dim,
      kind: "jump",
      from,
      to: { x: 85.5, y: 65, z: -217.5 },
      body: body(from),
      rules,
      clock: () => now,
    });
    assert.equal(jumpVerdict.status, "BLOCKED", "jump landing in protruding gate must be BLOCKED");
    assert.equal(jumpVerdict.reasons[0]?.detail, "collision with acacia_fence_gate at (85, 64, -218)");
    assert.deepEqual(jumpVerdict.reasons[0]?.cells, [{ x: 85, y: 64, z: -218 }]);
  }

  // Case 4: Standing on top of acacia_fence (y=65.5) can still dismount cleanly without self-colliding
  {
    const runtime = buildRuntime({
      "85,64,-218": {
        name: "acacia_fence",
        properties: { east: "false", west: "false", north: "false", south: "false", waterlogged: "false" },
      },
    });
    const from = { x: 85.5, y: 65.5, z: -217.5 };
    const to = { x: 86.5, y: 65, z: -217.5 };
    const route = await searchRouteCandidate(runtime, {
      dim,
      target: to,
      arrival: { kind: "near", radius: 0.5, coordinates: "continuous" },
      body: body(from),
      rules,
      clock: () => now,
    });
    assert.equal(route.status, "FOUND", "dismounting off a fence top at y=65.5 must remain FOUND");
  }
});
