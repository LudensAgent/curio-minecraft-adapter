import assert from "node:assert/strict";
import test from "node:test";

import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

function corridor() {
  return [0, 1, 2, 3].flatMap((z) =>
    [63, 64, 65, 66, 67, 68].map((y) => block(y === 63 ? "stone" : "air", { x: 0, y, z }))
  );
}

test("ground movement distinguishes open and closed doors and can align within a corridor", async (t) => {
  const cases = [
    { name: "open centered", walk: false, open: true, x: 0.5, lateral: false, status: "completed" },
    { name: "open off-center", walk: false, open: true, x: 0.41, lateral: true, status: "completed" },
    { name: "closed", walk: false, open: false, x: 0.5, lateral: false, status: "partial" },
    { name: "open waypoint", walk: true, open: true, x: 0.5, lateral: false, status: "completed" },
    { name: "open off-center waypoint", walk: true, open: true, x: 0.41, lateral: false, status: "completed" },
    { name: "closed off-center waypoint", walk: true, open: false, x: 0.41, lateral: false, status: "partial" },
    { name: "closed waypoint", walk: true, open: false, x: 0.5, lateral: false, status: "partial" },
  ];
  for (const { name, walk, open, x, lateral, status } of cases) {
    await t.test(name, async (t) => {
      const transport = createActionTransport({
        position: { x, y: 64, z: 0.5 },
        blocks: [
          ...corridor(),
          ...[64, 65].map((y) => block("oak_door", { x: 0, y, z: 1 }, {
            props: { open, facing: "north", hinge: "left", powered: false, half: y === 64 ? "lower" : "upper" },
          })),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.moveSpeed = lateral ? 0.06 : 0.08;
      const result = walk
        ? await adapter.actions.walkWaypoints({ waypoints: [{ x, y: 64, z: 2 }], maxDurationMs: 2000 })
        : await adapter.actions.moveStep({ direction: "S", distance: 1.5, allowStepUp: true, maxDurationMs: 2000 });
      assert.equal(result.status, status, result.summary);
      assert.equal(result.stopReason, open ? null : "blocked", result.summary);
      const pressed = bot.calls.filter((call) => call.method === "setControlState" && call.args[1] === true)
        .map((call) => call.args[0]);
      assert.equal(pressed.some((key) => key === "left" || key === "right"), lateral);
      assert.equal(pressed.includes("jump"), false);
      assert.equal(bot.calls.some((call) => ["activateBlock", "dig", "placeBlock"].includes(call.method)), false);
      if (lateral) {
        assert.ok(bot.getPosition().x >= 0.57 && bot.getPosition().x <= 0.62, "settles near the center of the clear interval");
        assert.equal(pressed.filter((key) => key === "left" || key === "right").length, 1);
      }
    });
  }
});

test("movement follows partial surfaces under a low ceiling without pressing jump", async (t) => {
  const cases = [
    { name: "slab", startBlock: "stone", startY: 64, landingBlock: "stone_slab", blockY: 64, landingY: 64.5, waypointY: 64 },
    { name: "carpet", startBlock: "stone", startY: 64, landingBlock: "white_carpet", blockY: 64, landingY: 64.0625, waypointY: 64 },
    { name: "farmland", startBlock: "stone", startY: 64, landingBlock: "farmland", blockY: 63, landingY: 63.9375, waypointY: 64 },
    { name: "off farmland", startBlock: "farmland", startY: 63.9375, landingBlock: "stone", blockY: 63, landingY: 64, waypointY: 64 },
    { name: "down onto slab", startBlock: "stone", startY: 64, landingBlock: "stone_slab", blockY: 63, landingY: 63.5, waypointY: 64 },
  ];
  for (const entry of cases) {
    for (const action of ["moveStep", "walkWaypoints"] as const) {
      await t.test(`${action}: ${entry.name}`, async (t) => {
        const transport = createActionTransport({
          position: { x: 0.5, y: entry.startY, z: 0.5 },
          blocks: [
            ...corridor(),
            ...[1, 2, 3].map((z) => block(entry.landingBlock, { x: 0, y: entry.blockY, z })),
            block(entry.startBlock, { x: 0, y: 63, z: 0 }),
            ...[0, 1, 2, 3].map((z) => ({
              ...block("stone_slab", { x: 0, y: 66, z }),
              shapes: [[0, 0.5, 0, 1, 1, 1]],
            })),
            block("stone", { x: -1, y: 64, z: 0 }),
            block("stone", { x: -1, y: 64, z: 1 }),
          ],
        });
        const adapter = createActionAdapter(transport);
        const bot = await startActionAdapter(adapter, transport);
        t.after(() => adapter.shutdown());
        bot.moveSpeed = 0.1;
        const setPosition = bot.setPosition.bind(bot);
        const transitionZ = entry.landingY < entry.startY ? 1.3 : 1.15;
        bot.setPosition = (x, _y, z) => setPosition(x, z >= transitionZ ? entry.landingY : entry.startY, z);
        const allowStepUp = entry.name === "slab" || entry.name === "carpet";
        const result = action === "moveStep"
          ? await adapter.actions.moveStep({ direction: "S", distance: 1, allowStepUp })
          : await adapter.actions.walkWaypoints({
              waypoints: [{ x: 0, y: entry.waypointY, z: 1 }], allowStepUp, allowStepDown: entry.name === "down onto slab",
            });
        assert.equal(result.status, "completed", result.summary);
        assert.equal(bot.getPosition().y, entry.landingY);
        assert.equal(bot.getPosition().x, 0.5);
        assert.ok(bot.getPosition().z >= 1.35);
        assert.equal(bot.calls.some((call) =>
          call.method === "setControlState" && call.args[0] === "jump" && call.args[1] === true), false);
      });
    }
  }
});

test("successive stair treads each auto-step without jumping", async (t) => {
  for (const action of ["moveStep", "walkWaypoints"] as const) {
    await t.test(action, async (t) => {
      const transport = createActionTransport({
        blocks: [
          ...corridor(),
          block("oak_stairs", { x: 0, y: 64, z: 1 }, {
            props: { facing: "south", half: "bottom", shape: "straight", waterlogged: false },
          }),
          block("stone", { x: 0, y: 64, z: 2 }),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.moveSpeed = 0.07;
      const setPosition = bot.setPosition.bind(bot);
      bot.setPosition = (x, _y, z) => setPosition(x, z > 1.2 ? 65 : z > 0.7 ? 64.5 : 64, z);
      const result = action === "moveStep"
        ? await adapter.actions.moveStep({ direction: "S", distance: 1.3 })
        : await adapter.actions.walkWaypoints({
            waypoints: [{ x: 0.5, y: 64.5, z: 1.1 }, { x: 0.5, y: 65, z: 1.8 }],
          });
      assert.equal(result.status, "completed", result.summary);
      assert.equal(bot.getPosition().y, 65);
      assert.equal(bot.calls.some((call) =>
        call.method === "setControlState" && call.args[0] === "jump" && call.args[1] === true), false);
    });
  }
});

test("multi-stair flights handle spanned 0.5m treads and airborne step-up frames while preserving ceiling and cliff stops", async (t) => {
  const stairNorth = { facing: "north", half: "bottom", shape: "straight", waterlogged: false };
  const buildStaircase = (extraBlocks: ReturnType<typeof block>[] = []) => {
    const map = new Map<string, ReturnType<typeof block>>();
    for (let z = -270; z <= -265; z += 1) {
      for (let y = 58; y <= 66; y += 1) {
        map.set(`${-151},${y},${z}`, block(y <= 59 ? "nether_bricks" : "air", { x: -151, y, z }));
      }
    }
    const setBlock = (b: ReturnType<typeof block>) => map.set(`${b.position.x},${b.position.y},${b.position.z}`, b);
    setBlock(block("nether_brick_stairs", { x: -151, y: 60, z: -267 }, { props: stairNorth }));
    setBlock(block("nether_bricks", { x: -151, y: 60, z: -268 }));
    setBlock(block("nether_brick_stairs", { x: -151, y: 61, z: -268 }, { props: stairNorth }));
    setBlock(block("nether_bricks", { x: -151, y: 60, z: -269 }));
    setBlock(block("nether_bricks", { x: -151, y: 61, z: -269 }));
    setBlock(block("nether_brick_stairs", { x: -151, y: 62, z: -269 }, { props: stairNorth }));
    setBlock(block("nether_bricks", { x: -151, y: 62, z: -270 }));
    for (const b of extraBlocks) setBlock(b);
    return [...map.values()];
  };

  const stairYAt = (z: number) =>
    z <= -268.5 ? 63 : z <= -268.0 ? 62.5 : z <= -267.5 ? 62 : z <= -267.0 ? 61.5 : z <= -266.5 ? 61 : z <= -266.0 ? 60.5 : 60;

  const moveCases = [
    {
      label: "move_step N climbs consecutive nether_brick_stairs treads (y=60 -> 63) without false blocked stop",
      extra: [],
      expectStatus: "completed",
      expectStop: null,
    },
    {
      label: "negative safety: move_step N stops with blocked when low ceiling blocks stair tread headroom",
      extra: [block("nether_bricks", { x: -151, y: 63, z: -268 })],
      expectStatus: "partial",
      expectStop: "blocked",
      expectSummary: /ceiling blocked at \(-151,63,-268\)=nether_bricks/,
    },
  ] as const;

  for (const tc of moveCases) {
    await t.test(tc.label, async (t) => {
      const transport = createActionTransport({
        position: { x: -150.45, y: 60.5, z: -266.15 },
        blocks: buildStaircase([...tc.extra]),
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.moveSpeed = 0.08;
      const setPosition = bot.setPosition.bind(bot);
      bot.setPosition = (x, _y, z) => setPosition(x, stairYAt(z), z);
      const result = await adapter.actions.moveStep({
        direction: "N",
        distance: 2.5,
        allowStepUp: true,
        maxDurationMs: 3_000,
      });
      assert.equal(result.status, tc.expectStatus, `${tc.label}: ${result.summary}`);
      assert.equal(result.stopReason, tc.expectStop, `${tc.label}: ${result.summary}`);
      if ("expectSummary" in tc) assert.match(result.summary, tc.expectSummary, tc.label);
    });
  }

  const walkCases = [
    {
      label: "walk_waypoints airborne step-up frame at y=60.75 over 60.5 stair lower tread completes without stop=edge",
      extra: [],
      expectStatus: "completed",
      expectStop: null,
    },
    {
      label: "negative safety: walk_waypoints airborne step-up frame at y=60.75 still stops with edge before an unauthorized drop to y=59",
      extra: [
        block("air", { x: -151, y: 60, z: -267 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: -151, y: 59, z: -267 }, { boundingBox: "empty", diggable: false }),
        block("nether_bricks", { x: -151, y: 58, z: -267 }),
      ],
      expectStatus: "partial",
      expectStop: "edge",
    },
  ] as const;

  for (const tc of walkCases) {
    await t.test(tc.label, async (t) => {
      const transport = createActionTransport({
        position: { x: -150.5, y: 60, z: -265.5 },
        blocks: buildStaircase([...tc.extra]),
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.moveSpeed = 0.08;
      const setPosition = bot.setPosition.bind(bot);
      bot.setPosition = (x, _y, z) => {
        const airborneHop = z < -265.62 && z > -265.85;
        bot.entity.onGround = !airborneHop;
        setPosition(x, airborneHop ? 60.75 : stairYAt(z), z);
      };
      const result = await adapter.actions.walkWaypoints({
        waypoints: [
          { x: -150.5, y: 60, z: -265.6 },
          { x: -150.5, y: 61, z: -266.8 },
        ],
        allowStepUp: true,
        allowStepDown: false,
        maxDurationMs: 3_000,
      });
      assert.equal(result.status, tc.expectStatus, `${tc.label}: ${result.summary}`);
      assert.equal(result.stopReason, tc.expectStop, `${tc.label}: ${result.summary}`);
    });
  }
});

test("movement stops when a required terrain cell is unobserved", async (t) => {
  for (const action of ["moveStep", "walkWaypoints"] as const) {
    const cases = [
      { name: "ahead support", y: 63, z: 1, jump: false },
      ...(action === "walkWaypoints" ? [
        { name: "current feet", y: 64, z: 0, jump: false },
        { name: "ahead feet", y: 64, z: 1, jump: false },
        { name: "landing headroom before crossing the column boundary", y: 66, z: 1, jump: true, startZ: 0.5 },
      ] : []),
      { name: "takeoff headroom", y: 66, z: 0, jump: true },
      { name: "landing feet", y: 65, z: 1, jump: true },
      { name: "landing headroom", y: 66, z: 1, jump: true },
    ];
    for (const { name, y, z, jump, startZ = jump ? 0.75 : 0.5 } of cases) {
      await t.test(`${action}: ${name}`, async (t) => {
        const transport = createActionTransport({
          position: { x: 0.5, y: 64, z: startZ },
          blocks: [
            ...corridor().filter(({ position }) => position.y !== y || position.z !== z),
            ...(jump ? [block("stone", { x: 0, y: 64, z: 1 })] : []),
          ],
        });
        const adapter = createActionAdapter(transport);
        const bot = await startActionAdapter(adapter, transport);
        t.after(() => adapter.shutdown());
        const result = action === "moveStep"
          ? await adapter.actions.moveStep({ direction: "S", distance: 1, allowStepUp: jump, maxDurationMs: 500 })
          : await adapter.actions.walkWaypoints({
              waypoints: [{ x: 0.5, y: jump ? 65 : 64, z: 1.5 }], allowStepUp: jump,
            });
        assert.equal(result.stopReason, "terrain_unknown", result.summary);
        assert.equal(bot.calls.some((call) => call.method === "setControlState" &&
          (call.args[0] === "forward" || call.args[0] === "jump") && call.args[1] === true), false);
      });
    }
  }
});

test("walk_waypoints converges before entering an open doorway after lateral calibration or a turn", async (t) => {
  for (const { name, x, initialSpeed } of [
    { name: "0.01-block calibration", x: 0.49, initialSpeed: 0.06 },
    { name: "0.03-block calibration", x: 0.47, initialSpeed: 0.03 },
    { name: "right-angle turn", x: 0.1, initialSpeed: 0.055 },
  ]) {
    await t.test(name, async (t) => {
      const transport = createActionTransport({
        position: { x, y: 64, z: 0.5 },
        blocks: [
          ...corridor(),
          ...[64, 65].map((y) => block("air", { x: -1, y, z: 0 })),
          ...[64, 65].map((y) => block("oak_door", { x: 0, y, z: 1 }, {
            props: { open: true, facing: "north", hinge: "left", powered: false, half: y === 64 ? "lower" : "upper" },
          })),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.moveSpeed = initialSpeed;
      const setPosition = bot.setPosition.bind(bot);
      const clipPositions: number[] = [];
      let turnX: number | undefined;
      bot.setPosition = (nextX, y, z) => {
        if (z > 0.5 + 1e-6) {
          turnX ??= bot.getPosition().x;
          bot.moveSpeed = 0.08;
        }
        if (z > 0.7 && z < 2.3 && nextX < 0.4875) clipPositions.push(nextX);
        setPosition(nextX, y, z);
      };
      const result = await adapter.actions.walkWaypoints({
        waypoints: [{ x: 0.5, y: 64, z: 0.5 }, { x: 0.5, y: 64, z: 2 }],
        maxDurationMs: 2000,
      });
      assert.equal(result.status, "completed", result.summary);
      assert.deepEqual(result.waypointProgress, { reached: 2, total: 2 });
      assert.ok(turnX !== undefined && turnX >= 0.45, `turned at x=${turnX}`);
      assert.deepEqual(clipPositions, []);
    });
  }
});

test("walk_waypoints refuses an unrequested drop to a lower slab", async (t) => {
  const transport = createActionTransport({
    blocks: [
      ...corridor(),
      block("stone_slab", { x: 0, y: 63, z: 1 }),
    ],
  });
  const adapter = createActionAdapter(transport);
  await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  const result = await adapter.actions.walkWaypoints({
    waypoints: [{ x: 0.5, y: 64, z: 1.5 }], allowStepDown: false, maxDurationMs: 750,
  });
  assert.equal(result.status, "rejected", result.summary);
  assert.equal(result.stopReason, "edge", result.summary);
});
