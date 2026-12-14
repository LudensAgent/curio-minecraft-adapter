import assert from "node:assert/strict";
import test from "node:test";

import { isRecord } from "../src/base/input.ts";
import { createMinecraftBaseTemplates } from "../src/base/templates.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import type { MinecraftTravelRequest, MinecraftTravelResult } from "../src/navigation/types.ts";
import { block, createActionAdapter, createActionTransport, methods, startActionAdapter } from "./fixtures/action-owner.ts";
import { createCapabilityBody, stubNavigation } from "./fixtures/capability-body.ts";

async function invoke(skill: ReturnType<ReturnType<typeof baseSkills>>, inputs: Record<string, unknown>, signal?: AbortSignal) {
  const { output } = await skill.invoke({ operationId: "combat", inputs, signal, reservedEffects: [] });
  assert.ok(isRecord(output));
  return output;
}

function baseSkills(
  adapter: ReturnType<typeof createActionAdapter>,
  capabilities = createMinecraftCapabilities({ body: adapter }),
) {
  const templates = createMinecraftBaseTemplates({
    actions: adapter.actions, capabilities: () => capabilities,
    environment: () => ({ ...adapter.readEnvironmentIdentity(), worldGeneration: "test" }),
  });
  return (id: string) => {
    const template = templates.find((entry) => entry.implementationId === `minecraft.base.${id}`);
    assert.ok(template, id);
    return template;
  };
}

test("entity.observe filters only currently observed entities and preserves distance and id order", async (t) => {
  const entity = (id: number, type: string, name: string, x: number, z: number) => ({
    id, name, type, isValid: true, position: { x, y: 64, z },
  });
  const transport = createActionTransport({
    blocks: [64, 65, 66].flatMap((y) => [-1, 0, 1, 2, 3, 4, 5].flatMap((x) =>
      [0, 1, 2].map((z) => block(x === 3 ? "stone" : "air", { x, y, z })))),
    entities: [
      entity(10, "hostile", "zombie", 2.5, 0.5),
      entity(7, "animal", "cow", 0.5, 2.5),
      entity(3, "player", "player", -0.5, 0.5),
      entity(20, "other", "item", 1.5, 1.5),
      entity(24, "projectile", "arrow", 2.5, 2.5),
      entity(60, "hostile", "zombie", 5.5, 0.5),
    ],
  });
  const adapter = createActionAdapter(transport);
  const observe = baseSkills(adapter)("entity_observe");
  assert.equal(observe.readOnly, true);
  assert.deepEqual(observe.declareEffects?.({}), []);
  const starting = adapter.initialize();
  const bot = transport.bots[0];
  t.after(() => adapter.shutdown());
  const request = (inputs: Record<string, unknown>) =>
    observe.invoke({ operationId: "observe", reservedEffects: [], inputs });
  const pending = await request({});
  assert.equal(pending.receipt.status, "unknown");
  assert.equal(pending.receipt.stopReason, "connection_unknown");
  bot.emit("spawn");
  await starting;
  Object.assign(bot.entities[20], { getDroppedItem: () => ({ name: "flint", count: 1 }) });
  const capabilities = createMinecraftCapabilities({ body: adapter });
  for (const invalid of [{ filterType: "allies" }, { maxDistance: 97 }, { limit: 1.5 }, { nameContains: "x".repeat(129) }]) {
    assert.equal(observe.validateInputs?.(invalid).ok, false);
    assert.equal(capabilities.observeEntities(invalid as never).stopReason, "invalid_input");
  }
  for (const [inputs, ids, truncated, summary] of [
    [{}, [3, 20, 7, 10, 24], false],
    [{ filterType: "all", limit: 3 }, [3, 20, 7], true,
      "Returned 3 of 5 matching entities from 5 observed (loaded entities within 32m, line-of-sight filter excludes observed terrain occlusion)" +
      ": [player#3 1.0m @(-1,64,0), item(flint)#20 1.4m @(1,64,1), cow#7 2.0m @(0,64,2)]"],
    [{ filterType: "hostile" }, [10], false],
    [{ filterType: "passive" }, [7], false],
    [{ filterType: "player" }, [3], false],
    [{ filterType: "item" }, [20], false],
    [{ filterType: "other" }, [24], false],
    [{ nameContains: "OMb", maxDistance: 2 }, [10], false],
    [{ nameContains: "zombie", maxDistance: 1.9 }, [], false,
      "Returned 0 of 0 matching entities from 5 observed (loaded entities within 16m, line-of-sight filter excludes observed terrain occlusion)"],
  ] as const) {
    const { output, receipt } = await request(inputs);
    if (summary !== undefined) assert.equal(receipt.summary, summary, JSON.stringify(inputs));
    assert.ok(isRecord(output) && Array.isArray(output.entities));
    assert.equal(output.status, "completed");
    assert.equal(output.dimension, "overworld");
    assert.deepEqual(output.playerPosition, { x: 0.5, y: 64, z: 0.5 });
    assert.equal(output.totalObserved, 5);
    assert.equal(output.truncated, truncated, JSON.stringify(inputs));
    assert.deepEqual(output.entities.map((entry) => entry.entityId), ids, JSON.stringify(inputs));
    if (ids[0] === 20) assert.deepEqual(output.entities[0], {
      entityId: 20, type: "item", name: "item", itemName: "flint",
      position: { x: 1.5, y: 64, z: 1.5 }, distance: Math.SQRT2,
    });
  }
  assert.equal(methods(bot).includes("attack"), false);
  Object.assign(bot.entities[10], { type: "mob", name: "ghast", kind: "Hostile mobs" });
  Object.assign(bot.entities[7], { type: "mob", name: "iron_golem", kind: "Passive mobs" });
  assert.deepEqual(capabilities.observeEntities({ filterType: "hostile" }).entities.map((entry) => entry.name), ["ghast"]);
  assert.deepEqual(capabilities.observeEntities({ filterType: "passive" }).entities.map((entry) => entry.name), ["iron_golem"]);
  await adapter.shutdown();
  const offline = capabilities.observeEntities();
  assert.equal(offline.stopReason, "offline");
  assert.equal(offline.totalObserved, null);
  assert.equal(offline.truncated, null);
});

test("entity.observe samples the requested range before applying distance and type filters", async (t) => {
  const mob = (id: number, type: string, name: string, distance: number) => ({
    id, type, name, isValid: true, position: { x: distance + 0.5, y: 64, z: 0.5 },
  });
  const transport = createActionTransport({
    blocks: [64, 65, 66].flatMap((y) => Array.from({ length: 65 }, (_, x) =>
      block(x === 58 ? "stone" : "air", { x, y, z: 0 }))),
    entities: [
      ...Array.from({ length: 30 }, (_, index) => mob(100 + index, "other", "item", 2)),
      mob(10, "hostile", "zombie", 25),
      mob(11, "animal", "sheep", 45),
      mob(12, "hostile", "skeleton", 55),
      mob(13, "hostile", "spider", 55.5),
      mob(14, "animal", "cow", 60),
    ],
  });
  const adapter = createActionAdapter(transport);
  t.after(() => adapter.shutdown());
  await startActionAdapter(adapter, transport);
  const capabilities = createMinecraftCapabilities({ body: adapter });
  for (const [request, names, sampledRadius, observed] of [
    [{ filterType: "hostile", maxDistance: 1 }, [], 16, 30],
    [{ filterType: "hostile" }, ["zombie"], 32, 31],
    [{ filterType: "hostile", maxDistance: 55.2 }, ["zombie", "skeleton"], 56, 34],
    [{ filterType: "passive", maxDistance: 64 }, ["sheep"], 64, 34],
  ] as const) {
    const result = capabilities.observeEntities(request);
    assert.deepEqual(result.entities.map((entity) => entity.name), names, JSON.stringify(request));
    assert.equal(result.totalObserved, observed);
    assert.equal(result.truncated, false);
    assert.match(result.summary, new RegExp(`Returned ${names.length} of ${names.length} matching entities`));
    assert.ok(result.summary.includes(`${sampledRadius}m`));
    assert.match(result.summary, /line-of-sight/i);
    assert.match(result.summary, /occlu/i);
    assert.match(result.summary, /loaded/i);
  }
});

for (const [count, limit, samplingNote, overflow] of [
  [128, 8, "", ""],
  [129, 10, ". Snapshot entity cap 128 reached", ", +2 more"],
] as const) {
  test(`entity.observe reports pre-filter truncation accurately for ${count} loaded entities`, async (t) => {
    const transport = createActionTransport({
      blocks: [0, 1, 2].flatMap((x) => [64, 65].map((y) => block("air", { x, y, z: 0 }))),
      entities: Array.from({ length: count }, (_, index) => ({
        id: 100 + index, type: "other", name: "item", isValid: true, position: { x: 2.5, y: 64, z: 0.5 },
      })),
    });
    const adapter = createActionAdapter(transport);
    t.after(() => adapter.shutdown());
    const bot = await startActionAdapter(adapter, transport);
    bot.inventory.slots.push(null); // Inventory truncation alone must not report an entity cap.
    const capabilities = createMinecraftCapabilities({ body: adapter });
    const result = capabilities.observeEntities({ filterType: "passive" });
    assert.deepEqual(result.entities, []);
    assert.equal(result.totalObserved, 128);
    assert.equal(result.truncated, false);
    const scope = ` (loaded entities within 32m, line-of-sight filter excludes observed terrain occlusion)${samplingNote}`;
    assert.equal(result.summary, `Returned 0 of 0 matching entities from 128 observed${scope}`);
    const items = capabilities.observeEntities({ filterType: "item", limit });
    const preview = [100, 101, 102, 103, 104, 105, 106, 107].map((id) => `item#${id} 2.0m @(2,64,0)`).join(", ");
    assert.equal(items.summary, `Returned ${limit} of 128 matching entities from 128 observed${scope}: [${preview}${overflow}]`);
  });
}

test("shield.guard leaves the foreground free and measures the explicit guard interval", async (t) => {
  for (const [label, slot, hand, equip] of [
    ["already equipped off-hand", 45, undefined, false],
    ["selected storage shield to off-hand", 9, "off-hand", true],
    ["selected hotbar shield to main", 37, "main", true],
  ] as const) {
    await t.test(label, async (t) => {
      let now = 1000;
      const transport = createActionTransport({
        items: [{ name: "iron_sword", slot: 36, count: 1 }, { name: "shield", slot, count: 1, durabilityUsed: 4 }],
        blocks: [0, 1, 2, 3].flatMap((x) => [63, 64, 65].map((y) =>
          block(y === 63 ? "stone" : "air", { x, y, z: 0 }))),
      });
      const adapter = createActionAdapter(transport, { now: () => now });
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.setQuickBarSlot(0);
      const activated: boolean[] = [];
      bot.activateItem = (offHand = false) => { activated.push(offHand); };
      const skill = baseSkills(adapter);
      const guard = skill("shield_guard");
      const status = skill("player_status");
      assert.equal((await invoke(status, {})).blocking, false);
      const raised = await invoke(guard, { state: "raise", ...(hand && { hand, inventorySlot: slot }) });
      assert.equal(raised.status, "completed", String(raised.summary));
      assert.equal(raised.blocking, true);
      assert.deepEqual(activated, [hand !== "main"]);
      assert.equal(methods(bot).includes("equip"), equip);
      assert.ok(Array.isArray(raised.evidenceRefs));
      assert.equal(raised.evidenceRefs.some((ref) => ref.endsWith(":equipment")), equip);
      for (const receipt of [
        await adapter.actions.look({ yaw: 1, pitch: 0 }),
        await adapter.actions.moveStep({ direction: "E", distance: 1 }),
        await adapter.actions.walkWaypoints({ waypoints: [{ x: 2.5, y: 64, z: 0.5 }] }),
      ]) assert.equal(receipt.status, "completed", receipt.summary);
      assert.equal((await invoke(status, {})).blocking, true);
      assert.equal(methods(bot).includes("deactivateItem"), false);
      const shield = hand === "main" ? bot.heldItem : bot.inventory.slots[45];
      assert.ok(shield);
      shield.durabilityUsed = 7;
      now += 1250;
      const lowered = await invoke(guard, { state: "lower" });
      assert.equal(lowered.status, "completed");
      assert.equal(lowered.blocking, false);
      assert.equal(lowered.wasRaised, true);
      assert.equal(lowered.heldDurationMs, 1250);
      assert.equal(lowered.shieldWearDelta, 3);
      assert.equal(methods(bot).filter((method) => method === "deactivateItem").length, 1);
      assert.equal((await invoke(status, {})).blocking, false);
      const again = await invoke(guard, { state: "lower" });
      assert.equal(again.wasRaised, false);
      assert.equal(again.heldDurationMs, 0);
    });
  }
});

test("shield.guard releases once at its ceiling, on interruption, or before an incompatible action", async (t) => {
  for (const end of ["ceiling", "default ceiling", "renew", "abort", "death", "disconnect", "shutdown",
    "hitEntity", "useItem", "useItemHold", "mineCell"] as const) {
    await t.test(end, async (t) => {
      const cell = { x: 1, y: 64, z: 0 };
      const transport = createActionTransport({
        items: [{ name: "shield", count: 1, slot: 45 }, { name: "snowball", count: 3, slot: 36 }],
        blocks: [block("stone", cell), block("air", { x: 0, y: 65, z: 0 }), block("air", { x: 1, y: 65, z: 0 })],
        entities: [{ id: 42, type: "hostile", name: "blaze", isValid: true, position: { x: 1.5, y: 64, z: 0.5 } }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.setQuickBarSlot(0);
      bot.deactivateItemWritePacket = "block_dig";
      const timed = end === "ceiling" || end === "default ceiling" || end === "renew";
      if (timed) t.mock.timers.enable({ apis: ["setTimeout"] });
      const controller = new AbortController();
      const guard = baseSkills(adapter)("shield_guard");
      const { actions } = adapter;
      const raised = await invoke(guard, { state: "raise", ...(end !== "default ceiling" && { maxDurationMs: 1000 }) }, controller.signal);
      assert.equal(raised.status, "completed", String(raised.summary));
      if (timed) {
        const ceiling = end === "default ceiling" ? 60_000 : 1_000;
        t.mock.timers.tick(ceiling - 1);
        if (end === "renew") {
          assert.equal((await invoke(guard, { state: "raise", maxDurationMs: 1_000 })).status, "completed");
          controller.abort();
          t.mock.timers.tick(999);
        }
        assert.equal(actions.blocking, true);
        t.mock.timers.tick(1);
      } else if (end === "abort") controller.abort();
      else if (end === "death") bot.emit("death");
      else if (end === "disconnect") bot.emit("end", "closed");
      else if (end === "shutdown") await adapter.shutdown();
      else {
        const start = bot.calls.length;
        if (end === "hitEntity") await actions.hitEntity({ entityId: 42 });
        if (end === "useItem") await actions.useItem({ item: "snowball", target: { kind: "self" } });
        if (end === "useItemHold") await actions.useItemHold({ item: "shield", hand: "off-hand", durationMs: 50 });
        if (end === "mineCell") await actions.mineCell({ position: cell });
        const order = methods(bot).slice(start);
        const effect = end === "hitEntity" ? "attack" : end === "mineCell" ? "dig" : "activateItem";
        assert.ok(order.indexOf("deactivateItem") >= 0 && order.indexOf(effect) > order.indexOf("deactivateItem"), order.join(", "));
      }
      assert.equal(actions.blocking, false);
      const releases = methods(bot).filter((name) => name === "deactivateItem").length;
      assert.equal(releases, ["renew", "useItem", "useItemHold"].includes(end) ? 2 : 1);
      assert.ok(bot._client.writes.some(({ name }) => name === "block_dig"), "bounded release packet reached transport");
      controller.abort();
      if (timed) t.mock.timers.tick(120_000);
      assert.equal(methods(bot).filter((name) => name === "deactivateItem").length, releases);
    });
  }
});

test("shield.guard validates the requested shield and preserves unknown release evidence", async (t) => {
  const transport = createActionTransport({ items: [{ name: "iron_sword", count: 1, slot: 36 }] });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  const skill = baseSkills(adapter);
  const guard = skill("shield_guard");
  const status = skill("player_status");
  for (const [request, reason] of [
    [{ state: "raise" }, "missing_item"],
    [{ state: "raise", inventorySlot: 36 }, "inventory_slot_mismatch"],
    [{ state: "raise", inventorySlot: 10 }, "inventory_slot_empty"],
  ] as const) {
    const result = await invoke(guard, request);
    assert.equal(result.stopReason, reason, JSON.stringify(request));
  }
  for (const invalid of [{ state: "invalid" }, { state: "raise", hand: "left" }, { state: "raise", inventorySlot: -1 },
    { state: "raise", maxDurationMs: 999 }, { state: "raise", maxDurationMs: 120001 }]) {
    assert.equal(guard.validateInputs?.(invalid).ok, false);
    assert.equal((await adapter.actions.shieldGuard(invalid as never)).stopReason, "invalid_input");
  }
  assert.equal(methods(bot).includes("activateItem"), false);
  Object.assign(bot.inventory.slots, { 45: { name: "shield", count: 1, slot: 45 } });
  const controller = new AbortController();
  const release = bot.deactivateItem.bind(bot);
  bot.deactivateItem = () => { throw new Error("release write failed"); };
  assert.equal((await invoke(guard, { state: "raise" }, controller.signal)).status, "completed");
  controller.abort();
  assert.equal((await invoke(status, {})).blocking, undefined);
  bot.deactivateItem = release;
  assert.equal((await invoke(guard, { state: "lower" })).blocking, false);
  const activate = bot.activateItem.bind(bot);
  const releasesBefore = methods(bot).filter((name) => name === "deactivateItem").length;
  bot.activateItem = () => { throw new Error("activation write failed"); };
  assert.equal((await invoke(guard, { state: "raise" })).status, "unknown");
  assert.equal(methods(bot).filter((name) => name === "deactivateItem").length, releasesBefore + 1);
  Object.assign(bot, { activateItem: undefined });
  assert.equal((await invoke(guard, { state: "raise" })).stopReason, "unsupported");
  bot.activateItem = activate;
  Object.assign(bot, { deactivateItem: undefined });
  assert.equal((await invoke(guard, { state: "lower" })).stopReason, "unsupported");
  bot.deactivateItem = release;
});

test("engagement reports vertical reach and observed fire hazards without starting an approach", async (t) => {
  for (const [label, dy, feetBlock, flags, inLava, hazard] of [
    ["above", 4, "air", undefined, false, undefined],
    ["below while burning", -4, "air", 9, false, "burning"],
    ["fire at feet", 4, "fire", 0, false, "fire at feet"],
    ["soul fire at feet", 4, "soul_fire", undefined, false, "soul_fire at feet"],
    ["lava at feet", 4, "lava", undefined, false, "lava at feet"],
    ["submerged in lava", 4, "air", undefined, true, "in lava"],
  ] as const) {
    await t.test(label, async (t) => {
      const transport = createActionTransport({
        blocks: [block(feetBlock, { x: 0, y: 64, z: 0 })],
        entities: [{ id: 42, type: "hostile", name: "blaze", isValid: true, position: { x: 2.5, y: 64 + dy, z: 0.5 } }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      Object.assign(bot.entity, { metadata: flags === undefined ? [] : [flags], isInLava: inLava });
      let approaches = 0;
      const navigation = { travelTo: async () => { approaches++; throw new Error("unexpected horizontal approach"); } };
      const result = await createMinecraftCapabilities({ body: adapter, navigation }).engageEntity({
        delegationId: "elevated", entityId: 42,
      });
      assert.equal(result.status, "blocked", result.summary);
      assert.equal(result.stopReason, "out_of_reach");
      assert.equal(approaches, 0);
      assert.equal(result.swings, 0);
      assert.deepEqual(result.actions, []);
      assert.ok(result.summary.includes(`dy=${dy}.0m, horiz=2.0m, 3d=4.5m > 3.2m`), result.summary);
      if (hazard) {
        assert.ok(result.diagnostics.some((line) => line.includes(hazard)), result.summary);
        assert.ok(result.summary.includes(hazard), result.summary);
      } else {
        assert.deepEqual(result.diagnostics, []);
      }
    });
  }
});

test("entity.engage only uses an explicitly authorized, already equipped off-hand shield", async (t) => {
  for (const [label, shieldSlot, option, status, stopReason] of [
    ["omitted", 45, {}, "partial", "max_swings_reached"],
    ["false", 45, { useOffHandShield: false }, "partial", "max_swings_reached"],
    ["non-boolean", 45, { useOffHandShield: "true" }, "rejected", "invalid_input"],
    ["backpack only", 9, { useOffHandShield: true }, "blocked", "missing_offhand_shield"],
    ["explicit main-hand shield tool", 9, { tool: { item: "shield", inventorySlot: 9 } }, "partial", "max_swings_reached"],
  ] as const) {
    await t.test(label, async (t) => {
      const transport = createActionTransport({
        items: [{ name: "iron_sword", count: 1, slot: 36 }, { name: "shield", count: 1, slot: shieldSlot }],
        blocks: [0, 1].flatMap((x) => [64, 65].map((y) => block("air", { x, y, z: 0 }))),
        entities: [{ id: 42, type: "hostile", name: "skeleton", isValid: true, position: { x: 1.5, y: 64, z: 0.5 } }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.attack = (entity) => { bot.emit("entityHurt", entity, bot.entity); };
      const inputs = { entityId: 42, tool: { item: "iron_sword", inventorySlot: 36 }, maxSwings: 2, ...option };
      const engage = baseSkills(adapter)("engage_entity");
      assert.equal(engage.validateInputs?.(inputs).ok, label !== "non-boolean");
      const result = await createMinecraftCapabilities({ body: adapter })
        .engageEntity({ delegationId: "combat", ...inputs } as never);
      assert.equal(result.status, status, result.summary);
      assert.equal(result.stopReason, stopReason);
      assert.equal(methods(bot).includes("activateItem"), false);
      assert.equal(result.actions.some(({ actionType }) => actionType === "shield_guard"), false);
      assert.equal(adapter.actions.blocking, false);
      if (status === "partial") {
        assert.equal(result.swings, 2);
        if (label === "explicit main-hand shield tool") assert.equal(bot.heldItem?.name, "shield");
        assert.equal(Object.hasOwn(result, "shieldRaises"), false);
        assert.equal(Object.hasOwn(result, "shieldWearDelta"), false);
      } else {
        assert.equal(methods(bot).includes("equip"), false);
        assert.equal(methods(bot).includes("setQuickBarSlot"), false);
      }
    });
  }
});

test("entity.engage preserves a caller-raised guard when health stops it at entry", async (t) => {
  const transport = createActionTransport({
    items: [{ name: "shield", count: 1, slot: 45 }],
    blocks: [0, 1].flatMap((x) => [64, 65].map((y) => block("air", { x, y, z: 0 }))),
    entities: [{ id: 42, type: "hostile", name: "skeleton", isValid: true, position: { x: 1.5, y: 64, z: 0.5 } }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  bot.health = 15;

  const skills = baseSkills(adapter);
  const guard = await invoke(skills("shield_guard"), { state: "raise", hand: "off-hand" });
  assert.equal(guard.status, "completed", String(guard.summary));
  assert.equal(adapter.actions.blocking, true);

  const result = await invoke(skills("engage_entity"), { entityId: 42, useOffHandShield: true, minHealth: 19 });
  assert.equal(result.status, "rejected", String(result.summary));
  assert.equal(result.stopReason, "min_health_reached");
  assert.equal(result.shieldRaises, 0);
  assert.equal(adapter.actions.blocking, true);
  assert.equal(methods(bot).includes("deactivateItem"), false);
});

test("entity.engage measures guarded weapon recovery from attack dispatch", async (t) => {
  for (const [label, targetZ, firstAimMs, readbackMs, attackAt, recoveryEndsAt, raises, extraLooks] of [
    ["aligned after the swing", 0.9, 100, 0, 1_100, 1_725, 1, 0],
    ["target moves outside the facing tolerance", 1.5, 100, 0, 1_100, 1_725, 1, 1],
    ["slow hit readback leaves less than 350ms", 0.5, 0, 300, 1_000, 1_625, 0, 0],
    ["exactly 350ms still allows a guard", 0.5, 0, 275, 1_000, 1_625, 1, 0],
  ] as const) {
    await t.test(label, async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
      const transport = createActionTransport({
        items: [{ name: "iron_sword", count: 1, slot: 36 }, { name: "shield", count: 1, slot: 45 }],
        blocks: [0, 1, 2].flatMap((x) => [64, 65].flatMap((y) =>
          [0, 1].map((z) => block("air", { x, y, z })))),
        entities: [{ id: 42, type: "hostile", name: "skeleton", isValid: true, position: { x: 2.5, y: 64, z: 0.5 } }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const attackTimes: number[] = [];
      bot.setQuickBarSlot(0);
      assert.equal(bot.heldItem?.name, "iron_sword");
      const look = bot.look.bind(bot);
      const activate = bot.activateItem.bind(bot);
      bot.look = async (yaw, pitch, force) => {
        if (attackTimes.length === 0) t.mock.timers.tick(firstAimMs);
        if (force) t.mock.timers.tick(75);
        await look(yaw, pitch, force);
      };
      bot.activateItem = () => {
        t.mock.timers.tick(50);
        activate();
      };
      bot.attack = (target) => {
        attackTimes.push(Date.now());
        if (attackTimes.length === 1) {
          target.position = { ...target.position, z: targetZ };
          t.mock.timers.tick(readbackMs);
        }
        bot.emit("entityHurt", target, bot.entity);
      };

      const engagement = createMinecraftCapabilities({ body: adapter }).engageEntity({
        delegationId: "recovery", entityId: 42, useOffHandShield: true, maxSwings: 2,
      });
      // Let hit readback and the guard's optional aim tick settle before moving the clock.
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(attackTimes, [attackAt]);
      assert.equal(adapter.actions.blocking, raises === 1);
      t.mock.timers.tick(recoveryEndsAt - Date.now() - 1);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(attackTimes, [attackAt], "the second attack must wait for the weapon to recover");
      t.mock.timers.tick(1);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(attackTimes, [attackAt, recoveryEndsAt], "aim and raise time must count toward recovery");

      const result = await engagement;
      assert.equal(result.hitsConfirmed, 2);
      assert.equal(result.shieldRaises, raises);
      assert.equal(result.actions.filter(({ actionType }) => actionType === "look").length, extraLooks);
    });
  }
});

test("entity.engage preserves the caller's guard when it can exit with that guard active", async (t) => {
  for (const [label, stopReason, blocking, raises, releases] of [
    ["approach blocked", "navigation_blocked", true, 0, 0],
    ["target removed during cooldown", null, true, 1, 1],
    ["lethal strike", null, true, 1, 1],
    ["swing limit", "max_swings_reached", true, 1, 1],
    ["cancelled during strike", "aborted", false, 0, 1],
    ["player dies during strike", "max_swings_reached", false, 0, 1],
    ["off-hand shield lost during strike", "max_swings_reached", false, 0, 1],
  ] as const) {
    await t.test(label, async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
      const transport = createActionTransport({
        items: [{ name: "iron_sword", count: 1, slot: 36 }, { name: "shield", count: 1, slot: 45 }],
        blocks: [0, 1, 2, 3, 4, 5].flatMap((x) => [64, 65].map((y) => block("air", { x, y, z: 0 }))),
        entities: [{
          id: 42, type: "hostile", name: "skeleton", isValid: true,
          position: { x: label === "approach blocked" ? 5.5 : 2.5, y: 64, z: 0.5 },
        }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.setQuickBarSlot(0);
      const guard = await invoke(baseSkills(adapter)("shield_guard"), { state: "raise", hand: "off-hand" });
      assert.equal(guard.status, "completed", String(guard.summary));
      assert.equal(adapter.actions.blocking, true);
      const callsBeforeEngagement = bot.calls.length;
      const controller = new AbortController();
      bot.attack = (target) => {
        assert.equal(adapter.actions.blocking, false, "the guard must release for the strike");
        bot.emit("entityHurt", target, bot.entity);
        if (label === "lethal strike") delete bot.entities[target.id];
        if (label === "cancelled during strike") controller.abort();
        if (label === "player dies during strike") bot.health = 0;
        if (label === "off-hand shield lost during strike") {
          bot.inventory.slots[45] = null;
          bot.items.splice(bot.items.findIndex((item) => item.slot === 45), 1);
        }
      };
      const navigation = stubNavigation(createCapabilityBody(), { status: "BLOCKED", stopReason: "navigation_blocked" });
      const engagement = createMinecraftCapabilities({ body: adapter, navigation }).engageEntity({
        delegationId: "caller-guard", entityId: 42, useOffHandShield: true,
        maxSwings: label === "target removed during cooldown" ? 2 : 1,
        signal: controller.signal,
      });
      if (label === "target removed during cooldown") {
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(adapter.actions.blocking, true, "recovery guard was raised before the target disappeared");
        delete bot.entities[42];
        t.mock.timers.tick(625);
      }
      const result = await engagement;
      assert.equal(result.stopReason, stopReason, result.summary);
      assert.equal(result.targetRemoved, stopReason === null);
      assert.equal(result.shieldRaises, raises);
      const guardActions = result.actions.filter(({ actionType }) => actionType === "shield_guard");
      assert.deepEqual(guardActions.map(({ status }) => status), raises === 1 ? ["completed"] : []);
      if (label === "lethal strike" || label === "swing limit") {
        assert.equal(result.actions.at(-1)?.actionType, "shield_guard");
      }
      assert.equal(adapter.actions.blocking, blocking);
      const engagementCalls = methods(bot).slice(callsBeforeEngagement);
      assert.equal(engagementCalls.filter((method) => method === "activateItem").length, raises);
      assert.equal(engagementCalls.filter((method) => method === "deactivateItem").length, releases);
    });
  }
});

test("entity.engage guards the authorized approach and cooldown and releases at the engagement boundary", async (t) => {
  for (const [label, stopReason, swings, expectedRaises, expectedWearDelta, expectedOrder] of [
    ["two swings", "max_swings_reached", 2, 2, 4, ["raise", "approach", "lower", "hit", "raise", "lower", "hit"]],
    ["reacquisition between swings", "max_swings_reached", 2, 2, 4, ["raise", "approach", "lower", "hit", "raise", "lower", "hit"]],
    ["shield removed between swings", "max_swings_reached", 2, 1, undefined, ["raise", "approach", "lower", "hit", "hit"]],
    ["minimum health after approach", "min_health_reached", 0, 1, 2, ["raise", "approach", "lower"]],
    ["abort during approach", "aborted", 0, 1, 2, ["raise", "approach", "lower"]],
    ["target removed during guarded cooldown", null, 1, 2, 4, ["raise", "approach", "lower", "hit", "raise", "lower"]],
    ["approach ends out of reach", "out_of_reach", 0, 1, 2, [
      "raise", "approach", "approach", "approach", "approach", "approach", "approach", "lower",
    ]],
    ["timeout during approach", "timeout", 0, 1, 2, ["raise", "approach", "lower"]],
  ] as const) {
    await t.test(label, async (t) => {
      const transport = createActionTransport({
        items: [
          { name: "shield", slot: 9, count: 1, durabilityUsed: 0 },
          { name: "iron_sword", slot: 36, count: 1 },
          { name: "iron_pickaxe", slot: 37, count: 1 },
          { name: "shield", slot: 45, count: 1, durabilityUsed: 4 },
        ],
        blocks: [0, 1, 2, 3, 4, 5].flatMap((x) => [64, 65].map((y) => block("air", { x, y, z: 0 }))),
        entities: [{ id: 42, type: "hostile", name: "skeleton", isValid: true, position: { x: 5.5, y: 64, z: 0.5 } }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.setQuickBarSlot(1);
      assert.equal(bot.heldItem?.name, "iron_pickaxe");
      const shield = bot.inventory.slots[45];
      assert.ok(shield);
      const controller = new AbortController();
      const order: string[] = [];
      let hitCount = 0;
      let blockingWhenTargetRemoved: boolean | null | undefined;
      let now = 1_000;
      bot.activateItem = (offHand = false) => {
        assert.equal(offHand, true);
        assert.equal(bot.heldItem?.name, "iron_sword", "weapon equipped before raising");
        assert.ok(methods(bot).includes("look"), "aimed before raising");
        if (label === "reacquisition between swings" && hitCount === 1) {
          bot.entities[42].position = { x: 5.5, y: 64, z: 0.5 };
        }
        if (label === "target removed during guarded cooldown" && hitCount === 1) {
          setImmediate(() => {
            blockingWhenTargetRemoved = adapter.actions.blocking;
            delete bot.entities[42];
          });
        }
        order.push("raise");
      };
      const deactivate = bot.deactivateItem.bind(bot);
      bot.deactivateItem = () => {
        order.push("lower");
        shield.durabilityUsed = (shield.durabilityUsed ?? 0) + 2;
        deactivate();
      };
      bot.attack = (entity) => {
        order.push("hit");
        assert.equal(adapter.actions.blocking, false, "released before striking");
        bot.emit("entityHurt", entity, bot.entity);
        hitCount += 1;
        if (hitCount === 1 && label === "reacquisition between swings") {
          entity.position = { x: 60, y: 64, z: 0.5 };
        }
        if (hitCount === 1 && label === "shield removed between swings") {
          bot.inventory.slots[45] = null;
          const slot = bot.items.findIndex((item) => item.slot === 45);
          assert.ok(slot >= 0);
          bot.items.splice(slot, 1);
        }
      };
      const navigation = stubNavigation(createCapabilityBody(), {
        status: label === "abort during approach" ? "CANCELLED" : "ARRIVED",
        after: () => {
          order.push("approach");
          assert.equal(adapter.actions.blocking, true, "guard active while approaching");
          if (label !== "approach ends out of reach") bot.entity.position = { x: 3.5, y: 64, z: 0.5 };
          if (label === "timeout during approach") now += 8_000;
          if (label === "minimum health after approach") bot.health = 5;
          if (label === "abort during approach") controller.abort();
        },
        ...(label === "abort during approach" && { stopReason: "aborted" }),
      });
      const capabilities = createMinecraftCapabilities({ body: adapter, navigation, now: () => now });
      const result = await invoke(baseSkills(adapter, capabilities)("engage_entity"), {
        entityId: 42, tool: { item: "iron_sword", inventorySlot: 36 }, useOffHandShield: true,
        minHealth: 5, maxSwings: 2, maxDurationMs: 8_000,
      }, controller.signal);
      if (stopReason === null) {
        assert.equal(result.status, "completed", String(result.summary));
        assert.equal(result.targetRemoved, true);
        assert.equal(result.hitsConfirmed, 1);
        assert.equal(blockingWhenTargetRemoved, true);
      }
      assert.equal(result.stopReason ?? null, stopReason, String(result.summary));
      assert.equal(result.swings, swings);
      assert.equal(adapter.actions.blocking, false);
      assert.deepEqual(order, expectedOrder);
      assert.equal(navigation.requests.length, expectedOrder.filter((step) => step === "approach").length);
      assert.equal(result.shieldRaises, expectedRaises);
      assert.equal(result.shieldWearDelta, expectedWearDelta);
      assert.equal(bot.calls.some(({ method, args }) => method === "equip" && args[1] === "off-hand"), false);
    });
  }
});

test("entity.engage reports shield use as evidence without raising an unauthorized shield", async (t) => {
  for (const [label, shieldOption, maxSwings, wearPerRelease, expectedTag, expectedRaises] of [
    ["authorized shield with plural raises and wear", true, 2, 2, "[shield: 2 raises, -4 dur]", 2],
    ["authorized shield with singular raise and wear", true, 1, 2, "[shield: 1 raise, -2 dur]", 1],
    ["authorized shield without wear", true, 1, 0, "[shield: 1 raise]", 1],
    ["authorization omitted", undefined, 1, 0, null, 0],
    ["authorization false", false, 1, 0, null, 0],
  ] as const) {
    await t.test(label, async (t) => {
      const transport = createActionTransport({
        items: [
          { name: "iron_sword", slot: 36, count: 1 },
          { name: "shield", slot: 45, count: 1, durabilityUsed: 4 },
        ],
        blocks: [0, 1, 2, 3, 4, 5].flatMap((x) => [64, 65].map((y) => block("air", { x, y, z: 0 }))),
        entities: [{ id: 42, type: "hostile", name: "skeleton", isValid: true, position: { x: 5.5, y: 64, z: 0.5 } }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.setQuickBarSlot(0);
      bot.attack = (entity) => { bot.emit("entityHurt", entity, bot.entity); };
      const shield = bot.inventory.slots[45];
      assert.ok(shield);
      const deactivate = bot.deactivateItem.bind(bot);
      bot.deactivateItem = () => {
        shield.durabilityUsed = (shield.durabilityUsed ?? 0) + wearPerRelease;
        deactivate();
      };
      const navigation = stubNavigation(createCapabilityBody(), {
        status: "ARRIVED",
        after: () => { bot.entity.position = { x: 3.5, y: 64, z: 0.5 }; },
      });
      const result = await createMinecraftCapabilities({ body: adapter, navigation }).engageEntity({
        delegationId: "shield-evidence", entityId: 42, maxSwings,
        ...(shieldOption === undefined ? {} : { useOffHandShield: shieldOption }),
      });
      assert.equal(result.hitsConfirmed, maxSwings, result.summary);
      assert.equal(result.swings, maxSwings, result.summary);
      if (expectedTag === null) {
        assert.equal(methods(bot).filter((method) => method === "activateItem").length, 0);
        assert.equal(result.summary.includes("[shield:"), false, result.summary);
        assert.equal(Object.hasOwn(result, "shieldRaises"), false);
        assert.equal(Object.hasOwn(result, "shieldWearDelta"), false);
      } else {
        assert.equal(result.shieldRaises, expectedRaises, result.summary);
        assert.ok(result.summary.includes(expectedTag), result.summary);
      }
    });
  }
});

test("entity.engage budgets more approach wall time while the off-hand shield is authorized or raised", async (t) => {
  for (const [label, useOffHandShield, callerGuard, expectedWallTimeMs] of [
    ["authorized off-hand shield", true, false, 4_500],
    ["caller-raised guard without authorization", false, true, 4_500],
    ["unshielded approach", false, false, 1_200],
  ] as const) {
    await t.test(label, async (t) => {
      const transport = createActionTransport({
        items: [
          { name: "iron_sword", slot: 36, count: 1 },
          { name: "shield", slot: 45, count: 1 },
        ],
        blocks: [0, 1, 2, 3, 4, 5].flatMap((x) => [64, 65].map((y) => block("air", { x, y, z: 0 }))),
        entities: [{ id: 42, type: "hostile", name: "skeleton", isValid: true, position: { x: 5.5, y: 64, z: 0.5 } }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.setQuickBarSlot(0);
      bot.attack = (entity) => { bot.emit("entityHurt", entity, bot.entity); };
      if (callerGuard) {
        const raised = await invoke(baseSkills(adapter)("shield_guard"), { state: "raise", hand: "off-hand" });
        assert.equal(raised.status, "completed", String(raised.summary));
        assert.equal(adapter.actions.blocking, true);
      }
      const navigation = stubNavigation(createCapabilityBody(), {
        status: "ARRIVED",
        after: () => { bot.entity.position = { x: 3.5, y: 64, z: 0.5 }; },
      });
      const result = await createMinecraftCapabilities({ body: adapter, navigation }).engageEntity({
        delegationId: "shield-budget", entityId: 42, maxSwings: 1,
        ...(useOffHandShield ? { useOffHandShield: true } : {}),
      });
      assert.equal(result.hitsConfirmed, 1, result.summary);
      assert.equal(navigation.requests.length, 1, result.summary);
      assert.equal(navigation.requests[0]?.budget?.maxWallTimeMs, expectedWallTimeMs);
    });
  }
});

test("entity.engage retries an approach step that timed out after closing distance and stops when stalled", async (t) => {
  for (const [label, useOffHandShield, timedOutPositionX, expectedStopReason, expectedSteps, expectContinue] of [
    ["shielded step with progress", true, 2.4, "max_swings_reached", 2, true],
    ["shielded step without progress", true, 0.55, "action_timeout", 1, false],
    ["unshielded step with progress", false, 2.4, "max_swings_reached", 2, true],
    ["unshielded step without progress", false, 0.55, "action_timeout", 1, false],
  ] as const) {
    await t.test(label, async (t) => {
      const transport = createActionTransport({
        items: [
          { name: "iron_sword", slot: 36, count: 1 },
          { name: "shield", slot: 45, count: 1 },
        ],
        blocks: [0, 1, 2, 3, 4, 5, 6].flatMap((x) => [64, 65].map((y) => block("air", { x, y, z: 0 }))),
        entities: [{ id: 42, type: "hostile", name: "skeleton", isValid: true, position: { x: 6, y: 64, z: 0.5 } }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.setQuickBarSlot(0);
      bot.attack = (entity) => { bot.emit("entityHurt", entity, bot.entity); };
      const timedOut = stubNavigation(createCapabilityBody(), {
        status: "TIMEOUT", stopReason: "action_timeout",
        after: () => { bot.entity.position = { x: timedOutPositionX, y: 64, z: 0.5 }; },
      });
      const arrived = stubNavigation(createCapabilityBody(), {
        status: "ARRIVED",
        after: () => { bot.entity.position = { x: 5.0, y: 64, z: 0.5 }; },
      });
      let steps = 0;
      const navigation = {
        async travelTo(request: MinecraftTravelRequest): Promise<MinecraftTravelResult> {
          steps += 1;
          return steps === 1 ? timedOut.travelTo(request) : arrived.travelTo(request);
        },
      };
      const result = await createMinecraftCapabilities({ body: adapter, navigation }).engageEntity({
        delegationId: "shield-timeout", entityId: 42, maxSwings: 1,
        ...(useOffHandShield ? { useOffHandShield: true } : {}),
      });
      assert.equal(steps, expectedSteps, result.summary);
      assert.equal(result.stopReason, expectedStopReason, result.summary);
      const continuing = `${useOffHandShield ? "shielded approach" : "approach"} step 1 timed out after closing 5.5m->3.6m; continuing`;
      if (expectContinue) {
        assert.equal(result.hitsConfirmed, 1, result.summary);
        assert.ok(result.diagnostics.includes(continuing), result.diagnostics.join("; "));
      } else {
        assert.equal(result.hitsConfirmed, 0, result.summary);
        assert.equal(result.diagnostics.includes(continuing), false);
      }
    });
  }
});

test("entity.engage uses observed eye-to-AABB melee reach across vertical height offsets without unnecessary dismount or false swings", async (t) => {
  const cases = [
    {
      label: "3-block pillar downhill strikes zombie (feet 3.23m > 3.2m, eye-to-AABB 2.82m <= 3.0m) without calling navigation",
      playerPos: { x: 0.5, y: 67, z: 0.5 },
      target: { id: 42, type: "hostile", name: "zombie", isValid: true, position: { x: 1.7, y: 64, z: 0.5 }, height: 1.95, width: 0.6 },
      expectStatus: "partial" as const,
      expectStopReason: "max_swings_reached",
      expectHits: 1,
      expectApproaches: 0,
    },
    {
      label: "2.5-block ledge uphill strikes zombie (feet 3.20m, dy=+2.5 > 2.2, eye-to-AABB 1.94m <= 3.0m) without aborting out_of_reach",
      playerPos: { x: 0.5, y: 64, z: 0.5 },
      target: { id: 42, type: "hostile", name: "zombie", isValid: true, position: { x: 2.5, y: 66.5, z: 0.5 }, height: 1.95, width: 0.6 },
      expectStatus: "partial" as const,
      expectStopReason: "max_swings_reached",
      expectHits: 1,
      expectApproaches: 0,
    },
    {
      label: "negative boundary: 4-block pillar downhill above creeper (eye-to-AABB 3.95m > 3.0m) blocks out_of_reach",
      playerPos: { x: 0.5, y: 68, z: 0.5 },
      target: { id: 42, type: "hostile", name: "creeper", isValid: true, position: { x: 1.3, y: 64, z: 0.5 }, height: 1.7, width: 0.6 },
      expectStatus: "blocked" as const,
      expectStopReason: "out_of_reach",
      expectHits: 0,
      expectApproaches: 0,
    },
    {
      label: "negative boundary: 3-block pillar above short 0.3m silverfish (feet 3.01m <= 3.2m, eye-to-AABB 4.32m > 3.0m) blocks out_of_reach instead of whiffing",
      playerPos: { x: 0.5, y: 67, z: 0.5 },
      target: { id: 42, type: "hostile", name: "silverfish", isValid: true, position: { x: 0.8, y: 64, z: 0.5 }, height: 0.3, width: 0.4 },
      expectStatus: "blocked" as const,
      expectStopReason: "out_of_reach",
      expectHits: 0,
      expectApproaches: 0,
    },
  ];

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const blocks = [0, 1, 2, 3].flatMap((x) => [64, 65, 66, 67, 68, 69].map((y) =>
        block("air", { x, y, z: 0 }, { boundingBox: "empty" })
      ));
      const transport = createActionTransport({
        position: row.playerPos,
        blocks,
        entities: [{ ...row.target }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.attack = (entity) => { bot.emit("entityHurt", entity, bot.entity); };
      let approaches = 0;
      const navigation = {
        travelTo: async () => {
          approaches += 1;
          throw new Error("unexpected navigation.travelTo call");
        },
      };
      const result = await createMinecraftCapabilities({ body: adapter, navigation }).engageEntity({
        delegationId: `vertical-aabb-${row.target.name}`,
        entityId: row.target.id,
        expectedName: row.target.name,
        maxSwings: 1,
      });
      assert.equal(approaches, row.expectApproaches, result.summary);
      assert.equal(result.status, row.expectStatus, result.summary);
      assert.equal(result.stopReason, row.expectStopReason, result.summary);
      assert.equal(result.hitsConfirmed, row.expectHits, result.summary);
      if (row.expectStopReason === "out_of_reach") {
        assert.match(result.summary, /eye=\d+\.\dm/);
      }
    });
  }
});

test("entity.engage aligns diagonal AABB reach, land out_of_reach close-in, shielded reposition, airborne projection, and non-attackable fast-fail", async (t) => {
  await t.test("hits diagonal blaze at center 3.32m / square corner 2.94m on first swing with zero retries or nav calls", async (t) => {
    const blocks = [0, 1, 2, 3].flatMap((x) =>
      [0, 1, 2, 3].flatMap((z) =>
        [64, 65, 66, 67].map((y) => block("air", { x, y, z }, { boundingBox: "empty" }))
      )
    );
    const transport = createActionTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks,
      entities: [{ id: 88, type: "hostile", name: "blaze", isValid: true, position: { x: 2.85, y: 64, z: 2.85 }, height: 1.8, width: 0.6 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    t.after(() => adapter.shutdown());
    bot.attack = (entity) => { bot.emit("entityHurt", entity, bot.entity); };
    let navCalls = 0;
    const result = await createMinecraftCapabilities({
      body: adapter,
      navigation: {
        travelTo: async () => {
          navCalls += 1;
          throw new Error("unexpected nav call");
        },
      },
    }).engageEntity({
      delegationId: "diagonal-blaze",
      entityId: 88,
      expectedName: "blaze",
      maxSwings: 16,
      maxDurationMs: 20_000,
    });
    assert.equal(navCalls, 0);
    assert.equal(result.hitsConfirmed, 16, result.summary);
    assert.equal(result.diagnostics.some((d) => d.includes("out_of_reach")), false, result.diagnostics.join("; "));
  });

  await t.test("land strike out_of_reach actively repositions closer instead of re-swinging in place", async (t) => {
    const blocks = [0, 1, 2, 3, 4].flatMap((x) => [64, 65, 66].map((y) => block("air", { x, y, z: 0 }, { boundingBox: "empty" })));
    const transport = createActionTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks,
      entities: [{ id: 89, type: "hostile", name: "blaze", isValid: true, position: { x: 3.1, y: 64, z: 0.5 }, height: 1.8, width: 0.6 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    t.after(() => adapter.shutdown());
    bot.attack = (entity) => { bot.emit("entityHurt", entity, bot.entity); };
    let hitCalls = 0;
    const nav = stubNavigation(createCapabilityBody(), {
      status: "ARRIVED",
      after: () => { bot.entity.position = { x: 1.8, y: 64, z: 0.5 }; },
    });
    const wrappedBody = {
      ...adapter,
      actions: {
        ...adapter.actions,
        async hitEntity(req: { entityId: number; expectedName?: string; signal?: AbortSignal }) {
          hitCalls += 1;
          if (hitCalls === 1) {
            return Object.freeze({
              actionId: "hit-darted-land",
              actionType: "hit_entity" as const,
              status: "rejected" as const,
              stopReason: "out_of_reach",
              summary: "entity 89 is 3.07 blocks away",
              startedAt: 0,
              returnedAt: 1,
              sdkOutcome: "not_invoked" as const,
              effectsKnown: true,
              observedEffects: [],
              expectedEffects: [],
              diagnostics: [],
            });
          }
          return adapter.actions.hitEntity(req);
        },
      },
    };
    const result = await createMinecraftCapabilities({ body: wrappedBody, navigation: nav }).engageEntity({
      delegationId: "land-oor-close",
      entityId: 89,
      maxSwings: 1,
    });
    assert.equal(result.hitsConfirmed, 1, result.summary);
    assert.equal(nav.requests.length, 1, "must invoke reposition/approach after land out_of_reach");
    assert.equal(hitCalls, 2);
  });

  await t.test("shielded reposition receives 4.5s wall time, continues on progressing TIMEOUT, and strips budget.maxSearchEdges hint", async (t) => {
    const blocks = [
      ...[-1, 0, 1, 2, 3].flatMap((x) =>
        [0, 1].flatMap((z) =>
          [64, 65, 66].map((y) => block("air", { x, y, z }, { boundingBox: "empty" }))
        )
      ),
      block("glass", { x: 1, y: 64, z: 0 }),
      block("glass", { x: 1, y: 65, z: 0 }),
      block("glass", { x: 1, y: 64, z: 1 }),
      block("glass", { x: 1, y: 65, z: 1 }),
    ];
    const transport = createActionTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      items: [
        { name: "iron_sword", slot: 36, count: 1 },
        { name: "shield", slot: 45, count: 1 },
      ],
      blocks,
      entities: [{ id: 90, type: "hostile", name: "blaze", isValid: true, position: { x: 2.4, y: 64, z: 0.5 }, height: 1.8, width: 0.6 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    t.after(() => adapter.shutdown());
    bot.setQuickBarSlot(0);
    bot.attack = (entity) => { bot.emit("entityHurt", entity, bot.entity); };

    const seenRequests: MinecraftTravelRequest[] = [];
    const nav = {
      async travelTo(req: MinecraftTravelRequest): Promise<MinecraftTravelResult> {
        seenRequests.push(req);
        if (seenRequests.length === 1) {
          bot.entity.position = { x: 0.5, y: 64, z: 1.3 };
          return stubNavigation(createCapabilityBody(), { status: "TIMEOUT", stopReason: "action_timeout" }).travelTo(req);
        }
        return stubNavigation(createCapabilityBody(), {
          status: "BUDGET_EXHAUSTED",
          stopReason: "maxSearchEdges",
          summary: "travel stopped: searchEdges=6400/6400 (custom cap below default 262144; omit budget.maxSearchEdges to use default); no route found",
        }).travelTo(req);
      },
    };
    const result = await createMinecraftCapabilities({ body: adapter, navigation: nav }).engageEntity({
      delegationId: "shielded-reposition-timeout",
      entityId: 90,
      useOffHandShield: true,
      maxSwings: 1,
      maxDurationMs: 12_000,
    });
    assert.equal(seenRequests.length, 2, result.summary);
    assert.equal(seenRequests[0]?.budget?.maxWallTimeMs, 4_500);
    assert.equal(result.stopReason, "occluded");
    assert.match(result.diagnostics.join("; "), /shielded reposition step 1 timed out after moving 0\.8m/);
    assert.equal(result.summary.includes("omit budget.maxSearchEdges"), false, result.summary);
  });

  await t.test("reposition projects hovering airborne targets onto standable floor or horizontal arrival while preserving grounded ledges", async (t) => {
    const cases = [
      {
        label: "hovering blaze 2 blocks above solid floor projects down to floor stance",
        targetPos: { x: 2.5, y: 66.4, z: 0.5 },
        extraBlocks: [
          block("air", { x: 2, y: 65, z: 0 }, { boundingBox: "empty" }),
          block("air", { x: 2, y: 64, z: 0 }, { boundingBox: "empty" }),
          block("nether_bricks", { x: 2, y: 63, z: 0 }),
        ],
        expectTarget: { x: 2, y: 64, z: 0 },
        expectMetric: "3d" as const,
      },
      {
        label: "hovering blaze over open gap within 2.5m uses horizontal arrival at player floor",
        targetPos: { x: 2.5, y: 66.2, z: 0.5 },
        extraBlocks: [65, 64, 63, 62].map((y) => block("air", { x: 2, y, z: 0 }, { boundingBox: "empty" })),
        expectTarget: { x: 2, y: 64, z: 0 },
        expectMetric: "horizontal" as const,
      },
      {
        label: "grounded mob on 2-block solid parapet keeps elevated 3d target cell",
        targetPos: { x: 2.5, y: 66.0, z: 0.5 },
        extraBlocks: [block("nether_bricks", { x: 2, y: 65, z: 0 })],
        expectTarget: { x: 2, y: 66, z: 0 },
        expectMetric: "3d" as const,
      },
    ];

    for (const row of cases) {
      await t.test(row.label, async (t) => {
        const blocks = [
          ...[0, 1, 2].flatMap((x) => [64, 65, 66, 67].map((y) => block("air", { x, y, z: 0 }, { boundingBox: "empty" }))),
          block("glass", { x: 1, y: 65, z: 0 }),
          block("glass", { x: 1, y: 66, z: 0 }),
          block("glass", { x: 1, y: 67, z: 0 }),
          ...row.extraBlocks,
        ];
        const transport = createActionTransport({
          position: { x: 0.5, y: 64, z: 0.5 },
          blocks,
          entities: [{ id: 91, type: "hostile", name: "blaze", isValid: true, position: row.targetPos, height: 1.8, width: 0.6 }],
        });
        const adapter = createActionAdapter(transport);
        await startActionAdapter(adapter, transport);
        t.after(() => adapter.shutdown());
        const nav = stubNavigation(createCapabilityBody(), { status: "NO_PATH", stopReason: "no_path" });
        const result = await createMinecraftCapabilities({ body: adapter, navigation: nav }).engageEntity({
          delegationId: `airborne-${row.expectMetric}`,
          entityId: 91,
          maxSwings: 1,
        });
        assert.equal(result.stopReason, "occluded", result.summary);
        assert.equal(nav.requests.length, 1);
        assert.deepEqual(nav.requests[0]?.target, { kind: "cell", position: row.expectTarget });
        assert.deepEqual(nav.requests[0]?.arrival, { kind: "near", radius: 1.5, metric: row.expectMetric });
      });
    }
  });

  await t.test("negative safety: entity.engage rejects distant item/orb immediately without walking or swinging", async (t) => {
    const transport = createActionTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      entities: [{ id: 92, type: "object", name: "item", isValid: true, position: { x: 8.5, y: 64, z: 0.5 } }],
    });
    const adapter = createActionAdapter(transport);
    await startActionAdapter(adapter, transport);
    t.after(() => adapter.shutdown());
    let navCalls = 0;
    const result = await createMinecraftCapabilities({
      body: adapter,
      navigation: {
        travelTo: async () => {
          navCalls += 1;
          throw new Error("must not walk toward non-attackable entity");
        },
      },
    }).engageEntity({ delegationId: "reject-item", entityId: 92, maxSwings: 1 });
    assert.equal(result.status, "rejected", result.summary);
    assert.equal(result.stopReason, "non_attackable_entity");
    assert.equal(navCalls, 0);
    assert.equal(result.swings, 0);
  });
});
