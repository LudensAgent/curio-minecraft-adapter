import assert from "node:assert/strict";
import test from "node:test";

import { isRecord } from "../src/base/input.ts";
import { createMinecraftBaseTemplates } from "../src/base/templates.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { createCapabilityBody, stubNavigation } from "./fixtures/capability-body.ts";
import { block, createActionAdapter, createActionTransport, startActionAdapter } from "./fixtures/action-owner.ts";

test("excavate rejects diagonal stairs and counts only verified step entries when walking", async (t) => {
  for (const mode of ["stairs", "stairs_up"] as const) {
    for (const direction of ["NE", "SE", "SW", "NW"] as const) {
      const body = createCapabilityBody();
      const result = await createMinecraftCapabilities({ body }).excavate({
        mode, direction, length: 1, authorization: { edit: true },
      });
      assert.equal(result.stopReason, "invalid_input", `${mode} ${direction}: ${result.summary}`);
      assert.match(result.summary, /cardinal.*N, E, S, W/);
      assert.deepEqual(body.calls, []);
    }
  }
  for (const [label, moveStatus, reason] of [
    ["failed final advance", "failed", "edge"],
    ["completed receipt in the wrong column", "completed", "advance_off_target"],
  ] as const) {
    await t.test(label, async () => {
      const body = createCapabilityBody({
        blockAt: (x, y) => y < 64 ? "stone" : x === 1 && y === 64 ? "dirt" : "air",
      });
      body.actions.walkWaypoints = async () => ({
        ...await body.actions.look({ yaw: 0, pitch: 0 }),
        actionType: "walk_waypoints", status: moveStatus, stopReason: moveStatus === "failed" ? "edge" : null,
      });
      const result = await createMinecraftCapabilities({ body }).excavate({
        mode: "tunnel", direction: "E", length: 1, authorization: { edit: true },
      });
      assert.equal(result.status, "partial", result.summary);
      assert.equal(result.stopReason, reason);
      assert.deepEqual(result.cells, [{ x: 1, y: 64, z: 0 }]);
      assert.equal(result.stepsCompleted, 0);
      assert.equal(result.residual, 1);
    });
  }
});

test("move.step jumps only with permission and observed one-block clearance", async (t) => {
  for (const [label, enabled, ceiling, status] of [
    ["default flat step", false, false, "failed"],
    ["permitted ascent", true, false, "completed"],
    ["low ceiling", true, true, "failed"],
  ] as const) {
    await t.test(label, async (t) => {
      const transport = createActionTransport({
        position: { x: 0.75, y: 64, z: 0.5 },
        blocks: [0, 1].flatMap((x) => [63, 64, 65, 66].map((y) =>
          block(y === 63 || (x === 1 && y === 64) || (ceiling && y === 66) ? "stone" : "air", { x, y, z: 0 }))),
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.autoMove = false;
      const setControl = bot.setControlState.bind(bot);
      bot.setControlState = (key, state) => {
        setControl(key, state);
        if (key === "jump" && state) bot.setPosition(1.75, 65, 0.5);
      };
      const result = await adapter.actions.moveStep({ direction: "E", distance: 1, ...(enabled && { allowStepUp: true }) });
      assert.equal(result.status, status, result.summary);
      assert.equal(bot.controls.jump ?? false, false);
      assert.equal(bot.calls.some(({ method, args }) => method === "setControlState" && args[0] === "jump" && args[1]), status === "completed");
    });
  }
});

test("waypoints can turn back onto the floor from an off-center corridor stance", async (t) => {
  for (const [label, middleFloor, status] of [
    ["continuous floor", true, "completed"], ["gap across the corridor", false, "rejected"],
  ] as const) {
    await t.test(label, async (t) => {
      const transport = createActionTransport({
        position: { x: 0.1, y: 64, z: 1.05 },
        blocks: [
          ...[0, 1, 2].flatMap((x) => [0, 1].flatMap((z) => [63, 64].map((y) =>
            block("air", { x, y, z }, { boundingBox: "empty" })))),
          block("stone", { x: 0, y: 63, z: 0 }),
          ...(middleFloor ? [block("stone", { x: 1, y: 63, z: 0 })] : []),
          block("stone", { x: 2, y: 63, z: 0 }),
          block("stone", { x: 2, y: 63, z: 1 }),
        ],
      });
      const adapter = createActionAdapter(transport);
      await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const result = await adapter.actions.walkWaypoints({ waypoints: [{ x: 2.05, y: 64, z: 1.05 }] });
      assert.equal(result.status, status, result.summary);
      if (!middleFloor) assert.equal(result.stopReason, "edge");
    });
  }
});

test("mine measures eye reach to the block box at the survival boundary", async (t) => {
  await t.test("the near corner is in reach even when Mineflayer's center test fails", async (t) => {
    const position = { x: 4, y: 67, z: 3 };
    const transport = createActionTransport({
      position: { x: 0.65, y: 64, z: 0.5 }, blocks: [block("stone", position)],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    t.after(() => adapter.shutdown());
    bot.canDigBlock = () => false;
    const result = await adapter.actions.mineCell({ position });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(bot.getBlock(position)?.name, "air");
  });
  const target = { x: 5, y: 65, z: 0 };
  for (const [x, status] of [[0.75, "completed"], [0.5, "completed"], [0.49, "rejected"]] as const) {
    await t.test(`eye at x=${x}`, async (t) => {
      const transport = createActionTransport({ position: { x, y: 64, z: 0.5 }, blocks: [block("stone", target)] });
      const adapter = createActionAdapter(transport);
      await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const result = await adapter.actions.mineCell({ position: target });
      assert.equal(result.status, status, result.summary);
      assert.equal(result.stopReason, status === "rejected" ? "out_of_reach" : null);
    });
  }
});

test("descend distinguishes adjacent negative columns at takeoff and landing", async (t) => {
  const target = { x: -156, y: 56, z: -47 };
  for (const [label, x, status, reason] of [
    ["requested column", -155.5, "completed", null],
    ["one column west", -156.5, "partial", "landing_off_target"],
  ] as const) {
    await t.test(label, async () => {
      const body = createCapabilityBody({
        position: { x: -155.54, y: 57, z: -47.16 },
        blockAt: (_x, y) => y <= 55 ? "stone" : "air",
        press: (_keys, _duration, state) => { state.position = { x, y: 56, z: -46.5 }; },
      });
      const result = await createMinecraftCapabilities({ body }).descend({ target, maxDrop: 2 });
      assert.equal(result.status, status, result.summary);
      assert.equal(result.stopReason, reason);
      assert.deepEqual(result.position, { x, y: 56, z: -46.5 });
      assert.equal(result.dropAchieved, 1);
    });
  }
});

test("approach delegates a deep target with 3D arrival unless horizontal was requested", async () => {
  const body = createCapabilityBody({ position: { x: 0.5, y: 64, z: 0.5 } });
  const navigation = stubNavigation(body);
  const service = createMinecraftCapabilities({ body, navigation });
  const target = { kind: "cell", position: { x: 0, y: 17, z: 0 } } as const;
  for (const arrival of [undefined, { kind: "near", radius: 2 }, { kind: "near", radius: 2, metric: "horizontal" }] as const) {
    await service.approach({ delegationId: "underground", target, ...(arrival && { arrival }) });
  }
  assert.deepEqual(navigation.requests.map((request) => request.arrival), [
    { kind: "near", radius: 1, metric: "3d" },
    { kind: "near", radius: 2, metric: "3d" },
    { kind: "near", radius: 2, metric: "horizontal" },
  ]);
});

test("engage reacquires only the observed entity and swings within the expanded melee reach", async (t) => {
  await t.test("the live action port can strike at the 3.2-block boundary", async (t) => {
    const transport = createActionTransport({
      blocks: [0, 1, 2, 3].map((x) => block("air", { x, y: 65, z: 0 }, { boundingBox: "empty" })),
      entities: [{ id: 42, type: "mob", name: "zombie", isValid: true,
        position: { x: 3.7, y: 64, z: 0.5 }, height: 1.8 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    t.after(() => adapter.shutdown());
    const hit = await adapter.actions.hitEntity({ entityId: 42, expectedName: "zombie" });
    assert.equal(hit.sdkOutcome, "returned", hit.summary);
    assert.equal(hit.status, "unknown", "disappearance alone does not confirm damage");
    assert.equal(bot.calls.filter(({ method }) => method === "attack").length, 1);
  });
  for (const abort of [false, true]) {
    await t.test(abort ? "abort during occlusion" : "target reappears", async () => {
      const body = createCapabilityBody({
        entities: [{ id: 42, type: "mob", name: "zombie", position: { x: 3.65, y: 64, z: 0.5 } }],
      });
      const capture = body.captureSnapshot.bind(body);
      const controller = new AbortController();
      let captures = 0;
      body.captureSnapshot = (...args) => {
        const snap = capture(...args);
        if (++captures !== 2) return snap;
        if (abort) setTimeout(() => controller.abort(), 20);
        return { ...snap, observations: snap.observations.filter((o) => o.subject.kind !== "entity") };
      };
      const result = await createMinecraftCapabilities({ body }).engageEntity({
        entityId: 42, delegationId: "brief-occlusion", maxSwings: 1, signal: controller.signal,
      });
      assert.equal(result.stopReason, abort ? "aborted" : "max_swings_reached", result.summary);
      assert.equal(result.swings, abort ? 0 : 1);
      assert.equal(body.calls.filter((call) => call === "hit:42").length, abort ? 0 : 1);
    });
  }
});

test("player.status reads live attributes, food and durable equipment through a zero-effect Base skill", async (t) => {
  const transport = createActionTransport({ items: [
    { name: "iron_pickaxe", count: 1, slot: 36, durabilityUsed: 40, maxDurability: 250 },
    { name: "bread", count: 3, slot: 9 },
    { name: "shield", count: 1, slot: 45, durabilityUsed: 6, maxDurability: 336 },
    { name: "iron_helmet", count: 1, slot: 5 },
  ] });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  bot.setQuickBarSlot(0);
  bot.health = 17;
  bot.food = 14;
  bot.foodSaturation = 3;
  bot.oxygenLevel = 15;
  bot.entity.attributes = { "minecraft:generic.max_health": { value: 20, modifiers: [{ operation: 0, amount: 4 }] } };
  Object.assign(bot.registry, {
    foodsByName: { bread: { foodPoints: 5 } },
    biomes: { 58: { id: 58, name: "warped_forest" } },
  });
  Object.assign(bot, { world: { getBiome: () => 58 } });
  const capabilities = createMinecraftCapabilities({ body: adapter });
  const skill = createMinecraftBaseTemplates({
    actions: adapter.actions, capabilities: () => capabilities,
    environment: () => ({ ...adapter.readEnvironmentIdentity(), ownerId: "owner", worldGeneration: "test" }),
  }).find((entry) => entry.implementationId === "minecraft.base.player_status");
  assert.ok(skill);
  assert.equal(skill.readOnly, true);
  assert.deepEqual(skill.declareEffects?.({}), []);
  assert.equal(skill.validateInputs?.({ eat: true }).ok, false);
  const request = { operationId: "status", inputs: {}, reservedEffects: [] };
  const { output } = await skill.invoke(request);
  assert.ok(isRecord(output));
  assert.equal(output.online, true);
  assert.equal(output.health, 17);
  assert.equal(output.maxHealth, 24);
  assert.equal(output.food, 14);
  assert.equal(output.saturation, 3);
  assert.equal(output.oxygen, 15);
  assert.equal(output.emptyInventorySlots, 34);
  assert.deepEqual(output.carriedEdibleItems, [{ slot: 9, name: "bread", count: 3, foodPoints: 5, totalFoodPoints: 15 }]);
  assert.deepEqual(output.carriedFoodTotals, {
    foodPoints: 15,
    saturation: 0,
    effectiveQuality: 15,
    itemCount: 3,
    excludedAdverseCount: 0,
  });
  assert.deepEqual(output.position, { x: 0.5, y: 64, z: 0.5 });
  assert.equal(output.dimension, "overworld");
  assert.equal(output.biome, "warped_forest");
  assert.deepEqual(output.mainHand, { state: "equipped", name: "iron_pickaxe", count: 1, durabilityRemaining: 210, maxDurability: 250 });
  assert.deepEqual(output.offHand, { state: "equipped", name: "shield", count: 1, durabilityRemaining: 330, maxDurability: 336 });
  assert.deepEqual(output.armor, { head: { state: "equipped", name: "iron_helmet", count: 1 },
    torso: { state: "empty" }, legs: { state: "empty" }, feet: { state: "empty" } });
  assert.deepEqual(bot.calls.filter(({ method }) => ["equip", "attack", "dig", "setControlState", "activateItem"].includes(method)), []);
  await adapter.shutdown();
  const offline = (await skill.invoke(request)).output;
  assert.ok(isRecord(offline));
  assert.equal(offline.online, false);
  assert.equal(offline.health, undefined);
  assert.equal(offline.oxygen, undefined);
  assert.equal(offline.carriedEdibleItems, undefined);
  assert.equal(offline.biome, undefined);
  assert.deepEqual(offline.mainHand, { state: "unknown" });
});

test("excavate re-equips the previously held damaged pickaxe after placing floor", async (t) => {
  for (const [label, tool, dirtSlot] of [
    ["unpinned tool", { item: "iron_pickaxe" }, 38],
    ["pinned hotbar slot swapped by main-inventory floor", { item: "iron_pickaxe", inventorySlot: 37 }, 9],
  ] as const) {
    await t.test(label, async (t) => {
      const transport = createActionTransport({
        items: [
          { name: "iron_pickaxe", count: 1, slot: 36, durabilityUsed: 8, maxDurability: 250 },
          { name: "iron_pickaxe", count: 1, slot: 37, durabilityUsed: 8, maxDurability: 250, enchants: ["efficiency"] },
          { name: "dirt", count: 4, slot: dirtSlot },
        ],
        blocks: [0, 1, 2].flatMap((x) => [62, 63, 64, 65, 66].map((y) =>
          block(y === 62 || (y === 63 && x !== 1) || (y === 64 && x > 0) ? "stone" : "air", { x, y, z: 0 }))),
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.setQuickBarSlot(1);
      if (dirtSlot < 36) {
        bot.afterEquip = () => {
          const pick = bot.items.find((entry) => entry.enchants !== undefined);
          const dirt = bot.items.find((entry) => entry.name === "dirt");
          if (bot.heldItem?.name === "dirt" && pick && dirt && dirt.slot < 36) {
            const oldSlot = dirt.slot;
            pick.slot = oldSlot;
            dirt.slot = 37;
            bot.inventory.slots[oldSlot] = pick;
            bot.inventory.slots[37] = dirt;
            bot.quickBarSlot = 1;
          } else if (bot.heldItem === pick && pick && dirt && pick.slot < 36) {
            const oldSlot = pick.slot;
            pick.slot = 37;
            dirt.slot = oldSlot;
            bot.inventory.slots[37] = pick;
            bot.inventory.slots[oldSlot] = dirt;
            bot.quickBarSlot = 1;
          }
        };
      }
      const result = await createMinecraftCapabilities({ body: adapter }).excavate({
        mode: "tunnel", direction: "E", length: 2, authorization: { edit: true, maxActions: 8 },
        tool, floorBlock: { item: "dirt" },
      });
      assert.equal(result.status, "completed", result.summary);
      assert.deepEqual(bot.getBlock({ x: 1, y: 63, z: 0 })?.name, "dirt");
      assert.deepEqual(bot.heldItem?.enchants, ["efficiency"]);
      assert.equal(result.stepsCompleted, 2);
    });
  }
});

test("excavate tracks pinned floorBlock across main-inventory tool swaps and fails closed when exhausted or mismatched", async (t) => {
  const cases = [
    {
      label: "main-inventory tool swaps held hotbar floorBlock across two steps without touching spares",
      items: [
        { name: "diamond_pickaxe", count: 1, slot: 22, durabilityUsed: 100, maxDurability: 1561 },
        { name: "diamond_pickaxe", count: 1, slot: 15, durabilityUsed: 1542, maxDurability: 1561 },
        { name: "cobblestone", count: 64, slot: 36 },
        { name: "cobblestone", count: 20, slot: 37 },
        { name: "cobblestone", count: 16, slot: 27, customName: "Lucky Cobble" },
      ],
      quickBarSlot: 0,
      tool: { item: "diamond_pickaxe", inventorySlot: 22 },
      floorBlock: { item: "cobblestone", inventorySlot: 36 },
      expectedStatus: "completed" as const,
      expectedStopReason: null,
      expectedSteps: 2,
      expectedPlaced: [true, true],
      expectedSpares: [
        { slot: 37, name: "cobblestone", count: 20 },
        { slot: 27, name: "cobblestone", count: 16 },
        { slot: 15, name: "diamond_pickaxe", count: 1, durabilityUsed: 1542 },
      ],
      expectedPinnedRemaining: { slot: 36, name: "cobblestone", count: 62 },
    },
    {
      label: "both tool and floorBlock pinned in main inventory ping-pong across two steps without touching spare",
      items: [
        { name: "torch", count: 8, slot: 36 },
        { name: "diamond_pickaxe", count: 1, slot: 22, durabilityUsed: 50, maxDurability: 1561 },
        { name: "cobblestone", count: 10, slot: 21 },
        { name: "cobblestone", count: 20, slot: 37 },
      ],
      quickBarSlot: 0,
      tool: { item: "diamond_pickaxe", inventorySlot: 22 },
      floorBlock: { item: "cobblestone", inventorySlot: 21 },
      expectedStatus: "completed" as const,
      expectedStopReason: null,
      expectedSteps: 2,
      expectedPlaced: [true, true],
      expectedSpares: [{ slot: 37, name: "cobblestone", count: 20 }],
      expectedPinnedRemaining: { slot: 36, name: "cobblestone", count: 8 },
    },
    {
      label: "exhausted pinned hotbar floorBlock stops with inventory_slot_empty without consuming spare",
      items: [
        { name: "diamond_pickaxe", count: 1, slot: 22, durabilityUsed: 100, maxDurability: 1561 },
        { name: "cobblestone", count: 1, slot: 36 },
        { name: "cobblestone", count: 20, slot: 37 },
      ],
      quickBarSlot: 0,
      tool: { item: "diamond_pickaxe", inventorySlot: 22 },
      floorBlock: { item: "cobblestone", inventorySlot: 36 },
      expectedStatus: "partial" as const,
      expectedStopReason: "inventory_slot_empty",
      expectedSteps: 1,
      expectedPlaced: [true, false],
      expectedSpares: [{ slot: 37, name: "cobblestone", count: 20 }],
      expectedPinnedRemaining: null,
    },
    {
      label: "exhausted pinned main-inventory floorBlock does not consume a spare swapped into its original slot",
      items: [
        { name: "diamond_pickaxe", count: 1, slot: 37, durabilityUsed: 100, maxDurability: 1561 },
        { name: "cobblestone", count: 20, slot: 36 },
        { name: "cobblestone", count: 1, slot: 21 },
      ],
      quickBarSlot: 0,
      tool: { item: "diamond_pickaxe", inventorySlot: 37 },
      floorBlock: { item: "cobblestone", inventorySlot: 21 },
      expectedStatus: "partial" as const,
      expectedStopReason: "inventory_slot_empty",
      expectedSteps: 1,
      expectedPlaced: [true, false],
      expectedSpares: [{ slot: 36, name: "cobblestone", count: 20 }],
      expectedPinnedRemaining: null,
    },
    {
      label: "wrong pinned floorBlock slot fails closed with inventory_slot_mismatch even when held slot has cobblestone",
      items: [
        { name: "diamond_pickaxe", count: 1, slot: 22, durabilityUsed: 100, maxDurability: 1561 },
        { name: "cobblestone", count: 32, slot: 36 },
        { name: "lapis_lazuli", count: 12, slot: 21 },
      ],
      quickBarSlot: 0,
      tool: { item: "diamond_pickaxe", inventorySlot: 22 },
      floorBlock: { item: "cobblestone", inventorySlot: 21 },
      expectedStatus: "partial" as const,
      expectedStopReason: "inventory_slot_mismatch",
      expectedSteps: 0,
      expectedPlaced: [false, false],
      expectedSpares: [{ slot: 21, name: "lapis_lazuli", count: 12 }],
      expectedPinnedRemaining: null,
    },
    {
      label: "exhausted pinned main-inventory stack reporting count 0 in hand fails closed without consuming spare",
      items: [
        { name: "diamond_pickaxe", count: 1, slot: 37, durabilityUsed: 100, maxDurability: 1561 },
        { name: "cobblestone", count: 20, slot: 36 },
        { name: "cobblestone", count: 1, slot: 21 },
      ],
      quickBarSlot: 0,
      tool: { item: "diamond_pickaxe", inventorySlot: 37 },
      floorBlock: { item: "cobblestone", inventorySlot: 21 },
      keepZeroCountHeld: true,
      expectedStatus: "partial" as const,
      expectedStopReason: "inventory_slot_empty",
      expectedSteps: 1,
      expectedPlaced: [true, false],
      expectedSpares: [{ slot: 36, name: "cobblestone", count: 20 }],
      expectedPinnedRemaining: null,
    },
    {
      label: "non-floor held_item after main-inventory placement with pre-existing spare fails closed instead of unpinning",
      items: [
        { name: "diamond_pickaxe", count: 1, slot: 37, durabilityUsed: 100, maxDurability: 1561 },
        { name: "cobblestone", count: 20, slot: 36 },
        { name: "cobblestone", count: 1, slot: 21 },
      ],
      quickBarSlot: 0,
      tool: { item: "diamond_pickaxe", inventorySlot: 37 },
      floorBlock: { item: "cobblestone", inventorySlot: 21 },
      restoreToolAfterZeroFloor: true,
      expectedStatus: "partial" as const,
      expectedStopReason: "inventory_slot_empty",
      expectedSteps: 1,
      expectedPlaced: [true, false],
      expectedSpares: [{ slot: 36, name: "cobblestone", count: 20 }],
      expectedPinnedRemaining: null,
    },
  ];

  for (const tc of cases) {
    await t.test(tc.label, async (t) => {
      const usedSlots = new Set(tc.items.map((item) => item.slot));
      const hotbarFillers = Array.from({ length: 9 }, (_, i) => 36 + i)
        .filter((slot) => !usedSlots.has(slot))
        .map((slot) => ({ name: "dirt", count: 8, slot }));
      const transport = createActionTransport({
        items: [...hotbarFillers, ...tc.items],
        blocks: [0, 1, 2].flatMap((x) =>
          [62, 63, 64, 65, 66].map((y) => {
            const name =
              y === 62 || (y === 63 && x === 0) || (y === 64 && x > 0) || (y === 65 && x > 0)
                ? "stone"
                : "air";
            return block(name, { x, y, z: 0 });
          })
        ),
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const slots = bot.inventory.slots;
      bot.inventory.items = () => slots.filter((item) => item !== null);
      bot.quickBarSlot = tc.quickBarSlot;
      bot.heldItem = slots[36 + tc.quickBarSlot];
      bot.clickWindow = async (source, button, mode) => {
        assert.equal(mode, 2);
        const destination = 36 + button;
        const from = slots[source];
        const to = slots[destination];
        slots[destination] = from && { ...from, slot: destination };
        slots[source] = to && { ...to, slot: source };
      };
      const updateHeldItem = () => {
        bot.heldItem = slots[36 + bot.quickBarSlot];
      };
      Object.assign(bot, { updateHeldItem });
      bot.equip = async (item, destination) => {
        assert.equal(destination, "hand");
        assert.ok(item.slot >= 36 && item.slot <= 44);
        bot.setQuickBarSlot(item.slot - 36);
        updateHeldItem();
      };
      const origPlaceBlock = bot.placeBlock.bind(bot);
      bot.placeBlock = async (...args) => {
        await origPlaceBlock(...args);
        if (bot.heldItem?.count === 0) {
          if ("restoreToolAfterZeroFloor" in tc && tc.restoreToolAfterZeroFloor) {
            slots[bot.heldItem.slot] = null;
            bot.heldItem = slots[21];
          } else if (!("keepZeroCountHeld" in tc && tc.keepZeroCountHeld)) {
            slots[bot.heldItem.slot] = null;
            bot.heldItem = null;
          }
        }
      };
      const origDig = bot.dig.bind(bot);
      bot.dig = async (...args) => {
        await origDig(...args);
        if (bot.heldItem?.maxDurability !== undefined) {
          bot.heldItem.durabilityUsed = (bot.heldItem.durabilityUsed ?? 0) + 1;
          const slotItem = slots[bot.heldItem.slot];
          if (slotItem !== null && slotItem !== undefined) {
            slotItem.durabilityUsed = bot.heldItem.durabilityUsed;
          }
        }
      };

      const result = await createMinecraftCapabilities({ body: adapter }).excavate({
        mode: "tunnel",
        direction: "E",
        length: 2,
        authorization: { edit: true, maxActions: 12 },
        tool: tc.tool,
        floorBlock: tc.floorBlock,
      });

      assert.equal(result.status, tc.expectedStatus, `${tc.label}: ${result.summary}`);
      assert.equal(result.stopReason, tc.expectedStopReason, `${tc.label}: ${result.summary}`);
      assert.equal(result.stepsCompleted, tc.expectedSteps, `${tc.label}: ${result.summary}`);
      assert.equal(bot.getBlock({ x: 1, y: 63, z: 0 })?.name === "cobblestone", tc.expectedPlaced[0], tc.label);
      assert.equal(bot.getBlock({ x: 2, y: 63, z: 0 })?.name === "cobblestone", tc.expectedPlaced[1], tc.label);
      for (const spare of tc.expectedSpares) {
        const observed = slots[spare.slot];
        assert.equal(observed?.name, spare.name, `${tc.label}: spare slot ${spare.slot} name`);
        assert.equal(observed?.count, spare.count, `${tc.label}: spare slot ${spare.slot} count`);
        if ("durabilityUsed" in spare && spare.durabilityUsed !== undefined) {
          assert.equal(observed?.durabilityUsed, spare.durabilityUsed, `${tc.label}: spare slot ${spare.slot} durability`);
        }
      }
      if (tc.expectedPinnedRemaining !== null) {
        const pinned = slots[tc.expectedPinnedRemaining.slot];
        assert.equal(pinned?.name, tc.expectedPinnedRemaining.name, tc.label);
        assert.equal(pinned?.count, tc.expectedPinnedRemaining.count, tc.label);
      }
    });
  }
});
