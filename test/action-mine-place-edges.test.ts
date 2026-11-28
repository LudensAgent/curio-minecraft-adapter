import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Vec3 } from "vec3";

import {
  block,
  createActionAdapter,
  createActionTransport,
  methods,
  startActionAdapter,
  type FakeBlock,
} from "./fixtures/action-owner.ts";

const TARGET = { x: 2, y: 63, z: 0 };
const SUPPORT = { x: 0, y: 64, z: 0 };
const PLACE_TARGET = { x: 1, y: 64, z: 0 };

function mineTransport() {
  return createActionTransport({
    blocks: [block("stone", TARGET), block("stone", { x: 0, y: 63, z: 0 })],
    items: [{ name: "iron_pickaxe", count: 1, slot: 38 }],
  });
}

test("mine_cell rejects every out-of-bound input before touching the world", async () => {
  const cases = [
    { request: { position: TARGET, timeoutMs: 31_000 }, reason: "invalid_input" },
    { request: { position: TARGET, expectedBlock: "" }, reason: "invalid_input" },
    { request: { position: TARGET, expectedStateId: -1 }, reason: "invalid_input" },
    { request: { position: TARGET, tool: { item: "" } }, reason: "invalid_input" },
    { request: { position: TARGET, tool: { item: "iron_pickaxe", inventorySlot: 99 } }, reason: "invalid_input" },
  ] as const;

  for (const item of cases) {
    const transport = mineTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.mineCell(item.request as never);
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, item.reason);
    assert.equal(methods(bot).includes("dig"), false);
    await adapter.shutdown();
  }
});

test("mine_cell treats an unreadable world or reach check as a rejection, not a retry", async (t) => {
  await t.test("block read throws", async () => {
    const transport = mineTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.blockAt = () => {
      throw new Error("world broken");
    };
    const result = await adapter.actions.mineCell({ position: TARGET });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "target_unreadable");
    assert.equal(methods(bot).includes("dig"), false);
    await adapter.shutdown();
  });

  await t.test("reach check throws", async () => {
    const transport = mineTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.canDigBlock = () => {
      throw new Error("reach broken");
    };
    const result = await adapter.actions.mineCell({ position: TARGET });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "reach_unverified");
    assert.equal(methods(bot).includes("dig"), false);
    await adapter.shutdown();
  });

  await t.test("matching expected state proceeds", async () => {
    const transport = createActionTransport({
      blocks: [block("stone", TARGET, { stateId: 5 }), block("stone", { x: 0, y: 63, z: 0 })],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.mineCell({
      position: TARGET,
      expectedBlock: "stone",
      expectedStateId: 5,
    });
    assert.equal(result.status, "completed");
    await adapter.shutdown();
  });
});

test("mine_cell reports SDK errors and unreadable aftermath without claiming success", async (t) => {
  await t.test("dig throws with no observed change", async () => {
    const transport = mineTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.digThrows = true;
    const result = await adapter.actions.mineCell({ position: TARGET });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "sdk_error");
    assert.equal(result.sdkOutcome, "threw");
    assert.equal(bot.getBlock(TARGET)?.name, "stone");
    await adapter.shutdown();
  });

  await t.test("readback becomes unavailable after the dig", async () => {
    const transport = mineTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const original = bot.blockAt.bind(bot);
    let targetReads = 0;
    bot.blockAt = (position: { x: number; y: number; z: number }) => {
      if (position.x === TARGET.x && position.y === TARGET.y && position.z === TARGET.z) {
        targetReads += 1;
        if (targetReads > 2) throw new Error("world gone");
      }
      return original(position);
    };
    const result = await adapter.actions.mineCell({ position: TARGET });
    assert.equal(result.status, "unknown");
    assert.equal(result.effectsKnown, false);
    assert.equal(result.attribution, "unknown");
    await adapter.shutdown();
  });
});

function placeTransport() {
  return createActionTransport({
    position: { x: 2.5, y: 64, z: 0.5 },
    blocks: [block("stone", SUPPORT), block("air", PLACE_TARGET, { boundingBox: "empty", diggable: false })],
    items: [{ name: "stone", count: 4, slot: 36 }],
  });
}

test("place_cell rejects malformed slots and unreadable target/support/inventory", async (t) => {
  await t.test("slot bound", async () => {
    const transport = placeTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.placeCell({
      position: PLACE_TARGET,
      item: "stone",
      support: SUPPORT,
      face: "east",
      inventorySlot: 99,
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "invalid_input");
    await adapter.shutdown();
  });

  await t.test("empty expected block", async () => {
    const transport = placeTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.placeCell({
      position: PLACE_TARGET,
      item: "stone",
      support: SUPPORT,
      face: "east",
      expectedPlacedBlock: "",
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "invalid_input");
    await adapter.shutdown();
  });

  await t.test("target read throws", async () => {
    const transport = placeTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.blockAt = () => {
      throw new Error("world broken");
    };
    const result = await adapter.actions.placeCell({
      position: PLACE_TARGET,
      item: "stone",
      support: SUPPORT,
      face: "east",
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "target_unreadable");
    await adapter.shutdown();
  });

  await t.test("support read throws", async () => {
    const transport = placeTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const original = bot.blockAt.bind(bot);
    bot.blockAt = (position: { x: number; y: number; z: number }) => {
      if (position.x === SUPPORT.x && position.y === SUPPORT.y && position.z === SUPPORT.z) {
        throw new Error("support broken");
      }
      return original(position);
    };
    const result = await adapter.actions.placeCell({
      position: PLACE_TARGET,
      item: "stone",
      support: SUPPORT,
      face: "east",
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "support_unreadable");
    await adapter.shutdown();
  });

  await t.test("inventory unreadable", async () => {
    const transport = placeTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.inventory.items = () => {
      throw new Error("inventory broken");
    };
    const result = await adapter.actions.placeCell({
      position: PLACE_TARGET,
      item: "stone",
      support: SUPPORT,
      face: "east",
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "inventory_unreadable");
    await adapter.shutdown();
  });
});

test("place_cell reports equip and placement failures as failures, not success", async (t) => {
  await t.test("equip not confirmed", async () => {
    const transport = placeTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.heldItem = null;
    bot.failEquip = true;
    const result = await adapter.actions.placeCell({
      position: PLACE_TARGET,
      item: "stone",
      inventorySlot: 36,
      support: SUPPORT,
      face: "east",
    });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "item_equip_unconfirmed");
    assert.equal(methods(bot).includes("placeBlock"), false);
    await adapter.shutdown();
  });

  await t.test("fungible identical stacks succeed without explicit slot, while distinct stacks require inventorySlot", async () => {
    const uniqueTransport = placeTransport();
    const uniqueAdapter = createActionAdapter(uniqueTransport);
    const uniqueBot = await startActionAdapter(uniqueAdapter, uniqueTransport);
    uniqueBot.heldItem = null;
    const uniqueResult = await uniqueAdapter.actions.placeCell({
      position: PLACE_TARGET,
      item: "stone",
      support: SUPPORT,
      face: "east",
    });
    assert.equal(uniqueResult.status, "completed");
    assert.equal(methods(uniqueBot).includes("equip"), true);
    assert.equal(methods(uniqueBot).includes("placeBlock"), true);
    await uniqueAdapter.shutdown();

    const fungibleTransport = createActionTransport({
      position: { x: 2.5, y: 64, z: 0.5 },
      blocks: [
        block("stone", SUPPORT),
        block("air", PLACE_TARGET, { boundingBox: "empty" }),
        block("stone", { x: 0, y: 63, z: 0 }),
      ],
      items: [
        { name: "stone", count: 8, slot: 36 },
        { name: "stone", count: 8, slot: 37 },
      ],
    });
    const fungibleAdapter = createActionAdapter(fungibleTransport);
    const fungibleBot = await startActionAdapter(fungibleAdapter, fungibleTransport);
    fungibleBot.heldItem = null;
    const fungibleResult = await fungibleAdapter.actions.placeCell({
      position: PLACE_TARGET,
      item: "stone",
      support: SUPPORT,
      face: "east",
    });
    assert.equal(fungibleResult.status, "completed", fungibleResult.summary);
    assert.equal(methods(fungibleBot).includes("placeBlock"), true);
    await fungibleAdapter.shutdown();

    const distinctTransport = createActionTransport({
      position: { x: 2.5, y: 64, z: 0.5 },
      blocks: [
        block("stone", SUPPORT),
        block("air", PLACE_TARGET, { boundingBox: "empty" }),
        block("stone", { x: 0, y: 63, z: 0 }),
      ],
      items: [
        { name: "stone", count: 8, slot: 36, metadata: 1 },
        { name: "stone", count: 8, slot: 37, metadata: 2 },
      ],
    });
    const distinctAdapter = createActionAdapter(distinctTransport);
    const distinctBot = await startActionAdapter(distinctAdapter, distinctTransport);
    distinctBot.heldItem = null;
    const distinctResult = await distinctAdapter.actions.placeCell({
      position: PLACE_TARGET,
      item: "stone",
      support: SUPPORT,
      face: "east",
    });
    assert.equal(distinctResult.status, "rejected");
    assert.equal(distinctResult.stopReason, "inventory_slot_required");
    assert.equal(methods(distinctBot).includes("equip"), false);
    assert.equal(methods(distinctBot).includes("placeBlock"), false);
    await distinctAdapter.shutdown();
  });

  await t.test("place throws", async () => {
    const transport = placeTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.placeThrows = true;
    const result = await adapter.actions.placeCell({
      position: PLACE_TARGET,
      item: "stone",
      support: SUPPORT,
      face: "east",
      inventorySlot: 36,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "sdk_error");
    assert.equal(bot.getBlock(PLACE_TARGET)?.name, "air");
    await adapter.shutdown();
  });

  await t.test("readback unavailable after placement", async () => {
    const transport = placeTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const original = bot.blockAt.bind(bot);
    bot.blockAt = (position: { x: number; y: number; z: number }) => {
      if (
        position.x === PLACE_TARGET.x &&
        position.y === PLACE_TARGET.y &&
        position.z === PLACE_TARGET.z &&
        methods(bot).includes("placeBlock")
      ) {
        throw new Error("world gone");
      }
      return original(position);
    };
    const result = await adapter.actions.placeCell({
      position: PLACE_TARGET,
      item: "stone",
      support: SUPPORT,
      face: "east",
      inventorySlot: 36,
    });
    assert.equal(result.status, "unknown");
    assert.equal(result.effectsKnown, false);
    await adapter.shutdown();
  });
});

test("pillar_step aims at the support face before each jump and places above it", async (t) => {
  const feet = { x: 219, y: 76, z: -158 };
  const stance = { x: 219.5, y: 76, z: -157.2 };
  for (const scenario of [
    { name: "off-center aim and Mineflayer placement at full clearance" },
    { name: "angular look and placeBlock on a legacy transport", legacy: true },
    { name: "a transport exposes only the placement-with-options method", optionsOnly: true },
    { name: "a low jump starts descending while the feet still clear the target", finalY: 77.02 },
    { name: "a low jump holds 1.05 blocks of clearance for 80 ms", finalY: 77.05, earliestMs: 140 },
    { name: "the first descending sample already overlaps the target", finalY: 76.98, missedWindow: true,
      timeoutMs: 300, status: "cancelled", reason: "timeout" },
    { name: "two server refusals followed by a confirmed placement", refusals: 2, attempts: 3 },
    { name: "a third server refusal exhausts the step", refusals: 3, attempts: 3, status: "failed", reason: "sdk_error" },
    { name: "SDK returns without a block update", unchanged: true, attempts: 3, status: "failed", reason: "place_unconfirmed" },
    { name: "cancellation after a refusal stops the next attempt", refusals: 1, cancel: true, status: "cancelled", reason: "aborted" },
    { name: "the action deadline expires before retry", refusals: 1, timeoutMs: 300, status: "cancelled", reason: "timeout" },
  ]) {
    await t.test(scenario.name, async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
      const transport = createActionTransport({
        position: stance,
        blocks: [
          block("stone", { ...feet, y: 75 }),
          block("air", feet, { boundingBox: "empty" }),
          block("air", { ...feet, y: 78 }, { boundingBox: "empty" }),
        ],
        items: [{ name: "cobblestone", count: 3, slot: 36 }],
      });
      const adapter = createActionAdapter(transport, { now: () => Date.now() });
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.setQuickBarSlot(0);
      bot.placeChangesBlock = !scenario.unchanged;
      const controller = new AbortController();
      if (!scenario.legacy) {
        Object.assign(bot, {
          async lookAt(point: Vec3, force?: boolean) {
            await new Promise<void>(resolve => setTimeout(resolve, 30));
            bot.calls.push({ method: "lookAt", args: [point, force] });
          },
        });
      }
      let jumpAt = 0;
      const setControl = bot.setControlState.bind(bot);
      bot.setControlState = (key, pressed) => {
        setControl(key, pressed);
        if (key === "jump") {
          bot.entity.onGround = !pressed;
          if (pressed) jumpAt = Date.now();
          const landedY = bot.getBlock(feet)?.name === "cobblestone" ? 77 : 76;
          bot.setPosition(stance.x, pressed ? 76.42 : landedY, stance.z);
        }
      };
      const place = bot.placeBlock.bind(bot);
      let refusals = scenario.refusals ?? 0;
      const send = async (reference: FakeBlock, face: FakeBlock["position"], options?: Record<string, unknown>) => {
        bot.calls.push({
          method: "send",
          args: [reference.position, face, options, bot.getPosition().y, Date.now() - jumpAt],
        });
        if (refusals > 0) {
          refusals--;
          if (scenario.cancel) setTimeout(() => controller.abort(), 15);
          throw new Error("Server refused to place cobblestone at (219, 76, -158): the block is still air");
        }
        return place(reference, face);
      };
      if (scenario.legacy) bot.placeBlock = (reference, face) => send(reference, face);
      else Object.assign(bot, { _placeBlockWithOptions: send });
      if (scenario.optionsOnly) Object.assign(bot, { placeBlock: undefined });

      const timeoutMs = scenario.timeoutMs ?? 3_000;
      const finalY = scenario.finalY ?? 77.12;
      const earliestMs = scenario.earliestMs ?? 105;
      let settled = false;
      const action = adapter.actions.pillarStep!({ item: "cobblestone", timeoutMs, signal: controller.signal })
        .finally(() => { settled = true; });
      for (let elapsed = 0; !settled && elapsed <= timeoutMs; elapsed += 15) {
        await nextTurn();
        if (bot.getControlState("jump")) {
          const age = Date.now() + 15 - jumpAt;
          if (age === 60) bot.setPosition(stance.x, 77.05, stance.z);
          if (age === 105) bot.setPosition(stance.x, finalY, stance.z);
        }
        t.mock.timers.tick(15);
      }

      const result = await action;
      assert.equal(result.status, scenario.status ?? "completed", result.summary);
      assert.equal(result.stopReason, scenario.reason ?? null, result.summary);
      assert.equal(result.observedOutcome, scenario.reason ? "not_observed" : "confirmed");
      assert.equal(bot.getBlock(feet)?.name, scenario.reason ? "air" : "cobblestone");
      assert.equal(bot.heldItem?.count, scenario.reason ? 3 : 2);
      assert.equal(bot.getControlState("jump"), false);
      if (scenario.reason === "sdk_error") assert.match(result.summary, /the block is still air/);
      if (scenario.missedWindow) assert.equal(result.sdkOutcome, "not_invoked");
      const calls = bot.calls.filter(({ method, args }) =>
        method === "lookAt" || method === "look" || method === "send" ||
        (method === "setControlState" && args[0] === "jump" && args[1] === true)
      );
      const attempt = [scenario.legacy ? "look" : "lookAt", "setControlState"];
      if (!scenario.missedWindow) attempt.push("send");
      assert.deepEqual(
        calls.map(call => call.method),
        Array.from({ length: scenario.attempts ?? 1 }, () => attempt).flat()
      );
      for (const { method, args } of calls) {
        if (method === "lookAt") {
          assert.deepEqual(args, [new Vec3(219.5, 76, -157.5), true]);
        } else if (method === "look") {
          const [yaw, pitch, force] = args;
          assert.ok(typeof yaw === "number" && Math.abs(yaw) < 1e-9);
          assert.ok(typeof pitch === "number" && Math.abs(pitch + 1.38768551) < 1e-8);
          assert.equal(force, true);
        } else if (method === "send") {
          const [support, face, options, height, elapsed] = args;
          assert.deepEqual(support, { ...feet, y: 75 });
          assert.deepEqual(face, new Vec3(0, 1, 0));
          assert.deepEqual(options, scenario.legacy ? undefined : { swingArm: "right", forceLook: "ignore" });
          assert.equal(height, finalY);
          assert.ok(
            typeof elapsed === "number" && elapsed >= earliestMs && elapsed < earliestMs + 15,
            `sent ${elapsed} ms after takeoff`
          );
        }
      }
    });
  }
});

test("pillar_step rejects a transport without either placement method before jumping", async (t) => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  Object.assign(bot, { placeBlock: undefined });
  const result = await adapter.actions.pillarStep!({ item: "cobblestone" });
  assert.equal(result.status, "rejected");
  assert.equal(result.stopReason, "unsupported");
  assert.equal(result.startedAt, null);
  assert.equal(bot.getControlState("jump"), false);
});

test("pillar_step rejects adjacent corner ceiling overhang before jumping", async () => {
  const transport = createActionTransport({
    position: { x: 0.85, y: 64, z: 0.5 },
    blocks: [
      block("stone", { x: 0, y: 63, z: 0 }),
      block("air", { x: 0, y: 64, z: 0 }, { boundingBox: "empty" }),
      block("air", { x: 0, y: 65, z: 0 }, { boundingBox: "empty" }),
      block("air", { x: 0, y: 66, z: 0 }, { boundingBox: "empty" }),
      block("diorite", { x: 1, y: 66, z: 0 }),
    ],
    items: [{ name: "cobblestone", count: 8, slot: 36 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  assert.ok(adapter.actions.pillarStep);
  const result = await adapter.actions.pillarStep({
    item: "cobblestone",
    inventorySlot: 36,
  });
  assert.equal(result.status, "rejected");
  assert.equal(result.stopReason, "headroom_blocked");
  assert.match(result.summary, /headroom corner \(1,66,0\) is blocked by diorite/);
  assert.equal(methods(bot).includes("placeBlock"), false);
  await adapter.shutdown();
});

test("pillar_step rejects a flush ceiling edge before dispatching a jump or placement", async (t) => {
  const transport = createActionTransport({
    position: { x: 0.7, y: 64, z: 0.5 },
    blocks: [
      block("stone", { x: 0, y: 63, z: 0 }),
      block("air", { x: 0, y: 64, z: 0 }, { boundingBox: "empty" }),
      block("air", { x: 0, y: 66, z: 0 }, { boundingBox: "empty" }),
      block("diorite", { x: 1, y: 66, z: 0 }),
    ],
    items: [{ name: "cobblestone", count: 8, slot: 36 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  assert.ok(adapter.actions.pillarStep);
  const result = await adapter.actions.pillarStep({ item: "cobblestone", inventorySlot: 36 });

  assert.equal(result.status, "rejected");
  assert.equal(result.stopReason, "headroom_blocked");
  assert.match(result.summary, /headroom corner \(1,66,0\) is blocked by diorite/);
  assert.equal(methods(bot).includes("placeBlock"), false);
  assert.equal(bot.calls.some(({ method, args }) => method === "setControlState" && args[0] === "jump"), false);
});

test("pillar_step reports the highest observed feet position and nearby ceiling after a short jump", async (t) => {
  const transport = createActionTransport({
    position: { x: 0.6, y: 64, z: 0.5 },
    blocks: [
      block("stone", { x: 0, y: 63, z: 0 }),
      block("air", { x: 0, y: 64, z: 0 }, { boundingBox: "empty" }),
      block("air", { x: 0, y: 66, z: 0 }, { boundingBox: "empty" }),
      block("diorite", { x: 1, y: 66, z: 0 }),
    ],
    items: [{ name: "cobblestone", count: 8, slot: 36 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  const setControlState = bot.setControlState.bind(bot);
  const jumpHeights = [64.82, 64.54];
  bot.setControlState = (control, pressed) => {
    const wasPressed = bot.getControlState(control);
    setControlState(control, pressed);
    if (control === "jump" && pressed !== wasPressed) {
      bot.setPosition(0.6, pressed ? (jumpHeights.shift() ?? 64) : 64, 0.5);
    }
  };

  assert.ok(adapter.actions.pillarStep);
  const result = await adapter.actions.pillarStep({ item: "cobblestone", inventorySlot: 36 });

  assert.equal(result.status, "failed");
  assert.equal(result.stopReason, "jump_clearance_not_reached");
  assert.equal(
    result.summary,
    "pillar_step could not reach jump apex above 0,64,0 (maxY=64.82, need >= 65.03; nearby solid ceiling at y=66: 1,66,0=diorite)"
  );
  assert.equal(methods(bot).includes("placeBlock"), false);
});

test("pillar_step holds sneak when pillaring off interactive supports so placement does not open station GUIs", async (t) => {
  const feet = { x: 77, y: 68, z: -241 };
  const support = { x: 77, y: 67, z: -241 };
  const stance = { x: 77.5, y: 68, z: -240.5 };

  for (const row of [
    { label: "crafting_table acquires and releases sneak during placement", supportBlock: "crafting_table", expectSneak: true },
    { label: "furnace acquires and releases sneak during placement", supportBlock: "furnace", expectSneak: true },
    { label: "stone does not hold sneak during placement", supportBlock: "stone", expectSneak: false },
  ] as const) {
    await t.test(row.label, async (t) => {
      const transport = createActionTransport({
        position: stance,
        blocks: [
          block(row.supportBlock, support),
          block("air", feet, { boundingBox: "empty" }),
          block("air", { ...feet, y: 70 }, { boundingBox: "empty" }),
        ],
        items: [{ name: "dirt", count: 4, slot: 36 }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.setQuickBarSlot(0);
      const setControlState = bot.setControlState.bind(bot);
      bot.setControlState = (control, pressed) => {
        setControlState(control, pressed);
        if (control === "jump") {
          bot.entity.onGround = !pressed;
          const landedY = bot.getBlock(feet)?.name === "dirt" ? 69 : 68;
          bot.setPosition(stance.x, pressed ? 69.15 : landedY, stance.z);
        }
      };
      const place = bot.placeBlock.bind(bot);
      let sneakDuringPlace: boolean | null = null;
      bot.placeBlock = async (reference, face) => {
        sneakDuringPlace = Boolean(bot.getControlState("sneak"));
        if (row.expectSneak && !sneakDuringPlace) {
          throw new Error("Server refused to place dirt at (77, 68, -241): the block is still air");
        }
        return place(reference, face);
      };

      assert.ok(adapter.actions.pillarStep);
      const result = await adapter.actions.pillarStep({ item: "dirt", inventorySlot: 36 });

      assert.equal(result.status, "completed", result.summary);
      assert.equal(sneakDuringPlace, row.expectSneak);
      assert.equal(Boolean(bot.getControlState("sneak")), false);
      assert.equal(Boolean(bot.getControlState("jump")), false);
    });
  }
});
