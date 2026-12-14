/**
 * P1: the package-internal visibility scanner.
 *
 * These cases pin the ray/FOV convention, the DDA traversal and shape
 * occlusion, and the hard budgets. A controlled reader/clock/yield seam makes
 * the geometry and the budget boundaries exact; no SDK or server is involved.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_VISIBILITY_LIMITS,
  resolveVisibilityLimits,
  scanMinecraftVisibility,
  visibilityViewDirection,
  type MinecraftVisibilityBlockSample,
  type MinecraftVisibilityLimits,
  type MinecraftVisibilityScanResult,
  type MinecraftVisibilityScope,
  type MinecraftVisibilityVec3,
} from "../src/perception/visibility.ts";

const SCOPE: MinecraftVisibilityScope = {
  ownerId: "owner-1",
  worldIdentity: "world-alpha",
  worldGeneration: "generation-1",
  dimension: "overworld",
  sourceEpoch: 3,
  environmentRevision: "env-1",
};

const BOUNDS = { minY: -64, height: 384 } as const;
const EYE: MinecraftVisibilityVec3 = { x: 0.5, y: 64.5, z: 0.5 };
const EAST = -Math.PI / 2;

type Shape = readonly [number, number, number, number, number, number];

function solidSample(name = "stone", shapes: readonly Shape[] | null = [[0, 0, 0, 1, 1, 1]]): MinecraftVisibilityBlockSample {
  return {
    status: "observed",
    name,
    stateId: 1,
    properties: {},
    shapes,
    observedAt: 1,
  };
}

function airSample(): MinecraftVisibilityBlockSample {
  return {
    status: "observed",
    name: "air",
    stateId: 0,
    properties: {},
    shapes: [],
    observedAt: 1,
  };
}

function key(position: { x: number; y: number; z: number }): string {
  return `${position.x},${position.y},${position.z}`;
}

class WorldReader {
  readonly blocks = new Map<string, MinecraftVisibilityBlockSample>();
  readonly reads: string[] = [];
  constantTime = false;
  private readAt = 1_000;
  defaultSample: MinecraftVisibilityBlockSample = { status: "not_loaded" };

  set(x: number, y: number, z: number, sample: MinecraftVisibilityBlockSample): void {
    this.blocks.set(`${x},${y},${z}`, sample);
  }

  air(x: number, y: number, z: number): void {
    this.set(x, y, z, airSample());
  }

  clear(): void {
    this.blocks.clear();
    this.reads.length = 0;
  }

  readonly read = (position: MinecraftVisibilityVec3): MinecraftVisibilityBlockSample => {
    this.reads.push(key(position));
    const sample = this.blocks.get(key(position)) ?? this.defaultSample;
    if (!this.constantTime) this.readAt += 1;
    if (sample.status !== "observed") return sample;
    return { ...sample, observedAt: this.readAt };
  };

  readCount(x: number, y: number, z: number): number {
    return this.reads.filter((entry) => entry === `${x},${y},${z}`).length;
  }
}

function limits(overrides: Partial<MinecraftVisibilityLimits> = {}): MinecraftVisibilityLimits {
  return resolveVisibilityLimits({
    gridColumns: 1,
    gridRows: 1,
    maxPlannedRays: 1,
    maxDistance: 16,
    ...overrides,
  });
}

function scan(
  reader: WorldReader,
  overrides: Partial<MinecraftVisibilityLimits> = {},
  extra: {
    readonly eye?: MinecraftVisibilityVec3;
    readonly bounds?: { readonly minY: number; readonly height: number };
    readonly yaw?: number;
    readonly pitch?: number;
    readonly signal?: AbortSignal;
    readonly isScopeCurrent?: () => boolean;
    readonly yieldControl?: () => Promise<void>;
    readonly now?: () => number;
  } = {}
): Promise<MinecraftVisibilityScanResult> {
  return scanMinecraftVisibility({
    pose: {
      eye: extra.eye ?? EYE,
      yaw: extra.yaw ?? EAST,
      pitch: extra.pitch ?? 0,
    },
    bounds: extra.bounds ?? BOUNDS,
    scope: SCOPE,
    config: limits(overrides),
    readBlock: reader.read,
    now: extra.now ?? (() => 1_000),
    yieldControl: extra.yieldControl ?? (async () => undefined),
    isScopeCurrent: extra.isScopeCurrent ?? (() => true),
    ...(extra.signal === undefined ? {} : { signal: extra.signal }),
  });
}

test("view direction follows Mineflayer's yaw/pitch convention", () => {
  const north = visibilityViewDirection(0, 0);
  assert.ok(Math.abs(north.x) < 1e-12);
  assert.ok(Math.abs(north.y) < 1e-12);
  assert.ok(Math.abs(north.z + 1) < 1e-12);

  const east = visibilityViewDirection(EAST, 0);
  assert.ok(Math.abs(east.x - 1) < 1e-12);
  assert.ok(Math.abs(east.z) < 1e-12);

  const up = visibilityViewDirection(0, Math.PI / 2);
  assert.ok(Math.abs(up.y - 1) < 1e-12);
});

test("the default limits validate and expose the recorded baseline", () => {
  const resolved = resolveVisibilityLimits();
  assert.deepEqual(resolved, DEFAULT_VISIBILITY_LIMITS);
  assert.equal(resolved.gridColumns * resolved.gridRows, resolved.maxPlannedRays);
  assert.throws(() =>
    resolveVisibilityLimits({ gridColumns: 2, gridRows: 2, maxPlannedRays: 3 })
  );
  for (const bad of [
    { horizontalFovDegrees: 0 },
    { horizontalFovDegrees: 181 },
    { verticalFovDegrees: Number.NaN },
    { maxDistance: 0 },
    { gridColumns: 1.5 },
    { gridRows: 0 },
    { maxDdaSteps: 0 },
    { sliceBudgetMs: -1 },
    { softDeadlineMs: 0 },
    { maxSurfaceEvidence: 0 },
    { maxDistance: Number.POSITIVE_INFINITY },
    { maxPlannedRays: 0 },
    { maxPlannedRays: 5000 },
    { maxAirCandidates: -1 },
    { maxGaps: 5000 },
    { maxDdaSteps: 1.5 },
    { gridColumns: 0 },
    { gridRows: 5000 },
    { sliceBudgetMs: 2000 },
    { softDeadlineMs: 70_000 },
    { maxDistance: -1 },
    { maxPlannedRays: 1.5 },
    { gridRows: 2.5 },
    { maxAirCandidates: 1.5 },
    { maxGaps: 1.5 },
    { sliceBudgetMs: "4" as unknown as number },
    { horizontalFovDegrees: Number.NEGATIVE_INFINITY },
    { horizontalFovDegrees: 180 },
    { verticalFovDegrees: 0 },
    { maxDistance: 200 },
    { maxSurfaceEvidence: 5000 },
    { maxDdaSteps: 2_000_000 },
    { maxAirCandidates: 5000 },
    { maxGaps: -1 },
    { maxDiagnostics: -1 },
    { maxDiagnostics: 5000 },
  ] satisfies Partial<MinecraftVisibilityLimits>[]) {
    assert.throws(() => resolveVisibilityLimits(bad), JSON.stringify(bad));
  }
});

test("one ray records the first wall surface and never reads behind it", async () => {
  const reader = new WorldReader();
  reader.air(0, 64, 0);
  reader.air(1, 64, 0);
  reader.set(2, 64, 0, solidSample("stone_bricks"));
  reader.set(3, 64, 0, solidSample("dirt"));

  const result = await scan(reader);
  assert.equal(result.status, "complete");
  assert.equal(result.plannedRays, 1);
  assert.equal(result.completedRays, 1);
  assert.deepEqual(
    result.surfaces.map((surface) => [
      surface.position.x,
      surface.position.y,
      surface.position.z,
      surface.name,
    ]),
    [[2, 64, 0, "stone_bricks"]]
  );
  assert.equal(reader.readCount(3, 64, 0), 0);
  assert.equal(result.rayStops.surface, 1);
});

test("a surface beyond max distance is not read or reported", async () => {
  const reader = new WorldReader();
  reader.air(0, 64, 0);
  reader.air(1, 64, 0);
  reader.air(2, 64, 0);
  reader.set(3, 64, 0, solidSample());
  const result = await scan(reader, { maxDistance: 2 });
  assert.equal(result.surfaces.length, 0);
  assert.equal(reader.readCount(3, 64, 0), 0);
  assert.equal(result.completedRays, 1);
  assert.equal(result.status, "complete");
  assert.equal(result.rayStops.range, 1);
  assert.equal(result.partialReason, null);
});

test("negative coordinates use the same floor-based traversal", async () => {
  const reader = new WorldReader();
  reader.air(-1, 64, -1);
  reader.air(0, 64, -1);
  reader.set(1, 64, -1, solidSample("cobblestone"));
  const result = await scan(reader, {}, { eye: { x: -0.5, y: 64.5, z: -0.5 } });
  assert.deepEqual(
    result.surfaces.map((surface) => [surface.position.x, surface.position.z]),
    [[1, -1]]
  );
});

test("an exactly diagonal ray skips the zero-width corner cells", async () => {
  const reader = new WorldReader();
  for (const x of [-1, 0, 1]) {
    for (const z of [-1, 0, 1]) reader.air(x, 64, z);
  }
  reader.set(1, 64, 1, solidSample("oak_planks"));
  const result = await scan(reader, {}, { yaw: (-3 * Math.PI) / 4 });
  assert.equal(result.surfaces[0]?.position.x, 1);
  assert.equal(result.surfaces[0]?.position.z, 1);
  assert.equal(reader.readCount(1, 64, 0), 0);
  assert.equal(reader.readCount(0, 64, 1), 0);
});

test("a lower-half slab blocks the low ray and lets the high ray pass", async () => {
  const slab = solidSample("stone_slab", [[0, 0, 0, 1, 0.5, 1]]);
  const low = new WorldReader();
  low.air(0, 64, 0);
  low.set(1, 64, 0, slab);
  const lowResult = await scan(low, {}, { eye: { x: 0.5, y: 64.2, z: 0.5 } });
  assert.equal(lowResult.surfaces[0]?.name, "stone_slab");
  assert.equal(lowResult.partialReason, null);

  const high = new WorldReader();
  high.air(0, 64, 0);
  high.set(1, 64, 0, slab);
  high.set(2, 64, 0, solidSample("dirt"));
  const highResult = await scan(high, {}, { eye: { x: 0.5, y: 64.7, z: 0.5 } });
  assert.deepEqual(
    highResult.surfaces.map((surface) => [surface.position.x, surface.name]),
    [[2, "dirt"]]
  );
});

test("a closed door panel blocks the aligned ray; the offset ray passes", async () => {
  const door = solidSample("oak_door", [[0, 0, 0.8125, 1, 1, 1]]);

  const aligned = new WorldReader();
  aligned.air(0, 64, 0);
  aligned.set(1, 64, 0, door);
  aligned.set(2, 64, 0, solidSample("dirt"));
  const blocked = await scan(aligned, {}, { eye: { x: 0.5, y: 64.5, z: 0.9 } });
  assert.deepEqual(
    blocked.surfaces.map((surface) => [surface.position.x, surface.name]),
    [[1, "oak_door"]]
  );

  const offset = new WorldReader();
  offset.air(0, 64, 0);
  offset.set(1, 64, 0, door);
  offset.set(2, 64, 0, solidSample("dirt"));
  const through = await scan(offset, {}, { eye: { x: 0.5, y: 64.5, z: 0.5 } });
  assert.deepEqual(
    through.surfaces.map((surface) => [surface.position.x, surface.name]),
    [[2, "dirt"]]
  );
});

test("plain glass is traversed without becoming evidence", async () => {
  const reader = new WorldReader();
  reader.air(0, 64, 0);
  reader.set(1, 64, 0, solidSample("glass"));
  reader.set(2, 64, 0, solidSample("stone"));
  const result = await scan(reader);
  assert.deepEqual(
    result.surfaces.map((surface) => [surface.position.x, surface.name]),
    [[2, "stone"]]
  );
  assert.equal(reader.readCount(1, 64, 0), 1);
});

test("fluids emit opaque surface hits without x-raying behind, while unverified empty shapes stop conservatively", async () => {
  const water = new WorldReader();
  water.air(0, 64, 0);
  water.set(1, 64, 0, solidSample("water", []));
  water.set(2, 64, 0, solidSample("stone"));
  const waterResult = await scan(water);
  assert.deepEqual(
    waterResult.surfaces.map((surface) => [surface.position.x, surface.name]),
    [[1, "water"]]
  );
  assert.equal(waterResult.rayStops.surface, 1);
  assert.equal(water.readCount(2, 64, 0), 0, "must never read behind water (zero x-ray)");

  const lava = new WorldReader();
  lava.air(0, 64, 0);
  lava.set(1, 64, 0, solidSample("lava", []));
  lava.set(2, 64, 0, solidSample("diamond_ore"));
  const lavaResult = await scan(lava);
  assert.deepEqual(
    lavaResult.surfaces.map((surface) => [surface.position.x, surface.name]),
    [[1, "lava"]]
  );
  assert.equal(lavaResult.rayStops.surface, 1);
  assert.equal(lava.readCount(2, 64, 0), 0, "must never read behind lava (zero x-ray)");

  // Horizontal flowing lava(level=2, height 6/9 ≈ 0.667m) blocks rays hitting its liquid
  // body (y=64.5) while letting rays through the upper air strip (y=64.85) observe behind it.
  // Source (level=0) and falling (level=8) lava always stay full-cube opaque at y=64.85.
  const fluidHeightCases: ReadonlyArray<{
    readonly label: string;
    readonly level: number;
    readonly above: "air" | "lava" | "unloaded";
    readonly eyeY: number;
    readonly expectSurfaceX: number;
    readonly expectSurfaceName: string;
    readonly expectReadBehind: number;
  }> = [
    {
      label: "flowing lava(level=2) blocks ray hitting lower liquid body",
      level: 2,
      above: "air",
      eyeY: 64.5,
      expectSurfaceX: 1,
      expectSurfaceName: "lava",
      expectReadBehind: 0,
    },
    {
      label: "flowing lava(level=2) with air above lets high ray through upper air gap see recessed spring behind",
      level: 2,
      above: "air",
      eyeY: 64.85,
      expectSurfaceX: 2,
      expectSurfaceName: "lava",
      expectReadBehind: 1,
    },
    {
      label: "flowing lava(level=2) capped by lava at y+1 stays full-cube opaque (zero x-ray)",
      level: 2,
      above: "lava",
      eyeY: 64.85,
      expectSurfaceX: 1,
      expectSurfaceName: "lava",
      expectReadBehind: 0,
    },
    {
      label: "flowing lava(level=2) with unloaded y+1 fails closed as full-cube opaque",
      level: 2,
      above: "unloaded",
      eyeY: 64.85,
      expectSurfaceX: 1,
      expectSurfaceName: "lava",
      expectReadBehind: 0,
    },
    {
      label: "lava(level=0) source blocks even high ray at y=64.85 (zero x-ray)",
      level: 0,
      above: "air",
      eyeY: 64.85,
      expectSurfaceX: 1,
      expectSurfaceName: "lava",
      expectReadBehind: 0,
    },
    {
      label: "lava(level=8) falling column blocks high ray at y=64.85 (zero x-ray)",
      level: 8,
      above: "air",
      eyeY: 64.85,
      expectSurfaceX: 1,
      expectSurfaceName: "lava",
      expectReadBehind: 0,
    },
  ];
  for (const row of fluidHeightCases) {
    const world = new WorldReader();
    world.air(0, 64, 0);
    world.set(1, 64, 0, { ...solidSample("lava", []), properties: { level: String(row.level) } });
    if (row.above === "air") world.air(1, 65, 0);
    else if (row.above === "lava") world.set(1, 65, 0, solidSample("lava", []));
    world.set(2, 64, 0, { ...solidSample("lava", []), properties: { level: "0" } });
    const res = await scanMinecraftVisibility({
      pose: { eye: { x: 0.5, y: row.eyeY, z: 0.5 }, yaw: -Math.PI / 2, pitch: 0 },
      bounds: { minY: -64, height: 384 },
      scope: SCOPE,
      config: resolveVisibilityLimits({
        maxDistance: 8,
        gridColumns: 1,
        gridRows: 1,
        maxPlannedRays: 1,
      }),
      readBlock: (pos) => world.read(pos),
      now: () => 1_000,
      yieldControl: async () => {},
      isScopeCurrent: () => true,
    });
    assert.deepEqual(
      res.surfaces.map((s) => [s.position.x, s.name]),
      [[row.expectSurfaceX, row.expectSurfaceName]],
      row.label
    );
    assert.equal(world.readCount(2, 64, 0), row.expectReadBehind, row.label);
  }

  const powderSnow = new WorldReader();
  powderSnow.air(0, 64, 0);
  powderSnow.set(1, 64, 0, solidSample("powder_snow", []));
  powderSnow.set(2, 64, 0, solidSample("stone"));
  const powderResult = await scan(powderSnow);
  assert.equal(powderResult.surfaces.length, 0);
  assert.equal(powderResult.rayStops.unsupported_material, 1);
  assert.deepEqual(powderResult.diagnostics, [
    {
      position: { x: 1, y: 64, z: 0 },
      reason: "unsupported_material",
      detail: "powder_snow",
    },
  ]);
  assert.equal(powderSnow.readCount(2, 64, 0), 0);

  const unknown = new WorldReader();
  unknown.air(0, 64, 0);
  unknown.set(1, 64, 0, solidSample("modded_block", null));
  unknown.set(2, 64, 0, solidSample("stone"));
  const unknownResult = await scan(unknown);
  assert.equal(unknownResult.surfaces.length, 0);
  assert.equal(unknownResult.rayStops.unknown_shape, 1);
  assert.equal(unknownResult.diagnostics[0]?.reason, "unknown_shape");
  assert.match(unknownResult.diagnostics[0]?.detail ?? "", /modded_block/);
  assert.equal(unknown.readCount(2, 64, 0), 0);
});

test("unloaded and unreadable cells become bounded gaps and stop the ray", async () => {
  const unloaded = new WorldReader();
  unloaded.defaultSample = { status: "not_loaded" };
  const unloadedResult = await scan(unloaded);
  assert.equal(unloadedResult.gaps.length, 1);
  assert.equal(unloadedResult.gaps[0]?.reason, "unloaded");
  assert.equal(unloadedResult.rayStops.unloaded, 1);

  const unreadable = new WorldReader();
  unreadable.defaultSample = { status: "unknown", diagnostic: "transport" };
  const unreadableResult = await scan(unreadable);
  assert.equal(unreadableResult.gaps.length, 1);
  assert.equal(unreadableResult.gaps[0]?.reason, "unknown");
  assert.equal(unreadableResult.rayStops.unknown, 1);
});

test("the FOV grid plans and completes every configured ray", async () => {
  const reader = new WorldReader();
  for (let x = -2; x <= 18; x += 1) {
    for (let y = 48; y <= 82; y += 1) {
      for (let z = -12; z <= 12; z += 1) reader.air(x, y, z);
    }
  }
  const result = await scan(reader, {
    gridColumns: 3,
    gridRows: 3,
    maxPlannedRays: 9,
    horizontalFovDegrees: 90,
    verticalFovDegrees: 60,
    maxAirCandidates: 512,
  });
  assert.equal(result.plannedRays, 9);
  assert.equal(result.completedRays, 9);
  assert.equal(result.status, "complete");
  assert.equal(result.rayStops.range, 9);
  // The centre ray of an odd grid points exactly along the view direction.
  const centre = await scanMinecraftVisibility({
    pose: { eye: EYE, yaw: EAST, pitch: 0 },
    bounds: BOUNDS,
    scope: SCOPE,
    config: limits({
      gridColumns: 1,
      gridRows: 1,
      maxPlannedRays: 1,
      horizontalFovDegrees: 90,
      verticalFovDegrees: 60,
    }),
    readBlock: reader.read,
    now: () => 1_000,
    yieldControl: async () => undefined,
    isScopeCurrent: () => true,
  });
  assert.equal(centre.rayStops.range, 1);
});

test("a full surface budget stops dispatching further rays", async () => {
  const reader = new WorldReader();
  reader.air(0, 64, 0);
  reader.air(1, 64, 0);
  reader.set(2, 64, 0, solidSample());
  const result = await scan(reader, {
    gridColumns: 3,
    gridRows: 1,
    maxPlannedRays: 3,
    horizontalFovDegrees: 1,
    verticalFovDegrees: 1,
    maxSurfaceEvidence: 1,
  });
  assert.equal(result.surfaces.length, 1);
  assert.equal(result.completedRays, 1);
  assert.equal(result.status, "partial");
  assert.equal(result.partialReason, "surface_budget");
});

test("the DDA step budget terminates the ray and discards its partial evidence", async () => {
  const reader = new WorldReader();
  reader.defaultSample = airSample();
  const result = await scan(reader, { maxDdaSteps: 2 });
  assert.equal(result.status, "partial");
  assert.equal(result.partialReason, "step_budget");
  assert.equal(result.completedRays, 0);
  assert.equal(result.surfaces.length, 0);
  assert.equal(result.air.length, 0);
  assert.equal(result.rayStops.step_budget, 1);
});

test("air and gap detail overflow is counted without stopping the scan", async () => {
  const air = new WorldReader();
  air.defaultSample = airSample();
  const airResult = await scan(air, { maxAirCandidates: 2 });
  assert.equal(airResult.air.length, 2);
  assert.equal(airResult.airOverflow > 0, true);
  assert.equal(airResult.status, "complete");

  const shared = new WorldReader();
  shared.defaultSample = airSample();
  shared.set(1, 64, 1, { status: "unknown" });
  shared.set(1, 64, -1, { status: "unknown" });
  const gapResult = await scan(shared, {
    gridColumns: 2,
    gridRows: 1,
    maxPlannedRays: 2,
    horizontalFovDegrees: 90,
    verticalFovDegrees: 1,
    maxGaps: 1,
  });
  assert.equal(gapResult.gaps.length, 1);
  assert.equal(gapResult.gapOverflow, 1);
  assert.equal(gapResult.status, "complete");
});

test("the soft deadline leaves later rays unstarted", async () => {
  const reader = new WorldReader();
  reader.defaultSample = airSample();
  let tick = 0;
  const result = await scan(
    reader,
    {
      gridColumns: 5,
      gridRows: 1,
      maxPlannedRays: 5,
      verticalFovDegrees: 1,
      sliceBudgetMs: 1000,
      softDeadlineMs: 35,
    },
    { now: () => (tick += 10) }
  );
  assert.equal(result.completedRays, 3);
  assert.equal(result.status, "partial");
  assert.equal(result.partialReason, "soft_deadline");
});

test("a cancelled or out-of-scope scan is discarded without evidence", async () => {
  const reader = new WorldReader();
  reader.set(2, 64, 0, solidSample());

  const controller = new AbortController();
  controller.abort();
  const cancelled = await scan(reader, {}, { signal: controller.signal });
  assert.equal(cancelled.status, "discarded");
  assert.equal(cancelled.discardReason, "cancelled");
  assert.equal(cancelled.surfaces.length, 0);
  assert.equal(reader.reads.length, 0);

  let calls = 0;
  const outOfScope = await scan(
    reader,
    { gridColumns: 2, gridRows: 1, maxPlannedRays: 2, verticalFovDegrees: 1 },
    {
      isScopeCurrent: () => {
        calls += 1;
        return calls === 1;
      },
    }
  );
  assert.equal(outOfScope.status, "discarded");
  assert.equal(outOfScope.discardReason, "scope_changed");
  assert.equal(outOfScope.surfaces.length, 0);
});

test("slices reset the block cache and re-read changed occlusion", async () => {
  const reader = new WorldReader();
  reader.air(0, 64, 0);
  reader.air(1, 64, 0);
  reader.set(2, 64, 0, solidSample("stone"));
  reader.air(3, 64, 0);

  let yields = 0;
  const result = await scan(
    reader,
    {
      gridColumns: 2,
      gridRows: 1,
      maxPlannedRays: 2,
      horizontalFovDegrees: 1,
      verticalFovDegrees: 1,
      sliceBudgetMs: 0,
    },
    {
      yieldControl: async () => {
        yields += 1;
        if (yields === 2) {
          // The wall is mined between the two slices.
          reader.set(2, 64, 0, airSample());
          reader.set(4, 64, 0, solidSample("deepslate"));
        }
      },
    }
  );
  assert.equal(yields >= 2, true);
  assert.equal(result.slices >= 2, true);
  assert.equal(reader.readCount(1, 64, 0), 2);
  assert.equal(result.surfaces.some((surface) => surface.name === "stone"), true);
  assert.equal(result.surfaces.some((surface) => surface.name === "deepslate"), true);
  assert.equal(result.status, "complete");
});

test("the same cell is reduced to the newest surface evidence", async () => {
  const reader = new WorldReader();
  reader.air(0, 64, 0);
  reader.air(1, 64, 0);
  reader.set(2, 64, 0, solidSample("stone"));
  const result = await scan(
    reader,
    {
      gridColumns: 3,
      gridRows: 1,
      maxPlannedRays: 3,
      verticalFovDegrees: 1,
    },
    { now: () => 1_000 }
  );
  assert.equal(result.surfaces.length, 1);
  assert.equal(result.surfaces[0]?.position.x, 2);
});

test("a shape that misses the ray interval is skipped and the ray continues", async () => {
  const reader = new WorldReader();
  reader.set(0, 0, 0, solidSample("trapdoor", [[0, 0.8, 0, 0.3, 1, 1]]));
  reader.set(1, 1, 0, solidSample("stone"));
  const result = await scan(reader, {}, {
    eye: { x: 0.1, y: 0.1, z: 0.1 },
    yaw: EAST,
    pitch: Math.PI / 4,
  });
  assert.deepEqual(
    result.surfaces.map((surface) => [surface.position.x, surface.position.y, surface.name]),
    [[1, 1, "stone"]]
  );
});

test("a cancellation, scope change or deadline detected after a yield stops the scan", async () => {
  const reader = new WorldReader();
  reader.defaultSample = airSample();

  const controller = new AbortController();
  const cancelled = await scan(
    reader,
    { sliceBudgetMs: 0 },
    {
      signal: controller.signal,
      yieldControl: async () => {
        controller.abort();
      },
    }
  );
  assert.equal(cancelled.status, "discarded");
  assert.equal(cancelled.discardReason, "cancelled");
  assert.equal(reader.reads.length, 0);

  let scopeChecks = 0;
  const scopeLost = await scan(
    reader,
    { sliceBudgetMs: 0 },
    {
      isScopeCurrent: () => {
        scopeChecks += 1;
        return scopeChecks === 1;
      },
    }
  );
  assert.equal(scopeLost.status, "discarded");
  assert.equal(scopeLost.discardReason, "scope_changed");

  let tick = 0;
  const deadline = await scan(
    reader,
    { sliceBudgetMs: 0, softDeadlineMs: 15 },
    { now: () => (tick += 10) }
  );
  assert.equal(deadline.status, "partial");
  assert.equal(deadline.completedRays, 0);
});

test("equal-time evidence keeps the nearest intersection", async () => {
  const reader = new WorldReader();
  reader.constantTime = true;
  reader.air(0, 64, 0);
  reader.air(1, 64, 0);
  reader.set(2, 64, 0, solidSample("stone"));
  const result = await scan(reader, {
    gridColumns: 1,
    gridRows: 3,
    maxPlannedRays: 3,
    verticalFovDegrees: 10,
    sliceBudgetMs: 0,
  });
  assert.equal(result.surfaces.length, 1);
  assert.equal(result.surfaces[0]?.observedAt, 1_000);
  assert.ok(Math.abs((result.surfaces[0]?.distance ?? 0) - 1.5) < 1e-6);
});

test("prefixed material names and empty shapes follow the written rules", async () => {
  const reader = new WorldReader();
  reader.air(0, 64, 0);
  reader.set(1, 64, 0, solidSample("minecraft:glass"));
  reader.set(2, 64, 0, solidSample("torch", []));
  reader.set(3, 64, 0, solidSample("minecraft:stone"));
  const result = await scan(reader);
  assert.deepEqual(
    result.surfaces.map((surface) => [surface.position.x, surface.name]),
    [[3, "stone"]]
  );
});

test("a ray that leaves the dimension height bounds stops without evidence", async () => {
  const down = new WorldReader();
  down.defaultSample = airSample();
  const leaving = await scan(
    down,
    { maxDistance: 128 },
    {
      eye: { x: 0.5, y: 0.5, z: 0.5 },
      pitch: -Math.PI / 2,
      bounds: { minY: -64, height: 20 },
    }
  );
  assert.equal(leaving.surfaces.length, 0);
  assert.equal(leaving.rayStops.out_of_bounds, 1);

  const above = await scanMinecraftVisibility({
    pose: { eye: { x: 0.5, y: 400.5, z: 0.5 }, yaw: EAST, pitch: 0 },
    bounds: { minY: -64, height: 384 },
    scope: SCOPE,
    config: limits(),
    readBlock: (position) => ({ status: "not_loaded" }),
    now: () => 1_000,
    yieldControl: async () => undefined,
    isScopeCurrent: () => true,
  });
  assert.equal(above.rayStops.out_of_bounds, 1);
});

test("multiple shapes choose the nearest intersection", async () => {
  const reader = new WorldReader();
  reader.air(0, 64, 0);
  reader.set(1, 64, 0, solidSample("stairs", [
    [0, 0, 0, 1, 0.5, 1],
    [0, 0.5, 0, 0.5, 1, 1],
  ]));
  const result = await scan(reader, {}, { eye: { x: 0.5, y: 64.2, z: 0.5 } });
  assert.equal(result.surfaces.length, 1);
  assert.equal(result.surfaces[0]?.name, "stairs");
  assert.ok(Math.abs((result.surfaces[0]?.distance ?? 0) - 0.5) < 1e-6);
});

test("the same unloaded cell reached by two rays produces one gap", async () => {
  const reader = new WorldReader();
  reader.air(0, 64, 0);
  reader.set(1, 64, 0, { status: "not_loaded" });
  const result = await scan(reader, {
    gridColumns: 2,
    gridRows: 1,
    maxPlannedRays: 2,
    horizontalFovDegrees: 1,
    verticalFovDegrees: 1,
  });
  assert.equal(result.gaps.length, 1);
  assert.equal(result.gapOverflow, 0);
  assert.equal(result.completedRays, 2);
});

test("axis-sign combinations use their own DDA boundary branches", async () => {
  const cases = [
    { yaw: 0, pitch: 0 },
    { yaw: Math.PI, pitch: 0 },
    { yaw: Math.PI / 2, pitch: 0 },
    { yaw: EAST, pitch: Math.PI / 4 },
    { yaw: EAST, pitch: -Math.PI / 4 },
  ];
  for (const view of cases) {
    const reader = new WorldReader();
    reader.defaultSample = airSample();
    const result = await scan(reader, { maxDistance: 2 }, view);
    assert.equal(result.status, "complete", JSON.stringify(view));
    assert.equal(result.completedRays, 1);
  }
});

test("overlapping shapes choose the nearer entry", async () => {
  const reader = new WorldReader();
  reader.air(0, 64, 0);
  reader.set(1, 64, 0, solidSample("double_shape", [
    [0.5, 0, 0, 0.9, 1, 1],
    [0, 0, 0, 0.4, 1, 1],
  ]));
  const result = await scan(reader);
  assert.ok(Math.abs((result.surfaces[0]?.distance ?? 0) - 0.5) < 1e-6);
});

test("an eye exactly on a voxel face looking negative starts in the lower cell", async () => {
  const reader = new WorldReader();
  reader.set(0, 64, 0, solidSample("stone"));
  reader.set(1, 64, 0, solidSample("decoy"));
  const result = await scan(reader, {}, {
    eye: { x: 1, y: 64.5, z: 0.5 },
    yaw: Math.PI / 2,
  });
  assert.deepEqual(
    result.surfaces.map((surface) => [surface.position.x, surface.name]),
    [[0, "stone"]]
  );
  assert.equal(reader.readCount(1, 64, 0), 0);
});

test("a frozen pose, scope and config ignore caller mutation during a yield", async () => {
  const reader = new WorldReader();
  reader.air(0, 64, 0);
  reader.air(1, 64, 0);
  reader.set(2, 64, 0, solidSample("stone"));
  const pose = { eye: { x: 0.5, y: 64.5, z: 0.5 }, yaw: EAST, pitch: 0 };
  const scope = { ...SCOPE };
  const config = {
    ...limits({
      gridColumns: 2,
      gridRows: 1,
      maxPlannedRays: 2,
      horizontalFovDegrees: 1,
      verticalFovDegrees: 1,
      sliceBudgetMs: 0,
      maxSurfaceEvidence: 512,
    }),
  };
  const result = await scanMinecraftVisibility({
    pose,
    bounds: BOUNDS,
    scope,
    config,
    readBlock: reader.read,
    now: () => 1_000,
    yieldControl: async () => {
      pose.eye.x = 100;
      pose.yaw = 0;
      scope.dimension = "the_nether";
      config.maxDistance = 0.05;
      config.maxSurfaceEvidence = 0;
    },
    isScopeCurrent: () => true,
  });
  assert.equal(result.surfaces.length, 1);
  assert.deepEqual(result.pose.eye, { x: 0.5, y: 64.5, z: 0.5 });
  assert.equal(result.scope.dimension, "overworld");
  assert.notEqual(result.pose, pose);
  assert.notEqual(result.scope, scope);
  assert.notEqual(result.config, config);
  assert.equal(result.config.maxDistance, 16);
  assert.equal(result.config.maxSurfaceEvidence, 512);
});

test("a chunk unloaded between slices stops the later ray with a gap", async () => {
  const reader = new WorldReader();
  reader.air(0, 64, 0);
  reader.air(1, 64, 0);
  reader.set(2, 64, 0, solidSample("stone"));
  let yields = 0;
  const result = await scan(
    reader,
    {
      gridColumns: 2,
      gridRows: 1,
      maxPlannedRays: 2,
      horizontalFovDegrees: 1,
      verticalFovDegrees: 1,
      sliceBudgetMs: 0,
    },
    {
      yieldControl: async () => {
        yields += 1;
        if (yields === 2) reader.blocks.delete("2,64,0");
      },
    }
  );
  assert.equal(result.surfaces.length, 1);
  assert.deepEqual(
    result.gaps.map((gap) => [gap.position.x, gap.reason]),
    [[2, "unloaded"]]
  );
});

test("a later slice re-read replaces the same cell's surface evidence", async () => {
  const reader = new WorldReader();
  reader.air(0, 64, 0);
  reader.air(1, 64, 0);
  reader.set(2, 64, 0, solidSample("stone"));
  let yields = 0;
  const result = await scan(
    reader,
    {
      gridColumns: 2,
      gridRows: 1,
      maxPlannedRays: 2,
      horizontalFovDegrees: 1,
      verticalFovDegrees: 1,
      sliceBudgetMs: 0,
    },
    {
      yieldControl: async () => {
        yields += 1;
        if (yields === 2) reader.set(2, 64, 0, solidSample("deepslate"));
      },
    }
  );
  assert.deepEqual(
    result.surfaces.map((surface) => [surface.position.x, surface.name]),
    [[2, "deepslate"]]
  );
});

test("unsupported-material diagnostics obey their own detail bound", async () => {
  const reader = new WorldReader();
  reader.air(0, 64, 0);
  reader.set(1, 64, 0, solidSample("powder_snow", []));
  const result = await scan(reader, { maxDiagnostics: 0 });
  assert.equal(result.diagnostics.length, 0);
  assert.equal(result.diagnosticOverflow, 1);
  assert.equal(result.rayStops.unsupported_material, 1);
});
