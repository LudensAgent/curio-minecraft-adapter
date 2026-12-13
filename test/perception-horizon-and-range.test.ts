import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_HORIZON_SCAN_CONFIG,
  formatHorizonObservation,
  resolveHorizonScanConfig,
  scanMinecraftHorizon,
} from "../src/perception/horizon.ts";
import {
  DEFAULT_ENTITY_VISIBILITY_CONFIG,
  scanMinecraftEntities,
} from "../src/perception/entity-visibility.ts";
import { captureMinecraftSnapshot } from "../src/perception/snapshot.ts";
import {
  castVisibilityRay,
  DEFAULT_VISIBILITY_LIMITS,
  resolveVisibilityLimits,
  scanMinecraftVisibility,
  type MinecraftVisibilityBlockSample,
  type MinecraftVisibilityVec3,
} from "../src/perception/visibility.ts";

const UNIT_CUBE = [[0, 0, 0, 1, 1, 1]] as const;
const SCOPE = Object.freeze({
  ownerId: "owner-1",
  worldIdentity: "world-1",
  worldGeneration: "gen-1",
  dimension: "overworld",
  sourceEpoch: 1,
  environmentRevision: "rev-1",
});
const BOUNDS = Object.freeze({ minY: -64, height: 384 });

function blockSample(
  name: string,
  options: { readonly shapes?: readonly (readonly [number, number, number, number, number, number])[]; readonly biome?: string } = {}
): MinecraftVisibilityBlockSample {
  return {
    status: "observed",
    name,
    stateId: 1,
    properties: {},
    shapes: options.shapes ?? (name === "air" || name === "water" || name === "lava" ? [] : UNIT_CUBE),
    ...(options.biome === undefined ? {} : { biome: options.biome }),
    observedAt: 1_000,
  };
}

test("Layer 1 visibility defaults expand surface range to 56m while capping air writes at 28m and blocking fluid x-ray", async () => {
  assert.equal(DEFAULT_VISIBILITY_LIMITS.maxDistance, 56);
  assert.equal(DEFAULT_VISIBILITY_LIMITS.maxAirDistance, 28);
  assert.equal(DEFAULT_VISIBILITY_LIMITS.horizontalFovDegrees, 105);
  assert.equal(DEFAULT_VISIBILITY_LIMITS.verticalFovDegrees, 68);

  // Surface at x=45 is recorded while air beyond maxAirDistance=28 is omitted.
  const result = await scanMinecraftVisibility({
    pose: { eye: { x: 0.5, y: 65.5, z: 0.5 }, yaw: -Math.PI / 2, pitch: 0 },
    bounds: BOUNDS,
    scope: SCOPE,
    config: resolveVisibilityLimits({
      maxDistance: 56,
      maxAirDistance: 28,
      gridColumns: 1,
      gridRows: 1,
      maxPlannedRays: 1,
    }),
    readBlock: ({ x, y, z }) =>
      x === 45 && y === 65 && z === 0
        ? blockSample("obsidian", { biome: "plains" })
        : blockSample("air"),
    now: () => 1_000,
    yieldControl: async () => {},
    isScopeCurrent: () => true,
  });
  assert.equal(result.status, "complete");
  assert.deepEqual(
    result.surfaces.map((s) => [s.position.x, s.name, s.biome]),
    [[45, "obsidian", "plains"]]
  );
  assert.ok(result.air.length > 0);
  assert.ok(
    result.air.every((cell) => cell.position.x <= 29),
    `expected air cells capped to <=28m, saw max x=${Math.max(...result.air.map((c) => c.position.x))}`
  );

  // castVisibilityRay must still treat water and lava as blocking (zero underwater/lava entity x-ray).
  for (const fluid of ["water", "lava"] as const) {
    let readBehind = 0;
    const cast = castVisibilityRay({
      pose: { eye: { x: 0.5, y: 65.5, z: 0.5 }, yaw: -Math.PI / 2, pitch: 0 },
      bounds: BOUNDS,
      direction: { x: 1, y: 0, z: 0 },
      maxDistance: 20,
      maxSteps: 64,
      readBlock: ({ x }) => {
        if (x > 4) readBehind += 1;
        if (x === 4) return blockSample(fluid);
        return blockSample("air");
      },
    });
    assert.equal(cast.status, "blocked", `${fluid} must block entity LOS ray`);
    assert.equal(cast.surface?.name, fluid);
    assert.equal(readBehind, 0, `${fluid} must not allow reading behind fluid cell`);
  }
});

test("Layer 1 entity visibility ranks village landmarks and boats ahead of aquatic clutter", async () => {
  assert.equal(DEFAULT_ENTITY_VISIBILITY_CONFIG.maxCandidates, 32);
  assert.equal(DEFAULT_ENTITY_VISIBILITY_CONFIG.maxRays, 64);

  // Fill closer slots with cod/item clutter, place villager + boat farther ahead, cap maxCandidates=3.
  const candidates = [
    ...Array.from({ length: 10 }, (_, idx) => ({
      entityId: idx + 1,
      name: idx % 2 === 0 ? "cod" : "item",
      type: idx % 2 === 0 ? "mob" : "object",
      position: { x: 4 + idx, y: 64, z: 0.5 },
      height: 0.5,
      observedAt: 1_000,
    })),
    {
      entityId: 100,
      name: "villager",
      type: "mob",
      position: { x: 40, y: 64, z: 0.5 },
      height: 1.95,
      observedAt: 1_000,
    },
    {
      entityId: 101,
      name: "boat",
      type: "object",
      position: { x: 35, y: 64, z: 0.5 },
      height: 0.6,
      observedAt: 1_000,
    },
  ];
  const res = await scanMinecraftEntities({
    pose: { eye: { x: 0.5, y: 65.62, z: 0.5 }, yaw: -Math.PI / 2, pitch: 0 },
    scope: SCOPE,
    config: { ...DEFAULT_ENTITY_VISIBILITY_CONFIG, maxCandidates: 2, maxRays: 4 },
    candidates,
    candidatesTruncated: false,
    castRay: () => ({ status: "clear", distance: null, ddaSteps: 1, blockReads: 1, surface: null }),
    now: () => 1_000,
    yieldControl: async () => {},
    isScopeCurrent: () => true,
  });
  assert.deepEqual(
    res.seen.map((e) => e.name),
    ["villager", "boat"]
  );
});

test("Layer 1 snapshot extended landmark radius sees unobstructed villager/iron_golem up to 48m and strictly blocks x-ray through walls", () => {
  const makeBot = (options: { readonly wallAtX?: number; readonly withBlockAt?: boolean }) => ({
    entity: { id: 1, position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62, yaw: 0, pitch: 0, onGround: true },
    health: 20,
    food: 20,
    foodSaturation: 5,
    game: { dimension: "overworld", gameMode: "survival" },
    entities: {
      1: { id: 1, name: "player", type: "player", position: { x: 0.5, y: 64, z: 0.5 } },
      20: { id: 20, name: "iron_golem", type: "mob", uuid: "00000000-0000-0000-0000-000000000020", position: { x: 34.5, y: 64, z: 0.5 }, height: 2.7 },
      21: { id: 21, name: "villager", type: "mob", uuid: "00000000-0000-0000-0000-000000000021", position: { x: 42.5, y: 64, z: 0.5 }, height: 1.95 },
      22: { id: 22, name: "cow", type: "mob", position: { x: 24.5, y: 64, z: 0.5 }, height: 1.4 },
    },
    ...(options.withBlockAt === false
      ? {}
      : {
          blockAt: (pos: { x: number; y: number; z: number }) => {
            if (options.wallAtX !== undefined && Math.floor(pos.x) === options.wallAtX && pos.y >= 63 && pos.y <= 68) {
              return { name: "stone" };
            }
            return { name: pos.y <= 63 ? "grass_block" : "air" };
          },
        }),
  });

  const baseInput = {
    onlineState: "online" as const,
    capturedAt: 1_000,
    sourceId: "s",
    sourceEpoch: 1,
    environmentRevision: "r",
    worldIdentity: "w",
    snapshotSeq: 1,
    captureId: "c1",
    dimension: "overworld",
    observedGameVersion: "1.20.1",
    configuredGameVersion: "1.20.1",
    selfEntityId: 1,
  };

  // Clear LOS: iron_golem at 34m and villager at 42m are observed; regular mob beyond default 16m radius stays bounded.
  const clearSnap = captureMinecraftSnapshot({ ...baseInput, bot: makeBot({}) as never });
  const clearNames = clearSnap.observations
    .filter((o) => o.property.name === "entity.name" && o.value?.type === "string")
    .map((o) => (o.value as { value: string }).value)
    .sort();
  assert.deepEqual(clearNames, ["iron_golem", "villager"]);

  // Solid stone wall at x=10: zero x-ray — both distant landmarks are strictly excluded.
  const walledSnap = captureMinecraftSnapshot({ ...baseInput, bot: makeBot({ wallAtX: 10 }) as never });
  const walledNames = walledSnap.observations
    .filter((o) => o.property.name === "entity.name" && o.value?.type === "string")
    .map((o) => (o.value as { value: string }).value);
  assert.deepEqual(walledNames, []);

  // Missing bot.blockAt: extended landmarks (>16m) must fail closed (zero x-ray).
  const noBlocksSnap = captureMinecraftSnapshot({ ...baseInput, bot: makeBot({ withBlockAt: false }) as never });
  const noBlocksNames = noBlocksSnap.observations
    .filter((o) => o.property.name === "entity.name" && o.value?.type === "string")
    .map((o) => (o.value as { value: string }).value);
  assert.deepEqual(noBlocksNames, []);
});

test("Layer 2 horizon scanner maps water->shore, open water, and distant landmarks with strict zero-x-ray, async slicing, and silence indoors", async () => {
  assert.equal(DEFAULT_HORIZON_SCAN_CONFIG.maxDistance, 160);

  // Open coastal scene:
  // - East (+X): water surface at y=63 from x=8..70, plains hill rising to y=68 at x=75..85.
  // - South (+Z): water at y=63 out to z=110, unloaded beyond z=110.
  // - West (-X): solid stone wall at x=-12 with lava & obsidian hidden behind at x=-40 (MUST NEVER BE READ).
  // - North (-Z): open air with a visible lava pool at (0, 63, -80) and bell at (0, 66, -60).
  let readBehindWestWall = 0;
  let yields = 0;
  let clockMs = 1_000;

  const openRes = await scanMinecraftHorizon({
    pose: { eye: { x: 0.5, y: 66.62, z: 0.5 }, yaw: 0, pitch: 0 },
    bounds: BOUNDS,
    scope: SCOPE,
    config: resolveHorizonScanConfig({
      maxDistance: 128,
      azimuthCount: 16,
      pitchAnglesDegrees: [-10, -4, -2, 0, 4],
      sliceBudgetMs: 1,
      softDeadlineMs: 1_000,
    }),
    readBlock: ({ x, y, z }: MinecraftVisibilityVec3): MinecraftVisibilityBlockSample => {
      clockMs += 0.05;
      if (x < -12) {
        readBehindWestWall += 1;
        return blockSample("lava");
      }
      if (x === -12 && y >= 50 && y <= 90) {
        return blockSample("stone");
      }
      if (z > 110) return { status: "not_loaded" };
      if (z === -60 && Math.abs(x) <= 2 && y === 66) return blockSample("bell", { biome: "plains" });
      if (z <= -76 && z >= -86 && Math.abs(x) <= 6 && y === 63) return blockSample("lava", { biome: "plains" });
      if (x >= 75 && x <= 85 && Math.abs(z) <= 20 && y <= 68) {
        return blockSample("grass_block", { biome: "plains" });
      }
      if (x >= 8 && x < 75 && Math.abs(z) <= 20 && y === 63) {
        return blockSample("water", { biome: "ocean" });
      }
      if (z >= 8 && z <= 110 && x > -12 && y === 63) {
        return blockSample("water", { biome: "ocean" });
      }
      if (y <= 62) return blockSample("stone");
      return blockSample("air");
    },
    now: () => clockMs,
    yieldControl: async () => {
      yields += 1;
    },
    isScopeCurrent: () => true,
  });

  assert.equal(openRes.status, "complete");
  assert.ok(yields > 0, "horizon scanner must cooperatively yield across async slices");
  assert.equal(readBehindWestWall, 0, "zero-x-ray: must NEVER read behind the west stone wall");

  const east = openRes.octants.find((o) => o.octant === "E");
  assert.ok(east?.shoreBeyondWater !== null, `expected east shore beyond water, got ${JSON.stringify(east)}`);
  assert.equal(east!.shoreBeyondWater!.biome, "plains");

  const south = openRes.octants.find((o) => o.octant === "S");
  assert.equal(south?.unloadedAtHorizon, true);

  assert.ok(
    openRes.landmarks.some((l) => l.name === "bell" && l.octant === "N"),
    `expected distant bell landmark, got ${JSON.stringify(openRes.landmarks)}`
  );
  assert.ok(
    openRes.landmarks.some((l) => l.name === "lava" && l.octant === "N"),
    `expected distant lava landmark, got ${JSON.stringify(openRes.landmarks)}`
  );
  // Bulk terrain (grass_block, stone, water) must NEVER be emitted in anchorSurfaces.
  assert.ok(
    openRes.anchorSurfaces.every((s) => s.name !== "grass_block" && s.name !== "stone" && s.name !== "water")
  );

  const summary = formatHorizonObservation(openRes);
  assert.ok(summary !== null);
  assert.match(summary, /E water\(y=63, \d+\.\.\d+m\)->land\(plains, y=\d+\) @\d+m/);
  assert.match(summary, /S open water >=\d+m \(y=63, from \d+m, unloaded\)/);
  assert.match(summary, /distant landmarks:.*bell@.*lava@/);
  assert.doesNotMatch(summary, /\b(should|explore|go|try|avoid|target|recommend)\b/i);

  // Enclosed tunnel/room: horizon summary stays silent (null).
  const indoorRes = await scanMinecraftHorizon({
    pose: { eye: { x: 0.5, y: 20.5, z: 0.5 }, yaw: 0, pitch: 0 },
    bounds: BOUNDS,
    scope: SCOPE,
    config: resolveHorizonScanConfig({ azimuthCount: 8, pitchAnglesDegrees: [0] }),
    readBlock: ({ x, y, z }) =>
      Math.abs(x) >= 5 || Math.abs(z) >= 5 || y <= 18 || y >= 23
        ? blockSample("deepslate")
        : blockSample("air"),
    now: () => 2_000,
    yieldControl: async () => {},
    isScopeCurrent: () => true,
  });
  assert.equal(indoorRes.status, "complete");
  assert.equal(formatHorizonObservation(indoorRes), null);

  // Cancellation mid-scan discards cleanly.
  const controller = new AbortController();
  controller.abort();
  const cancelledRes = await scanMinecraftHorizon({
    pose: { eye: { x: 0.5, y: 66.62, z: 0.5 }, yaw: 0, pitch: 0 },
    bounds: BOUNDS,
    scope: SCOPE,
    config: resolveHorizonScanConfig({ azimuthCount: 8, pitchAnglesDegrees: [0] }),
    readBlock: () => blockSample("air"),
    now: () => 2_000,
    yieldControl: async () => {},
    isScopeCurrent: () => true,
    signal: controller.signal,
  });
  assert.equal(cancelledRes.status, "discarded");
  assert.equal(cancelledRes.discardReason, "cancelled");
  assert.equal(formatHorizonObservation(cancelledRes), null);

  // Config validation rejects invalid bounds cleanly.
  for (const bad of [
    { maxDistance: 5 },
    { azimuthCount: 4.5 },
    { pitchAnglesDegrees: [] as number[] },
    { maxDdaSteps: Number.NaN },
  ]) {
    assert.throws(() => resolveHorizonScanConfig(bad as never), TypeError);
  }

  // Scope change discards, and soft_deadline / step_budget stop cleanly as partial.
  let scopeAlive = true;
  const scopeChangedRes = await scanMinecraftHorizon({
    pose: { eye: { x: 0.5, y: 66.62, z: 0.5 }, yaw: 0, pitch: 0 },
    bounds: BOUNDS,
    scope: SCOPE,
    config: resolveHorizonScanConfig({ azimuthCount: 8, pitchAnglesDegrees: [0], sliceBudgetMs: 0 }),
    readBlock: () => blockSample("air"),
    now: () => 2_000,
    yieldControl: async () => {
      scopeAlive = false;
    },
    isScopeCurrent: () => scopeAlive,
  });
  assert.equal(scopeChangedRes.status, "discarded");
  assert.equal(scopeChangedRes.discardReason, "scope_changed");

  const stepBudgetRes = await scanMinecraftHorizon({
    pose: { eye: { x: 0.5, y: 66.62, z: 0.5 }, yaw: 0, pitch: 0 },
    bounds: BOUNDS,
    scope: SCOPE,
    config: resolveHorizonScanConfig({ azimuthCount: 8, pitchAnglesDegrees: [0], maxDdaSteps: 100 }),
    readBlock: () => blockSample("air"),
    now: () => 2_000,
    yieldControl: async () => {},
    isScopeCurrent: () => true,
  });
  assert.equal(stepBudgetRes.status, "partial");
  assert.equal(stepBudgetRes.partialReason, "step_budget");

  let tick = 0;
  const deadlineRes = await scanMinecraftHorizon({
    pose: { eye: { x: 0.5, y: 66.62, z: 0.5 }, yaw: 0, pitch: 0 },
    bounds: BOUNDS,
    scope: SCOPE,
    config: resolveHorizonScanConfig({ azimuthCount: 8, pitchAnglesDegrees: [0], softDeadlineMs: 1 }),
    readBlock: () => blockSample("air"),
    now: () => (tick++ === 0 ? 0 : 10),
    yieldControl: async () => {},
    isScopeCurrent: () => true,
  });
  assert.equal(deadlineRes.status, "partial");
  assert.equal(deadlineRes.partialReason, "soft_deadline");
});

test("horizon scanner ignores 1x1/2x2 farm water puddles and reports true lower-elevation lakes without corruption", async (t) => {
  const cases = [
    {
      label: "1x1 farm irrigation hole with distant savanna hill produces no water->land",
      eye: { x: 85.8, y: 83.62, z: 43.6 },
      readBlock: ({ x, y, z }: MinecraftVisibilityVec3): MinecraftVisibilityBlockSample => {
        if (x === 87 && y === 80 && z === 42) return blockSample("water", { biome: "savanna" });
        if (x >= 102 && x <= 115 && Math.abs(z - 43) <= 20 && y <= 83) {
          return blockSample("grass_block", { biome: "savanna" });
        }
        if (y <= 79) return blockSample("dirt", { biome: "savanna" });
        return blockSample("air");
      },
      expectedWaterY: null,
      expectedShoreBeyondWater: false,
    },
    {
      label: "2x2 water pit with distant savanna hill still produces no water->land",
      eye: { x: 85.5, y: 83.62, z: 43.5 },
      readBlock: ({ x, y, z }: MinecraftVisibilityVec3): MinecraftVisibilityBlockSample => {
        if (x >= 87 && x <= 88 && z >= 42 && z <= 43 && y === 80) {
          return blockSample("water", { biome: "savanna" });
        }
        if (x >= 105 && x <= 120 && Math.abs(z - 43) <= 25 && y <= 83) {
          return blockSample("grass_block", { biome: "savanna" });
        }
        if (y <= 79) return blockSample("dirt", { biome: "savanna" });
        return blockSample("air");
      },
      expectedWaterY: null,
      expectedShoreBeyondWater: false,
    },
    {
      label: "1x1 foreground farm puddle at y=80 does not corrupt a real y=62 lake beyond it in the same octant",
      eye: { x: 85.5, y: 83.62, z: 43.5 },
      readBlock: ({ x, y, z }: MinecraftVisibilityVec3): MinecraftVisibilityBlockSample => {
        if (x === 87 && y === 80 && z === 43) return blockSample("water", { biome: "savanna" });
        // Drop-off east of x=88 into a real swamp lake at y=62 (x=115..145) backed by land at x=148..158.
        if (x <= 88 && y <= 80) return blockSample("dirt", { biome: "savanna" });
        if (x >= 115 && x <= 145 && Math.abs(z - 43) <= 30 && y === 62) {
          return blockSample("water", { biome: "mangrove_swamp" });
        }
        if (x >= 146 && x <= 158 && Math.abs(z - 43) <= 30 && y <= 66) {
          return blockSample("grass_block", { biome: "mangrove_swamp" });
        }
        if (y <= 61) return blockSample("stone", { biome: "mangrove_swamp" });
        return blockSample("air");
      },
      expectedWaterY: 62,
      expectedShoreBeyondWater: true,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const res = await scanMinecraftHorizon({
        pose: { eye: row.eye, yaw: 0, pitch: 0 },
        bounds: BOUNDS,
        scope: SCOPE,
        config: resolveHorizonScanConfig({ softDeadlineMs: 1_000, sliceBudgetMs: 500 }),
        readBlock: row.readBlock,
        now: () => 5_000,
        yieldControl: async () => {},
        isScopeCurrent: () => true,
      });
      assert.equal(res.status, "complete");
      const east = res.octants.find((o) => o.octant === "E");
      assert.ok(east !== undefined);
      assert.equal(east.waterY, row.expectedWaterY, JSON.stringify(east));
      assert.equal(east.shoreBeyondWater !== null, row.expectedShoreBeyondWater, JSON.stringify(east));
      const formatted = formatHorizonObservation(res);
      if (row.expectedShoreBeyondWater) {
        assert.ok(formatted !== null);
        assert.match(formatted, /E water\(y=62, \d+(?:\.\.\d+)?m\)->land\(mangrove_swamp, y=\d+\) @\d+m/);
      } else if (formatted !== null) {
        assert.doesNotMatch(formatted, /\bE water/);
      }
    });
  }
});

test("Nether horizon prioritizes structural fortress blocks over ubiquitous quartz/glowstone/magma in landmarks and anchorSurfaces", async () => {
  const netherScope = Object.freeze({ ...SCOPE, dimension: "the_nether" });
  const netherBounds = Object.freeze({ minY: 0, height: 128 });
  const res = await scanMinecraftHorizon({
    pose: { eye: { x: 0.5, y: 75.62, z: 0.5 }, yaw: 0, pitch: 0 },
    bounds: netherBounds,
    scope: netherScope,
    config: resolveHorizonScanConfig({
      maxDistance: 128,
      azimuthCount: 36,
      pitchAnglesDegrees: [-4, 0, 4],
      maxLandmarks: 6,
      maxAnchorSurfaces: 12,
      softDeadlineMs: 1_000,
      sliceBudgetMs: 500,
    }),
    readBlock: ({ x, y, z }: MinecraftVisibilityVec3): MinecraftVisibilityBlockSample => {
      // Distant Nether fortress masonry at ~90m South (+Z, late in azimuth sweep).
      if (z === 90 && Math.abs(x) <= 20 && y >= 72 && y <= 82) {
        return blockSample(x >= 0 ? "nether_bricks" : "nether_brick_stairs", { biome: "nether_wastes" });
      }
      // Closer ring (radius ~36..44m) packed with ubiquitous Nether ores, glowstone, and magma.
      const dist = Math.hypot(x, z);
      if (z < 30 && dist >= 36 && dist <= 40 && y >= 70 && y <= 82) {
        const ring = [
          "nether_quartz_ore",
          "glowstone",
          "nether_gold_ore",
          "magma_block",
        ];
        const idx = Math.abs(Math.floor(x / 16) * 3 + Math.floor(z / 16)) % ring.length;
        return blockSample(ring[idx]!, { biome: "nether_wastes" });
      }
      if (y <= 60) return blockSample("netherrack", { biome: "nether_wastes" });
      return blockSample("air");
    },
    now: () => 6_000,
    yieldControl: async () => {},
    isScopeCurrent: () => true,
  });

  assert.equal(res.status, "complete");
  const landmarkNames = res.landmarks.map((l) => l.name);
  assert.ok(landmarkNames.includes("nether_bricks"), `expected nether_bricks in landmarks, got ${JSON.stringify(landmarkNames)}`);
  assert.ok(landmarkNames.includes("nether_brick_stairs"), `expected nether_brick_stairs in landmarks, got ${JSON.stringify(landmarkNames)}`);
  for (const clutter of ["nether_quartz_ore", "glowstone", "nether_gold_ore", "magma_block"]) {
    assert.equal(landmarkNames.includes(clutter), false, `${clutter} must not occupy headline landmarks`);
  }
  const anchorNames = res.anchorSurfaces.map((s) => s.name);
  assert.ok(anchorNames.includes("nether_bricks"), `expected nether_bricks in anchorSurfaces, got ${JSON.stringify(anchorNames)}`);
  assert.ok(anchorNames.includes("nether_brick_stairs"), `expected nether_brick_stairs in anchorSurfaces, got ${JSON.stringify(anchorNames)}`);
  assert.ok(res.anchorSurfaces.length <= 12);

  const formatted = formatHorizonObservation(res);
  assert.ok(formatted !== null);
  assert.match(formatted, /distant landmarks:.*nether_bricks@/);
});
