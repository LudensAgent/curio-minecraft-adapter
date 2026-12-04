import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";

import { installSprintSwimPhysics } from "../src/actions/swim-physics.ts";

type MockBlock = {
  name: string;
  getProperties?: () => Record<string, unknown>;
  _properties?: Record<string, unknown>;
};

type MockEntity = {
  pos: Vec3;
  vel: Vec3;
  control: { sprint: boolean; forward: boolean; sneak: boolean; jump: boolean };
  pitch: number;
  isInWater?: boolean;
  isInLava?: boolean;
  elytraFlying?: boolean;
};

type MockPhysics = {
  waterInertia: number;
  simulatePlayer: (entity: MockEntity, world: unknown) => unknown;
};

type TickLog = {
  inertia: number[];
  movedY: number[];
  calls: number;
  fail: boolean;
};

/**
 * Faithful stand-in for `prismarine-physics`'s water branch: the entity moves
 * by its current velocity, then the water inertia drag and liquid gravity are
 * applied (`moveEntityWithHeading`). It reads `physics.waterInertia` at call
 * time, exactly like the real module.
 */
function createMockPhysics(options: { waterInertia?: number } = {}): {
  physics: MockPhysics;
  ticks: TickLog;
} {
  const ticks: TickLog = { inertia: [], movedY: [], calls: 0, fail: false };
  const physics: MockPhysics = {
    waterInertia: options.waterInertia ?? 0.8,
    simulatePlayer(entity: MockEntity) {
      ticks.calls += 1;
      ticks.inertia.push(physics.waterInertia);
      if (ticks.fail) throw new Error("physics exploded");
      const vel = entity.vel;
      ticks.movedY.push(vel.y);
      vel.y *= physics.waterInertia;
      vel.y -= 0.02;
      entity.isInWater = true;
      return { tick: ticks.calls };
    },
  };
  return { physics, ticks };
}

function block(name: string, properties?: Record<string, unknown>): MockBlock {
  return properties === undefined ? { name } : { name, getProperties: () => properties };
}

function uniformWorld(value: MockBlock) {
  return { getBlock: () => value };
}

function layeredWorld(waterCells: () => Set<number>, water: MockBlock = block("water")) {
  return { getBlock: (pos: { y: number }) => waterCells().has(Math.floor(pos.y)) ? water : block("air") };
}

function botFor(
  physics: MockPhysics,
  options: { food?: number | null; gameMode?: string } = {}
) {
  const game = { gameMode: options.gameMode ?? "survival" };
  return options.food === null
    ? { physics, game }
    : { physics, food: options.food ?? 20, game };
}

function entity(overrides: Partial<MockEntity> = {}): MockEntity {
  return {
    pos: new Vec3(0.5, 62, 0.5),
    vel: new Vec3(0, 0, 0),
    control: { sprint: true, forward: true, sneak: false, jump: false },
    pitch: -1.35,
    isInWater: true,
    ...overrides,
  };
}

test("installSprintSwimPhysics is idempotent and rejects incompatible physics", () => {
  const { physics, ticks } = createMockPhysics();
  const bot = botFor(physics);
  assert.equal(installSprintSwimPhysics(bot), true, "the first install wraps simulatePlayer");
  const wrapped = physics.simulatePlayer;
  assert.equal(installSprintSwimPhysics(bot), false, "a second install is a no-op");
  assert.equal(physics.simulatePlayer, wrapped, "simulatePlayer must not be double-wrapped");
  physics.simulatePlayer(entity(), uniformWorld(block("water")));
  assert.equal(ticks.calls, 1, "one tick reaches the original simulation exactly once");

  assert.equal(installSprintSwimPhysics(null), false);
  assert.equal(installSprintSwimPhysics({}), false);
  assert.equal(installSprintSwimPhysics({ physics: { waterInertia: 0.8 } }), false);
  assert.equal(installSprintSwimPhysics({ physics: { simulatePlayer: () => undefined } }), false);
  assert.equal(
    installSprintSwimPhysics({ physics: { simulatePlayer: () => undefined, waterInertia: Number.NaN } }),
    false
  );
});

test("non-sprint water movement delegates untouched", () => {
  const { physics, ticks } = createMockPhysics();
  assert.equal(installSprintSwimPhysics(botFor(physics)), true);
  const e = entity({ control: { sprint: false, forward: true, sneak: false, jump: false } });
  const world = uniformWorld(block("water"));
  for (let tick = 0; tick < 5; tick++) physics.simulatePlayer(e, world);
  assert.deepEqual(ticks.inertia, [0.8, 0.8, 0.8, 0.8, 0.8]);
  assert.equal(ticks.movedY[0], 0, "no vertical look thrust without sprint");
  assert.equal(physics.waterInertia, 0.8);
});

test("sprint-swim with a steep downward look reaches vanilla dive speed", () => {
  const { physics, ticks } = createMockPhysics();
  assert.equal(installSprintSwimPhysics(botFor(physics)), true);
  const e = entity({ pitch: -1.35 });
  const world = uniformWorld(block("water"));

  let drop = 0;
  for (let tick = 0; tick < 20; tick++) {
    physics.simulatePlayer(e, world);
    drop += -ticks.movedY[tick]!;
    assert.equal(physics.waterInertia, 0.8, "the shared inertia is restored after every tick");
  }

  assert.ok(ticks.inertia.every((value) => value === 0.9), "vanilla 1.13+ sprint-swim inertia");
  // Vanilla 1.20.1 dive: thrust 0.085 toward sin(pitch), drag 0.8, gravity 0.02.
  // 20 ticks is one second, so the accumulated drop is blocks per second.
  assert.ok(drop > 5 && drop < 7, `expected a vanilla sprint dive in 5-7 blocks/s, got ${drop.toFixed(2)}`);
  assert.ok(e.vel.y > -0.35 && e.vel.y < -0.28, `expected terminal sink near -0.31, got ${e.vel.y.toFixed(3)}`);
  const firstThrust = Math.sin(-1.35) * 0.085;
  assert.ok(Math.abs(ticks.movedY[0]! - firstThrust) < 1e-12, "the first tick applies the 0.085 dive thrust");
});

test("upward look thrust follows the vanilla fluid-above and jump rules", async (t) => {
  const cases = [
    { label: "fluid above applies the 0.06 rise thrust", y: 62, water: new Set([62, 63]), jump: false, fluidAbove: true },
    { label: "no fluid above and no jump does not thrust upward", y: 61.6, water: new Set([61, 63]), jump: false, fluidAbove: false },
    { label: "jump thrusts upward without fluid above", y: 61.6, water: new Set([61, 63]), jump: true, fluidAbove: false },
  ] as const;

  for (const scenario of cases) {
    await t.test(scenario.label, () => {
      const { physics, ticks } = createMockPhysics();
      assert.equal(installSprintSwimPhysics(botFor(physics)), true);
      const e = entity({
        pos: new Vec3(0.5, scenario.y, 0.5),
        pitch: 0.8,
        control: { sprint: true, forward: true, sneak: false, jump: scenario.jump },
      });
      physics.simulatePlayer(e, layeredWorld(() => new Set(scenario.water)));
      const expectedThrust = Math.sin(0.8) * 0.06;
      if (scenario.fluidAbove || scenario.jump) {
        assert.ok(Math.abs(ticks.movedY[0]! - expectedThrust) < 1e-12, "0.06 rise thrust is applied");
      } else {
        assert.equal(ticks.movedY[0], 0, "no upward thrust without fluid above or jump");
      }
    });
  }
});

test("swimming starts only while submerged and persists while sprint-swimming in water", () => {
  const { physics, ticks } = createMockPhysics();
  assert.equal(installSprintSwimPhysics(botFor(physics)), true);
  const e = entity({ pos: new Vec3(0.5, 61.6, 0.5), pitch: -0.2 });
  let water = new Set([61, 62, 63]);
  const world = layeredWorld(() => water);

  physics.simulatePlayer(e, world);
  assert.equal(ticks.inertia[0], 0.9, "eyes in water start swimming");

  water = new Set([61]);
  physics.simulatePlayer(e, world);
  assert.equal(ticks.inertia[1], 0.9, "swimming survives a tick with the head above water");

  e.control.sprint = false;
  physics.simulatePlayer(e, world);
  assert.equal(ticks.inertia[2], 0.8, "releasing sprint ends swimming");

  const notSubmerged = entity({ pos: new Vec3(0.5, 61.6, 0.5) });
  const { physics: dryPhysics, ticks: dryTicks } = createMockPhysics();
  assert.equal(installSprintSwimPhysics(botFor(dryPhysics)), true);
  dryPhysics.simulatePlayer(notSubmerged, layeredWorld(() => new Set([61])));
  assert.equal(dryTicks.inertia[0], 0.8, "a sprint stroke with the eyes above water never starts swimming");
});

test("sprint-swim requires food above the sprint floor except in creative", async (t) => {
  const cases = [
    { label: "survival food 6 blocks sprint-swim", food: 6, gameMode: "survival", swims: false },
    { label: "survival food 7 allows sprint-swim", food: 7, gameMode: "survival", swims: true },
    { label: "creative ignores the food floor", food: 6, gameMode: "creative", swims: true },
    { label: "unknown food allows sprint-swim", food: null, gameMode: "survival", swims: true },
  ] as const;

  for (const scenario of cases) {
    await t.test(scenario.label, () => {
      const { physics, ticks } = createMockPhysics();
      assert.equal(
        installSprintSwimPhysics(botFor(physics, { food: scenario.food, gameMode: scenario.gameMode })),
        true
      );
      physics.simulatePlayer(entity(), uniformWorld(block("water")));
      assert.equal(ticks.inertia[0], scenario.swims ? 0.9 : 0.8);
      assert.equal(ticks.movedY[0] !== 0, scenario.swims, "thrust follows the sprint permission");
    });
  }
});

test("water-block names and waterlogged blocks all count as swimming water", async (t) => {
  const waterNames = ["water", "bubble_column", "kelp", "kelp_plant", "seagrass", "tall_seagrass"];
  for (const name of waterNames) {
    await t.test(name, () => {
      const { physics, ticks } = createMockPhysics();
      assert.equal(installSprintSwimPhysics(botFor(physics)), true);
      physics.simulatePlayer(entity(), uniformWorld(block(name)));
      assert.equal(ticks.inertia[0], 0.9);
    });
  }
  for (const [label, value] of [
    ["getProperties waterlogged", block("oak_stairs", { waterlogged: true })],
    ["_properties waterlogged", { name: "oak_stairs", _properties: { waterlogged: true } }],
  ] as const) {
    await t.test(label, () => {
      const { physics, ticks } = createMockPhysics();
      assert.equal(installSprintSwimPhysics(botFor(physics)), true);
      physics.simulatePlayer(entity(), uniformWorld(value));
      assert.equal(ticks.inertia[0], 0.9);
    });
  }
  await t.test("dry stone is not swimming water", () => {
    const { physics, ticks } = createMockPhysics();
    assert.equal(installSprintSwimPhysics(botFor(physics)), true);
    physics.simulatePlayer(entity({ isInWater: false }), uniformWorld(block("stone")));
    assert.equal(ticks.inertia[0], 0.8);
    assert.equal(ticks.movedY[0], 0);
  });
});

test("dry land, lava, sneaking, elytra and malformed input never adjust physics", async (t) => {
  const cases = [
    {
      label: "dry land",
      world: uniformWorld(block("air")),
      mutate: (e: MockEntity) => { e.isInWater = false; },
    },
    {
      label: "lava flag",
      world: uniformWorld(block("lava")),
      mutate: (e: MockEntity) => { e.isInLava = true; },
    },
    {
      label: "lava block without the flag",
      world: uniformWorld(block("lava")),
      mutate: () => undefined,
    },
    {
      label: "sneaking",
      world: uniformWorld(block("water")),
      mutate: (e: MockEntity) => { e.control.sneak = true; },
    },
    {
      label: "elytra flying",
      world: uniformWorld(block("water")),
      mutate: (e: MockEntity) => { e.elytraFlying = true; },
    },
  ] as const;

  for (const scenario of cases) {
    await t.test(scenario.label, () => {
      const { physics, ticks } = createMockPhysics();
      assert.equal(installSprintSwimPhysics(botFor(physics)), true);
      const e = entity();
      scenario.mutate(e);
      physics.simulatePlayer(e, scenario.world);
      assert.equal(ticks.inertia[0], 0.8);
      assert.equal(ticks.movedY[0], 0);
      assert.equal(physics.waterInertia, 0.8);
    });
  }

  await t.test("entity without a readable pitch", () => {
    const { physics, ticks } = createMockPhysics();
    assert.equal(installSprintSwimPhysics(botFor(physics)), true);
    const malformed = { ...entity(), pitch: undefined } as unknown as MockEntity;
    physics.simulatePlayer(malformed, uniformWorld(block("water")));
    assert.equal(ticks.inertia[0], 0.8);
    assert.equal(ticks.movedY[0], 0);
  });

  await t.test("world without getBlock", () => {
    const { physics, ticks } = createMockPhysics();
    assert.equal(installSprintSwimPhysics(botFor(physics)), true);
    physics.simulatePlayer(entity(), {});
    assert.equal(ticks.inertia[0], 0.8);
    assert.equal(ticks.movedY[0], 0);
  });
});

test("unloaded, unnamed and non-waterlogged blocks are not swimming water", async (t) => {
  const cases = [
    { label: "unloaded block", blockValue: null },
    { label: "non-string block name", blockValue: { name: 42 } },
    { label: "null block properties", blockValue: { name: "oak_stairs", getProperties: () => null } },
    { label: "waterlogged false", blockValue: block("oak_stairs", { waterlogged: false }) },
    { label: "empty block", blockValue: {} },
  ] as const;

  for (const scenario of cases) {
    await t.test(scenario.label, () => {
      const { physics, ticks } = createMockPhysics();
      assert.equal(installSprintSwimPhysics(botFor(physics)), true);
      physics.simulatePlayer(
        entity({ isInWater: false }),
        { getBlock: () => scenario.blockValue }
      );
      assert.equal(ticks.inertia[0], 0.8);
      assert.equal(ticks.movedY[0], 0);
    });
  }
});

test("swim position reads work with plain or partially featured vectors", async (t) => {
  await t.test("plain object position uses floored fallback", () => {
    const { physics, ticks } = createMockPhysics();
    assert.equal(installSprintSwimPhysics(botFor(physics)), true);
    const plain = { x: 0.5, y: 62, z: 0.5 } as unknown as Vec3;
    physics.simulatePlayer(entity({ pos: plain }), uniformWorld(block("water")));
    assert.equal(ticks.inertia[0], 0.9);
  });

  await t.test("offset without floored falls back to Math.floor", () => {
    const { physics, ticks } = createMockPhysics();
    assert.equal(installSprintSwimPhysics(botFor(physics)), true);
    const partial = {
      x: 0.5, y: 62, z: 0.5,
      offset: (dx: number, dy: number, dz: number) => ({ x: 0.5 + dx, y: 62 + dy, z: 0.5 + dz }),
    } as unknown as Vec3;
    physics.simulatePlayer(entity({ pos: partial }), uniformWorld(block("water")));
    assert.equal(ticks.inertia[0], 0.9);
  });
});

test("unreadable entities delegate to the original simulation", async (t) => {
  const cases = [
    { label: "non-finite velocity", entityValue: entity({ vel: new Vec3(Number.NaN, 0, 0) }) },
    { label: "missing control", entityValue: { ...entity(), control: null } },
    { label: "non-numeric pitch", entityValue: { ...entity(), pitch: "down" } },
    { label: "missing position", entityValue: { ...entity(), pos: undefined } },
  ] as const;

  for (const scenario of cases) {
    await t.test(scenario.label, () => {
      const { physics, ticks } = createMockPhysics();
      assert.equal(installSprintSwimPhysics(botFor(physics)), true);
      physics.simulatePlayer(scenario.entityValue as unknown as MockEntity, uniformWorld(block("water")));
      assert.equal(ticks.inertia[0], 0.8);
      assert.equal(ticks.movedY[0], 0);
    });
  }

  await t.test("null entity", () => {
    let calls = 0;
    const physics: MockPhysics = {
      waterInertia: 0.8,
      simulatePlayer: () => {
        calls += 1;
        return undefined;
      },
    };
    assert.equal(installSprintSwimPhysics(botFor(physics)), true);
    physics.simulatePlayer(null as unknown as MockEntity, uniformWorld(block("water")));
    assert.equal(calls, 1);
    assert.equal(physics.waterInertia, 0.8);
  });

  await t.test("null world", () => {
    const { physics, ticks } = createMockPhysics();
    assert.equal(installSprintSwimPhysics(botFor(physics)), true);
    physics.simulatePlayer(entity(), null);
    assert.equal(ticks.inertia[0], 0.8);
  });
});

test("a transport that does not report water or a finite velocity after the tick is left alone", async (t) => {
  await t.test("water no longer reported after the move", () => {
    const ticks = { inertia: [] as number[], calls: 0 };
    const physics: MockPhysics = {
      waterInertia: 0.8,
      simulatePlayer(entityValue: MockEntity) {
        ticks.calls += 1;
        ticks.inertia.push(physics.waterInertia);
        entityValue.vel.y = -0.5;
        entityValue.isInWater = false;
        return undefined;
      },
    };
    assert.equal(installSprintSwimPhysics(botFor(physics)), true);
    const e = entity();
    physics.simulatePlayer(e, uniformWorld(block("water")));
    assert.deepEqual(ticks.inertia, [0.9]);
    assert.equal(e.vel.y, -0.5, "no vertical rescale when the tick reports dry");
    assert.equal(physics.waterInertia, 0.8);
  });

  await t.test("non-finite vertical velocity after the move", () => {
    const ticks = { inertia: [] as number[], calls: 0 };
    const physics: MockPhysics = {
      waterInertia: 0.8,
      simulatePlayer(entityValue: MockEntity) {
        ticks.calls += 1;
        ticks.inertia.push(physics.waterInertia);
        entityValue.vel.y = Number.NaN;
        entityValue.isInWater = true;
        return undefined;
      },
    };
    assert.equal(installSprintSwimPhysics(botFor(physics)), true);
    const e = entity();
    physics.simulatePlayer(e, uniformWorld(block("water")));
    assert.deepEqual(ticks.inertia, [0.9]);
    assert.ok(Number.isNaN(e.vel.y));
    assert.equal(physics.waterInertia, 0.8);
  });
});

test("a physics object already using the vanilla horizontal inertia needs no rescale", () => {
  const { physics, ticks } = createMockPhysics({ waterInertia: 0.9 });
  assert.equal(installSprintSwimPhysics(botFor(physics)), true);
  const e = entity();
  physics.simulatePlayer(e, uniformWorld(block("water")));
  assert.deepEqual(ticks.inertia, [0.9]);
  assert.equal(physics.waterInertia, 0.9, "the original 0.9 inertia is kept");
  const firstThrust = Math.sin(-1.35) * 0.085;
  assert.ok(Math.abs(ticks.movedY[0]! - firstThrust) < 1e-12);
  assert.ok(e.vel.y < 0, "the dive thrust is still applied");
});

test("a throwing original simulation still restores the shared water inertia", () => {
  const { physics, ticks } = createMockPhysics();
  assert.equal(installSprintSwimPhysics(botFor(physics)), true);
  ticks.fail = true;
  const e = entity();
  assert.throws(() => physics.simulatePlayer(e, uniformWorld(block("water"))), /physics exploded/);
  assert.equal(physics.waterInertia, 0.8, "finally restores the original inertia");
});
