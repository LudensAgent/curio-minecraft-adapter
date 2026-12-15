import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftBaseTemplates } from "../src/base/index.ts";
import { readItemConstraint } from "../src/base/input.ts";
import { defaultBrewingActionTimeoutMs } from "../src/inventory/operations.ts";
import { itemMatchesConstraint, observedItemOf, sameItemState } from "../src/inventory/window.ts";
import { attachBrewingStandTracker } from "../src/inventory/workstation-protocol.ts";
import {
  ActionFakeBot,
  block,
  createActionAdapter,
  createActionTransport,
  methods,
  startActionAdapter,
  type FakeItem,
  type FakeWindow,
} from "./fixtures/action-owner.ts";

const STAND_POS = { x: 1, y: 64, z: 0 } as const;
const WATER_POS = { x: 1, y: 64, z: 0 } as const;

function potionItem(
  potionId: string,
  slot: number,
  name: "potion" | "splash_potion" | "lingering_potion" = "potion"
): FakeItem {
  return {
    name,
    count: 1,
    slot,
    nbt: { value: { Potion: { type: "string", value: `minecraft:${potionId}` } } },
  };
}

function stack(name: string, count: number, slot: number): FakeItem {
  return { name, count, slot };
}

function brewingStandBlock(position = STAND_POS) {
  return block("brewing_stand", position);
}

function waterBlock(position = WATER_POS, level = 0) {
  return block("water", position, {
    boundingBox: "empty",
    diggable: false,
    props: { level },
  });
}

test("itemMatchesConstraint, sameItemState, and readItemConstraint enforce potion NBT identity", () => {
  const water = observedItemOf(potionItem("water", 9));
  const awkward = observedItemOf(potionItem("awkward", 10));
  const glass = observedItemOf(stack("glass_bottle", 3, 11));
  assert.ok(water !== null && awkward !== null && glass !== null);

  const cases = [
    { label: "exact bare potion id matches", item: water, constraint: { name: "potion", potion: "water" }, want: true },
    { label: "minecraft: prefixed potion id matches", item: water, constraint: { name: "potion", potion: "minecraft:water" }, want: true },
    { label: "different potion id rejected", item: awkward, constraint: { name: "potion", potion: "water" }, want: false },
    { label: "non-potion item rejected when potion constraint set", item: glass, constraint: { name: "glass_bottle", potion: "water" }, want: false },
    { label: "omitted potion constraint matches any potion variant", item: awkward, constraint: { name: "potion" }, want: true },
  ] as const;

  for (const tc of cases) {
    assert.equal(itemMatchesConstraint(tc.item, tc.constraint), tc.want, tc.label);
  }

  assert.equal(sameItemState(water, awkward), false);
  assert.equal(
    sameItemState(
      { ...water, nbtHash: null },
      { ...awkward, nbtHash: null }
    ),
    false,
    "different potion fields remain distinct even without nbtHash"
  );
  assert.equal(sameItemState(water, observedItemOf(potionItem("water", 12))), true);

  const parsed = readItemConstraint({ name: "potion", potion: "fire_resistance" }, "item");
  assert.deepEqual(parsed, { name: "potion", potion: "fire_resistance" });
});

test("glass_bottle fills water bottles via item.use and interact while rejecting non-source and lava", async () => {
  const fillCases = [
    { label: "item.use on water source", via: "useItem" as const },
    { label: "interact delegates glass_bottle on water source", via: "interact" as const },
  ] as const;

  for (const tc of fillCases) {
    const transport = createActionTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks: [waterBlock(WATER_POS, 0)],
      items: [stack("glass_bottle", 3, 36)],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.onActivateItem = () => {
      const bottles = bot.items.find((entry) => entry.name === "glass_bottle");
      assert.ok(bottles && bottles.count > 0, tc.label);
      bottles.count -= 1;
      bot.items.push(potionItem("water", 9));
    };

    const result =
      tc.via === "useItem"
        ? await adapter.actions.useItem({
            item: "glass_bottle",
            target: { kind: "block", position: WATER_POS, expectedBlock: "water" },
          })
        : await adapter.actions.interact({
            item: "glass_bottle",
            target: { kind: "block", position: WATER_POS, expectedBlock: "water" },
          });

    assert.equal(result.status, "completed", tc.label);
    assert.equal(result.observedOutcome, "confirmed", tc.label);
    assert.match(result.summary, /filled water bottle \(potion\) from water at \(1,64,0\)/, tc.label);
    assert.equal(methods(bot).includes("activateItem"), true, tc.label);
    assert.equal(methods(bot).includes("activateBlock"), false, tc.label);
    assert.deepEqual(
      result.resourceChanges,
      [
        { item: "glass_bottle", before: 3, after: 2, delta: -1 },
        { item: "potion", before: 0, after: 1, delta: 1 },
      ],
      tc.label
    );
    await adapter.shutdown();
  }

  const rejectionCases = [
    {
      label: "flowing water level 3 rejected",
      blocks: [waterBlock(WATER_POS, 3)],
      targetBlock: "water",
      via: "useItem" as const,
      expectedStop: "not_fluid_source",
      summaryPattern: /flowing water \(level 3\)/,
    },
    {
      label: "lava via item.use rejected",
      blocks: [block("lava", WATER_POS, { boundingBox: "empty", diggable: false, props: { level: 0 } })],
      targetBlock: "lava",
      via: "useItem" as const,
      expectedStop: "unsupported_fluid_target",
      summaryPattern: /cannot fill glass_bottle from lava/,
    },
    {
      label: "lava via interact rejected",
      blocks: [block("lava", WATER_POS, { boundingBox: "empty", diggable: false, props: { level: 0 } })],
      targetBlock: "lava",
      via: "interact" as const,
      expectedStop: "unsupported_fluid_target",
      summaryPattern: /cannot fill glass_bottle from lava/,
    },
    {
      label: "occluded water source rejected",
      blocks: [
        block("stone", { x: 1, y: 64, z: 0 }),
        block("stone", { x: 1, y: 65, z: 0 }),
        waterBlock({ x: 2, y: 64, z: 0 }, 0),
      ],
      targetPos: { x: 2, y: 64, z: 0 },
      targetBlock: "water",
      via: "useItem" as const,
      expectedStop: "target_occluded",
      summaryPattern: /occluded by stone/,
    },
  ] as const;

  for (const tc of rejectionCases) {
    const pos = "targetPos" in tc ? tc.targetPos : WATER_POS;
    const transport = createActionTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks: tc.blocks,
      items: [stack("glass_bottle", 2, 36)],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result =
      tc.via === "useItem"
        ? await adapter.actions.useItem({
            item: "glass_bottle",
            target: { kind: "block", position: pos, expectedBlock: tc.targetBlock },
          })
        : await adapter.actions.interact({
            item: "glass_bottle",
            target: { kind: "block", position: pos, expectedBlock: tc.targetBlock },
          });
    assert.equal(result.status, "rejected", tc.label);
    assert.equal(result.stopReason, tc.expectedStop, tc.label);
    assert.match(result.summary, tc.summaryPattern, tc.label);
    assert.equal(methods(bot).includes("activateItem"), false, tc.label);
    await adapter.shutdown();
  }
});

test("glass_bottle fill reports full-inventory drop, ignores unrelated block changes, and diagnoses ray blockers", async () => {
  // 1. Full inventory: glass_bottle consumed without potion added.
  {
    const transport = createActionTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks: [waterBlock(WATER_POS, 0)],
      items: [stack("glass_bottle", 3, 36)],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.onActivateItem = () => {
      const bottles = bot.items.find((entry) => entry.name === "glass_bottle");
      if (bottles) bottles.count -= 1;
    };
    const result = await adapter.actions.useItem({
      item: "glass_bottle",
      target: { kind: "block", position: WATER_POS, expectedBlock: "water" },
    });
    assert.equal(result.status, "unknown");
    assert.equal(result.stopReason, "effect_unconfirmed");
    assert.match(result.summary, /inventory may be full/i);
    await adapter.shutdown();
  }

  // 2. Unrelated water block mutation without potion gain must not confirm fill_bottle.
  {
    const transport = createActionTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks: [waterBlock(WATER_POS, 0)],
      items: [stack("glass_bottle", 2, 36)],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.onActivateItem = () => {
      bot.setBlock(waterBlock(WATER_POS, 1));
    };
    const result = await adapter.actions.useItem({
      item: "glass_bottle",
      target: { kind: "block", position: WATER_POS, expectedBlock: "water" },
    });
    assert.equal(result.status, "unknown");
    assert.equal(result.observedOutcome, "not_observed");
    await adapter.shutdown();
  }

  // 3. Outline ray blocker (closer water source) produces bottle raycast hint.
  {
    const transport = createActionTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks: [
        waterBlock({ x: 1, y: 65, z: 0 }, 0),
        waterBlock({ x: 1, y: 64, z: 0 }, 0),
        waterBlock({ x: 2, y: 64, z: 0 }, 0),
      ],
      items: [stack("glass_bottle", 2, 36)],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.onActivateItem = () => {
      // No effect: ray intercepted by closer water source.
    };
    const result = await adapter.actions.useItem({
      item: "glass_bottle",
      target: { kind: "block", position: { x: 2, y: 64, z: 0 }, expectedBlock: "water" },
    });
    assert.equal(result.status, "unknown");
    assert.match(result.summary, /bottle raycasts/i);
    await adapter.shutdown();
  }
});

test("attachBrewingStandTracker buffers pre-bind craft_progress_bar packets and cleans up on dispose", () => {
  const bot = new ActionFakeBot();
  const tracker = attachBrewingStandTracker(bot as never);
  assert.equal(tracker.isListening(), true);
  assert.equal(tracker.hasTelemetry(), false);

  // Packets arriving before bindWindow (during openBlock) are buffered per windowId.
  bot._client.emit("craft_progress_bar", { windowId: 2, property: 1, value: 19 });
  bot._client.emit("craft_progress_bar", { windowId: 2, property: 0, value: 320 });
  bot._client.emit("craft_progress_bar", { windowId: 9, property: 1, value: 5 });
  // Malformed or unknown packets are ignored.
  bot._client.emit("craft_progress_bar", null);
  bot._client.emit("craft_progress_bar", { windowId: 0, property: 0, value: 10 });
  bot._client.emit("craft_progress_bar", { windowId: 2, property: 2, value: 99 });
  bot._client.emit("craft_progress_bar", { windowId: 2, property: 0, value: -1 });

  const win = { id: 2, brewTime: 0, fuel: 0 };
  tracker.bindWindow(win, 2);
  assert.equal(tracker.hasTelemetry(), true);
  assert.equal(tracker.fuel(), 19);
  assert.equal(tracker.brewTime(), 320);
  assert.equal(tracker.packetCount(), 2);

  // Live updates for the bound window apply; foreign window ids are ignored.
  bot._client.emit("craft_progress_bar", { windowId: 9, property: 1, value: 1 });
  bot._client.emit("craft_progress_bar", { windowId: 2, property: 0, value: 100 });
  bot._client.emit("craft_progress_bar", { windowId: 2, property: 1, value: 18 });
  assert.equal(tracker.brewTime(), 100);
  assert.equal(tracker.fuel(), 18);
  assert.equal(tracker.packetCount(), 4);

  tracker.dispose();
  bot._client.emit("craft_progress_bar", { windowId: 2, property: 0, value: 50 });
  assert.equal(tracker.brewTime(), 100, "disposed tracker stops receiving updates");

  // Window property fallback when no packets are emitted.
  const fallback = attachBrewingStandTracker(bot as never);
  fallback.bindWindow({ id: 3, brewTime: 250, fuel: 12 }, 3);
  assert.equal(fallback.hasTelemetry(), true);
  assert.equal(fallback.brewTime(), 250);
  assert.equal(fallback.fuel(), 12);
  fallback.dispose();
});

test("brewing.operate executes full 2-stage brewing cycle with instant fuel absorption and non-stackable potion withdrawal", async () => {
  const transport = createActionTransport({
    position: { x: 0.5, y: 64, z: 0.5 },
    blocks: [brewingStandBlock()],
    items: [
      potionItem("water", 9),
      potionItem("water", 10),
      potionItem("water", 11),
      stack("nether_wart", 4, 12),
      stack("magma_cream", 2, 13),
      stack("blaze_powder", 2, 14),
    ],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  let serverFuel = 0;
  let activeTimer: NodeJS.Timeout | null = null;
  const scheduleBrewIfReady = (win: FakeWindow): void => {
    if (activeTimer !== null || serverFuel <= 0) return;
    const ingredient = win.slots[3];
    if (ingredient === null || ingredient === undefined) return;
    const hasWater = [0, 1, 2].some(
      (s) => win.slots[s]?.name === "potion" && JSON.stringify(win.slots[s]?.nbt).includes("minecraft:water")
    );
    const hasAwkward = [0, 1, 2].some(
      (s) => win.slots[s]?.name === "potion" && JSON.stringify(win.slots[s]?.nbt).includes("minecraft:awkward")
    );
    const nextPotion =
      ingredient.name === "nether_wart" && hasWater
        ? "awkward"
        : ingredient.name === "magma_cream" && hasAwkward
          ? "fire_resistance"
          : null;
    if (nextPotion === null) return;

    win.brewTime = 400;
    bot._client.emit("craft_progress_bar", { windowId: win.id, property: 0, value: 400 });
    activeTimer = setTimeout(() => {
      activeTimer = null;
      serverFuel -= 1;
      win.fuel = serverFuel;
      win.brewTime = 0;
      for (const s of [0, 1, 2]) {
        if (win.slots[s] !== null) {
          win.slots[s] = potionItem(nextPotion, s);
        }
      }
      const ing = win.slots[3];
      if (ing !== null && ing !== undefined) {
        ing.count -= 1;
        if (ing.count <= 0) win.slots[3] = null;
      }
      bot._client.emit("craft_progress_bar", { windowId: win.id, property: 1, value: serverFuel });
      bot._client.emit("craft_progress_bar", { windowId: win.id, property: 0, value: 0 });
    }, 30);
  };

  bot.onClickWindow = (slot, _button, _mode, win) => {
    if (win.type !== "minecraft:brewing_stand") return;
    // Simulate Java 1.20.1 instant consumption of 1 blaze_powder when fuel == 0.
    if (slot === 4 && serverFuel === 0 && win.slots[4]?.name === "blaze_powder") {
      win.slots[4].count -= 1;
      if (win.slots[4].count <= 0) win.slots[4] = null;
      serverFuel = 20;
      win.fuel = 20;
      bot._client.emit("craft_progress_bar", { windowId: win.id, property: 1, value: 20 });
    }
    scheduleBrewIfReady(win);
  };

  const result = await adapter.actions.brewing!({
    position: STAND_POS,
    steps: [
      { kind: "put_fuel", item: { name: "blaze_powder" }, count: 1 },
      { kind: "put_bottle", item: { name: "potion", potion: "water" } },
      { kind: "put_bottle", item: { name: "potion", potion: "water" } },
      { kind: "put_bottle", item: { name: "potion", potion: "water" } },
      { kind: "put_ingredient", item: { name: "nether_wart" }, count: 1 },
      { kind: "wait_brew", item: { name: "potion", potion: "awkward" }, timeoutMs: 2_000 },
      { kind: "put_ingredient", item: { name: "magma_cream" }, count: 1 },
      { kind: "wait_brew", item: { name: "potion", potion: "fire_resistance" }, timeoutMs: 2_000 },
      { kind: "take_bottle", item: { name: "potion", potion: "fire_resistance" } },
      { kind: "take_bottle", item: { name: "potion", potion: "fire_resistance" } },
      { kind: "take_bottle", item: { name: "potion", potion: "fire_resistance" } },
    ],
  });

  assert.equal(result.status, "completed");
  assert.equal(result.observedOutcome, "confirmed");
  assert.equal(result.stopReason, null);
  assert.equal(bot.currentWindow, null, "window closed cleanly");
  assert.match(result.summary, /fuel: 18\/20/);
  assert.match(result.summary, /brewTime: 0\/400/);
  assert.ok(
    result.diagnostics.some((line) => /immediately absorbed into the brewing_stand fuel bar/.test(line)),
    "records instant blaze_powder absorption diagnostic"
  );

  // Verify 3 distinct non-stackable fire_resistance potions sit in 3 separate player slots.
  const fireSlots = bot.inventory.slots
    .slice(9, 45)
    .map((entry, idx) => ({ slot: 9 + idx, item: observedItemOf(entry) }))
    .filter((entry) => entry.item?.name === "potion" && entry.item.potion === "fire_resistance");
  assert.equal(fireSlots.length, 3);
  assert.equal(new Set(fireSlots.map((entry) => entry.slot)).size, 3);
  assert.deepEqual(
    fireSlots.map((entry) => entry.item?.count),
    [1, 1, 1]
  );

  // Conservation effect accounting: blaze_powder, nether_wart, magma_cream consumed; potions not falsely consumed.
  assert.deepEqual(
    result.effectAccounting?.consumed.map((entry) => [entry.item, entry.delta]),
    [
      ["blaze_powder", -1],
      ["magma_cream", -1],
      ["nether_wart", -1],
    ]
  );
  const brewingStateEffect = result.observedEffects.find(
    (entry) => entry.kind === "world.brewing_state"
  );
  assert.deepEqual(brewingStateEffect?.observed, { brewTime: 0, fuel: 18 });

  await adapter.shutdown();
});

test("brewing.operate supports inspect, explicit slots, already-finished wait_brew, and take_ingredient/take_fuel", async () => {
  const transport = createActionTransport({
    position: { x: 0.5, y: 64, z: 0.5 },
    blocks: [brewingStandBlock()],
    containers: {
      "1,64,0": [
        potionItem("awkward", 0),
        null,
        stack("glass_bottle", 1, 2),
        stack("nether_wart", 3, 3),
        stack("blaze_powder", 4, 4),
      ],
    },
    items: [stack("glass_bottle", 2, 10)],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.onOpenBlock = (_blk, win) => {
    bot._client.emit("craft_progress_bar", { windowId: win.id, property: 1, value: 14 });
    bot._client.emit("craft_progress_bar", { windowId: win.id, property: 0, value: 0 });
  };

  // 1. Inspect observes pre-open buffered fuel and slot potion tags with zero clicks.
  const inspected = await adapter.actions.brewing!({
    position: STAND_POS,
    steps: [{ kind: "inspect" }],
  });
  assert.equal(inspected.status, "completed");
  assert.equal(methods(bot).includes("clickWindow"), false, "inspect performs zero clicks");
  assert.match(inspected.summary, /w0=potion\(awkward\) x1/);
  assert.match(inspected.summary, /fuel: 14\/20/);
  assert.match(inspected.summary, /brewTime: 0\/400/);

  // 2. Reopening with wait_brew for an already-finished potion succeeds immediately,
  //    then takes glass_bottle (stacking onto existing glass_bottle x2), partial ingredient, and full fuel.
  const collected = await adapter.actions.brewing!({
    position: STAND_POS,
    steps: [
      { kind: "wait_brew", slot: 0, item: { name: "potion", potion: "awkward" }, timeoutMs: 2_000 },
      { kind: "take_bottle", slot: 2, item: { name: "glass_bottle" } },
      { kind: "take_ingredient", count: 2, item: { name: "nether_wart" } },
      { kind: "take_fuel", item: { name: "blaze_powder" } },
    ],
  });
  assert.equal(collected.status, "completed");
  assert.equal(bot.inventory.slots[10]?.count, 3, "glass_bottle stacks cleanly onto slot 10");
  assert.equal(
    bot.inventory.slots.slice(9, 45).find((entry) => entry?.name === "nether_wart")?.count,
    2
  );
  assert.equal(
    bot.inventory.slots.slice(9, 45).find((entry) => entry?.name === "blaze_powder")?.count,
    4
  );

  await adapter.shutdown();
});

test("brewing.operate enforces validation, pre-click slot guards, non-stackable capacity, and autonomy constraints", async () => {
  // Input validation rejections before opening window.
  const invalidCases = [
    { label: "wrong expectedBlock", req: { position: STAND_POS, expectedBlock: "furnace" as never, steps: [{ kind: "inspect" as const }] } },
    { label: "empty steps", req: { position: STAND_POS, steps: [] } },
    { label: "invalid wait_brew timeoutMs > 60000", req: { position: STAND_POS, steps: [{ kind: "wait_brew" as const, timeoutMs: 60_001 }] } },
    { label: "invalid put_bottle slot 3", req: { position: STAND_POS, steps: [{ kind: "put_bottle" as const, slot: 3 as never, item: { name: "potion" } }] } },
    { label: "invalid put_fuel count 0", req: { position: STAND_POS, steps: [{ kind: "put_fuel" as const, count: 0, item: { name: "blaze_powder" } }] } },
    { label: "invalid take_fuel count 65", req: { position: STAND_POS, steps: [{ kind: "take_fuel" as const, count: 65 }] } },
  ] as const;

  for (const tc of invalidCases) {
    const transport = createActionTransport({ blocks: [brewingStandBlock()] });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.brewing!(tc.req);
    assert.equal(result.status, "rejected", tc.label);
    assert.equal(result.stopReason, "invalid_input", tc.label);
    assert.equal(methods(bot).includes("openBlock"), false, tc.label);
    await adapter.shutdown();
  }

  // Pre-click guards & negative autonomy tests (adapter never substitutes blaze_powder or another potion).
  const guardCases = [
    {
      label: "put_fuel rejects coal even when blaze_powder is in inventory",
      items: [stack("coal", 4, 9), stack("blaze_powder", 4, 10)],
      stand: [null, null, null, null, null] as readonly (FakeItem | null)[],
      steps: [{ kind: "put_fuel" as const, item: { name: "coal" }, count: 1 }],
      wantStop: "invalid_fuel_item",
    },
    {
      label: "put_bottle rejects cobblestone",
      items: [stack("cobblestone", 4, 9), potionItem("water", 10)],
      stand: [null, null, null, null, null] as readonly (FakeItem | null)[],
      steps: [{ kind: "put_bottle" as const, item: { name: "cobblestone" } }],
      wantStop: "invalid_bottle_item",
    },
    {
      label: "put_bottle never substitutes potion(water) when awkward requested",
      items: [potionItem("water", 9)],
      stand: [null, null, null, null, null] as readonly (FakeItem | null)[],
      steps: [{ kind: "put_bottle" as const, item: { name: "potion", potion: "awkward" } }],
      wantStop: "source_slot_empty",
    },
    {
      label: "put_bottle rejects occupied explicit slot",
      items: [potionItem("water", 9)],
      stand: [potionItem("awkward", 0), null, null, null, null] as readonly (FakeItem | null)[],
      steps: [{ kind: "put_bottle" as const, slot: 0 as const, item: { name: "potion", potion: "water" } }],
      wantStop: "brewing_slot_occupied",
    },
    {
      label: "put_bottle rejects when all 3 bottle slots full",
      items: [potionItem("water", 9)],
      stand: [potionItem("water", 0), potionItem("water", 1), potionItem("water", 2), null, null] as readonly (FakeItem | null)[],
      steps: [{ kind: "put_bottle" as const, item: { name: "potion", potion: "water" } }],
      wantStop: "brewing_bottles_full",
    },
    {
      label: "put_ingredient rejects different item already in w3",
      items: [stack("magma_cream", 2, 9)],
      stand: [null, null, null, stack("nether_wart", 1, 3), null] as readonly (FakeItem | null)[],
      steps: [{ kind: "put_ingredient" as const, item: { name: "magma_cream" }, count: 1 }],
      wantStop: "brewing_slot_occupied",
    },
    {
      label: "take_bottle rejects explicit destination already holding identical non-stackable potion",
      items: [potionItem("fire_resistance", 9)],
      stand: [potionItem("fire_resistance", 0), null, null, null, null] as readonly (FakeItem | null)[],
      steps: [{ kind: "take_bottle" as const, slot: 0 as const, destination: { namespace: "player" as const, slot: 9 } }],
      wantStop: "destination_capacity",
    },
    {
      label: "take_bottle rejects empty stand",
      items: [],
      stand: [null, null, null, null, null] as readonly (FakeItem | null)[],
      steps: [{ kind: "take_bottle" as const }],
      wantStop: "brewing_bottle_empty",
    },
    {
      label: "take_bottle reports mismatch when wrong potion in stand",
      items: [],
      stand: [potionItem("mundane", 0), null, null, null, null] as readonly (FakeItem | null)[],
      steps: [{ kind: "take_bottle" as const, item: { name: "potion", potion: "fire_resistance" } }],
      wantStop: "brewing_bottle_mismatch",
    },
    {
      label: "take_ingredient rejects empty w3",
      items: [],
      stand: [null, null, null, null, null] as readonly (FakeItem | null)[],
      steps: [{ kind: "take_ingredient" as const }],
      wantStop: "brewing_ingredient_empty",
    },
    {
      label: "take_fuel rejects empty w4",
      items: [],
      stand: [null, null, null, null, null] as readonly (FakeItem | null)[],
      steps: [{ kind: "take_fuel" as const }],
      wantStop: "brewing_fuel_empty",
    },
    {
      label: "put_ingredient rejects explicit source item mismatch",
      items: [stack("sugar", 2, 9)],
      stand: [null, null, null, null, null] as readonly (FakeItem | null)[],
      steps: [{ kind: "put_ingredient" as const, source: { namespace: "player" as const, slot: 9 }, item: { name: "nether_wart" }, count: 1 }],
      wantStop: "source_item_mismatch",
    },
    {
      label: "put_ingredient rejects empty explicit source",
      items: [],
      stand: [null, null, null, null, null] as readonly (FakeItem | null)[],
      steps: [{ kind: "put_ingredient" as const, source: { namespace: "player" as const, slot: 9 }, item: { name: "nether_wart" }, count: 1 }],
      wantStop: "source_slot_empty",
    },
    {
      label: "put_ingredient rejects insufficient source count",
      items: [stack("nether_wart", 1, 9)],
      stand: [null, null, null, null, null] as readonly (FakeItem | null)[],
      steps: [{ kind: "put_ingredient" as const, item: { name: "nether_wart" }, count: 3 }],
      wantStop: "insufficient_item",
    },
    {
      label: "put_ingredient rejects full stack in w3",
      items: [stack("nether_wart", 2, 9)],
      stand: [null, null, null, stack("nether_wart", 64, 3), null] as readonly (FakeItem | null)[],
      steps: [{ kind: "put_ingredient" as const, item: { name: "nether_wart" }, count: 1 }],
      wantStop: "brewing_slot_full",
    },
    {
      label: "put_bottle rejects explicit source item mismatch",
      items: [potionItem("water", 9)],
      stand: [null, null, null, null, null] as readonly (FakeItem | null)[],
      steps: [{ kind: "put_bottle" as const, source: { namespace: "player" as const, slot: 9 }, item: { name: "potion", potion: "awkward" } }],
      wantStop: "source_item_mismatch",
    },
    {
      label: "put_bottle rejects empty explicit source",
      items: [],
      stand: [null, null, null, null, null] as readonly (FakeItem | null)[],
      steps: [{ kind: "put_bottle" as const, source: { namespace: "player" as const, slot: 9 }, item: { name: "potion", potion: "water" } }],
      wantStop: "source_slot_empty",
    },
    {
      label: "take_bottle rejects empty explicit slot",
      items: [],
      stand: [null, potionItem("water", 1), null, null, null] as readonly (FakeItem | null)[],
      steps: [{ kind: "take_bottle" as const, slot: 0 as const }],
      wantStop: "brewing_bottle_empty",
    },
    {
      label: "take_bottle rejects mismatched explicit slot",
      items: [],
      stand: [potionItem("water", 0), null, null, null, null] as readonly (FakeItem | null)[],
      steps: [{ kind: "take_bottle" as const, slot: 0 as const, item: { name: "potion", potion: "awkward" } }],
      wantStop: "brewing_bottle_mismatch",
    },
    {
      label: "take_bottle rejects destination holding different item",
      items: [stack("dirt", 1, 9)],
      stand: [potionItem("awkward", 0), null, null, null, null] as readonly (FakeItem | null)[],
      steps: [{ kind: "take_bottle" as const, slot: 0 as const, destination: { namespace: "player" as const, slot: 9 } }],
      wantStop: "destination_mismatch",
    },
    {
      label: "take_bottle rejects when all 36 player slots are occupied",
      items: Array.from({ length: 36 }, (_, idx) => stack("dirt", 1, 9 + idx)),
      stand: [potionItem("awkward", 0), null, null, null, null] as readonly (FakeItem | null)[],
      steps: [{ kind: "take_bottle" as const }],
      wantStop: "destination_capacity",
    },
    {
      label: "take_ingredient rejects item mismatch",
      items: [],
      stand: [null, null, null, stack("sugar", 2, 3), null] as readonly (FakeItem | null)[],
      steps: [{ kind: "take_ingredient" as const, item: { name: "nether_wart" } }],
      wantStop: "brewing_ingredient_mismatch",
    },
    {
      label: "take_fuel rejects insufficient count",
      items: [],
      stand: [null, null, null, null, stack("blaze_powder", 1, 4)] as readonly (FakeItem | null)[],
      steps: [{ kind: "take_fuel" as const, count: 3 }],
      wantStop: "insufficient_item",
    },
  ] as const;

  for (const tc of guardCases) {
    const transport = createActionTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks: [brewingStandBlock()],
      containers: { "1,64,0": tc.stand },
      items: tc.items,
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.brewing!({
      position: STAND_POS,
      steps: tc.steps,
    });
    assert.equal(result.status, "partial", tc.label);
    assert.equal(result.stopReason, tc.wantStop, tc.label);
    assert.equal(methods(bot).includes("clickWindow"), false, `${tc.label}: rejected before clicking`);
    assert.equal(bot.currentWindow, null, `${tc.label}: window closed`);
    await adapter.shutdown();
  }
});

test("brewing.operate wait_brew diagnoses all 4 stall modes, result mismatch, timeout, and abort", async () => {
  const stallCases = [
    {
      label: "bottles empty stall",
      stand: [null, null, null, stack("nether_wart", 1, 3), null] as readonly (FakeItem | null)[],
      fuel: 20,
      wantStop: "brewing_bottles_empty",
    },
    {
      label: "ingredient empty stall",
      stand: [potionItem("water", 0), null, null, null, null] as readonly (FakeItem | null)[],
      fuel: 20,
      wantStop: "brewing_ingredient_empty",
    },
    {
      label: "no fuel stall",
      stand: [potionItem("water", 0), null, null, stack("nether_wart", 1, 3), null] as readonly (FakeItem | null)[],
      fuel: 0,
      wantStop: "brewing_no_fuel",
    },
    {
      label: "invalid recipe not progressing stall",
      stand: [potionItem("water", 0), null, null, stack("cobblestone", 1, 3), null] as readonly (FakeItem | null)[],
      fuel: 20,
      wantStop: "brewing_not_progressing",
    },
  ] as const;

  for (const tc of stallCases) {
    let clock = 1_000;
    const transport = createActionTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks: [brewingStandBlock()],
      containers: { "1,64,0": tc.stand },
    });
    const adapter = createActionAdapter(transport, {
      now: () => {
        clock += 500;
        return clock;
      },
    });
    const bot = await startActionAdapter(adapter, transport);
    bot.onOpenBlock = (_blk, win) => {
      win.fuel = tc.fuel;
      win.brewTime = 0;
    };
    const result = await adapter.actions.brewing!({
      position: STAND_POS,
      steps: [{ kind: "wait_brew", timeoutMs: 10_000 }],
    });
    assert.equal(result.status, "partial", tc.label);
    assert.equal(result.stopReason, tc.wantStop, tc.label);
    await adapter.shutdown();
  }

  // Result mismatch when brew completes with an unexpected potion variant.
  {
    const transport = createActionTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks: [brewingStandBlock()],
      containers: { "1,64,0": [potionItem("water", 0), null, null, stack("magma_cream", 1, 3), null] },
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.onOpenBlock = (_blk, win) => {
      win.fuel = 20;
      win.brewTime = 200;
      setTimeout(() => {
        win.slots[0] = potionItem("mundane", 0);
        win.slots[3] = null;
        win.brewTime = 0;
      }, 25);
    };
    const result = await adapter.actions.brewing!({
      position: STAND_POS,
      steps: [{ kind: "wait_brew", item: { name: "potion", potion: "fire_resistance" }, timeoutMs: 2_000 }],
    });
    assert.equal(result.status, "partial");
    assert.equal(result.stopReason, "brewing_result_mismatch");
    assert.match(result.summary, /potion\(mundane\)/);
    await adapter.shutdown();
  }

  // Timeout while brew is still active.
  {
    const transport = createActionTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks: [brewingStandBlock()],
      containers: { "1,64,0": [potionItem("water", 0), null, null, stack("nether_wart", 1, 3), null] },
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.onOpenBlock = (_blk, win) => {
      win.fuel = 20;
      win.brewTime = 350;
    };
    const result = await adapter.actions.brewing!({
      position: STAND_POS,
      steps: [{ kind: "wait_brew", timeoutMs: 80 }],
    });
    assert.equal(result.status, "partial");
    assert.equal(result.stopReason, "brewing_timeout");
    assert.match(result.summary, /brewTime: 350\/400/);
    await adapter.shutdown();
  }

  // AbortSignal cancellation during wait_brew stops cleanly.
  {
    const transport = createActionTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks: [brewingStandBlock()],
      containers: { "1,64,0": [potionItem("water", 0), null, null, stack("nether_wart", 1, 3), null] },
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.onOpenBlock = (_blk, win) => {
      win.fuel = 20;
      win.brewTime = 350;
    };
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    const result = await adapter.actions.brewing!({
      position: STAND_POS,
      steps: [{ kind: "wait_brew", timeoutMs: 5_000 }],
      signal: controller.signal,
    });
    assert.equal(result.status, "unknown");
    assert.equal(result.stopReason, "aborted");
    await adapter.shutdown();
  }
});

test("item.transfer rejects brewing_stand with brewing.operate hint, interact summarizes potion slots, and base template validates inputs", async () => {
  // 1. item.transfer points brewing_stand to brewing.operate.
  {
    const transport = createActionTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks: [brewingStandBlock()],
      items: [stack("blaze_powder", 2, 9)],
    });
    const adapter = createActionAdapter(transport);
    await startActionAdapter(adapter, transport);
    const result = await adapter.actions.transfer({
      source: { namespace: "player", slot: 9 },
      destination: { namespace: "window", slot: 4 },
      count: 1,
      item: { name: "blaze_powder" },
      container: { position: STAND_POS, expectedBlock: "brewing_stand" },
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "unexpected_window");
    assert.match(result.summary, /brewing\.operate/);
    await adapter.shutdown();
  }

  // 2. interact opening brewing_stand summarizes potion slots and points to brewing.operate.
  {
    const transport = createActionTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks: [brewingStandBlock()],
      containers: {
        "1,64,0": [potionItem("water", 0), null, null, stack("nether_wart", 1, 3), null],
      },
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.activateBlock = async (blk) => {
      await bot.openBlock(blk);
    };
    const result = await adapter.actions.interact({
      item: null,
      target: { kind: "block", position: STAND_POS, expectedBlock: "brewing_stand" },
    });
    assert.equal(result.status, "completed");
    assert.match(result.summary, /w0:potion\(water\) x1/);
    assert.match(result.summary, /brewing\.operate/);
    assert.equal(bot.currentWindow, null);
    await adapter.shutdown();
  }

  // 3. defaultBrewingActionTimeoutMs scales for multi-stage brewing and clamps at 120s.
  assert.equal(
    defaultBrewingActionTimeoutMs({ position: STAND_POS, steps: [{ kind: "inspect" }] }),
    25_000
  );
  assert.equal(
    defaultBrewingActionTimeoutMs({
      position: STAND_POS,
      steps: [{ kind: "wait_brew" }, { kind: "wait_brew" }, { kind: "wait_brew" }],
    }),
    80_000
  );
  assert.equal(
    defaultBrewingActionTimeoutMs({
      position: STAND_POS,
      steps: [{ kind: "wait_brew", timeoutMs: 60_000 }, { kind: "wait_brew", timeoutMs: 60_000 }],
    }),
    120_000
  );

  // 4. Base template reader validation, execution wiring, and count-fallback ergonomics.
  const templates = createMinecraftBaseTemplates({ actions: {} as never });
  const brewingTemplate = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/brewing"
  );
  assert.ok(brewingTemplate !== undefined);
  assert.equal(brewingTemplate.readOnly, undefined);
  assert.equal(
    brewingTemplate.validateInputs?.({
      position: STAND_POS,
      expectedBlock: "brewing_stand",
      closeContainer: false,
      timeoutMs: 30_000,
      steps: [
        { kind: "inspect" },
        { kind: "put_fuel", item: { name: "blaze_powder", count: 1 } },
        { kind: "put_ingredient", item: { name: "nether_wart" }, count: 1 },
        { kind: "put_bottle", item: { name: "potion", potion: "water" }, slot: 0, count: 1 },
        { kind: "wait_brew", slot: 0, item: { name: "potion", potion: "awkward" }, timeoutMs: 20_000 },
        { kind: "take_bottle", slot: 0, count: 1, destination: { namespace: "player", slot: 9 } },
        { kind: "take_ingredient", count: 1, item: { name: "nether_wart" }, destination: { namespace: "player", slot: 10 } },
        { kind: "take_fuel", count: 1, item: { name: "blaze_powder" }, destination: { namespace: "player", slot: 11 } },
      ],
    })?.ok,
    true
  );
  for (const badStep of [
    { kind: "put_fuel", count: 1 },
    { kind: "put_ingredient", count: 1 },
    { kind: "put_bottle" },
    { kind: "put_bottle", item: { name: "potion" }, count: 2 },
    { kind: "take_bottle", count: 2 },
    { kind: "unknown_step" },
  ]) {
    assert.equal(
      brewingTemplate.validateInputs?.({ position: STAND_POS, steps: [badStep] })?.ok,
      false,
      JSON.stringify(badStep)
    );
  }
  await assert.rejects(
    () =>
      brewingTemplate.invoke({
        inputs: { position: STAND_POS, steps: [{ kind: "inspect" }] },
        environment: {} as never,
      }),
    /does not expose brewing/
  );

  // 5. Base template delegates cleanly to adapter.actions.brewing and supports closeContainer: false + splash_potion transformation.
  {
    const transport = createActionTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks: [brewingStandBlock()],
      containers: { "1,64,0": [potionItem("fire_resistance", 0), null, null, null, null] },
      items: [stack("gunpowder", 1, 9)],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.onOpenBlock = (_blk, win) => {
      win.fuel = 10;
      win.brewTime = 0;
    };
    bot.onClickWindow = (slot, _button, _mode, win) => {
      if (win.type === "minecraft:brewing_stand" && slot === 3 && win.slots[3]?.name === "gunpowder") {
        win.brewTime = 200;
        setTimeout(() => {
          win.slots[0] = potionItem("fire_resistance", 0, "splash_potion");
          win.slots[3] = null;
          win.brewTime = 0;
        }, 25);
      }
    };
    const wiredTemplate = createMinecraftBaseTemplates({ actions: adapter.actions }).find(
      (entry) => entry.bindingKey === "minecraft-mineflayer/base/brewing"
    )!;
    const outcome = await wiredTemplate.invoke({
      inputs: {
        position: STAND_POS,
        closeContainer: false,
        steps: [
          { kind: "put_ingredient", item: { name: "gunpowder" }, count: 1 },
          { kind: "wait_brew", item: { name: "splash_potion", potion: "fire_resistance" }, timeoutMs: 2_000 },
          { kind: "take_bottle", item: { name: "splash_potion", potion: "fire_resistance" } },
        ],
      },
      environment: {} as never,
    });
    assert.equal(outcome.receipt.status, "completed");
    assert.deepEqual(outcome.output.position, STAND_POS);
    assert.ok(bot.currentWindow !== null, "closeContainer: false keeps window open");
    assert.deepEqual(
      outcome.receipt.effectAccounting?.produced.map((entry) => [entry.item, entry.delta]),
      [["splash_potion", 1]]
    );
    await adapter.shutdown();
  }
});
