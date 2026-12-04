import assert from "node:assert/strict";
import test from "node:test";

import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

function column(x: number, z: number, floorY: number) {
  return [
    block("stone", { x, y: floorY, z }),
    ...Array.from({ length: 67 - floorY }, (_, i) => block("air", { x, y: floorY + i + 1, z })),
  ];
}

test("land movement refuses submerged landings but can cross the dry top of a waterlogged slab", async (t) => {
  const cases = [
    ...["seagrass", "tall_seagrass", "kelp", "kelp_plant", "flowing_water", "flowing_lava"].map((name) => ({
      label: name, landingY: 63, block: block(name, { x: 1, y: 63, z: 0 }, { boundingBox: "empty" }),
    })),
    ...[true, "true"].map((waterlogged) => ({
      label: `bottom slab (waterlogged ${typeof waterlogged})`, landingY: 63.5,
      block: block("oak_slab", { x: 1, y: 63, z: 0 }, { props: { type: "bottom", waterlogged } }),
    })),
    {
      label: "dry top slab", landingY: 64,
      block: block("oak_slab", { x: 1, y: 63, z: 0 }, { props: { type: "top", waterlogged: true } }),
    },
  ];

  for (const row of cases) {
    for (const action of ["move_step", "walk_waypoints"] as const) {
      await t.test(`${action}: ${row.label}`, async (t) => {
        const start = { x: 0.75, y: 64, z: 0.5 };
        const dry = row.landingY === 64;
        const transport = createActionTransport({
          position: start,
          blocks: [
            ...column(0, 0, 63),
            ...column(1, 0, 62),
            ...column(2, 0, dry ? 63 : 62),
            row.block,
          ],
        });
        const adapter = createActionAdapter(transport);
        t.after(() => adapter.shutdown());
        const bot = await startActionAdapter(adapter, transport);
        bot.moveSpeed = 0.1;
        const result = action === "move_step"
          ? await adapter.actions.moveStep({ direction: "E", distance: 0.8, maxDurationMs: 1500 })
          : await adapter.actions.walkWaypoints({
              waypoints: [{ x: 1.55, y: row.landingY, z: 0.5 }],
              allowStepDown: true,
              maxDurationMs: 1500,
            });

        assert.equal(result.stopReason, dry ? null : "edge", result.summary);
        if (dry) {
          assert.equal(result.status, "completed", result.summary);
          assert.ok(bot.getPosition().x >= 1.4, result.summary);
        } else {
          assert.deepEqual(bot.getPosition(), start, result.summary);
          assert.equal(bot.calls.some(({ method, args }) =>
            method === "setControlState" && args[0] === "forward" && args[1] === true), false, result.summary);
        }
      });
    }
  }
});

test("walk_waypoints crouches when stopping or turning at an aquatic rim with step-down enabled", async (t) => {
  for (const { plant, turn } of [
    { plant: "seagrass", turn: false },
    { plant: "tall_seagrass", turn: false },
    { plant: "seagrass", turn: true },
    { plant: "tall_seagrass", turn: true },
  ]) {
    await t.test(`${turn ? "turn" : "stop"} before ${plant}`, async (t) => {
      const ledge = { x: 0.5, y: 64, z: 1.6 };
      const transport = createActionTransport({
        position: { x: 0.5, y: 64, z: 1.1 },
        blocks: [
          ...column(0, 0, 63),
          ...column(0, 1, 63),
          ...column(1, 1, 62),
          ...column(0, 2, 62),
          block(plant, { x: 0, y: 63, z: 2 }, { boundingBox: "empty" }),
        ],
      });
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.moveSpeed = 0.1;
      const descent = setInterval(() => {
        const { x, y, z } = bot.getPosition();
        if (x >= 1.3 && y === 64) bot.setPosition(x, 63, z);
      }, 10);
      t.after(() => clearInterval(descent));
      let firstSneak: ReturnType<typeof bot.getPosition> | undefined;
      const setControl = bot.setControlState.bind(bot);
      bot.setControlState = (key, pressed) => {
        if (key === "sneak" && pressed) firstSneak ??= { ...bot.getPosition() };
        setControl(key, pressed);
      };

      const result = await adapter.actions.walkWaypoints({
        waypoints: turn ? [ledge, { x: 1.5, y: 63, z: 1.6 }] : [ledge],
        allowStepDown: true,
        maxDurationMs: 2500,
      });

      assert.equal(result.status, "completed", result.summary);
      assert.ok(firstSneak && firstSneak.x === 0.5 && firstSneak.z < ledge.z,
        `expected sneak during the ledge approach, observed ${JSON.stringify(firstSneak)}`);
      assert.equal(bot.controls.sneak, false);
    });
  }
});


test("place_cell keeps crouching until a cliff-rim placement is confirmed or the body retreats", async (t) => {
  for (const row of [
    { mode: "delayed update", status: "completed", reason: null, retreat: false },
    { mode: "no update", status: "unknown", reason: "place_unconfirmed", retreat: true },
    { mode: "SDK rejection", status: "failed", reason: "sdk_error", retreat: true },
    { mode: "stale target", status: "failed", reason: "stale_target", retreat: true },
    { mode: "cancelled readback", status: "cancelled", reason: "aborted", retreat: false },
  ] as const) {
    await t.test(row.mode, async (t) => {
      const ledge = { x: 1, y: 63, z: 0 };
      const transport = createActionTransport({
        blocks: [...column(0, 0, 63), ...column(1, 0, 60)],
        items: [{ name: "stone", count: 4, slot: 36 }],
      });
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.autoMove = false;
      const controller = new AbortController();
      const timers: ReturnType<typeof setTimeout>[] = [];
      t.after(() => timers.forEach(clearTimeout));

      let retreatWithSneak = false;
      let release: { x: number; block: string | undefined; moving: boolean; movementKeysHeld: boolean } | undefined;
      const velocity = { x: 0, y: 0, z: 0 };
      bot.entity.velocity = velocity;
      const setControl = bot.setControlState.bind(bot);
      bot.setControlState = (key, pressed) => {
        if (key === "forward" && pressed) bot.setPosition(1.2, 64, 0.5);
        if (key === "forward" && !pressed && row.mode === "stale target") {
          bot.setBlock(block("dirt", ledge));
        }
        if (key === "back" && pressed) retreatWithSneak = bot.controls.sneak === true;
        if (key === "sneak" && !pressed) {
          release ??= {
            x: bot.getPosition().x,
            block: bot.getBlock(ledge)?.name,
            moving: velocity.x !== 0,
            movementKeysHeld: Boolean(bot.controls.forward || bot.controls.back),
          };
        }
        setControl(key, pressed);
      };
      const physics = setInterval(() => {
        if (!bot.controls.back || !bot.controls.sneak) return;
        const { x, y, z } = bot.getPosition();
        const yaw = Number(bot.entity.yaw);
        bot.setPosition(x + Math.sin(yaw) * 0.09, y, z + Math.cos(yaw) * 0.09);
      }, 20);
      t.after(() => clearInterval(physics));

      const placeBlock = bot.placeBlock.bind(bot);
      bot.placeBlock = async (support, face) => {
        assert.equal(bot.controls.sneak, true);
        assert.equal(bot.controls.forward, false);
        assert.equal(bot.getPosition().x, 1.2);
        // The SDK turns back to face the support before sending the placement.
        bot.entity.yaw = Math.PI / 2;
        if (row.mode === "delayed update") {
          velocity.x = 0.08;
          timers.push(setTimeout(() => {
            void placeBlock(support, face);
            timers.push(setTimeout(() => { velocity.x = 0; }, 50));
          }, 80));
        } else if (row.mode === "cancelled readback") {
          timers.push(setTimeout(() => controller.abort(), 60));
        } else {
          bot.placeChangesBlock = false;
          bot.placeThrows = row.mode === "SDK rejection";
          await placeBlock(support, face);
        }
      };

      const result = await adapter.actions.placeCell({
        position: ledge, item: "stone", sneak: true, signal: controller.signal,
      });

      assert.equal(result.status, row.status, result.summary);
      assert.equal(result.stopReason, row.reason, result.summary);
      assert.equal(result.controlState?.releaseConfirmed, true);
      assert.ok(release, "sneak release was not observed");
      assert.equal(retreatWithSneak, row.retreat, "unexpected back movement while crouched");
      assert.equal(release.movementKeysHeld, false, "sneak released while a movement key was held");
      if (row.mode === "delayed update") {
        assert.equal(release.block, "stone", "sneak released before the world confirmed the placement");
        assert.equal(release.moving, false, "sneak released with residual horizontal speed");
      }
      if (row.retreat) assert.ok(release.x <= 0.88, `sneak released at x=${release.x}, outside the safe stance`);
      assert.equal(Object.values(bot.controls).some(Boolean), false);
    });
  }
});


test("land movement reports water at the feet when the SDK flag is false", async (t) => {
  const waterCell = { x: 0, y: 63, z: 0 };
  for (const row of [
    { block: block("seagrass", waterCell, { boundingBox: "empty" }), feetY: 63 },
    { block: block("flowing_water", waterCell, { boundingBox: "empty" }), feetY: 63 },
    { block: block("oak_slab", waterCell, { props: { type: "bottom", waterlogged: true } }), feetY: 63.5 },
  ]) {
    await t.test(row.block.name, async (t) => {
      const transport = createActionTransport({
        position: { x: 0.75, y: row.feetY, z: 0.5 },
        onGround: false,
        blocks: [...column(0, 0, 62), ...column(1, 0, 59), row.block],
      });
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.entity.isInWater = false;
      bot.entity.velocity = { x: 0, y: -0.2, z: 0 };

      const step = await adapter.actions.moveStep({ direction: "E", distance: 0.8 });
      assert.equal(step.stopReason, "not_grounded", step.summary);
      assert.match(step.summary, /body is in water/);

      bot.entity.onGround = true;
      const walk = await adapter.actions.walkWaypoints({
        waypoints: [{ x: 1.55, y: row.feetY, z: 0.5 }],
        allowStepDown: true,
      });
      assert.equal(walk.stopReason, "edge", walk.summary);
      assert.match(walk.summary, /body is in water/);
    });
  }
});

test("water-blocked land hint is concise and names move.swim, boat and bridging up front", async (t) => {
  const waterCell = { x: 0, y: 63, z: 0 };
  const transport = createActionTransport({
    position: { x: 0.75, y: 63, z: 0.5 },
    onGround: false,
    blocks: [
      ...column(0, 0, 62),
      ...column(1, 0, 59),
      block("flowing_water", waterCell, { boundingBox: "empty" }),
    ],
  });
  const adapter = createActionAdapter(transport);
  t.after(() => adapter.shutdown());
  const bot = await startActionAdapter(adapter, transport);
  bot.entity.isInWater = false;
  bot.entity.velocity = { x: 0, y: -0.2, z: 0 };

  const step = await adapter.actions.moveStep({ direction: "E", distance: 0.8 });
  assert.equal(step.stopReason, "not_grounded", step.summary);
  for (const summary of [step.summary]) {
    assert.match(summary, /body is in water/);
    assert.match(summary, /move\.swim/);
    assert.match(summary, /boat: item\.use \+ vehicle\.mount \+ vehicle\.drive/);
    assert.match(summary, /bridging/);
    const hintStart = summary.indexOf("body is in water");
    const driveIndex = summary.indexOf("vehicle.drive");
    assert.ok(hintStart >= 0 && driveIndex >= 0 && driveIndex - hintStart < 120, summary);
  }

  bot.entity.onGround = true;
  const walk = await adapter.actions.walkWaypoints({
    waypoints: [{ x: 1.55, y: 63, z: 0.5 }],
    allowStepDown: true,
  });
  assert.equal(walk.stopReason, "edge", walk.summary);
  assert.match(walk.summary, /body is in water/);
  assert.match(walk.summary, /move\.swim/);
  assert.match(walk.summary, /boat: item\.use \+ vehicle\.mount \+ vehicle\.drive/);
  assert.match(walk.summary, /bridging/);
  const hintStart = walk.summary.indexOf("body is in water");
  const driveIndex = walk.summary.indexOf("vehicle.drive");
  assert.ok(hintStart >= 0 && driveIndex >= 0 && driveIndex - hintStart < 120, walk.summary);
});
