/**
 * Tests for off-hand shield observation + activation (`item.use_hold` /
 * `item.hold`) and bounded 2x2 player crafting-grid two-tool durability repair
 * (`item.repair`).
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftActionRuntime } from "../src/actions/runtime.ts";
import {
  formatLowerTierPickaxes,
  formatOverTierPickaxeWearFact,
  highTierPickaxeOverkillForBlock,
} from "../src/actions/targets.ts";
import type { MinecraftActionBotView } from "../src/actions/bot.ts";
import { createMinecraftBaseTemplates } from "../src/base/index.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { holdItem } from "../src/capabilities/interaction.ts";
import { captureMinecraftSnapshot } from "../src/perception/snapshot.ts";
import type { MinecraftSnapshotBotView } from "../src/perception/snapshot.ts";
import {
  block,
  createActionAdapter,
  createActionTransport,
  methods,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

interface FakeSlotItem {
  name: string;
  count: number;
  slot: number;
  type: number;
  metadata: number;
  durabilityUsed?: number;
  maxDurability?: number;
  enchants?: readonly { name: string; lvl: number }[];
}

function makeFakeSlot(
  slot: number,
  name: string,
  opts: {
    count?: number;
    type?: number;
    durabilityUsed?: number;
    maxDurability?: number;
    enchants?: readonly { name: string; lvl: number }[];
  } = {}
): FakeSlotItem {
  return {
    name,
    count: opts.count ?? 1,
    slot,
    type: opts.type ?? 100,
    metadata: 0,
    ...(opts.durabilityUsed === undefined ? {} : { durabilityUsed: opts.durabilityUsed }),
    ...(opts.maxDurability === undefined ? {} : { maxDurability: opts.maxDurability }),
    ...(opts.enchants === undefined ? {} : { enchants: opts.enchants }),
  };
}

function makeInventoryBot(options: {
  heldItem?: FakeSlotItem | null;
  slots?: Record<number, FakeSlotItem | null>;
  currentWindow?: unknown;
  simulate2x2Repair?: boolean;
}) {
  const slots: (FakeSlotItem | null)[] = new Array(46).fill(null);
  for (const [key, item] of Object.entries(options.slots ?? {})) {
    slots[Number(key)] = item;
  }
  let selectedItem: FakeSlotItem | null = null;
  let heldItem: FakeSlotItem | null = options.heldItem ?? null;
  const activateCalls: Array<boolean | undefined> = [];
  let deactivateCalls = 0;
  const equipCalls: Array<{ item: string; destination: string }> = [];
  const clickCalls: Array<{ slot: number; button: number; mode: number }> = [];

  const update2x2Output = () => {
    if (!options.simulate2x2Repair) return;
    const a = slots[1];
    const b = slots[2];
    const c = slots[3];
    const d = slots[4];
    if (
      a !== null &&
      b !== null &&
      c === null &&
      d === null &&
      a.name === b.name &&
      a.maxDurability !== undefined &&
      a.maxDurability > 0
    ) {
      const maxD = a.maxDurability;
      const rem1 = Math.max(0, maxD - (a.durabilityUsed ?? 0));
      const rem2 = Math.max(0, maxD - (b.durabilityUsed ?? 0));
      const bonus = Math.floor(maxD * 0.05);
      const nextRem = Math.min(maxD, rem1 + rem2 + bonus);
      slots[0] = makeFakeSlot(0, a.name, {
        type: a.type,
        durabilityUsed: maxD - nextRem,
        maxDurability: maxD,
      });
    } else {
      slots[0] = null;
    }
  };

  const inventory = {
    id: 0,
    type: "minecraft:inventory",
    title: "Inventory",
    inventoryStart: 9,
    inventoryEnd: 45,
    hotbarStart: 36,
    craftingResultSlot: 0,
    slots,
    get selectedItem() {
      return selectedItem;
    },
    set selectedItem(next: FakeSlotItem | null) {
      selectedItem = next;
    },
    items() {
      return slots.filter((entry): entry is FakeSlotItem => entry !== null);
    },
  };

  const bot: MinecraftActionBotView & {
    setSelected(item: FakeSlotItem | null): void;
  } = {
    entity: { position: { x: 0.5, y: 64, z: 0.5 }, onGround: true, yaw: 0, pitch: 0 },
    health: 20,
    food: 20,
    isAlive: true,
    inventory,
    get heldItem() {
      return heldItem;
    },
    currentWindow: options.currentWindow ?? null,
    activateItem(offHand?: boolean) {
      activateCalls.push(offHand);
    },
    deactivateItem() {
      deactivateCalls += 1;
    },
    async equip(item: unknown, destination: string) {
      const rec = item as FakeSlotItem;
      equipCalls.push({ item: rec.name, destination });
      if (destination === "off-hand") {
        const oldSlot = rec.slot;
        const prevOff = slots[45];
        slots[45] = { ...rec, slot: 45 };
        if (oldSlot >= 0 && oldSlot < 46 && oldSlot !== 45) {
          slots[oldSlot] = prevOff === null ? null : { ...prevOff, slot: oldSlot };
        }
      } else if (destination === "hand") {
        heldItem = rec;
      }
    },
    async clickWindow(slot: number, button: number, mode: number) {
      clickCalls.push({ slot, button, mode });
      if (mode === 1) {
        // Shift-click from crafting grid back to first empty player slot
        const moving = slots[slot];
        if (moving !== null) {
          for (let dest = 9; dest <= 44; dest += 1) {
            if (slots[dest] === null) {
              slots[dest] = { ...moving, slot: dest };
              slots[slot] = null;
              break;
            }
          }
          update2x2Output();
        }
        return;
      }
      if (slot === 0) {
        // Taking output consumes crafting grid slots 1 & 2
        if (slots[0] !== null && selectedItem === null) {
          selectedItem = slots[0];
          slots[0] = null;
          slots[1] = null;
          slots[2] = null;
        }
        return;
      }
      const existing = slots[slot];
      slots[slot] = selectedItem === null ? null : { ...selectedItem, slot };
      selectedItem = existing;
      update2x2Output();
    },
    async syncWindow() {
      // no-op in fake bot
    },
    setSelected(item: FakeSlotItem | null) {
      selectedItem = item;
    },
  };

  return {
    bot,
    slots,
    activateCalls,
    getDeactivateCalls: () => deactivateCalls,
    equipCalls,
    clickCalls,
    getHeldItem: () => heldItem,
  };
}

function makeRuntime(bot: MinecraftActionBotView) {
  const token = {};
  return createMinecraftActionRuntime({
    adapterId: "minecraft-mineflayer",
    ownerId: "test-owner",
    now: () => Date.now(),
    isCurrent: () => true,
    subscribeEvents: async () => () => undefined,
    readContext: () => ({
      state: "ready",
      connectionToken: token,
      bot,
      sourceEpoch: 1,
      environmentRevision: "rev-1",
      dimension: "overworld",
      worldIdentity: "world-1",
      worldGeneration: "gen-1",
    }),
    captureSnapshot: () => ({ captureId: "cap-1" } as never),
  });
}

/* ----------------------------------------------------- Off-hand observation */

test("snapshot self.held_item_summary and inventory.summary explicitly expose off-hand state", () => {
  const slots: (FakeSlotItem | null)[] = new Array(46).fill(null);
  slots[36] = makeFakeSlot(36, "iron_sword", { durabilityUsed: 10, maxDurability: 250 });
  slots[45] = makeFakeSlot(45, "shield", { durabilityUsed: 16, maxDurability: 336 });
  const snapWithShield = captureMinecraftSnapshot({
    bot: {
      entity: { position: { x: 0.5, y: 64, z: 0.5 }, onGround: true, yaw: 0, pitch: 0 },
      health: 20,
      food: 20,
      isAlive: true,
      heldItem: slots[36],
      inventory: { slots },
    } as unknown as MinecraftSnapshotBotView,
    capturedAt: 10_000,
    captureId: "cap-snap",
    snapshotSeq: 1,
    sourceId: "test-source",
    observedGameVersion: "1.20.1",
    configuredGameVersion: "1.20.1",
    selfEntityId: 1,
    onlineState: "online",
    sourceEpoch: 1,
    environmentRevision: "rev-1",
    worldIdentity: "world-1",
    dimension: "overworld",
  });
  const heldSummary = snapWithShield.observations.find(
    (entry) => entry.key === "self.held_item_summary"
  );
  const invSummary = snapWithShield.observations.find(
    (entry) => entry.key === "inventory.summary"
  );
  assert.equal(
    heldSummary?.value?.type === "string" ? heldSummary.value.value : "",
    "iron_sword x1 (durability 240/250) [s36, in inventory]; off-hand: shield x1 (durability 320/336)"
  );
  assert.match(
    invSummary?.value?.type === "string" ? invSummary.value.value : "",
    /shield x1 \(320\/336\) \[s45 off-hand\]/
  );

  // Bare hand + empty off-hand explicitly prints off-hand: empty
  slots[45] = null;
  const snapEmpty = captureMinecraftSnapshot({
    bot: {
      entity: { position: { x: 0.5, y: 64, z: 0.5 }, onGround: true, yaw: 0, pitch: 0 },
      health: 20,
      food: 20,
      isAlive: true,
      heldItem: null,
      inventory: { slots },
    } as unknown as MinecraftSnapshotBotView,
    capturedAt: 10_000,
    captureId: "cap-snap",
    snapshotSeq: 1,
    sourceId: "test-source",
    observedGameVersion: "1.20.1",
    configuredGameVersion: "1.20.1",
    selfEntityId: 1,
    onlineState: "online",
    sourceEpoch: 1,
    environmentRevision: "rev-1",
    worldIdentity: "world-1",
    dimension: "overworld",
  });
  const emptyHeld = snapEmpty.observations.find(
    (entry) => entry.key === "self.held_item_summary"
  );
  assert.equal(
    emptyHeld?.value?.type === "string" ? emptyHeld.value.value : "",
    "empty (bare hand); off-hand: empty"
  );
});

/* ----------------------------------------------------- Off-hand shield hold */

test("useItemHold rejects melee weapons and digging tools before dispatch", async () => {
  const sword = makeFakeSlot(36, "iron_sword");
  const env = makeInventoryBot({ heldItem: sword, slots: { 36: sword } });
  const runtime = makeRuntime(env.bot);
  for (const item of ["iron_sword", "minecraft:iron_sword", "stone_pickaxe", "stone_axe", "iron_shovel", "wooden_hoe"]) {
    const result = await runtime.port.useItemHold({ item, durationMs: 50 });
    assert.equal(result.status, "rejected", item);
    assert.equal(result.stopReason, "invalid_input", item);
    assert.match(result.summary, /item\.equip.*entity\.hit or entity\.engage.*block\.mine/);
  }
  assert.deepEqual(env.activateCalls, []);
  assert.deepEqual(env.equipCalls, []);
  assert.equal(env.getDeactivateCalls(), 0);
});

test("useItemHold reports shield wear, health loss and the nearest hostile's direction without turning", async (t) => {
  for (const [hand, yaw] of [["off-hand", 0], ["main", Math.PI]] as const) {
    await t.test(hand, async () => {
      const slot = hand === "off-hand" ? 45 : 36;
      const shield = makeFakeSlot(slot, "shield", { durabilityUsed: 3, maxDurability: 336 });
      const env = makeInventoryBot({ heldItem: hand === "main" ? shield : null, slots: { [slot]: shield } });
      let turns = 0;
      let health = 20;
      const runtime = makeRuntime({
        ...env.bot,
        entity: { position: { x: 0.5, y: 64, z: 0.5 }, yaw },
        entities: {
          1: { name: "skeleton", type: "hostile", position: { x: 0.5, y: 64, z: -4.5 } },
          2: { name: "zombie", type: "hostile", position: { x: 0.5, y: 64, z: 2.5 } },
          3: { name: "cow", type: "animal", position: { x: 0.5, y: 64, z: -0.5 } },
        },
        look() { turns += 1; },
        deactivateItem() {
          env.bot.deactivateItem?.();
          shield.durabilityUsed = 5;
          health = 18;
        },
        get health() { return health; },
      });
      const result = await runtime.port.useItemHold({ item: "shield", hand, durationMs: 50 });
      assert.equal(result.status, "completed", result.summary);
      assert.match(result.summary, /held shield(?: \(off-hand\))? for \d+ms and released it/);
      assert.match(result.summary, /shield durability -2/);
      assert.match(result.summary, /health 20->18/);
      if (hand === "off-hand") {
        assert.match(result.summary, /nearest hostile zombie is behind/);
      } else {
        assert.doesNotMatch(result.summary, /is behind/);
      }
      assert.equal(turns, 0);
    });
  }
});

test("useItemHold raises off-hand shield via activateItem(true) without disturbing main-hand sword", async () => {
  const sword = makeFakeSlot(36, "iron_sword", { durabilityUsed: 5, maxDurability: 250 });
  const shield = makeFakeSlot(45, "shield", { durabilityUsed: 0, maxDurability: 336 });
  const env = makeInventoryBot({
    heldItem: sword,
    slots: { 36: sword, 45: shield },
  });
  const runtime = makeRuntime(env.bot);

  // Implicit off-hand detection when shield is already in slot 45 and sword is in main hand
  const implicitRes = await runtime.port.useItemHold({
    item: "shield",
    durationMs: 60,
  });
  assert.equal(implicitRes.status, "completed", implicitRes.summary);
  assert.deepEqual(env.activateCalls, [true]);
  assert.equal(env.getDeactivateCalls(), 1);
  assert.equal(env.equipCalls.length, 0);
  assert.equal(env.getHeldItem()?.name, "iron_sword");
  assert.match(implicitRes.summary, /\(off-hand\)/);

  // Explicit hand: "off-hand" from backpack equips to off-hand without touching main hand
  const backpackShield = makeFakeSlot(12, "shield", { durabilityUsed: 20, maxDurability: 336 });
  const env2 = makeInventoryBot({
    heldItem: sword,
    slots: { 36: sword, 12: backpackShield },
  });
  const runtime2 = makeRuntime(env2.bot);
  const explicitRes = await runtime2.port.useItemHold({
    item: "shield",
    inventorySlot: 12,
    hand: "off-hand",
    durationMs: 60,
  });
  assert.equal(explicitRes.status, "completed", explicitRes.summary);
  assert.deepEqual(env2.equipCalls, [{ item: "shield", destination: "off-hand" }]);
  assert.deepEqual(env2.activateCalls, [true]);
  assert.equal(env2.getHeldItem()?.name, "iron_sword");
  assert.equal(env2.slots[45]?.name, "shield");

  // Explicit hand: "main" activates main hand (false)
  const bow = makeFakeSlot(37, "bow", { durabilityUsed: 0, maxDurability: 384 });
  const env3 = makeInventoryBot({
    heldItem: bow,
    slots: { 37: bow },
  });
  const runtime3 = makeRuntime(env3.bot);
  const mainRes = await runtime3.port.useItemHold({
    item: "bow",
    hand: "main",
    durationMs: 60,
  });
  assert.equal(mainRes.status, "completed", mainRes.summary);
  assert.deepEqual(env3.activateCalls, [false]);

  // Invalid hand is rejected fail-closed before any SDK call
  const badRes = await runtime3.port.useItemHold({
    item: "shield",
    hand: "foot" as "off-hand",
    durationMs: 60,
  });
  assert.equal(badRes.status, "rejected");
  assert.equal(badRes.stopReason, "invalid_input");

  // Off-hand equip failure, unconfirmed readback, missing bot.equip, and mid-hold cancel
  const failEquipEnv = makeInventoryBot({
    heldItem: sword,
    slots: { 36: sword, 12: backpackShield },
  });
  failEquipEnv.bot.equip = async () => {
    throw new Error("equip_boom");
  };
  const failEquipRes = await makeRuntime(failEquipEnv.bot).port.useItemHold({
    item: "shield",
    hand: "off-hand",
    durationMs: 60,
  });
  assert.equal(failEquipRes.status, "failed");
  assert.equal(failEquipRes.stopReason, "off_hand_equip_failed");

  const unconfEnv = makeInventoryBot({
    heldItem: sword,
    slots: { 36: sword, 12: backpackShield },
  });
  unconfEnv.bot.equip = async () => undefined; // returns without moving item to slot 45
  const unconfRes = await makeRuntime(unconfEnv.bot).port.useItemHold({
    item: "shield",
    hand: "off-hand",
    durationMs: 60,
  });
  assert.equal(unconfRes.status, "failed");
  assert.equal(unconfRes.stopReason, "off_hand_equip_unconfirmed");

  const noEquipEnv = makeInventoryBot({
    heldItem: sword,
    slots: { 36: sword, 12: backpackShield },
  });
  delete (noEquipEnv.bot as { equip?: unknown }).equip;
  const noEquipRes = await makeRuntime(noEquipEnv.bot).port.useItemHold({
    item: "shield",
    hand: "off-hand",
    durationMs: 60,
  });
  assert.equal(noEquipRes.status, "rejected");
  assert.equal(noEquipRes.stopReason, "unsupported");

  // Mid-hold AbortSignal triggers deactivateItem cleanup and reports cancelled
  const cancelEnv = makeInventoryBot({
    heldItem: sword,
    slots: { 36: sword, 45: shield },
  });
  const abortCtrl = new AbortController();
  setTimeout(() => abortCtrl.abort("stop_block"), 25);
  const cancelRes = await makeRuntime(cancelEnv.bot).port.useItemHold({
    item: "shield",
    hand: "off-hand",
    durationMs: 2_000,
    signal: abortCtrl.signal,
  });
  assert.equal(cancelRes.status, "cancelled");
  assert.deepEqual(cancelEnv.activateCalls, [true]);
  assert.equal(cancelEnv.getDeactivateCalls(), 1);

  // Capability holdItem forwards hand: "off-hand" to useItemHold
  let forwardedHand: string | undefined;
  const holdCapRes = await holdItem(
    {
      body: {
        readEnvironmentIdentity: () => ({
          worldIdentity: "world-1",
          worldGeneration: "gen-1",
          dimension: "overworld",
          sourceEpoch: 1,
          environmentRevision: "rev-1",
        }),
        captureSnapshot: () =>
          ({
            captureId: "cap-hold",
            capturedAt: Date.now(),
            onlineState: "online",
            dimension: "overworld",
            observations: [],
          }) as never,
        readBlocks: () => ({ facts: [] }) as never,
        actions: {
          useItemHold: async (req: { readonly hand?: string }) => {
            forwardedHand = req.hand;
            return {
              actionId: "act-hold",
              actionType: "use_item_hold",
              status: "completed",
              stopReason: null,
              resourceChanges: [],
              summary: "held shield (off-hand)",
            } as never;
          },
        } as never,
      },
      navigation: {} as never,
    },
    { item: "shield", hand: "off-hand", durationMs: 100 }
  );
  assert.equal(holdCapRes.status, "completed");
  assert.equal(forwardedHand, "off-hand");
});

/* --------------------------------------------------------- 2x2 tool repair */

test("item.repair template validates inputs fail-closed and combines two damaged pickaxes in 2x2 grid", async () => {
  const templates = createMinecraftBaseTemplates({ actions: {} as never });
  const repairTemplate = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/repair_items"
  )!;
  assert.ok(repairTemplate);

  const inputCases: readonly [string, Record<string, unknown>, boolean][] = [
    [
      "valid repair request",
      {
        item: "stone_pickaxe",
        firstSlot: { namespace: "player", slot: 9 },
        secondSlot: { namespace: "player", slot: 10 },
      },
      true,
    ],
    [
      "same slot rejected",
      {
        item: "stone_pickaxe",
        firstSlot: { namespace: "player", slot: 9 },
        secondSlot: { namespace: "player", slot: 9 },
      },
      false,
    ],
    [
      "window namespace rejected",
      {
        item: "stone_pickaxe",
        firstSlot: { namespace: "window", slot: 9 },
        secondSlot: { namespace: "player", slot: 10 },
      },
      false,
    ],
    [
      "worn armor firstSlot 6 and destination 6 accepted",
      {
        item: "iron_chestplate",
        firstSlot: { namespace: "player", slot: 6 },
        secondSlot: { namespace: "player", slot: 10 },
        destination: { namespace: "player", slot: 6 },
      },
      true,
    ],
    [
      "off-hand destination slot 45 accepted",
      {
        item: "shield",
        firstSlot: { namespace: "player", slot: 45 },
        secondSlot: { namespace: "player", slot: 10 },
        destination: { namespace: "player", slot: 45 },
      },
      true,
    ],
    [
      "crafting grid slot 4 rejected",
      {
        item: "stone_pickaxe",
        firstSlot: { namespace: "player", slot: 4 },
        secondSlot: { namespace: "player", slot: 10 },
      },
      false,
    ],
    [
      "out-of-range destination slot 46 rejected",
      {
        item: "stone_pickaxe",
        firstSlot: { namespace: "player", slot: 9 },
        secondSlot: { namespace: "player", slot: 10 },
        destination: { namespace: "player", slot: 46 },
      },
      false,
    ],
  ];
  for (const [label, inputs, expectedOk] of inputCases) {
    assert.equal(repairTemplate.validateInputs?.(inputs)?.ok, expectedOk, label);
  }

  // Happy path: combine two heavily damaged stone pickaxes (11/131 + 16/131 + 6 bonus = 33/131)
  const pick1 = makeFakeSlot(9, "stone_pickaxe", { durabilityUsed: 120, maxDurability: 131 });
  const pick2 = makeFakeSlot(10, "stone_pickaxe", { durabilityUsed: 115, maxDurability: 131 });
  const env = makeInventoryBot({
    slots: { 9: pick1, 10: pick2 },
    simulate2x2Repair: true,
  });
  const runtime = makeRuntime(env.bot);
  const res = await runtime.port.repair!({
    item: "stone_pickaxe",
    firstSlot: { namespace: "player", slot: 9 },
    secondSlot: { namespace: "player", slot: 10 },
  });
  assert.equal(res.status, "completed", res.summary);
  assert.equal(env.slots[9]?.name, "stone_pickaxe");
  assert.equal(env.slots[9]?.durabilityUsed, 131 - 33);
  assert.equal(env.slots[10], null);
  assert.equal(env.slots[1], null);
  assert.equal(env.slots[2], null);
  assert.match(res.summary, /11\/131 \+ 16\/131 -> 33\/131/);
});

test("item.repair natively repairs worn armor (5..8) and off-hand (45) even with full 9..44 storage, validates armor destinations, and rolls back to worn slot", async () => {
  const fullFiller: Record<number, ReturnType<typeof makeFakeSlot>> = {};
  for (let slot = 9; slot <= 44; slot += 1) {
    fullFiller[slot] = makeFakeSlot(slot, "cobblestone", { count: 64 });
  }

  // 1. Worn iron_chestplate (slot 6) + carried iron_chestplate (slot 20) with full 9..44 bag
  const envArmor = makeInventoryBot({
    slots: {
      ...fullFiller,
      6: makeFakeSlot(6, "iron_chestplate", { durabilityUsed: 200, maxDurability: 240 }),
      20: makeFakeSlot(20, "iron_chestplate", { durabilityUsed: 180, maxDurability: 240 }),
    },
    simulate2x2Repair: true,
  });
  const resArmor = await makeRuntime(envArmor.bot).port.repair!({
    item: "iron_chestplate",
    firstSlot: { namespace: "player", slot: 6 },
    secondSlot: { namespace: "player", slot: 20 },
  });
  assert.equal(resArmor.status, "completed", resArmor.summary);
  assert.equal(envArmor.slots[6]?.name, "iron_chestplate");
  assert.equal(envArmor.slots[6]?.durabilityUsed, 240 - 112); // 40 + 60 + floor(240*0.05)=12 => 112 rem
  assert.equal(envArmor.slots[20], null);
  assert.equal(envArmor.slots[1], null);
  assert.equal(envArmor.slots[2], null);

  // 2. Off-hand shield (slot 45) + carried shield (slot 20) with explicit destination 45
  const envOffhand = makeInventoryBot({
    slots: {
      45: makeFakeSlot(45, "shield", { durabilityUsed: 300, maxDurability: 336 }),
      20: makeFakeSlot(20, "shield", { durabilityUsed: 280, maxDurability: 336 }),
    },
    simulate2x2Repair: true,
  });
  const resOffhand = await makeRuntime(envOffhand.bot).port.repair!({
    item: "shield",
    firstSlot: { namespace: "player", slot: 45 },
    secondSlot: { namespace: "player", slot: 20 },
    destination: { namespace: "player", slot: 45 },
  });
  assert.equal(resOffhand.status, "completed", resOffhand.summary);
  assert.equal(envOffhand.slots[45]?.name, "shield");
  assert.equal(envOffhand.slots[45]?.durabilityUsed, 336 - 108); // 36 + 56 + floor(336*0.05)=16 => 108 rem
  assert.equal(envOffhand.slots[20], null);

  // 3. Incompatible armor destination rejected with zero clicks
  const envBadDest = makeInventoryBot({
    slots: {
      9: makeFakeSlot(9, "stone_pickaxe", { durabilityUsed: 100, maxDurability: 131 }),
      10: makeFakeSlot(10, "stone_pickaxe", { durabilityUsed: 100, maxDurability: 131 }),
    },
    simulate2x2Repair: true,
  });
  const resBadDest = await makeRuntime(envBadDest.bot).port.repair!({
    item: "stone_pickaxe",
    firstSlot: { namespace: "player", slot: 9 },
    secondSlot: { namespace: "player", slot: 10 },
    destination: { namespace: "player", slot: 6 },
  });
  assert.equal(resBadDest.status, "rejected", resBadDest.summary);
  assert.equal(resBadDest.stopReason, "destination_slot_unavailable");
  assert.match(resBadDest.summary, /torso armor slot.*cannot hold stone_pickaxe/);
  assert.equal(envBadDest.clickCalls.length, 0);

  // 4. Missing output rolls back grid slots 1->6 and 2->20 even when 9..44 is completely full
  const envRollback = makeInventoryBot({
    slots: {
      ...fullFiller,
      6: makeFakeSlot(6, "iron_chestplate", { durabilityUsed: 200, maxDurability: 240 }),
      20: makeFakeSlot(20, "iron_chestplate", { durabilityUsed: 180, maxDurability: 240 }),
    },
    simulate2x2Repair: false,
  });
  const resRollback = await makeRuntime(envRollback.bot).port.repair!({
    item: "iron_chestplate",
    firstSlot: { namespace: "player", slot: 6 },
    secondSlot: { namespace: "player", slot: 20 },
  });
  assert.equal(resRollback.status, "failed", resRollback.summary);
  assert.equal(resRollback.stopReason, "repair_result_missing");
  assert.equal(envRollback.slots[6]?.name, "iron_chestplate");
  assert.equal(envRollback.slots[20]?.name, "iron_chestplate");
  assert.equal(envRollback.slots[1], null);
  assert.equal(envRollback.slots[2], null);
});

test("item.repair enforces enchantment guard, damageability, grid/cursor/container checks, and missing-result rollback", async () => {
  // 1. Enchanted tool refused unless allowStripEnchantments: true
  const enchPick1 = makeFakeSlot(9, "iron_pickaxe", {
    durabilityUsed: 200,
    maxDurability: 250,
    enchants: [{ name: "efficiency", lvl: 3 }],
  });
  const pick2 = makeFakeSlot(10, "iron_pickaxe", {
    durabilityUsed: 210,
    maxDurability: 250,
  });
  const envEnch = makeInventoryBot({
    slots: { 9: enchPick1, 10: pick2 },
    simulate2x2Repair: true,
  });
  const rtEnch = makeRuntime(envEnch.bot);
  const refusedEnch = await rtEnch.port.repair!({
    item: "iron_pickaxe",
    firstSlot: { namespace: "player", slot: 9 },
    secondSlot: { namespace: "player", slot: 10 },
  });
  assert.equal(refusedEnch.status, "rejected");
  assert.equal(refusedEnch.stopReason, "enchantments_would_be_stripped");
  assert.equal(envEnch.clickCalls.length, 0);

  // Explicit allowStripEnchantments: true succeeds and reports enchantmentsCleared
  const allowedEnch = await rtEnch.port.repair!({
    item: "iron_pickaxe",
    firstSlot: { namespace: "player", slot: 9 },
    secondSlot: { namespace: "player", slot: 10 },
    allowStripEnchantments: true,
  });
  assert.equal(allowedEnch.status, "completed", allowedEnch.summary);
  assert.match(allowedEnch.summary, /enchantments cleared/);

  // 2. Non-damageable item rejected
  const envStone = makeInventoryBot({
    slots: { 9: makeFakeSlot(9, "cobblestone"), 10: makeFakeSlot(10, "cobblestone") },
  });
  const resStone = await makeRuntime(envStone.bot).port.repair!({
    item: "cobblestone",
    firstSlot: { namespace: "player", slot: 9 },
    secondSlot: { namespace: "player", slot: 10 },
  });
  assert.equal(resStone.status, "rejected");
  assert.equal(resStone.stopReason, "item_not_repairable");
  assert.equal(envStone.clickCalls.length, 0);

  // 3. Undamaged pair or single full-durability copy rejected with zero clicks
  for (const [label, used1, used2, expectedSlot] of [
    ["both undamaged", 0, 0, null],
    ["first slot full + second damaged", 0, 90, "player:9"],
    ["first damaged + second slot full", 90, 0, "player:10"],
  ] as const) {
    const envFresh = makeInventoryBot({
      slots: {
        9: makeFakeSlot(9, "stone_pickaxe", { durabilityUsed: used1, maxDurability: 131 }),
        10: makeFakeSlot(10, "stone_pickaxe", { durabilityUsed: used2, maxDurability: 131 }),
      },
    });
    const resFresh = await makeRuntime(envFresh.bot).port.repair!({
      item: "stone_pickaxe",
      firstSlot: { namespace: "player", slot: 9 },
      secondSlot: { namespace: "player", slot: 10 },
    });
    assert.equal(resFresh.status, "rejected", label);
    assert.equal(resFresh.stopReason, "items_not_damaged", label);
    assert.equal(envFresh.clickCalls.length, 0, label);
    if (expectedSlot !== null) {
      assert.match(resFresh.summary, new RegExp(`${expectedSlot}.*full-durability.*wastes`, "i"), label);
    }
  }

  // 4. Open container window rejected
  const envContainer = makeInventoryBot({
    slots: {
      9: makeFakeSlot(9, "stone_pickaxe", { durabilityUsed: 50, maxDurability: 131 }),
      10: makeFakeSlot(10, "stone_pickaxe", { durabilityUsed: 50, maxDurability: 131 }),
    },
    currentWindow: { id: 2, type: "minecraft:generic_9x3" },
  });
  const resContainer = await makeRuntime(envContainer.bot).port.repair!({
    item: "stone_pickaxe",
    firstSlot: { namespace: "player", slot: 9 },
    secondSlot: { namespace: "player", slot: 10 },
  });
  assert.equal(resContainer.status, "rejected");
  assert.equal(resContainer.stopReason, "container_open");

  // 5. Occupied 2x2 crafting grid rejected
  const envGrid = makeInventoryBot({
    slots: {
      1: makeFakeSlot(1, "stick"),
      9: makeFakeSlot(9, "stone_pickaxe", { durabilityUsed: 50, maxDurability: 131 }),
      10: makeFakeSlot(10, "stone_pickaxe", { durabilityUsed: 50, maxDurability: 131 }),
    },
  });
  const resGrid = await makeRuntime(envGrid.bot).port.repair!({
    item: "stone_pickaxe",
    firstSlot: { namespace: "player", slot: 9 },
    secondSlot: { namespace: "player", slot: 10 },
  });
  assert.equal(resGrid.status, "rejected");
  assert.equal(resGrid.stopReason, "grid_occupied");

  // 6. Missing output slot 0 rolls back inputs to player inventory and fails cleanly
  const envNoOut = makeInventoryBot({
    slots: {
      9: makeFakeSlot(9, "stone_pickaxe", { durabilityUsed: 100, maxDurability: 131 }),
      10: makeFakeSlot(10, "stone_pickaxe", { durabilityUsed: 100, maxDurability: 131 }),
    },
    simulate2x2Repair: false,
  });
  const resNoOut = await makeRuntime(envNoOut.bot).port.repair!({
    item: "stone_pickaxe",
    firstSlot: { namespace: "player", slot: 9 },
    secondSlot: { namespace: "player", slot: 10 },
  });
  assert.equal(resNoOut.status, "failed");
  assert.equal(resNoOut.stopReason, "repair_result_missing");
  assert.equal(envNoOut.slots[1], null);
  assert.equal(envNoOut.slots[2], null);
  assert.equal(
    envNoOut.slots.filter((s) => s?.name === "stone_pickaxe").length,
    2
  );

  // 7. Failed repair of enchanted tool does NOT falsely report enchantmentsCleared: true
  const envFailEnch = makeInventoryBot({
    slots: {
      9: makeFakeSlot(9, "iron_pickaxe", {
        durabilityUsed: 200,
        maxDurability: 250,
        enchants: [{ name: "unbreaking", lvl: 2 }],
      }),
      10: makeFakeSlot(10, "iron_pickaxe", { durabilityUsed: 200, maxDurability: 250 }),
    },
    simulate2x2Repair: false,
  });
  const resFailEnch = await makeRuntime(envFailEnch.bot).port.repair!({
    item: "iron_pickaxe",
    firstSlot: { namespace: "player", slot: 9 },
    secondSlot: { namespace: "player", slot: 10 },
    allowStripEnchantments: true,
  });
  assert.equal(resFailEnch.status, "failed");
  const failDurEffect = resFailEnch.observedEffects.find(
    (e) => e.kind === "item.repair_durability"
  )?.observed as Record<string, unknown>;
  assert.equal(failDurEffect?.enchantmentsCleared, false);

  // 8. Additional fail-closed guards: cursor_occupied, item_mismatch, item_not_single_tool, destination_occupied
  const envCursor = makeInventoryBot({
    slots: {
      9: makeFakeSlot(9, "stone_pickaxe", { durabilityUsed: 50, maxDurability: 131 }),
      10: makeFakeSlot(10, "stone_pickaxe", { durabilityUsed: 50, maxDurability: 131 }),
    },
  });
  envCursor.bot.setSelected(makeFakeSlot(-1, "dirt"));
  assert.equal(
    (
      await makeRuntime(envCursor.bot).port.repair!({
        item: "stone_pickaxe",
        firstSlot: { namespace: "player", slot: 9 },
        secondSlot: { namespace: "player", slot: 10 },
      })
    ).stopReason,
    "cursor_occupied"
  );

  const envMismatch = makeInventoryBot({
    slots: {
      9: makeFakeSlot(9, "stone_pickaxe", { durabilityUsed: 50, maxDurability: 131 }),
      10: makeFakeSlot(10, "iron_pickaxe", { durabilityUsed: 50, maxDurability: 250 }),
    },
  });
  assert.equal(
    (
      await makeRuntime(envMismatch.bot).port.repair!({
        item: "stone_pickaxe",
        firstSlot: { namespace: "player", slot: 9 },
        secondSlot: { namespace: "player", slot: 10 },
      })
    ).stopReason,
    "item_mismatch"
  );

  const envStacked = makeInventoryBot({
    slots: {
      9: makeFakeSlot(9, "stone_pickaxe", { count: 2, durabilityUsed: 50, maxDurability: 131 }),
      10: makeFakeSlot(10, "stone_pickaxe", { durabilityUsed: 50, maxDurability: 131 }),
    },
  });
  assert.equal(
    (
      await makeRuntime(envStacked.bot).port.repair!({
        item: "stone_pickaxe",
        firstSlot: { namespace: "player", slot: 9 },
        secondSlot: { namespace: "player", slot: 10 },
      })
    ).stopReason,
    "item_not_single_tool"
  );

  const envDestOcc = makeInventoryBot({
    slots: {
      9: makeFakeSlot(9, "stone_pickaxe", { durabilityUsed: 50, maxDurability: 131 }),
      10: makeFakeSlot(10, "stone_pickaxe", { durabilityUsed: 50, maxDurability: 131 }),
      11: makeFakeSlot(11, "torch", { count: 4 }),
    },
  });
  assert.equal(
    (
      await makeRuntime(envDestOcc.bot).port.repair!({
        item: "stone_pickaxe",
        firstSlot: { namespace: "player", slot: 9 },
        secondSlot: { namespace: "player", slot: 10 },
        destination: { namespace: "player", slot: 11 },
      })
    ).stopReason,
    "destination_occupied"
  );

  // 9. Slot-45 firstSlot falls back to secondSlot (slot 10) via repair_items base template invoke/output
  const envSlot45 = makeInventoryBot({
    slots: {
      45: makeFakeSlot(45, "shield", { durabilityUsed: 200, maxDurability: 336 }),
      10: makeFakeSlot(10, "shield", { durabilityUsed: 220, maxDurability: 336 }),
    },
    simulate2x2Repair: true,
  });
  const rt45 = makeRuntime(envSlot45.bot);
  const tpl45 = createMinecraftBaseTemplates({ actions: rt45.port }).find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/repair_items"
  )!;
  const tplOut = await tpl45.invoke({
    operationId: "op-repair-45",
    inputs: {
      item: "shield",
      firstSlot: { namespace: "player", slot: 45 },
      secondSlot: { namespace: "player", slot: 10 },
    },
    reservedEffects: [],
  });
  assert.equal(tplOut.receipt.status, "completed");
  const out = tplOut.output as Record<string, unknown>;
  assert.equal(out.item, "shield");
  assert.equal(out.durabilityAfter, 268);
  assert.equal(out.maxDurability, 336);
  assert.equal(out.enchantmentsCleared, false);
  assert.equal(envSlot45.slots[10]?.name, "shield");

  // 10. Mid-repair AbortSignal awaits grid cleanup and returns cancelled with empty grid
  const envCancel = makeInventoryBot({
    slots: {
      9: makeFakeSlot(9, "stone_pickaxe", { durabilityUsed: 100, maxDurability: 131 }),
      10: makeFakeSlot(10, "stone_pickaxe", { durabilityUsed: 100, maxDurability: 131 }),
    },
    simulate2x2Repair: false,
  });
  const repairCancel = new AbortController();
  const origClick = envCancel.bot.clickWindow!;
  let clickNum = 0;
  envCancel.bot.clickWindow = async (slot, button, mode) => {
    clickNum += 1;
    await origClick(slot, button, mode);
    if (clickNum === 4) {
      // Abort right after both tools are placed in grid slots 1 & 2
      repairCancel.abort("user_cancel");
    }
  };
  const cancelRepairRes = await makeRuntime(envCancel.bot).port.repair!({
    item: "stone_pickaxe",
    firstSlot: { namespace: "player", slot: 9 },
    secondSlot: { namespace: "player", slot: 10 },
    signal: repairCancel.signal,
  });
  assert.equal(cancelRepairRes.status, "cancelled");
  assert.equal(envCancel.slots[1], null);
  assert.equal(envCancel.slots[2], null);
  assert.equal(
    envCancel.slots.filter((s) => s?.name === "stone_pickaxe").length,
    2
  );
});

test("high-tier pickaxe over-tier wear lookup and formatting report factual cost without nagging or auto-switching", async (t) => {
  const lookupCases: ReadonlyArray<{
    readonly label: string;
    readonly tool: string;
    readonly blockName: string;
    readonly expected: { heldTier: string; minimumTier: string } | null;
  }> = [
    { label: "diamond on netherrack", tool: "diamond_pickaxe", blockName: "netherrack", expected: { heldTier: "diamond", minimumTier: "wooden" } },
    { label: "iron on stone", tool: "iron_pickaxe", blockName: "stone", expected: { heldTier: "iron", minimumTier: "wooden" } },
    { label: "iron on iron_ore (stone tier)", tool: "iron_pickaxe", blockName: "iron_ore", expected: { heldTier: "iron", minimumTier: "stone" } },
    { label: "iron on diamond_ore (matching tier)", tool: "iron_pickaxe", blockName: "diamond_ore", expected: null },
    { label: "diamond on obsidian (matching tier)", tool: "diamond_pickaxe", blockName: "obsidian", expected: null },
    { label: "stone on stone (already low tier)", tool: "stone_pickaxe", blockName: "stone", expected: null },
    { label: "diamond on dirt (non-pickaxe block)", tool: "diamond_pickaxe", blockName: "dirt", expected: null },
  ];
  for (const row of lookupCases) {
    assert.deepEqual(highTierPickaxeOverkillForBlock(row.tool, row.blockName), row.expected, row.label);
  }

  const lower = formatLowerTierPickaxes(
    [
      { name: "golden_pickaxe", slot: 36, durabilityRemaining: 32, maxDurability: 32 },
      { name: "stone_pickaxe", slot: 19, durabilityRemaining: 131, maxDurability: 131 },
      { name: "stone_pickaxe", slot: 38, durabilityRemaining: 24, maxDurability: 131 },
      { name: "iron_pickaxe", slot: 37, durabilityRemaining: 200, maxDurability: 250 },
    ],
    "iron",
    "wooden"
  );
  assert.deepEqual(lower, ["stone_pickaxe slot 19 (131/131)", "stone_pickaxe slot 38 (24/131)"]);

  assert.equal(
    formatOverTierPickaxeWearFact({
      toolName: "iron_pickaxe",
      heldTier: "iron",
      minimumTier: "wooden",
      wearCount: 1,
      blockScope: "stone",
      remainingDurability: 240,
      maxDurability: 250,
      lowerTierPickaxes: [],
    }),
    null,
    "iron_pickaxe without a lower-tier pickaxe in inventory must stay quiet"
  );
  assert.match(
    formatOverTierPickaxeWearFact({
      toolName: "diamond_pickaxe",
      heldTier: "diamond",
      minimumTier: "wooden",
      wearCount: 12,
      blockScope: "12 block(s)",
      remainingDurability: 1500,
      maxDurability: 1561,
      lowerTierPickaxes: [],
    }) ?? "",
    /used diamond_pickaxe \(-12 dur, 1500\/1561 left\) on 12 block\(s\) harvestable by wooden_pickaxe\+/
  );

  await t.test("block.mine reports factual over-tier wear when iron_pickaxe mines stone alongside a stone_pickaxe without auto-equipping", async (t) => {
    const transport = createActionTransport({
      blocks: [
        block("stone", { x: 2, y: 64, z: 0 }),
        block("air", { x: 1, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 1, y: 65, z: 0 }, { boundingBox: "empty", diggable: false }),
      ],
      items: [
        { name: "iron_pickaxe", slot: 36, count: 1, durabilityUsed: 10, maxDurability: 250 },
        { name: "stone_pickaxe", slot: 19, count: 1, durabilityUsed: 0, maxDurability: 131 },
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    t.after(() => adapter.shutdown());
    bot.heldItem = bot.inventory.slots[36];

    const res = await adapter.actions.mineCell({
      position: { x: 2, y: 64, z: 0 },
      expectedBlock: "stone",
    });

    assert.equal(res.status, "completed", res.summary);
    assert.match(res.summary, /used iron_pickaxe \(-1 dur.*\) on stone harvestable by wooden_pickaxe\+/);
    assert.match(res.summary, /lower-tier pickaxe in inventory: stone_pickaxe slot 19 \(131\/131\)/);
    assert.equal(methods(bot).includes("equip"), false, "must never auto-switch to lower-tier pickaxe");
  });

  await t.test("block.excavate reports factual over-tier wear when diamond_pickaxe excavates netherrack without auto-equipping", async (t) => {
    const blocks = [];
    for (let x = -1; x <= 3; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        for (let y = 63; y <= 66; y += 1) {
          const isPlayerSpace = x === 0 && z === 0 && (y === 64 || y === 65);
          blocks.push(
            isPlayerSpace
              ? block("air", { x, y, z }, { boundingBox: "empty", diggable: false })
              : block("netherrack", { x, y, z })
          );
        }
      }
    }
    const transport = createActionTransport({
      blocks,
      items: [
        { name: "diamond_pickaxe", slot: 36, count: 1, durabilityUsed: 61, maxDurability: 1561 },
        { name: "stone_pickaxe", slot: 19, count: 1, durabilityUsed: 5, maxDurability: 131 },
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    t.after(() => adapter.shutdown());
    bot.heldItem = bot.inventory.slots[36];

    const res = await createMinecraftCapabilities({ body: adapter }).excavate({
      mode: "tunnel",
      direction: "E",
      length: 1,
      authorization: { edit: true },
    });

    assert.equal(res.cells.length, 2, res.summary);
    assert.match(res.summary, /used diamond_pickaxe \(-2 dur, 1500\/1561 left\) on 2 block\(s\) harvestable by wooden_pickaxe\+/);
    assert.match(res.summary, /lower-tier pickaxe in inventory: stone_pickaxe slot 19 \(126\/131\)/);
    assert.equal(methods(bot).includes("equip"), false, "excavate must never auto-switch to lower-tier pickaxe");
  });

  await t.test("block.gather reports factual over-tier wear when iron_pickaxe gathers cobblestone alongside a stone_pickaxe without auto-equipping", async (t) => {
    const transport = createActionTransport({
      blocks: [
        block("cobblestone", { x: 2, y: 64, z: 0 }),
        block("air", { x: 1, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
        block("air", { x: 1, y: 65, z: 0 }, { boundingBox: "empty", diggable: false }),
      ],
      items: [
        { name: "iron_pickaxe", slot: 36, count: 1, durabilityUsed: 10, maxDurability: 250 },
        { name: "stone_pickaxe", slot: 19, count: 1, durabilityUsed: 0, maxDurability: 131 },
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    t.after(() => adapter.shutdown());
    bot.heldItem = bot.inventory.slots[36];

    const res = await createMinecraftCapabilities({ body: adapter }).gather({
      block: "cobblestone",
      count: 1,
      collectDrops: false,
      authorization: { edit: true },
    });

    assert.equal(res.minedCount, 1, res.summary);
    assert.match(res.summary, /used iron_pickaxe \(-1 dur.*\) on 1 cobblestone block\(s\) harvestable by wooden_pickaxe\+/);
    assert.match(res.summary, /lower-tier pickaxe in inventory: stone_pickaxe slot 19 \(131\/131\)/);
    assert.equal(methods(bot).includes("equip"), false, "gather must never auto-switch to lower-tier pickaxe");
  });
});
