import assert from "node:assert/strict";
import test from "node:test";

import {
  block,
  createActionAdapter,
  createActionTransport,
  methods,
  startActionAdapter,
  type FakeBlock,
  type FakeEntity,
} from "./fixtures/action-owner.ts";

function floor(
  from: { x: number; z: number },
  to: { x: number; z: number },
  ground = "stone",
  y = 63
): FakeBlock[] {
  const blocks: FakeBlock[] = [];
  for (let x = Math.min(from.x, to.x); x <= Math.max(from.x, to.x); x += 1) {
    for (let z = Math.min(from.z, to.z); z <= Math.max(from.z, to.z); z += 1) {
      blocks.push(
        block(ground, { x, y, z }),
        ...[y + 1, y + 2, y + 3].map((airY) => block("air", { x, y: airY, z }))
      );
    }
  }
  return blocks;
}

function setBlocks(base: FakeBlock[], overrides: readonly FakeBlock[]): FakeBlock[] {
  const byKey = new Map<string, FakeBlock>();
  for (const b of base) byKey.set(`${b.position.x},${b.position.y},${b.position.z}`, b);
  for (const b of overrides) byKey.set(`${b.position.x},${b.position.y},${b.position.z}`, b);
  return [...byKey.values()];
}

test("retreat_stride validates inputs and player_dead before invoking any SDK control", async () => {
  const cases = [
    { label: "missing origin", req: { distance: 6, maxDurationMs: 2_000 }, dead: false, expected: "invalid_input" },
    { label: "non-integer fromEntityId", req: { fromEntityId: 1.5, distance: 6, maxDurationMs: 2_000 }, dead: false, expected: "invalid_input" },
    { label: "invalid fromPosition", req: { fromPosition: { x: Number.NaN, y: 64, z: 0 }, distance: 6, maxDurationMs: 2_000 }, dead: false, expected: "invalid_input" },
    { label: "distance below 2", req: { fromPosition: { x: 0, y: 64, z: 0 }, distance: 1, maxDurationMs: 2_000 }, dead: false, expected: "invalid_input" },
    { label: "distance above 24", req: { fromPosition: { x: 0, y: 64, z: 0 }, distance: 25, maxDurationMs: 2_000 }, dead: false, expected: "invalid_input" },
    { label: "duration below 400", req: { fromPosition: { x: 0, y: 64, z: 0 }, distance: 6, maxDurationMs: 200 }, dead: false, expected: "invalid_input" },
    { label: "duration above 15000", req: { fromPosition: { x: 0, y: 64, z: 0 }, distance: 6, maxDurationMs: 20_000 }, dead: false, expected: "invalid_input" },
    { label: "non-boolean sprint", req: { fromPosition: { x: 0, y: 64, z: 0 }, distance: 6, maxDurationMs: 2_000, sprint: "yes" }, dead: false, expected: "invalid_input" },
    { label: "timeoutMs above bound", req: { fromPosition: { x: 0, y: 64, z: 0 }, distance: 6, maxDurationMs: 2_000, timeoutMs: 25_000 }, dead: false, expected: "invalid_input" },
    { label: "unobserved entity without fromPosition", req: { fromEntityId: 999, distance: 6, maxDurationMs: 2_000 }, dead: false, expected: "origin_not_observed" },
    { label: "player dead pre-check", req: { fromPosition: { x: 0, y: 64, z: 0 }, distance: 6, maxDurationMs: 2_000 }, dead: true, expected: "player_dead" },
  ] as const;

  for (const tc of cases) {
    const transport = createActionTransport({
      position: { x: 2.5, y: 64, z: 0.5 },
      blocks: floor({ x: -2, z: -2 }, { x: 8, z: 2 }),
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    if (tc.dead) {
      bot.isAlive = false;
      bot.health = 0;
    }
    try {
      const result = await adapter.actions.retreatStride!(tc.req as never);
      assert.equal(result.status, "rejected", tc.label);
      assert.equal(result.stopReason, tc.expected, tc.label);
      assert.equal(bot.controls.forward, false, tc.label);
      assert.equal(methods(bot).includes("look"), false, tc.label);
    } finally {
      await adapter.shutdown();
    }
  }

  // Already at target distance completes immediately without invoking any SDK control.
  const farTransport = createActionTransport({
    position: { x: 10.5, y: 64, z: 0.5 },
    blocks: floor({ x: -2, z: -2 }, { x: 12, z: 2 }),
  });
  const farAdapter = createActionAdapter(farTransport);
  const farBot = await startActionAdapter(farAdapter, farTransport);
  try {
    const res = await farAdapter.actions.retreatStride!({
      fromPosition: { x: 0.5, y: 64, z: 0.5 },
      distance: 6,
      maxDurationMs: 2_000,
    });
    assert.equal(res.status, "completed");
    assert.equal(res.sdkOutcome, "not_invoked");
    assert.equal(farBot.controls.forward, false);
  } finally {
    await farAdapter.shutdown();
  }
});

test("retreat_stride holds forward continuously without drop-and-repress and preserves raised shield posture", async () => {
  const transport = createActionTransport({
    position: { x: 2.5, y: 64, z: 0.5 },
    blocks: floor({ x: -2, z: -4 }, { x: 14, z: 4 }),
    items: [{ name: "shield", count: 1, slot: 45 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  const forwardTransitions: boolean[] = [];
  const origSetControl = bot.setControlState.bind(bot);
  bot.setControlState = (key, state) => {
    if (key === "forward") forwardTransitions.push(state);
    origSetControl(key, state);
  };
  const stepTimer = setInterval(() => {
    if (bot.controls.forward) {
      const fx = -Math.sin(bot.entity.yaw);
      const fz = -Math.cos(bot.entity.yaw);
      bot.entity.position.x += fx * 0.45;
      bot.entity.position.z += fz * 0.45;
    }
  }, 20);
  try {
    const guard = await adapter.actions.shieldGuard({ state: "raise", durationMs: 3_000 });
    assert.equal(guard.status, "completed");
    assert.equal(adapter.actions.blocking, true);

    const res = await adapter.actions.retreatStride!({
      fromPosition: { x: 0.5, y: 64, z: 0.5 },
      distance: 8,
      maxDurationMs: 3_000,
      sprint: true,
    });
    assert.equal(res.status, "completed", res.summary);
    assert.equal(res.stopReason, null);
    assert.equal(bot.controls.forward, false, "controls must be released in finally");
    assert.equal(bot.controls.sprint, false);
    assert.equal(
      forwardTransitions.filter((v) => v === true).length,
      1,
      `forward must be pressed once and held continuously, transitions=${JSON.stringify(forwardTransitions)}`
    );
    assert.equal(adapter.actions.blocking, true, "retreat_stride must preserve active off-hand shield guard");
  } finally {
    clearInterval(stepTimer);
    await adapter.shutdown();
  }
});

test("retreat_stride routes around nether_brick_fence, escapes fire cautiously when boxed, and fails with blocker facts when boxed by fences", async () => {
  // 1. Fence directly behind (+X at x=3, z=0) causes angled detour without jumping into the fence.
  const fenceWorld = setBlocks(floor({ x: -2, z: -6 }, { x: 12, z: 6 }, "nether_bricks"), [
    block("nether_brick_fence", { x: 3, y: 64, z: 0 }),
  ]);
  const fenceTransport = createActionTransport({
    position: { x: 2.5, y: 64, z: 0.5 },
    blocks: fenceWorld,
  });
  const fenceAdapter = createActionAdapter(fenceTransport);
  const fenceBot = await startActionAdapter(fenceAdapter, fenceTransport);
  const fenceTimer = setInterval(() => {
    if (fenceBot.controls.forward) {
      fenceBot.entity.position.x += -Math.sin(fenceBot.entity.yaw) * 0.5;
      fenceBot.entity.position.z += -Math.cos(fenceBot.entity.yaw) * 0.5;
    }
  }, 20);
  try {
    const res = await fenceAdapter.actions.retreatStride!({
      fromPosition: { x: 0.5, y: 64, z: 0.5 },
      distance: 6,
      maxDurationMs: 2_500,
    });
    assert.equal(res.status, "completed", res.summary);
    assert.ok(Math.abs(fenceBot.entity.position.z - 0.5) > 1.0, "must angle around fence");
  } finally {
    clearInterval(fenceTimer);
    await fenceAdapter.shutdown();
  }

  // 2. Surrounded completely by nether_brick_fence fails immediately with tall_barrier diagnostics.
  const ringFences: FakeBlock[] = [];
  for (let dx = -2; dx <= 2; dx += 1) {
    for (let dz = -2; dz <= 2; dz += 1) {
      if (dx === 0 && dz === 0) continue;
      ringFences.push(block("nether_brick_fence", { x: 2 + dx, y: 64, z: dz }));
    }
  }
  const boxedTransport = createActionTransport({
    position: { x: 2.5, y: 64, z: 0.5 },
    blocks: setBlocks(floor({ x: -2, z: -4 }, { x: 6, z: 4 }, "nether_bricks"), ringFences),
  });
  const boxedAdapter = createActionAdapter(boxedTransport);
  await startActionAdapter(boxedAdapter, boxedTransport);
  try {
    const res = await boxedAdapter.actions.retreatStride!({
      fromPosition: { x: 0.5, y: 64, z: 0.5 },
      distance: 6,
      maxDurationMs: 2_000,
    });
    assert.equal(res.status, "failed");
    assert.equal(res.stopReason, "retreat_path_blocked");
    assert.match(res.summary, /tall_barrier/);
    assert.ok(res.observedEffects.some((effect) => effect.kind === "retreat.blockers"));
  } finally {
    await boxedAdapter.shutdown();
  }

  // 3. Surrounded by fire triggers emergency cautious escape (no sprint) rather than paralysis.
  const ringFire: FakeBlock[] = [];
  for (let dx = -2; dx <= 2; dx += 1) {
    for (let dz = -2; dz <= 2; dz += 1) {
      if (dx === 0 && dz === 0) continue;
      ringFire.push(block("fire", { x: 2 + dx, y: 64, z: dz }));
    }
  }
  const fireTransport = createActionTransport({
    position: { x: 2.5, y: 64, z: 0.5 },
    blocks: setBlocks(floor({ x: -2, z: -4 }, { x: 10, z: 4 }, "netherrack"), ringFire),
  });
  const fireAdapter = createActionAdapter(fireTransport);
  const fireBot = await startActionAdapter(fireAdapter, fireTransport);
  let sawSprintInFire = false;
  const fireTimer = setInterval(() => {
    if (fireBot.controls.forward) {
      if (fireBot.entity.position.x < 3.5 && fireBot.controls.sprint) sawSprintInFire = true;
      fireBot.entity.position.x += -Math.sin(fireBot.entity.yaw) * 0.55;
      fireBot.entity.position.z += -Math.cos(fireBot.entity.yaw) * 0.55;
    }
  }, 20);
  try {
    const res = await fireAdapter.actions.retreatStride!({
      fromPosition: { x: 0.5, y: 64, z: 0.5 },
      distance: 6,
      maxDurationMs: 2_500,
      sprint: true,
    });
    assert.equal(res.status, "completed", res.summary);
    assert.equal(sawSprintInFire, false, "emergency fire escape must suppress sprint while traversing fire");
  } finally {
    clearInterval(fireTimer);
    await fireAdapter.shutdown();
  }
});

test("retreat_stride enforces zero-x-ray on occluded origin, reports pursuit on timeout, detects rolling oscillation stall, and stops on abort/death", async () => {
  // 1. Occluded origin behind opaque stone wall must NOT leak hidden coordinates into retreat.origin.
  const occludedEntity: FakeEntity = {
    id: 55,
    name: "creeper",
    type: "hostile",
    isValid: true,
    position: { x: -3.5, y: 64, z: 0.5 },
    height: 1.7,
    width: 0.6,
  };
  const wallBlocks = [
    block("stone", { x: -1, y: 64, z: 0 }),
    block("stone", { x: -1, y: 65, z: 0 }),
    block("stone", { x: -1, y: 66, z: 0 }),
    block("stone", { x: -1, y: 64, z: 1 }),
    block("stone", { x: -1, y: 65, z: 1 }),
    block("stone", { x: -1, y: 64, z: -1 }),
    block("stone", { x: -1, y: 65, z: -1 }),
  ];
  const xrayTransport = createActionTransport({
    position: { x: 2.5, y: 64, z: 0.5 },
    entities: [occludedEntity],
    blocks: setBlocks(floor({ x: -5, z: -4 }, { x: 10, z: 4 }), wallBlocks),
  });
  const xrayAdapter = createActionAdapter(xrayTransport);
  const xrayBot = await startActionAdapter(xrayAdapter, xrayTransport);
  const xrayTimer = setInterval(() => {
    if (xrayBot.controls.forward) {
      xrayBot.entity.position.x += -Math.sin(xrayBot.entity.yaw) * 0.6;
    }
  }, 20);
  try {
    const res = await xrayAdapter.actions.retreatStride!({
      fromEntityId: 55,
      fromPosition: { x: 0.5, y: 64, z: 0.5 },
      distance: 6,
      maxDurationMs: 2_000,
    });
    assert.equal(res.status, "completed", res.summary);
    const originEffect = res.observedEffects.find((e) => e.kind === "retreat.origin");
    assert.ok(originEffect);
    assert.deepEqual(
      (originEffect.observed as { final: { x: number; y: number; z: number } }).final,
      { x: 0.5, y: 64, z: 0.5 },
      "must never leak coordinates of terrain-occluded entity into retreat.origin"
    );
  } finally {
    clearInterval(xrayTimer);
    await xrayAdapter.shutdown();
  }

  // 2. Visible pursuing entity reports pursuing on timeout.
  const pursuer: FakeEntity = {
    id: 77,
    name: "piglin",
    type: "hostile",
    isValid: true,
    position: { x: 0.5, y: 64, z: 0.5 },
    height: 1.95,
    width: 0.6,
  };
  const pursueTransport = createActionTransport({
    position: { x: 2.5, y: 64, z: 0.5 },
    entities: [pursuer],
    blocks: floor({ x: -2, z: -4 }, { x: 16, z: 4 }),
  });
  const pursueAdapter = createActionAdapter(pursueTransport);
  const pursueBot = await startActionAdapter(pursueAdapter, pursueTransport);
  const pursueTimer = setInterval(() => {
    if (pursueBot.controls.forward) {
      pursueBot.entity.position.x += 0.25;
      pursuer.position.x += 0.24;
    }
  }, 30);
  try {
    const res = await pursueAdapter.actions.retreatStride!({
      fromEntityId: 77,
      distance: 10,
      maxDurationMs: 500,
    });
    assert.equal(res.status, "partial", res.summary);
    assert.equal(res.stopReason, "timeout");
    assert.match(res.summary, /pursuing/);
  } finally {
    clearInterval(pursueTimer);
    await pursueAdapter.shutdown();
  }

  // 3. Rolling oscillation stall (+0.15 / -0.15) stops cleanly with retreat_stalled and releases controls.
  const oscTransport = createActionTransport({
    position: { x: 2.5, y: 64, z: 0.5 },
    blocks: floor({ x: -2, z: -4 }, { x: 10, z: 4 }),
  });
  const oscAdapter = createActionAdapter(oscTransport);
  const oscBot = await startActionAdapter(oscAdapter, oscTransport);
  let oscToggle = false;
  const oscTimer = setInterval(() => {
    if (oscBot.controls.forward) {
      oscToggle = !oscToggle;
      oscBot.entity.position.x = oscToggle ? 2.65 : 2.5;
    }
  }, 40);
  try {
    const res = await oscAdapter.actions.retreatStride!({
      fromPosition: { x: 0.5, y: 64, z: 0.5 },
      distance: 10,
      maxDurationMs: 4_000,
    });
    assert.equal(res.status, "partial", res.summary);
    assert.equal(res.stopReason, "retreat_stalled");
    assert.equal(oscBot.controls.forward, false);
  } finally {
    clearInterval(oscTimer);
    await oscAdapter.shutdown();
  }

  // 4. Mid-run AbortSignal cancellation stops promptly and releases controls.
  const abortTransport = createActionTransport({
    position: { x: 2.5, y: 64, z: 0.5 },
    blocks: floor({ x: -2, z: -4 }, { x: 10, z: 4 }),
  });
  const abortAdapter = createActionAdapter(abortTransport);
  const abortBot = await startActionAdapter(abortAdapter, abortTransport);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 80);
  try {
    const res = await abortAdapter.actions.retreatStride!({
      fromPosition: { x: 0.5, y: 64, z: 0.5 },
      distance: 10,
      maxDurationMs: 4_000,
      signal: controller.signal,
    });
    assert.equal(res.status, "cancelled", res.summary);
    assert.equal(abortBot.controls.forward, false);
  } finally {
    await abortAdapter.shutdown();
  }

  // 5. Mid-run player death stops promptly with cancelled / player_dead and releases controls.
  const deathTransport = createActionTransport({
    position: { x: 2.5, y: 64, z: 0.5 },
    blocks: floor({ x: -2, z: -4 }, { x: 10, z: 4 }),
  });
  const deathAdapter = createActionAdapter(deathTransport);
  const deathBot = await startActionAdapter(deathAdapter, deathTransport);
  setTimeout(() => {
    deathBot.isAlive = false;
    deathBot.health = 0;
  }, 80);
  try {
    const res = await deathAdapter.actions.retreatStride!({
      fromPosition: { x: 0.5, y: 64, z: 0.5 },
      distance: 10,
      maxDurationMs: 4_000,
    });
    assert.equal(res.status, "cancelled", res.summary);
    assert.equal(res.stopReason, "player_dead");
    assert.equal(deathBot.controls.forward, false);
  } finally {
    await deathAdapter.shutdown();
  }
});
