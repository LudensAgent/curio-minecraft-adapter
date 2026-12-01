import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";

import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
} from "./fixtures/action-owner.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";

const support = { x: 0, y: 63, z: 0 };
const ledge = { x: 1, y: 63, z: 0 };
const bridgingAuthorization =
  'move.explore_toward or move.travel_to with editAuthorization: { place: true, bridgeItems: ["<block>"], maxEdits }';

test("place_cell gives a rear-edge crouch time to reach the placement face", async (t) => {
  for (const { sneak, status, stopReason } of [
    { sneak: true, status: "completed", stopReason: null },
    { sneak: false, status: "rejected", stopReason: "support_face_not_visible" },
  ] as const) {
    await t.test(`sneak=${sneak}`, async (t) => {
      const start = { x: 0.05, y: 64, z: 0.5 };
      const transport = createActionTransport({
        position: start,
        blocks: [block("stone", support), block("air", ledge)],
        items: [{ name: "stone", count: 4, slot: 36 }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      bot.autoMove = false;
      bot.moveSpeed = 0.02;
      let timer: ReturnType<typeof setInterval> | undefined;
      t.after(async () => {
        clearInterval(timer);
        await adapter.shutdown();
      });
      const setControl = bot.setControlState.bind(bot);
      bot.setControlState = (key, pressed) => {
        setControl(key, pressed);
        if (key !== "forward") return;
        clearInterval(timer);
        if (pressed) {
          const startedAt = performance.now();
          timer = setInterval(() => {
            if (!bot.controls.sneak) return;
            const ticks = Math.floor((performance.now() - startedAt) / 20);
            bot.setPosition(start.x + ticks * bot.moveSpeed, start.y, start.z);
          }, 20);
        }
      };

      const result = await adapter.actions.placeCell({ position: ledge, item: "stone", sneak });
      assert.equal(result.status, status, result.summary);
      assert.equal(result.stopReason, stopReason, result.summary);
      assert.equal(bot.getBlock(ledge)?.name, sneak ? "stone" : "air");
      assert.equal(Object.values(bot.controls).some(Boolean), false);
      if (sneak) {
        assert.equal(result.controlState?.releaseConfirmed, true);
      } else {
        assert.deepEqual(bot.getPosition(), start);
        assert.equal(bot.calls.some(({ method }) => method === "setControlState"), false);
      }
    });
  }
});

test("build.apply_batch uses a crouching approach only for an in-reach standing ledge", async (t) => {
  const distantFloor = { x: 6, y: 63, z: 0 };
  for (const row of [
    { name: "omitted sneak", position: ledge, reason: null, crouches: true },
    { name: "explicit false", position: ledge, sneak: false, reason: "support_face_not_visible" },
    {
      name: "outside reach",
      position: distantFloor,
      extraSupport: { ...distantFloor, y: 62 },
      reason: "out_of_reach",
    },
    {
      name: "support below",
      position: ledge,
      extraSupport: { ...ledge, y: 62 },
      reason: null,
    },
    {
      name: "support with a visible side face",
      position: ledge,
      extraSupport: { ...ledge, x: 2 },
      reason: null,
    },
  ] as const) {
    await t.test(row.name, async (t) => {
      const transport = createActionTransport({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: [
          block("stone", support),
          block("air", row.position),
          ...(row.extraSupport === undefined ? [] : [block("stone", row.extraSupport)]),
        ],
        items: [{ name: "stone", count: 4, slot: 36 }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.moveSpeed = 0.11;

      const result = await createMinecraftCapabilities({ body: adapter }).applyBuildBatch({
        steps: [{
          kind: "place",
          position: row.position,
          item: "stone",
          ...(row.sneak === undefined ? {} : { sneak: row.sneak }),
        }],
      });

      assert.equal(result.stopReason, row.reason, result.summary);
      assert.equal(result.completedCount, row.reason === null ? 1 : 0, result.summary);
      assert.equal(bot.getBlock(row.position)?.name, row.reason === null ? "stone" : "air");
      const pressed = bot.calls.filter(({ method, args }) => method === "setControlState" && args[1]);
      assert.deepEqual(pressed.map(({ args }) => args[0]), row.crouches === true ? ["sneak", "forward"] : []);
      if (row.reason === null) {
        assert.equal(result.status, "completed");
      } else {
        assert.equal(result.stepOutcomes[0]?.stopReason, row.reason);
        assert.match(result.summary, /places only within current reach without walking forward along new floor blocks/);
        assert.ok(result.summary.includes(bridgingAuthorization), result.summary);
      }
    });
  }
});

test("block.excavate reports the cap after patching two consecutive open-air floor steps", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    slots: [{ name: "cobblestone", count: 4, slot: 36 }],
    blockAt: (x, y, z) => y <= 58 || (x === 0 && y === 63 && z === 0) ? "netherrack" : "air",
  });
  const movementReceipt = await body.actions.look({ yaw: 0, pitch: 0 });
  body.actions.walkWaypoints = async ({ waypoints }) => {
    const target = waypoints.at(-1);
    assert.ok(target);
    body.setPosition(target);
    return { ...movementReceipt, actionType: "walk_waypoints" };
  };

  const result = await createMinecraftCapabilities({ body, worldGeneration: "generation-1" }).excavate({
    mode: "tunnel",
    direction: "E",
    length: 4,
    authorization: { edit: true },
    floorBlock: { item: "cobblestone" },
  });

  assert.equal(result.status, "partial", result.summary);
  assert.equal(result.stopReason, "open_cavern_ahead", result.summary);
  assert.equal(result.stepsCompleted, 2, result.summary);
  assert.deepEqual(body.calls.filter((call) => call.startsWith("place:")), ["place:1,63,0", "place:2,63,0"]);
  assert.match(result.summary, /tunnel mode patches at most 2 consecutive open-air floor steps/);
  assert.ok(result.summary.includes(bridgingAuthorization), result.summary);
});

