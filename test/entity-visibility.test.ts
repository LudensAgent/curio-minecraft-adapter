/**
 * P1: entity visibility evidence.
 *
 * A controlled block world drives the shared AVS ray cast; the candidate list,
 * FOV, body points and budgets are exact. No SDK or server is involved.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_ENTITY_VISIBILITY_CONFIG,
  resolveEntityVisibilityConfig,
  scanMinecraftEntities,
  type MinecraftEntityCandidate,
  type MinecraftEntityVisibilityConfig,
  type MinecraftEntityVisibilityInput,
  type MinecraftEntityVisibilityResult,
} from "../src/perception/entity-visibility.ts";
import {
  castVisibilityRay,
  type MinecraftVisibilityBlockSample,
  type MinecraftVisibilityRayCastResult,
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
const EYE_POSE = {
  eye: { x: 0.5, y: 64.62, z: 0.5 },
  yaw: 0,
  pitch: 0,
};

const AIR = {
  status: "observed" as const,
  name: "air",
  stateId: 0,
  properties: {},
  shapes: [],
  observedAt: 1,
} satisfies MinecraftVisibilityBlockSample;
const WALL = {
  status: "observed" as const,
  name: "stone",
  stateId: 1,
  properties: {},
  shapes: [[0, 0, 0, 1, 1, 1]],
  observedAt: 1,
} satisfies MinecraftVisibilityBlockSample;

class World {
  readonly blocks = new Map<string, MinecraftVisibilityBlockSample>();
  constructor() {
    for (let x = -2; x <= 2; x += 1) {
      for (let y = 60; y <= 70; y += 1) {
        for (let z = -90; z <= 20; z += 1) {
          this.blocks.set(`${x},${y},${z}`, AIR);
        }
      }
    }
  }
  wall(x: number, y: number, z: number): void {
    this.blocks.set(`${x},${y},${z}`, WALL);
  }
  wallShape(
    x: number,
    y: number,
    z: number,
    shapes: readonly (readonly [number, number, number, number, number, number])[]
  ): void {
    this.blocks.set(`${x},${y},${z}`, { ...WALL, shapes });
  }
  read = (position: MinecraftVisibilityVec3): MinecraftVisibilityBlockSample =>
    this.blocks.get(`${position.x},${position.y},${position.z}`) ?? {
      status: "not_loaded",
    };
  clear(x: number, y: number, z: number): void {
    this.blocks.delete(`${x},${y},${z}`);
  }
}

function candidate(
  entityId: number,
  name: string,
  position: MinecraftVisibilityVec3,
  options: {
    readonly height?: number | null;
    readonly observedAt?: number;
    readonly type?: string;
  } = {}
): MinecraftEntityCandidate {
  return {
    entityId,
    name,
    type: options.type ?? "mob",
    position,
    height: options.height === undefined ? 1.95 : options.height,
    observedAt: options.observedAt ?? 1_000,
  };
}

function config(
  overrides: Partial<MinecraftEntityVisibilityConfig> = {}
): MinecraftEntityVisibilityConfig {
  return resolveEntityVisibilityConfig(overrides);
}

function scan(
  world: World,
  candidates: readonly MinecraftEntityCandidate[],
  overrides: Partial<MinecraftEntityVisibilityConfig> = {},
  extra: {
    readonly castRay?: (
      direction: MinecraftVisibilityVec3,
      maxDistance: number
    ) => MinecraftVisibilityRayCastResult;
    readonly signal?: AbortSignal;
    readonly isScopeCurrent?: () => boolean;
    readonly yieldControl?: () => Promise<void>;
    readonly now?: () => number;
    readonly pose?: MinecraftEntityVisibilityInput["pose"];
    readonly candidatesTruncated?: boolean;
  } = {}
): Promise<MinecraftEntityVisibilityResult> {
  const pose = extra.pose ?? EYE_POSE;
  return scanMinecraftEntities({
    pose,
    scope: SCOPE,
    config: config(overrides),
    candidates,
    candidatesTruncated: extra.candidatesTruncated ?? false,
    castRay:
      extra.castRay ??
      ((direction, maxDistance) =>
        castVisibilityRay({
          pose,
          bounds: BOUNDS,
          direction,
          maxDistance,
          maxSteps: 256,
          readBlock: world.read,
        })),
    now: extra.now ?? (() => 1_000),
    yieldControl: extra.yieldControl ?? (async () => undefined),
    isScopeCurrent: extra.isScopeCurrent ?? (() => true),
    ...(extra.signal === undefined ? {} : { signal: extra.signal }),
  });
}

test("the entity defaults are the recorded baseline and validate", () => {
  const resolved = resolveEntityVisibilityConfig();
  assert.deepEqual(resolved, DEFAULT_ENTITY_VISIBILITY_CONFIG);
  for (const bad of [
    { maxDistance: 0 },
    { horizontalFovDegrees: 181 },
    { verticalFovDegrees: 0 },
    { maxCandidates: 1.5 },
    { maxRaysPerCandidate: 3 },
    { maxRaysPerCandidate: 5 },
    { maxRays: 0 },
    { maxDdaSteps: 0 },
    { sliceBudgetMs: -1 },
    { softDeadlineMs: 0 },
    { maxDistance: "80" as unknown as number },
  ] satisfies Partial<MinecraftEntityVisibilityConfig>[]) {
    assert.throws(() => resolveEntityVisibilityConfig(bad), JSON.stringify(bad));
  }
});

test("an entity straight ahead is seen through the shared ray cast", async () => {
  const world = new World();
  const result = await scan(world, [
    candidate(7, "zombie", { x: 0.5, y: 64, z: -5 }),
  ]);
  assert.equal(result.status, "complete");
  assert.equal(result.seen.length, 1);
  assert.equal(result.seen[0]?.entityId, 7);
  assert.equal(result.seen[0]?.name, "zombie");
  assert.equal(result.seen[0]?.observedAt, 1_000);
  assert.ok(Math.abs((result.seen[0]?.distance ?? 0) - 5.535) < 0.01);
  assert.equal(result.tested, 1);
  assert.equal(result.rays, 1);
  assert.equal(result.seen[0]?.point, "body_50");
});

test("a wall between the eye and entity blocks it and is counted", async () => {
  const world = new World();
  world.wall(0, 64, -2);
  world.wall(0, 65, -2);
  const result = await scan(world, [
    candidate(7, "zombie", { x: 0.5, y: 64, z: -5 }),
  ]);
  assert.equal(result.seen.length, 0);
  assert.equal(result.coverage.blocked, 1);
  assert.equal(result.status, "complete");
});

test("a large entity visible only above a low wall is still seen", async () => {
  const world = new World();
  world.wallShape(0, 64, -2, [[0, 0, 0, 1, 0.5, 1]]);
  const result = await scan(
    world,
    [candidate(9, "ghast", { x: 0.5, y: 62, z: -5 }, { height: 4 })],
    {},
    { pose: { eye: { x: 0.5, y: 64.62, z: 0.5 }, yaw: 0, pitch: 0 } }
  );
  assert.equal(result.seen.length, 1);
  assert.equal(result.seen[0]?.point, "body_90");
});

test("distance and FOV are independent bounds", async () => {
  const world = new World();
  const far = await scan(world, [
    candidate(1, "cow", { x: 0.5, y: 64, z: -100 }),
  ]);
  assert.equal(far.seen.length, 0);
  assert.equal(far.coverage.distance > 0, true);

  const near = await scan(world, [
    candidate(2, "cow", { x: 0.5, y: 64, z: -79 }),
  ]);
  assert.equal(near.seen.length, 1);

  const side = await scan(world, [
    candidate(3, "cow", { x: 8, y: 64, z: 0.5 }),
  ]);
  assert.equal(side.seen.length, 0);
  assert.equal(side.coverage.fov, 1);

  const edge = await scan(world, [
    candidate(4, "cow", { x: 2, y: 64, z: -2 }),
  ]);
  assert.equal(edge.seen.length, 1);
});

test("unknown height, cancellation and scope loss stay unconfirmed or discarded", async () => {
  const world = new World();
  const unknown = await scan(world, [
    candidate(1, "cow", { x: 0.5, y: 64, z: -5 }, { height: null }),
  ]);
  assert.equal(unknown.seen.length, 0);
  assert.equal(unknown.coverage.sizeUnknown, 1);

  const controller = new AbortController();
  controller.abort();
  const cancelled = await scan(
    world,
    [candidate(2, "cow", { x: 0.5, y: 64, z: -5 })],
    {},
    { signal: controller.signal }
  );
  assert.equal(cancelled.status, "discarded");
  assert.equal(cancelled.discardReason, "cancelled");
  assert.equal(cancelled.seen.length, 0);

  const scoped = await scan(
    world,
    [candidate(3, "cow", { x: 0.5, y: 64, z: -5 })],
    {},
    { isScopeCurrent: () => false }
  );
  assert.equal(scoped.status, "discarded");
  assert.equal(scoped.discardReason, "scope_changed");
});

test("an unconfirmed ray is not reported as seen", async () => {
  const result = await scan(
    new World(),
    [candidate(1, "cow", { x: 0.5, y: 64, z: -5 })],
    {},
    {
      castRay: () => ({
        status: "unknown",
        distance: null,
        ddaSteps: 2,
        blockReads: 1,
        surface: null,
      }),
    }
  );
  assert.equal(result.seen.length, 0);
  assert.equal(result.coverage.unconfirmed, 1);
});

test("the candidate cap, ray budget and step budget stop or trim explicitly", async () => {
  const world = new World();
  const capped = await scan(
    world,
    [
      candidate(1, "cow", { x: 0.5, y: 64, z: -3 }),
      candidate(2, "cow", { x: 0.5, y: 64, z: -4 }),
      candidate(3, "cow", { x: 0.5, y: 64, z: -5 }),
    ],
    { maxCandidates: 2 }
  );
  assert.equal(capped.considered, 2);
  assert.equal(capped.coverage.truncated, 1);
  assert.equal(capped.status, "partial");
  assert.equal(capped.partialReason, "candidate_budget");

  const rays = await scan(
    world,
    [
      candidate(1, "cow", { x: 0.5, y: 64, z: -3 }),
      candidate(2, "cow", { x: 0.5, y: 64, z: -4 }),
    ],
    { maxRays: 1 }
  );
  assert.equal(rays.seen.length, 1);
  assert.equal(rays.status, "partial");
  assert.equal(rays.partialReason, "ray_budget");
  assert.equal(rays.coverage.rayBudget, 1);

  const steps = await scan(
    world,
    [candidate(1, "cow", { x: 0.5, y: 64, z: -5 })],
    {},
    {
      castRay: () => ({
        status: "budget",
        distance: null,
        ddaSteps: 5,
        blockReads: 1,
        surface: null,
      }),
    }
  );
  assert.equal(steps.seen.length, 0);
  assert.equal(steps.status, "partial");
  assert.equal(steps.partialReason, "step_budget");
});

test("duplicate ids keep the newest read and slices yield between candidates", async () => {
  const world = new World();
  let yields = 0;
  const result = await scan(
    world,
    [
      candidate(1, "cow", { x: 0.5, y: 64, z: -3 }, { observedAt: 1_000 }),
      candidate(1, "cow", { x: 0.5, y: 64, z: -3 }, { observedAt: 2_000 }),
      candidate(2, "cow", { x: 0.5, y: 64, z: -4 }),
    ],
    { sliceBudgetMs: 0 },
    {
      yieldControl: async () => {
        yields += 1;
      },
    }
  );
  assert.equal(result.seen.length, 2);
  assert.equal(
    result.seen.find((entity) => entity.entityId === 1)?.observedAt,
    2_000
  );
  assert.equal(yields >= 2, true);
  assert.equal(result.slices >= 3, true);
});

test("the soft deadline leaves later candidates unexamined", async () => {
  const world = new World();
  let tick = 0;
  const result = await scan(
    world,
    [
      candidate(1, "cow", { x: 0.5, y: 64, z: -3 }),
      candidate(2, "cow", { x: 0.5, y: 64, z: -4 }),
      candidate(3, "cow", { x: 0.5, y: 64, z: -5 }),
      candidate(4, "cow", { x: 0.5, y: 64, z: -6 }),
    ],
    { softDeadlineMs: 35, sliceBudgetMs: 1_000 },
    { now: () => (tick += 10) }
  );
  assert.equal(result.status, "partial");
  assert.equal(result.partialReason, "soft_deadline");
  assert.equal(result.seen.length, 3);
});

test("invalid candidates are skipped and equal distances sort by id", async () => {
  const world = new World();
  const result = await scan(world, [
    candidate(0, "cow", { x: 0.5, y: 64, z: -3 }),
    { ...candidate(1, "cow", { x: 0.5, y: 64, z: -3 }), name: "" },
    candidate(2, "cow", { x: 1.0, y: 64, z: -5 }),
    candidate(1, "cow", { x: 0, y: 64, z: -5 }),
  ]);
  assert.deepEqual(
    result.seen.map((entity) => entity.entityId),
    [1, 2]
  );
});

test("a cancellation, scope change or deadline after a yield stops the scan", async () => {
  const world = new World();
  const controller = new AbortController();
  const cancelled = await scan(
    world,
    [
      candidate(1, "cow", { x: 0.5, y: 64, z: -3 }),
      candidate(2, "cow", { x: 0.5, y: 64, z: -4 }),
    ],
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

  let checks = 0;
  const scoped = await scan(
    world,
    [
      candidate(1, "cow", { x: 0.5, y: 64, z: -3 }),
      candidate(2, "cow", { x: 0.5, y: 64, z: -4 }),
    ],
    { sliceBudgetMs: 0 },
    {
      isScopeCurrent: () => {
        checks += 1;
        return checks === 1;
      },
    }
  );
  assert.equal(scoped.status, "discarded");
  assert.equal(scoped.discardReason, "scope_changed");

  let tick = 0;
  const deadline = await scan(
    world,
    [
      candidate(1, "cow", { x: 0.5, y: 64, z: -3 }),
      candidate(2, "cow", { x: 0.5, y: 64, z: -4 }),
    ],
    { sliceBudgetMs: 0, softDeadlineMs: 15 },
    { now: () => (tick += 10) }
  );
  assert.equal(deadline.status, "partial");
  assert.equal(deadline.partialReason, "soft_deadline");
});

test("the total DDA budget is checked before the next candidate", async () => {
  const result = await scan(
    new World(),
    [
      candidate(1, "cow", { x: 0.5, y: 64, z: -3 }),
      candidate(2, "cow", { x: 0.5, y: 64, z: -4 }),
    ],
    { maxDdaSteps: 5 },
    {
      castRay: () => ({
        status: "clear",
        distance: null,
        ddaSteps: 5,
        blockReads: 1,
        surface: null,
      }),
    }
  );
  assert.equal(result.seen.length, 1);
  assert.equal(result.status, "partial");
  assert.equal(result.partialReason, "step_budget");
  assert.equal(result.coverage.stepBudget, 1);
});

test("the per-candidate ray budget stops before the second body point", async () => {
  const result = await scan(
    new World(),
    [candidate(1, "cow", { x: 0.5, y: 64, z: -5 })],
    { maxRays: 1, maxRaysPerCandidate: 2 },
    {
      castRay: () => ({
        status: "blocked",
        distance: 1,
        ddaSteps: 2,
        blockReads: 1,
        surface: null,
      }),
    }
  );
  assert.equal(result.seen.length, 0);
  assert.equal(result.status, "partial");
  assert.equal(result.partialReason, "ray_budget");
  assert.equal(result.coverage.rayBudget, 1);
});

test("a body point beyond max distance is not cast", async () => {
  const result = await scan(
    new World(),
    [candidate(1, "tall", { x: 0.5, y: 62, z: -78.9 }, { height: 10 })],
    { maxDistance: 79.5 },
    {
      castRay: () => ({
        status: "blocked",
        distance: 1,
        ddaSteps: 2,
        blockReads: 1,
        surface: null,
      }),
    }
  );
  assert.equal(result.seen.length, 0);
  assert.equal(result.coverage.distance >= 1, true);
  assert.equal(result.rays, 1);
});

test("the shared cast rejects a zero direction and reports out-of-bounds", () => {
  assert.throws(() =>
    castVisibilityRay({
      pose: EYE_POSE,
      bounds: BOUNDS,
      direction: { x: 0, y: 0, z: 0 },
      maxDistance: 5,
      maxSteps: 32,
      readBlock: () => AIR,
    })
  );
  const result = castVisibilityRay({
    pose: { eye: { x: 0.5, y: 400.5, z: 0.5 }, yaw: 0, pitch: 0 },
    bounds: BOUNDS,
    direction: { x: 0, y: 0, z: -1 },
    maxDistance: 5,
    maxSteps: 32,
    readBlock: () => AIR,
  });
  assert.equal(result.status, "out_of_bounds");
});

test("48 and 64 block entities are seen across the independent range", async () => {
  const world = new World();
  const at48 = await scan(world, [candidate(1, "cow", { x: 0.5, y: 64, z: -47.5 })]);
  const at64 = await scan(world, [candidate(2, "cow", { x: 0.5, y: 64, z: -63.5 })]);
  assert.equal(at48.seen.length, 1);
  assert.equal(at64.seen.length, 1);
});

test("aerial objectives survive the candidate cap ahead of closer mobs", async () => {
  assert.equal(DEFAULT_ENTITY_VISIBILITY_CONFIG.maxDistance, 96);
  const endermen = Array.from({ length: 6 }, (_, index) =>
    candidate(
      10 + index,
      "enderman",
      { x: 0.5 + (index - 2.5) * 0.2, y: 64, z: -(20 + index) },
      { type: "hostile", height: 2.9 }
    )
  );
  const result = await scan(
    new World(),
    [
      ...endermen,
      candidate(3, "end_crystal", { x: 0.5, y: 96, z: -85 }, { type: "other", height: 2 }),
      candidate(4, "ender_dragon", { x: 0.5, y: 64, z: -90 }, { type: "mob", height: 8 }),
    ],
    { maxCandidates: 4 },
    {
      castRay: () => ({
        status: "clear",
        distance: null,
        ddaSteps: 1,
        blockReads: 1,
        surface: null,
      }),
    }
  );
  const seenIds = result.seen.map((entity) => entity.entityId).sort((left, right) => left - right);
  assert.deepEqual(seenIds, [3, 4, 10, 11]);
  assert.equal(result.coverage.truncated, 4, "the six Endermen plus objectives still exceed four slots");
});

test("the horizontal and vertical FOV edges are exact", async () => {
  const horizontal = await scan(
    new World(),
    [
      candidate(1, "cow", {
        x: 0.5 + Math.sin((52 * Math.PI) / 180) * 5,
        y: 64,
        z: 0.5 - Math.cos((52 * Math.PI) / 180) * 5,
      }),
      candidate(2, "cow", {
        x: 0.5 + Math.sin((53 * Math.PI) / 180) * 5,
        y: 64,
        z: 0.5 - Math.cos((53 * Math.PI) / 180) * 5,
      }),
    ],
    {},
    {
      castRay: () => ({
        status: "clear",
        distance: null,
        ddaSteps: 1,
        blockReads: 1,
        surface: null,
      }),
    }
  );
  assert.deepEqual(
    horizontal.seen.map((entity) => entity.entityId),
    [1]
  );
  assert.equal(horizontal.coverage.fov, 1);

  const vertical = await scan(
    new World(),
    [
      candidate(3, "cow", { x: 0.5, y: 67, z: -5 }),
      candidate(4, "cow", { x: 0.5, y: 80, z: -5 }),
    ],
    {},
    {
      castRay: () => ({
        status: "clear",
        distance: null,
        ddaSteps: 1,
        blockReads: 1,
        surface: null,
      }),
    }
  );
  assert.deepEqual(
    vertical.seen.map((entity) => entity.entityId),
    [3]
  );
  assert.equal(vertical.coverage.fov, 1);
});

test("an unloaded cell on the entity ray leaves it unconfirmed", async () => {
  const world = new World();
  world.clear(0, 64, -2);
  world.clear(0, 65, -2);
  const result = await scan(world, [
    candidate(1, "cow", { x: 0.5, y: 64, z: -5 }),
  ]);
  assert.equal(result.seen.length, 0);
  assert.equal(result.coverage.unconfirmed, 1);
});
