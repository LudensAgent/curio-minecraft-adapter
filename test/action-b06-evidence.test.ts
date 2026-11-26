/**
 * B06 increments to the B05 action surface: late-write revocation, explicit
 * slot authorization, evidence that is exact enough for a durable ledger, and
 * signed movement progress. All tests run production code through the public
 * action port and a controlled transport.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  block,
  createActionAdapter,
  createActionTransport,
  methods,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

function floor(from: { x: number; z: number }, to: { x: number; z: number }, y = 63) {
  const blocks = [];
  for (let x = Math.min(from.x, to.x); x <= Math.max(from.x, to.x); x += 1) {
    for (let z = Math.min(from.z, to.z); z <= Math.max(from.z, to.z); z += 1) {
      blocks.push(block("stone", { x, y, z }));
    }
  }
  return blocks;
}

const TARGET = { x: 2, y: 63, z: 0 };

function mineTransport() {
  return createActionTransport({
    blocks: [block("dirt", TARGET), block("stone", { x: 0, y: 63, z: 0 })],
    items: [{ name: "iron_pickaxe", count: 1, slot: 38 }],
  });
}

test("F1: a cancelled action's late use_entity write is dropped and cannot borrow the next action", async () => {
  const transport = createActionTransport({
    items: [{ name: "snowball", count: 2, slot: 0 }],
    entities: [
      { id: 1, name: "villager", type: "mob", isValid: true, position: { x: 1.5, y: 64, z: -1.5 } },
      { id: 2, name: "cow", type: "mob", isValid: true, position: { x: 2.5, y: 64, z: -1.5 } },
    ],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.lateActivateEntityId = 1;
  const controller = new AbortController();

  const actionA = adapter.actions.interact({
    target: { kind: "entity", entityId: 1 },
    item: "snowball",
    inventorySlot: 0,
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  controller.abort();
  const resultA = await actionA;
  assert.equal(resultA.status, "cancelled");
  assert.equal(resultA.sdkOutcome, "unknown");

  const resultB = await adapter.actions.interact({
    target: { kind: "entity", entityId: 2 },
    item: "snowball",
    inventorySlot: 0,
  });
  assert.equal(resultB.status, "completed");
  assert.deepEqual(
    bot._client.writes.map((write) => write.params),
    [{ target: 2, mouse: 0 }]
  );

  // Release A's deferred continuation after B finished. Its permit is
  // revoked, so the use_entity write must not reach the wire.
  bot.releaseActivateWrite();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(
    bot._client.writes.map((write) => write.params),
    [{ target: 2, mouse: 0 }]
  );
  assert.ok(
    adapter
      .readActionDiagnostics()
      .some(
        (diagnostic) =>
          diagnostic.kind === "write_blocked_revoked_action" &&
          diagnostic.packet === "use_entity"
      )
  );
  await adapter.shutdown();
});

test("F2: an interrupted preparation is not reported as a zero-effect not_invoked call", async () => {
  const transport = mineTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.hangEquip = true;
  const controller = new AbortController();

  const pending = adapter.actions.mineCell({
    position: TARGET,
    tool: { item: "iron_pickaxe", inventorySlot: 38 },
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  controller.abort();
  const result = await pending;

  assert.equal(result.status, "cancelled");
  assert.equal(result.sdkOutcome, "unknown");
  assert.equal(result.effectsKnown, false);
  assert.ok(result.observedEffects.some((effect) => effect.kind === "equipment.hand"));
  assert.ok(result.diagnostics.some((line) => /preparation/.test(line)));
  assert.equal(methods(bot).includes("dig"), false);
  await adapter.shutdown();
});

test("F2: switching to a unique tool stack without an explicit slot succeeds, while ambiguous stacks require a slot", async () => {
  const uniqueTransport = mineTransport();
  const uniqueAdapter = createActionAdapter(uniqueTransport);
  const uniqueBot = await startActionAdapter(uniqueAdapter, uniqueTransport);

  const uniqueResult = await uniqueAdapter.actions.mineCell({
    position: TARGET,
    tool: { item: "iron_pickaxe" },
  });
  assert.equal(uniqueResult.status, "completed");
  assert.equal(methods(uniqueBot).includes("equip"), true);
  assert.equal(methods(uniqueBot).includes("dig"), true);
  await uniqueAdapter.shutdown();

  const ambiguousTransport = createActionTransport({
    blocks: [block("dirt", TARGET), block("stone", { x: 0, y: 63, z: 0 })],
    items: [
      { name: "iron_pickaxe", count: 1, slot: 38 },
      { name: "iron_pickaxe", count: 1, slot: 39, durabilityUsed: 8 },
    ],
  });
  const ambiguousAdapter = createActionAdapter(ambiguousTransport);
  const ambiguousBot = await startActionAdapter(ambiguousAdapter, ambiguousTransport);

  const ambiguousResult = await ambiguousAdapter.actions.mineCell({
    position: TARGET,
    tool: { item: "iron_pickaxe" },
  });
  assert.equal(ambiguousResult.status, "rejected");
  assert.equal(ambiguousResult.stopReason, "inventory_slot_required");
  assert.equal(methods(ambiguousBot).includes("equip"), false);
  assert.equal(methods(ambiguousBot).includes("dig"), false);
  await ambiguousAdapter.shutdown();
});

test("F2: a held tool is used directly without an equip", async () => {
  const transport = mineTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.heldItem = bot.items[0] ?? null;

  const result = await adapter.actions.mineCell({
    position: TARGET,
    tool: { item: "iron_pickaxe" },
  });
  assert.equal(result.status, "completed");
  assert.equal(methods(bot).includes("equip"), false);
  await adapter.shutdown();
});

test("F1: the locked SDK use-release packet is admitted during cancellation cleanup", async () => {
  const transport = createActionTransport({
    items: [{ name: "snowball", count: 2, slot: 0 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.deactivateItemWritePacket = "block_dig";
  const controller = new AbortController();

  const pending = adapter.actions.useItem({
    item: "snowball",
    inventorySlot: 0,
    target: { kind: "self" },
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort();
  const result = await pending;

  assert.deepEqual(
    bot._client.writes.map((write) => write.name),
    ["block_dig"]
  );
  assert.equal(
    adapter
      .readActionDiagnostics()
      .some((diagnostic) => diagnostic.kind === "write_blocked_revoked_action"),
    false
  );
  assert.equal(result.observedOutcome, "confirmed");
  await adapter.shutdown();
});

test("F3: an interrupted post-dig wait keeps the unchanged target and the timeout cause", async () => {
  const transport = mineTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.digChangesBlock = false;

  const result = await adapter.actions.mineCell({
    position: TARGET,
    timeoutMs: 200,
  });
  assert.equal(result.status, "cancelled");
  assert.equal(result.stopReason, "timeout");
  assert.equal(result.observedOutcome, "not_observed");
  assert.equal(result.effectsKnown, true);
  await adapter.shutdown();
});

test("F1: bounded cancellation cleanup may write only its bound packet", async (t) => {
  await t.test("the dig-stop packet is admitted", async () => {
    const transport = mineTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.hangDig = true;
    bot.stopDiggingWritePacket = "block_dig";
    const controller = new AbortController();
    const pending = adapter.actions.mineCell({
      position: TARGET,
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    controller.abort();
    await pending;
    assert.deepEqual(
      bot._client.writes.map((write) => write.name),
      ["block_dig"]
    );
    await adapter.shutdown();
  });

  await t.test("a cleanup packet outside the bound list is dropped", async () => {
    const transport = mineTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.hangDig = true;
    bot.stopDiggingWritePacket = "use_entity";
    const controller = new AbortController();
    const pending = adapter.actions.mineCell({
      position: TARGET,
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    controller.abort();
    await pending;
    assert.deepEqual(bot._client.writes, []);
    assert.ok(
      adapter
        .readActionDiagnostics()
        .some(
          (diagnostic) =>
            diagnostic.kind === "write_blocked_revoked_action" &&
            diagnostic.packet === "use_entity"
        )
    );
    await adapter.shutdown();
  });
});

test("F3: mining that leaves another non-air block is a world change, not an exact completion", async () => {
  const transport = mineTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.digResultBlock = "stone";

  const result = await adapter.actions.mineCell({ position: TARGET, expectedBlock: "dirt" });
  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "target_postcondition_unmet");
  assert.equal(result.observedOutcome, "not_observed");
  assert.equal(result.attribution, "observed_but_unattributed");
  assert.match(result.summary, /not the requested removal/);
  const blockReads = result.observedEffects.filter(
    (effect) => effect.kind === "block.identity"
  );
  const after = blockReads[blockReads.length - 1];
  assert.deepEqual(
    (after?.observed as { name?: string } | undefined)?.name,
    "stone"
  );
  await adapter.shutdown();
});

test("F3: self-use is confirmed only by consuming the requested item", async () => {
  const transport = createActionTransport({
    items: [
      { name: "snowball", count: 2, slot: 0 },
      { name: "dirt", count: 3, slot: 37 },
    ],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.useItemConsumes = false;
  bot.unrelatedItemOnUse = { name: "dirt", delta: 1 };

  const result = await adapter.actions.useItem({
    item: "snowball",
    target: { kind: "self" },
  });
  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "effect_unconfirmed");
  assert.equal(result.observedOutcome, "not_observed");
  assert.deepEqual(result.resourceChanges, [
    { item: "dirt", before: 3, after: 4, delta: 1 },
  ]);
  await adapter.shutdown();
});

test("F3: an interrupted inventory wait after placement keeps the observed target effect", async () => {
  const transport = createActionTransport({
    position: { x: 2.5, y: 64, z: 0.5 },
    blocks: [
      block("stone", { x: 0, y: 64, z: 0 }),
      block("air", { x: 1, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
    ],
    items: [{ name: "stone", count: 4, slot: 36 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.placeInventoryDelayMs = 2_000;

  const result = await adapter.actions.placeCell({
    position: { x: 1, y: 64, z: 0 },
    item: "stone",
    inventorySlot: 36,
    support: { x: 0, y: 64, z: 0 },
    face: "east",
    timeoutMs: 150,
  });
  assert.equal(result.status, "completed");
  assert.equal(result.observedOutcome, "confirmed");
  // The target block was confirmed, but the inventory had not reflected the
  // consumption when the observation window ended: the boundary stays open.
  assert.equal(result.effectsKnown, false);
  assert.deepEqual(result.resourceChanges, []);
  assert.ok(
    result.diagnostics.some((line) => /consumption is unknown/.test(line))
  );
  await adapter.shutdown();
});

test("F3: an unreadable inventory after placement does not become zero consumption", async () => {
  const transport = createActionTransport({
    position: { x: 2.5, y: 64, z: 0.5 },
    blocks: [
      block("stone", { x: 0, y: 64, z: 0 }),
      block("air", { x: 1, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
    ],
    items: [{ name: "stone", count: 4, slot: 36 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.afterEquip = () => {
    bot.hideInventory = true;
  };

  const result = await adapter.actions.placeCell({
    position: { x: 1, y: 64, z: 0 },
    item: "stone",
    inventorySlot: 36,
    support: { x: 0, y: 64, z: 0 },
    face: "east",
  });
  assert.equal(result.status, "completed");
  assert.equal(result.effectsKnown, false);
  assert.deepEqual(result.resourceChanges, []);
  assert.ok(result.diagnostics.some((line) => /consumption is unknown/.test(line)));
  await adapter.shutdown();
});

test("R3: an invoked preparation with unreadable hand readback is not a zero-effect rejection", async () => {
  const transport = createActionTransport({
    items: [{ name: "snowball", count: 2, slot: 36 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.equip = async () => {
    (bot as unknown as { heldItem: unknown }).heldItem = undefined;
  };

  const result = await adapter.actions.useItem({
    item: "snowball",
    inventorySlot: 36,
    target: { kind: "self" },
  });
  assert.equal(result.status, "unknown");
  assert.equal(result.sdkOutcome, "returned");
  assert.equal(result.effectsKnown, false);
  assert.equal(result.stopReason, "item_equip_unconfirmed");
  assert.ok(result.observedEffects.some((effect) => effect.kind === "equipment.hand"));
  assert.equal(methods(bot).includes("activateItem"), false);
  await adapter.shutdown();
});

test("R4: an explicit slot selects that same-name stack, not another one", async () => {
  const transport = createActionTransport({
    items: [
      { name: "snowball", count: 2, slot: 36 },
      { name: "snowball", count: 3, slot: 37 },
    ],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.heldItem = bot.items[0] ?? null;

  const result = await adapter.actions.useItem({
    item: "snowball",
    inventorySlot: 37,
    target: { kind: "self" },
  });
  assert.equal(result.status, "completed");
  assert.equal(bot.items[0]?.count, 2, "the unrequested stack must not be consumed");
  assert.equal(bot.items[1]?.count, 2);
  assert.equal(bot.heldItem?.slot, 37);
  await adapter.shutdown();
});

test("R4: same-name stacks with different durability are not interchangeable", async () => {
  const transport = createActionTransport({
    blocks: [block("dirt", TARGET), block("stone", { x: 0, y: 63, z: 0 })],
    items: [
      { name: "iron_pickaxe", count: 1, slot: 36, durabilityUsed: 0 },
      { name: "iron_pickaxe", count: 1, slot: 37, durabilityUsed: 10 },
    ],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.heldItem = bot.items[0] ?? null;

  const result = await adapter.actions.mineCell({
    position: TARGET,
    tool: { item: "iron_pickaxe", inventorySlot: 37 },
  });
  assert.equal(result.status, "completed");
  const equip = bot.calls.find((call) => call.method === "equip");
  assert.equal((equip?.args[0] as { durabilityUsed?: number } | undefined)?.durabilityUsed, 10);
  assert.equal(bot.heldItem?.slot, 37);
  await adapter.shutdown();
});

test("R7: a grounded landing with severe lateral drift is not a completed step", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: -2, z: -4 }, { x: 22, z: 1 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.landingDrift = { x: 20, y: 0, z: -1 };

  const result = await adapter.actions.moveStep({
    direction: "N",
    distance: 1,
    maxDurationMs: 1500,
  });
  assert.notEqual(result.status, "completed");
  assert.equal(result.stopReason, "lateral_deviation");
  const observed = result.observedEffects.find(
    (effect) => effect.kind === "self.position"
  )?.observed as { lateral?: number; end?: { x: number; z: number } } | undefined;
  assert.ok((observed?.lateral ?? 0) > 1);
  assert.ok(observed?.end);
  await adapter.shutdown();
});

test("F4: sideways or backward displacement does not satisfy the requested step", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: -4 }, { x: 0, z: 1 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.moveSpeed = -0.04;

  const result = await adapter.actions.moveStep({
    direction: "N",
    distance: 1,
    maxDurationMs: 600,
  });
  assert.notEqual(result.status, "completed");
  assert.equal(result.status, "failed");
  const position = result.observedEffects.find((effect) => effect.kind === "self.position");
  const progress = (position?.observed as { progress?: number } | undefined)?.progress ?? 0;
  assert.ok(progress < 0, `expected negative northward progress, got ${progress}`);
  await adapter.shutdown();
});

test("F4: the final position, support and grounded state are read after the landing wait", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: -4 }, { x: 0, z: 1 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.landingDrift = { x: 0, y: 0, z: -0.2 };

  const result = await adapter.actions.moveStep({
    direction: "N",
    distance: 0.5,
    maxDurationMs: 1200,
  });
  assert.equal(result.status, "completed");
  const finalPosition = bot.getPosition();
  const observed = result.observedEffects.find(
    (effect) => effect.kind === "self.position"
  )?.observed as { end?: { x: number; z: number } } | undefined;
  assert.ok(observed?.end);
  assert.ok(Math.abs((observed.end?.x ?? 0) - finalPosition.x) < 1e-9);
  assert.ok(Math.abs((observed.end?.z ?? 0) - finalPosition.z) < 1e-9);
  const support = result.observedEffects.find(
    (effect) => effect.kind === "world.support_block"
  );
  assert.equal(
    support?.target,
    `${Math.floor(finalPosition.x)},${Math.floor(finalPosition.y + 0.05) - 1},${Math.floor(finalPosition.z)}`
  );
  await adapter.shutdown();
});
