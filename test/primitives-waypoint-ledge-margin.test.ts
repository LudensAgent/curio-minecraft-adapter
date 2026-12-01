import assert from "node:assert/strict";
import test from "node:test";

import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

function observedTerrain(floor: readonly (readonly [number, number, number])[]) {
  const supports = new Set(floor.map(([x, y, z]) => `${x},${y},${z}`));
  const xs = floor.map(([x]) => x);
  const minX = Math.min(...xs) - 1;
  const zs = floor.map(([, , z]) => z);
  const minZ = Math.min(...zs) - 1;
  return Array.from({ length: Math.max(...xs) - minX + 2 }, (_, i) =>
    Array.from({ length: Math.max(...zs) - minZ + 2 }, (_, j) =>
      [53, 54, 55, 56, 57, 58, 59].map((y) => {
        const x = minX + i;
        const z = minZ + j;
        return block(supports.has(`${x},${y},${z}`) ? "cobblestone" : "air", { x, y, z });
      })
    ).flat()
  ).flat();
}

test("walk_waypoints requires meaningful adjacent support while staying grounded", async (t) => {
  const strip = observedTerrain([[0, 55, 0], [0, 55, 1], [0, 55, 2], [0, 55, 3]]);
  const cases = [
    {
      label: "Nether Fortress route across the two missing cobblestone cells",
      start: { x: -176.15, y: 56, z: -236.74 },
      waypoints: [
        { x: -175.15, y: 56, z: -235.74 },
        { x: -176.15, y: 56, z: -235.74 },
        { x: -177.15, y: 57, z: -235.74 },
      ],
      blocks: observedTerrain([
        [-177, 55, -237], [-176, 55, -237], [-175, 55, -236],
        [-174, 55, -235], [-178, 56, -236],
      ]),
      stopReason: "edge",
    },
    ...[
      {
        label: "stepping off solid ground onto 4 cm of adjacent overlap is rejected",
        start: { x: 0.85, y: 56, z: 0.8 },
        waypoints: [{ x: 1.26, y: 56, z: 2.2 }],
        stopReason: "edge",
      },
      {
        label: "stepping off solid ground onto 25 cm of adjacent overlap completes",
        start: { x: 0.85, y: 56, z: 0.8 },
        waypoints: [{ x: 1.05, y: 56, z: 2.2 }],
        stopReason: null,
      },
    ].map(({ label, start, waypoints, stopReason }) => ({
      label,
      start,
      waypoints,
      blocks: strip,
      stopReason,
    })),
  ];

  for (const { label, start, waypoints, blocks, stopReason } of cases) {
    await t.test(label, async (t) => {
      const transport = createActionTransport({ dimension: "the_nether", position: start, blocks });
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.moveSpeed = 0.16;

      const result = await adapter.actions.walkWaypoints({ waypoints, allowStepUp: true, maxDurationMs: 1800 });

      assert.equal(result.stopReason, stopReason, result.summary);
      assert.equal(bot.getPosition().y, 56, result.summary);
      assert.equal(bot.entity.onGround, true, result.summary);
      if (stopReason === null) {
        assert.equal(result.status, "completed", result.summary);
        assert.deepEqual(result.waypointProgress, { reached: 1, total: 1 });
      }
    });
  }
});

test("walk_waypoints crouches and reaches sharp bridge corners before turning", async (t) => {
  const cases = [
    {
      label: "90-degree turn with an exposed outgoing margin",
      start: { x: 0.5, y: 56, z: 0.82 },
      corner: { x: 0.5, y: 56, z: 1.82 },
      exit: { x: 1.8, y: 56, z: 1.82 },
      floor: [[0, 55, 0], [0, 55, 1], [0, 55, 2], [1, 55, 1]],
      turnSign: 1,
    },
    {
      label: "135-degree turn with an exposed drift path",
      start: { x: 0.65, y: 56, z: 0.67 },
      corner: { x: 1.65, y: 56, z: 1.67 },
      exit: { x: -0.15, y: 56, z: 1.67 },
      floor: [[0, 55, 0], [0, 55, 1], [1, 55, 1], [1, 55, 2], [2, 55, 2], [-1, 55, 1]],
      turnSign: -1,
    },
  ] as const;

  for (const { label, start, corner, exit, floor, turnSign } of cases) {
    await t.test(label, async (t) => {
      // Each incoming heading continues over cobblestone. Open air lies
      // outside the turn, either beside the outgoing arm or in the drift path.
      const transport = createActionTransport({ position: start, blocks: observedTerrain(floor) });
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.moveSpeed = 0.08;
      let crouchedOnApproach = false;
      let firstTurn: ReturnType<typeof bot.getPosition> | undefined;
      const setControlState = bot.setControlState.bind(bot);
      bot.setControlState = (key, pressed) => {
        if (key === "sneak" && pressed && bot.controls.forward && !firstTurn) crouchedOnApproach = true;
        setControlState(key, pressed);
      };
      const look = bot.look.bind(bot);
      bot.look = (yaw, pitch, force) => {
        if (-Math.sin(yaw) * turnSign > 0.5) firstTurn ??= bot.getPosition();
        return look(yaw, pitch, force);
      };

      const result = await adapter.actions.walkWaypoints({ waypoints: [corner, exit], maxDurationMs: 3000 });

      assert.equal(result.status, "completed", result.summary);
      assert.ok(firstTurn, `no outgoing heading: ${result.summary}`);
      assert.ok(Math.hypot(firstTurn.x - corner.x, firstTurn.z - corner.z) <= 0.08,
        `turned before reaching the corner at ${JSON.stringify(firstTurn)}`);
      assert.equal(crouchedOnApproach, true, "expected sneak while moving toward the corner");
      assert.equal(bot.entity.onGround, true, result.summary);
    });
  }
});

test("walk_waypoints stops on an airborne slip during a flat segment with step-up enabled", async (t) => {
  const start = { x: 0.2, y: 56, z: 0.5 };
  const slip = { x: 1.4, y: 55.2, z: 0.5 };
  const transport = createActionTransport({
    position: start,
    blocks: observedTerrain([[0, 55, 0], [1, 54, 0], [3, 56, 0]]),
  });
  const adapter = createActionAdapter(transport);
  t.after(() => adapter.shutdown());
  const bot = await startActionAdapter(adapter, transport);
  bot.autoMove = false;
  const setControlState = bot.setControlState.bind(bot);
  bot.setControlState = (key, pressed) => {
    setControlState(key, pressed);
    if (key === "forward" && pressed) {
      // The transport reports the bot below the planned floor, with a lower
      // lip beneath it and open air ahead on the same flat segment.
      bot.setPosition(slip.x, slip.y, slip.z);
      bot.entity.onGround = false;
    }
  };

  const result = await adapter.actions.walkWaypoints({
    waypoints: [{ x: 2.16, y: 56, z: 0.5 }, { x: 3.5, y: 57, z: 0.5 }],
    allowStepUp: true,
    maxDurationMs: 1000,
  });

  assert.equal(result.stopReason, "edge", result.summary);
  assert.deepEqual(result.waypointProgress, { reached: 0, total: 2 });
  assert.deepEqual(bot.getPosition(), slip);
  assert.equal(bot.calls.some(({ method, args }) =>
    method === "setControlState" && args[0] === "jump" && args[1] === true), false, result.summary);
  assert.equal(bot.controls.forward, false);
});
