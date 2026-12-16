import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import test from "node:test";

import {
  block,
  createActionAdapter,
  createActionTransport,
  methods,
  startActionAdapter,
  type ActionFakeBot,
} from "./fixtures/action-owner.ts";

const DOOR = { x: 1, y: 64, z: 0 };
const STONE = { x: 2, y: 64, z: 0 };

function interactTransport(
  options: Parameters<typeof createActionTransport>[0] = {}
) {
  return createActionTransport({
    blocks: [
      block("oak_door", DOOR, { props: { open: false } }),
      block("stone", STONE),
    ],
    items: [{ name: "stone", count: 4, slot: 36 }],
    ...options,
  });
}

test("interact rejects inexact, stale, unreachable or missing targets", async (t) => {
  const cases = [
    {
      label: "bad target kind",
      request: { target: { kind: "nameish" }, item: null },
      reason: "invalid_input",
      blocks: [block("stone", STONE)],
    },
    {
      label: "block not loaded",
      request: { target: { kind: "block", position: { x: 20, y: 64, z: 20 } }, item: null },
      reason: "target_not_loaded",
      blocks: [block("stone", STONE)],
    },
    {
      label: "wrong expected block",
      request: { target: { kind: "block", position: STONE, expectedBlock: "dirt" }, item: null },
      reason: "target_mismatch",
      blocks: [block("stone", STONE)],
    },
    {
      label: "out of reach",
      request: { target: { kind: "block", position: STONE }, item: null },
      reason: "out_of_reach",
      blocks: [block("stone", STONE)],
      position: { x: 8.5, y: 64, z: 8.5 },
    },
    {
      label: "missing entity",
      request: { target: { kind: "entity", entityId: 42 }, item: null },
      reason: "entity_gone",
      blocks: [],
    },
    {
      label: "wrong entity name",
      request: { target: { kind: "entity", entityId: 7, expectedName: "pig" }, item: null },
      reason: "target_mismatch",
      blocks: [],
      entities: [
        {
          id: 7,
          name: "cow",
          type: "animal",
          isValid: true,
          position: { x: 1, y: 64, z: 0 },
          height: 1.4,
        },
      ],
    },
  ] as const;

  for (const item of cases) {
    await t.test(item.label, async () => {
      const transport = interactTransport({
        blocks: [...item.blocks],
        ...("entities" in item ? { entities: [...item.entities] } : {}),
        ...("position" in item ? { position: item.position } : {}),
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      const result = await adapter.actions.interact(item.request as never);
      assert.equal(result.status, "rejected");
      assert.equal(result.stopReason, item.reason);
      assert.equal(methods(bot).includes("activateBlock"), false);
      assert.equal(methods(bot).includes("activateEntity"), false);
      assert.equal(methods(bot).includes("mount"), false);
      await adapter.shutdown();
    });
  }
});

test("interact explicitly switches to an empty hand and verifies the block change", async () => {
  const transport = interactTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.heldItem = bot.items[0];

  const result = await adapter.actions.interact({
    target: { kind: "block", position: DOOR },
    item: null,
  });

  assert.equal(result.status, "completed");
  assert.equal(result.observedOutcome, "confirmed");
  assert.equal(result.attribution, "exact_target_effect");
  assert.equal(bot.heldItem, null);
  assert.equal(bot.getBlock(DOOR)?.props.open, true);
  assert.ok(methods(bot).indexOf("setQuickBarSlot") < methods(bot).indexOf("activateBlock"));
  assert.equal(bot.quickBarSlot, 1);
  assert.equal(bot.inventory.slots[36]?.name, "stone");
  assert.equal(bot.calls.filter((call) => call.method === "activateBlock").length, 1);
  assert.equal(methods(bot).includes("mount"), false);
  assert.equal(methods(bot).includes("lookAt"), false);
  await adapter.shutdown();
});

test("interact with an explicit item equips only that item", async () => {
  const transport = interactTransport({
    items: [
      { name: "dirt", count: 2, slot: 36 },
      { name: "stone", count: 2, slot: 37 },
    ],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.heldItem = bot.items[0];

  const result = await adapter.actions.interact({
    target: { kind: "block", position: STONE },
    item: "stone",
    inventorySlot: 37,
  });

  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "effect_unconfirmed");
  assert.equal(result.sdkOutcome, "returned");
  assert.equal(result.observedOutcome, "not_observed");
  assert.equal(bot.heldItem?.name, "stone");
  const equipCalls = bot.calls.filter((call) => call.method === "equip");
  assert.equal(equipCalls.length, 1);
  assert.equal((equipCalls[0].args[0] as { name: string }).name, "stone");
  assert.equal(bot.getBlock(STONE)?.name, "stone");
  await adapter.shutdown();
});

test("interact never substitutes another item when the requested one is absent", async () => {
  const transport = interactTransport({ items: [{ name: "dirt", count: 2, slot: 36 }] });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  const result = await adapter.actions.interact({
    target: { kind: "block", position: DOOR },
    item: "stone",
    inventorySlot: 36,
  });
  assert.equal(result.status, "rejected");
  assert.equal(result.stopReason, "inventory_slot_mismatch");
  assert.equal(methods(bot).includes("activateBlock"), false);
  await adapter.shutdown();
});

test("interact with an entity records the exact entity and the observed resource change", async () => {
  const transport = interactTransport({
    items: [{ name: "wheat", count: 3, slot: 36 }],
    entities: [
      {
        id: 7,
        name: "cow",
        type: "animal",
        isValid: true,
        position: { x: 1, y: 64, z: 0 },
        height: 1.4,
      },
    ],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  const result = await adapter.actions.interact({
    target: { kind: "entity", entityId: 7, expectedName: "cow" },
    item: "wheat",
    inventorySlot: 36,
  });

  assert.equal(result.status, "completed");
  assert.equal(result.observedOutcome, "confirmed");
  assert.equal(result.attribution, "observed_but_unattributed");
  assert.deepEqual(result.resourceChanges, [
    { item: "wheat", before: 3, after: 2, delta: -1 },
  ]);
  assert.deepEqual(result.target, { kind: "entity", entityId: 7 });
  assert.equal(methods(bot).includes("activateEntity"), true);
  assert.equal(methods(bot).includes("mount"), false);
  assert.equal(methods(bot).includes("clearControlStates"), false);
  await adapter.shutdown();
});

test("interact with an entity and no observed effect stays unknown", async () => {
  const transport = interactTransport({
    entities: [
      {
        id: 7,
        name: "cow",
        type: "animal",
        isValid: true,
        position: { x: 1, y: 64, z: 0 },
        height: 1.4,
      },
    ],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  const result = await adapter.actions.interact({
    target: { kind: "entity", entityId: 7 },
    item: null,
  });
  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "effect_unconfirmed");
  assert.equal(result.effectsKnown, true);
  await adapter.shutdown();
});

test("cancelling an interaction stops the SDK call and does not retry", async () => {
  const transport = interactTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.hangActivate = true;
  const controller = new AbortController();

  const pending = adapter.actions.interact({
    target: { kind: "block", position: DOOR },
    item: null,
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 80));
  controller.abort();
  const result = await pending;

  assert.equal(result.status, "cancelled");
  assert.equal(result.stopReason, "aborted");
  assert.equal(bot.calls.filter((call) => call.method === "activateBlock").length, 1);
  assert.equal(bot.getBlock(DOOR)?.props.open, false);
  await adapter.shutdown();
});

const VILLAGER = {
  id: 19,
  name: "villager",
  type: "mob",
  isValid: true,
  position: { x: 1, y: 64, z: 0 },
  height: 1.95,
};

test("interact closes merchant windows and reports trading support for the entity", async (t) => {
  const breadOffer = {
    inputItem1: { name: "emerald", count: 2 },
    outputItem: { name: "bread", count: 6 },
    nbTradeUses: 0,
    maximumNbTradeUses: 16,
  };
  const tradeOffers = [
    {
      ...breadOffer,
      inputItem2: { name: "wheat", count: 3 },
      hasItem2: true,
      realPrice: 4,
      nbTradeUses: 16,
      tradeDisabled: true,
    },
    ...Array.from({ length: 12 }, () => breadOffer),
  ];
  const cases = [
    { label: "villager", name: "villager", tradeOffers },
    { label: "wandering trader", name: "wandering_trader", tradeOffers },
    { label: "empty offer list", name: "villager", tradeOffers: [] },
    {
      label: "legacy window type on a custom merchant",
      name: "custom_merchant",
      windowType: "minecraft:villager",
      tradeOffers,
    },
  ];
  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const entity = { ...VILLAGER, name: row.name };
      const windowType = row.windowType ?? "minecraft:merchant";
      const transport = interactTransport({ entities: [entity], tradeOffers: row.tradeOffers });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const activateEntity = bot.activateEntity.bind(bot);
      bot.activateEntity = async (target) => {
        await activateEntity(target);
        const window = await bot.openEntity(target);
        window.type = windowType;
      };

      const result = await adapter.actions.interact({
        target: { kind: "entity", entityId: entity.id, expectedName: row.name },
        item: null,
      });

      assert.equal(result.status, "completed", result.summary);
      assert.equal(result.observedOutcome, "confirmed");
      assert.equal(result.stopReason, null);
      assert.equal(result.attribution, "exact_target_effect");
      assert.equal(bot.currentWindow, null, "opened merchant window should be closed after interact");
      assert.partialDeepStrictEqual(result.observedEffects, [
        { kind: "window.opened", target: "entity:19", observed: windowType, source: "readback" },
        { kind: "merchant.offers", target: "entity:19", source: "readback" },
      ]);
      const observed = result.observedEffects.find((effect) => effect.kind === "merchant.offers")?.observed;
      assert.ok(result.summary.startsWith(`interact opened ${windowType} window on entity 19 and closed it;`));
      if (row.tradeOffers.length === 0) {
        assert.deepEqual(observed, []);
        assert.match(result.summary, /; offers: none$/);
        assert.doesNotMatch(result.summary, /use trade\.offer/);
      } else {
        assert.ok(Array.isArray(observed));
        assert.equal(observed.length, 13);
        assert.partialDeepStrictEqual(observed[0], {
          offerIndex: 0,
          input: { name: "emerald", count: 2 },
          second: { name: "wheat", count: 3 },
          output: { name: "bread", count: 6 },
          price: 4,
          basePrice: 2,
          uses: 16,
          maxUses: 16,
          disabled: true,
        });
        assert.ok(result.summary.includes("#0 emerald x4 (base 2) + wheat x3 -> bread x6 (16/16 uses, disabled)"));
        assert.doesNotMatch(result.summary, /#12 /);
        assert.ok(result.summary.endsWith("; +1 more (use trade.offer with entityId, offerIndex, times, expectedOffer)"));
      }
      assert.doesNotMatch(result.summary, /unsupported/);
    });
  }
});

function attachTradeListEvents(client: ActionFakeBot["_client"]) {
  const events = new EventEmitter();
  const on = client.on.bind(client);
  const emit = client.emit.bind(client);
  return Object.assign(client, {
    on(event: string, listener: (...args: unknown[]) => void) {
      if (event === "trade_list") events.on(event, listener);
      else on(event, listener);
    },
    emit(event: string, ...args: unknown[]) {
      emit(event, ...args);
      events.emit(event, ...args);
    },
    removeListener: events.removeListener.bind(events),
    listenerCount: events.listenerCount.bind(events),
  });
}

test("interact waits for trade_list on the opened window and releases its listener", async (t) => {
  const require = createRequire(import.meta.url);
  const requireMineflayerDependency = createRequire(require.resolve("mineflayer"));
  const registry = requireMineflayerDependency("minecraft-data")("1.20.1") as ActionFakeBot["registry"];
  const trade = {
    inputItem1: { present: true, itemId: registry.itemsByName.emerald.id, itemCount: 5 },
    inputItem2: { present: true, itemId: registry.itemsByName.book.id, itemCount: 1 },
    outputItem: {
      present: true,
      itemId: registry.itemsByName.enchanted_book.id,
      itemCount: 1,
      nbtData: {
        type: "compound",
        name: "",
        value: {
          StoredEnchantments: {
            type: "list",
            value: {
              type: "compound",
              value: [{ id: { type: "string", value: "minecraft:mending" }, lvl: { type: "short", value: 1 } }],
            },
          },
        },
      },
    },
    demand: 3,
    priceMultiplier: 0.2,
    specialPrice: -1,
    nbTradeUses: 2,
    maximumNbTradeUses: 12,
    xp: 5,
    tradeDisabled: false,
  };
  for (const [label, abort] of [["packet readback", false], ["interrupted readback", true]] as const) {
    await t.test(label, async (t) => {
      const transport = interactTransport({ entities: [VILLAGER] });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const client = attachTradeListEvents(bot._client);
      bot.registry = registry;
      const controller = new AbortController();
      const activateEntity = bot.activateEntity.bind(bot);
      bot.activateEntity = async (target) => {
        await activateEntity(target);
        const window = await bot.openEntity(target);
        delete window.trades;
        setImmediate(() => {
          if (abort) controller.abort();
          else client.emit("trade_list", {
            windowId: window.id,
            trades: [trade],
            villagerLevel: 1,
            experience: 2,
            isRegularVillager: true,
            canRestock: true,
          });
        });
      };

      const result = await adapter.actions.interact({
        target: { kind: "entity", entityId: VILLAGER.id },
        item: null,
        signal: controller.signal,
      });

      assert.equal(result.status, "completed", result.summary);
      assert.partialDeepStrictEqual(
        result.observedEffects.find((effect) => effect.kind === "window.opened"),
        { target: "entity:19", observed: "minecraft:merchant", source: "readback" },
      );
      const offers = result.observedEffects.find((effect) => effect.kind === "merchant.offers");
      if (abort) {
        assert.equal(offers, undefined);
        assert.match(result.summary, /; offers: unreadable/);
        assert.match(result.diagnostics?.join(" ") ?? "", /the target effect was observed before the interruption \(aborted\)/);
      } else {
        assert.partialDeepStrictEqual(offers, {
          target: "entity:19",
          source: "readback",
          observed: [{
            offerIndex: 0,
            input: { name: "emerald", count: 5 },
            second: { name: "book", count: 1 },
            output: { name: "enchanted_book", count: 1, enchants: ["mending"] },
            outputEnchantLabels: ["mending 1"],
            price: 7,
            basePrice: 5,
            uses: 2,
            maxUses: 12,
            disabled: false,
          }],
        });
        assert.ok(result.summary.includes("#0 emerald x7 (base 5) + book x1 -> enchanted_book[mending 1] x1 (2/12 uses)"));
      }
      assert.match(result.summary, /and closed it/);
      assert.ok(result.summary.endsWith("(use trade.offer with entityId, offerIndex, times, expectedOffer)"));
      assert.equal(bot.currentWindow, null);
      assert.equal(client.listenerCount("trade_list"), 0);
    });
  }
});

test("interact reports when a merchant opens no window", async (t) => {
  const cases = [
    {
      label: "villager without trades",
      name: "villager",
      note: "villager did not open a merchant window; unemployed, nitwit, or baby villagers expose no trades",
    },
    {
      label: "wandering trader",
      name: "minecraft:wandering_trader",
      note: "wandering_trader did not open a merchant window",
    },
  ];
  for (const { label, name, note } of cases) {
    await t.test(label, async (t) => {
      const entity = { ...VILLAGER, name };
      const transport = interactTransport({ entities: [entity] });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const client = attachTradeListEvents(bot._client);

      const result = await adapter.actions.interact({
        target: { kind: "entity", entityId: entity.id },
        item: null,
      });

      assert.equal(result.status, "unknown");
      assert.equal(result.observedOutcome, "not_observed");
      assert.equal(result.stopReason, "effect_unconfirmed");
      assert.equal(result.summary, `interact returned without an observed effect on entity 19 (${note})`);
      assert.equal(bot.currentWindow, null);
      assert.equal(client.listenerCount("trade_list"), 0);
    });
  }
});

test("interact prechecks crop planting and hoe tilling above-cell blockers and reports planted above-cell evidence", async (t) => {
  const TARGET = { x: 1, y: 63, z: 0 };
  const ABOVE = { x: 1, y: 64, z: 0 };

  const rejectedCases = [
    {
      label: "planting wheat_seeds on dirt rejects not_plantable before activateBlock",
      item: "wheat_seeds",
      targetBlock: "dirt",
      aboveBlock: "air",
      reason: "not_plantable",
      pattern: /cannot plant wheat_seeds on dirt at \(1,63,0\): requires farmland/,
    },
    {
      label: "planting wheat_seeds on occupied farmland rejects blocked_above before activateBlock",
      item: "wheat_seeds",
      targetBlock: "farmland",
      aboveBlock: "wheat",
      reason: "blocked_above",
      pattern: /cannot plant wheat_seeds on farmland \(1,63,0\): cell above \(1,64,0\) is occupied by wheat/,
    },
    {
      label: "tilling dirt with non-solid short_grass above rejects blocked_above before activateBlock",
      item: "wooden_hoe",
      targetBlock: "dirt",
      aboveBlock: "short_grass",
      reason: "blocked_above",
      pattern: /cannot till dirt at \(1,63,0\): cell above \(1,64,0\) is occupied by short_grass/,
    },
  ] as const;

  for (const row of rejectedCases) {
    await t.test(row.label, async (t) => {
      const transport = interactTransport({
        blocks: [block(row.targetBlock, TARGET), block(row.aboveBlock, ABOVE)],
        items: [{ name: row.item, count: 2, slot: 36 }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());

      const result = await adapter.actions.interact({
        target: { kind: "block", position: TARGET, expectedBlock: row.targetBlock },
        item: row.item,
        inventorySlot: 36,
      });
      assert.equal(result.status, "rejected", result.summary);
      assert.equal(result.stopReason, row.reason);
      assert.match(result.summary, row.pattern);
      assert.equal(methods(bot).includes("activateBlock"), false);
    });
  }

  await t.test("planting wheat_seeds on empty farmland reports the planted wheat above in observedEffects and summary", async (t) => {
    const transport = interactTransport({
      blocks: [block("farmland", TARGET), block("air", ABOVE)],
      items: [{ name: "wheat_seeds", count: 2, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    t.after(() => adapter.shutdown());
    bot.activateBlock = async () => {
      bot.calls.push({ method: "activateBlock", args: [TARGET] });
      bot.setBlock(block("wheat", ABOVE));
      bot.items[0] = { ...bot.items[0], count: 1 };
    };

    const result = await adapter.actions.interact({
      target: { kind: "block", position: TARGET, expectedBlock: "farmland" },
      item: "wheat_seeds",
      inventorySlot: 36,
    });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(result.observedOutcome, "confirmed");
    assert.equal(result.stopReason, null);
    assert.equal(result.summary, "interact changed (1,64,0) above farmland at (1,63,0) to wheat");
    assert.ok(
      result.observedEffects.some(
        (effect) =>
          effect.kind === "block.identity" &&
          effect.target === "1,64,0" &&
          (effect.observed as { name?: string })?.name === "wheat"
      ),
      "expected above-cell wheat readback in observedEffects"
    );
  });
});

test("interact rejects empty-hand right-click on break-to-harvest crops while allowing bone_meal and right-click harvestable plants", async (t) => {
  const CROP = { x: 1, y: 65, z: 0 };

  const rejectedCrops = [
    "wheat",
    "carrots",
    "potatoes",
    "beetroots",
    "nether_wart",
    "pumpkin",
  ] as const;

  for (const crop of rejectedCrops) {
    await t.test(`empty-hand interact on ${crop} rejects not_interactable before activateBlock`, async (t) => {
      const transport = interactTransport({
        blocks: [block(crop, CROP, { props: { age: 7 } })],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());

      const result = await adapter.actions.interact({
        target: { kind: "block", position: CROP, expectedBlock: crop },
        item: null,
      });

      assert.equal(result.status, "rejected", result.summary);
      assert.equal(result.stopReason, "not_interactable");
      assert.equal(result.effectsKnown, true);
      assert.equal(
        result.summary,
        `right-clicking ${crop} at (1,65,0) with an empty hand has no effect in Minecraft (break/mine crops with block.mine or block.gather to harvest them)`
      );
      assert.equal(methods(bot).includes("activateBlock"), false);
    });
  }

  const allowedCases = [
    {
      label: "empty-hand interact on sweet_berry_bush still dispatches activateBlock",
      crop: "sweet_berry_bush",
      item: null as string | null,
      inventorySlot: undefined as number | undefined,
      items: [] as { name: string; count: number; slot: number }[],
      beforeProps: { age: 3 },
      afterProps: { age: 1 },
    },
    {
      label: "bone_meal interact on wheat still dispatches activateBlock",
      crop: "wheat",
      item: "bone_meal" as string | null,
      inventorySlot: 36 as number | undefined,
      items: [{ name: "bone_meal", count: 2, slot: 36 }],
      beforeProps: { age: 2 },
      afterProps: { age: 5 },
    },
  ] as const;

  for (const row of allowedCases) {
    await t.test(row.label, async (t) => {
      const transport = interactTransport({
        blocks: [block(row.crop, CROP, { props: row.beforeProps })],
        items: row.items.map((item) => ({ ...item })),
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.activateBlock = async () => {
        bot.calls.push({ method: "activateBlock", args: [CROP] });
        bot.setBlock(block(row.crop, CROP, { props: row.afterProps }));
        if (row.item !== null && bot.items[0] !== undefined) {
          bot.items[0] = { ...bot.items[0], count: bot.items[0].count - 1 };
        }
      };

      const result = await adapter.actions.interact({
        target: { kind: "block", position: CROP, expectedBlock: row.crop },
        item: row.item,
        ...(row.inventorySlot === undefined ? {} : { inventorySlot: row.inventorySlot }),
      });

      assert.equal(result.status, "completed", result.summary);
      assert.equal(result.observedOutcome, "confirmed");
      assert.equal(methods(bot).includes("activateBlock"), true);
    });
  }
});

test("interact reports observed block property and block identity transitions in summary", async (t) => {
  const TARGET = { x: 1, y: 64, z: 0 };
  const cases = [
    {
      label: "opening acacia_fence_gate reports open=false->true",
      before: block("acacia_fence_gate", TARGET, { props: { facing: "west", open: false } }),
      after: block("acacia_fence_gate", TARGET, { props: { facing: "west", open: true } }),
      item: null as string | null,
      items: [] as { name: string; count: number; slot: number }[],
      expectedSummary: "interact changed acacia_fence_gate at (1,64,0) (open=false->true)",
    },
    {
      label: "closing acacia_fence_gate reports open=true->false",
      before: block("acacia_fence_gate", TARGET, { props: { facing: "west", open: true } }),
      after: block("acacia_fence_gate", TARGET, { props: { facing: "west", open: false } }),
      item: "wheat" as string | null,
      items: [{ name: "wheat", count: 3, slot: 36 }],
      expectedSummary: "interact changed acacia_fence_gate at (1,64,0) (open=true->false)",
    },
    {
      label: "tilling dirt to farmland reports target block identity change",
      before: block("dirt", TARGET),
      after: block("farmland", TARGET, { props: { moisture: 0 } }),
      item: "wooden_hoe" as string | null,
      items: [{ name: "wooden_hoe", count: 1, slot: 36 }],
      expectedSummary: "interact changed dirt at (1,64,0) to farmland",
    },
    {
      label: "stateId-only change without property differences keeps concise summary",
      before: { ...block("oak_door", TARGET), stateId: 100, props: undefined, getProperties: () => ({}) },
      after: { ...block("oak_door", TARGET), stateId: 101, props: undefined, getProperties: () => ({}) },
      item: null as string | null,
      items: [] as { name: string; count: number; slot: number }[],
      expectedSummary: "interact changed oak_door at (1,64,0)",
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const transport = interactTransport({
        blocks: [row.before as ReturnType<typeof block>, block("air", { x: 1, y: 65, z: 0 })],
        items: row.items.map((item) => ({ ...item })),
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.activateBlock = async () => {
        bot.calls.push({ method: "activateBlock", args: [TARGET] });
        bot.setBlock(row.after as ReturnType<typeof block>);
      };

      const result = await adapter.actions.interact({
        target: { kind: "block", position: TARGET },
        item: row.item,
        ...(row.item === null ? {} : { inventorySlot: 36 }),
      });

      assert.equal(result.status, "completed", result.summary);
      assert.equal(result.summary, row.expectedSummary);
    });
  }
});

test("interact empty_hand_unavailable hints passing held item only for hand-agnostic toggle blocks", async (t) => {
  const TARGET = { x: 1, y: 64, z: 0 };
  const fullInventory = () => [
    { name: "wheat", count: 4, slot: 36 },
    ...Array.from({ length: 35 }, (_, index) => ({
      name: "cobblestone",
      count: 1,
      slot: index < 27 ? 9 + index : 37 + (index - 27),
    })),
  ];

  const cases = [
    {
      label: "acacia_fence_gate includes pass item=wheat hint",
      targetBlock: "acacia_fence_gate",
      expectedSummary:
        'all main inventory and hotbar slots are occupied; the held item cannot be stored (interacting with acacia_fence_gate does not require an empty hand; pass item="wheat" instead of emptyHand=true to activate it while keeping your held item)',
    },
    {
      label: "lever includes pass item=wheat hint",
      targetBlock: "lever",
      expectedSummary:
        'all main inventory and hotbar slots are occupied; the held item cannot be stored (interacting with lever does not require an empty hand; pass item="wheat" instead of emptyHand=true to activate it while keeping your held item)',
    },
    {
      label: "white_bed includes pass item=wheat hint",
      targetBlock: "white_bed",
      expectedSummary:
        'all main inventory and hotbar slots are occupied; the held item cannot be stored (interacting with white_bed does not require an empty hand; pass item="wheat" instead of emptyHand=true to activate it while keeping your held item)',
    },
    {
      label: "iron_door omits hand-agnostic hint (redstone only)",
      targetBlock: "iron_door",
      expectedSummary:
        "all main inventory and hotbar slots are occupied; the held item cannot be stored",
    },
    {
      label: "composter omits hand-agnostic hint (consumes held wheat)",
      targetBlock: "composter",
      expectedSummary:
        "all main inventory and hotbar slots are occupied; the held item cannot be stored",
    },
    {
      label: "stone omits hand-agnostic hint",
      targetBlock: "stone",
      expectedSummary:
        "all main inventory and hotbar slots are occupied; the held item cannot be stored",
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const transport = interactTransport({
        blocks: [block(row.targetBlock, TARGET)],
        items: fullInventory(),
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.heldItem = bot.items[0];
      bot.quickBarSlot = 0;

      const result = await adapter.actions.interact({
        target: { kind: "block", position: TARGET, expectedBlock: row.targetBlock },
        item: null,
      });

      assert.equal(result.status, "rejected", result.summary);
      assert.equal(result.stopReason, "empty_hand_unavailable");
      assert.equal(result.summary, row.expectedSummary);
      assert.equal(methods(bot).includes("activateBlock"), false);
    });
  }
});

test("interact on a bed with no observed change reports factual vanilla sleep blockers", async (t) => {
  const BED = { x: 4, y: 64, z: 0 };
  const cases = [
    {
      label: "hostile mob within 8m of bed at night",
      targetBlock: "white_bed",
      bedProps: { occupied: false },
      playerPos: { x: 2.5, y: 64, z: 0.5 },
      timeOfDay: 15000,
      thunderState: 0,
      entities: [
        { id: 101, name: "zombie", type: "hostile", isValid: true, position: { x: 8.5, y: 64, z: 0.5 }, height: 1.95 },
      ],
      expectedSummary:
        "interact returned without an observed change at (4,64,0) (hostile mob within 8m of bed (nearest: zombie at 4.0m; Minecraft prevents sleeping while monsters are nearby))",
    },
    {
      label: "bed beyond 3m sleep reach but within 4.5m interact reach at night",
      targetBlock: "white_bed",
      bedProps: { occupied: false },
      playerPos: { x: 1.0, y: 64, z: 0.5 },
      timeOfDay: 15000,
      thunderState: 0,
      entities: [],
      expectedSummary:
        "interact returned without an observed change at (4,64,0) (bed is 3.5m away (Minecraft requires standing within 3 blocks horizontally and 2 vertically to sleep))",
    },
    {
      label: "clear daytime prevents sleeping",
      targetBlock: "white_bed",
      bedProps: { occupied: false },
      playerPos: { x: 2.5, y: 64, z: 0.5 },
      timeOfDay: 6000,
      thunderState: 0,
      entities: [],
      expectedSummary:
        "interact returned without an observed change at (4,64,0) (daytime (timeOfDay=6000; Minecraft only allows sleeping at night or during thunderstorms; daytime bed use only sets/keeps respawn point))",
    },
    {
      label: "bed already occupied at night",
      targetBlock: "white_bed",
      bedProps: { occupied: true },
      playerPos: { x: 2.5, y: 64, z: 0.5 },
      timeOfDay: 15000,
      thunderState: 0,
      entities: [],
      expectedSummary:
        "interact returned without an observed change at (4,64,0) (bed is already occupied)",
    },
    {
      label: "thunderstorm during daytime omits daytime blocker",
      targetBlock: "white_bed",
      bedProps: { occupied: false },
      playerPos: { x: 2.5, y: 64, z: 0.5 },
      timeOfDay: 6000,
      thunderState: 1,
      entities: [],
      expectedSummary: "interact returned without an observed change at (4,64,0)",
    },
    {
      label: "passive mob nearby and hostile mob beyond 8m omit monster blocker",
      targetBlock: "white_bed",
      bedProps: { occupied: false },
      playerPos: { x: 2.5, y: 64, z: 0.5 },
      timeOfDay: 15000,
      thunderState: 0,
      entities: [
        { id: 102, name: "cow", type: "passive", isValid: true, position: { x: 5.5, y: 64, z: 0.5 }, height: 1.4 },
        { id: 103, name: "zombie", type: "hostile", isValid: true, position: { x: 13.5, y: 64, z: 0.5 }, height: 1.95 },
      ],
      expectedSummary: "interact returned without an observed change at (4,64,0)",
    },
    {
      label: "non-bed block omits bed sleep hints even with hostile mob and daytime",
      targetBlock: "stone",
      bedProps: {},
      playerPos: { x: 2.5, y: 64, z: 0.5 },
      timeOfDay: 6000,
      thunderState: 0,
      entities: [
        { id: 104, name: "zombie", type: "hostile", isValid: true, position: { x: 6.5, y: 64, z: 0.5 }, height: 1.95 },
      ],
      expectedSummary: "interact returned without an observed change at (4,64,0)",
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const transport = interactTransport({
        position: row.playerPos,
        blocks: [block(row.targetBlock, BED, { props: row.bedProps })],
        entities: row.entities.map((e) => ({ ...e })),
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      Object.assign(bot, {
        time: { timeOfDay: row.timeOfDay },
        isRaining: false,
        thunderState: row.thunderState,
      });
      bot.activateBlock = async () => {
        bot.calls.push({ method: "activateBlock", args: [BED] });
      };

      const result = await adapter.actions.interact({
        target: { kind: "block", position: BED, expectedBlock: row.targetBlock },
        item: null,
      });

      assert.equal(result.status, "unknown", result.summary);
      assert.equal(result.stopReason, "effect_unconfirmed");
      assert.equal(result.summary, row.expectedSummary);
    });
  }
});

test("interact on a bed transitioning to occupied reports factual night-skip timing", async (t) => {
  const TARGET = { x: 4, y: 64, z: 0 };
  const cases = [
    {
      label: "white_bed occupied false->true (boolean) appends night-skip timing fact",
      targetBlock: "white_bed",
      beforeProps: { part: "foot", occupied: false, facing: "north" },
      afterProps: { part: "foot", occupied: true, facing: "north" },
      expectedSummary:
        "interact changed white_bed at (4,64,0) (occupied=false->true); sleeping skips night after ~5 real sec in bed once all overworld players are sleeping, not immediately upon interact",
    },
    {
      label: "orange_bed occupied 'false'->'true' (string) appends night-skip timing fact",
      targetBlock: "orange_bed",
      beforeProps: { part: "head", occupied: "false", facing: "east" },
      afterProps: { part: "head", occupied: "true", facing: "east" },
      expectedSummary:
        "interact changed orange_bed at (4,64,0) (occupied=false->true); sleeping skips night after ~5 real sec in bed once all overworld players are sleeping, not immediately upon interact",
    },
    {
      label: "white_bed occupied true->false (leaving bed) omits night-skip note",
      targetBlock: "white_bed",
      beforeProps: { part: "foot", occupied: true, facing: "north" },
      afterProps: { part: "foot", occupied: false, facing: "north" },
      expectedSummary: "interact changed white_bed at (4,64,0) (occupied=true->false)",
    },
    {
      label: "white_bed already occupied true->true omits night-skip note",
      targetBlock: "white_bed",
      beforeProps: { part: "foot", occupied: true, facing: "north" },
      afterProps: { part: "head", occupied: true, facing: "north" },
      expectedSummary: "interact changed white_bed at (4,64,0) (part=foot->head)",
    },
    {
      label: "non-bed block state change omits night-skip note",
      targetBlock: "oak_door",
      beforeProps: { open: false, facing: "north" },
      afterProps: { open: true, facing: "north" },
      expectedSummary: "interact changed oak_door at (4,64,0) (open=false->true)",
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const transport = interactTransport({
        position: { x: 2.5, y: 64, z: 0.5 },
        blocks: [block(row.targetBlock, TARGET, { stateId: 1, props: row.beforeProps })],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.activateBlock = async () => {
        bot.calls.push({ method: "activateBlock", args: [TARGET] });
        bot.setBlock(block(row.targetBlock, TARGET, { stateId: 2, props: row.afterProps }));
      };

      const result = await adapter.actions.interact({
        target: { kind: "block", position: TARGET, expectedBlock: row.targetBlock },
        item: null,
      });

      assert.equal(result.status, "completed", result.summary);
      assert.equal(result.summary, row.expectedSummary);
    });
  }
});

test("interact supports composting FARMLAND_CROP_ITEMS and confirms probabilistic item-consuming block interactions", async (t) => {
  const TARGET = { x: 2, y: 64, z: 0 };
  const cases = [
    {
      label: "wheat_seeds on composter[level=0] consumed without level change completes with honest unchanged-state summary",
      targetBlock: "composter",
      beforeProps: { level: 0 },
      item: "wheat_seeds",
      consumeItem: true,
      afterProps: null as Readonly<Record<string, unknown>> | null,
      blockChangeDelayMs: 0,
      expectedStatus: "completed",
      expectedStopReason: null,
      expectedSummary:
        "interact consumed 1x wheat_seeds on composter at (2,64,0) (block state unchanged at composter(level=0/8))",
    },
    {
      label: "carrot on composter[level=1] with delayed block_change reports level=1->2 rather than stale unchanged state",
      targetBlock: "composter",
      beforeProps: { level: 1 },
      item: "carrot",
      consumeItem: true,
      afterProps: { level: 2 },
      blockChangeDelayMs: 40,
      expectedStatus: "completed",
      expectedStopReason: null,
      expectedSummary: "interact changed composter at (2,64,0) (level=1->2)",
    },
    {
      label: "bone_meal on oak_sapling[stage=1] consumed without immediate growth completes with honest unchanged-state summary",
      targetBlock: "oak_sapling",
      beforeProps: { stage: 1 },
      item: "bone_meal",
      consumeItem: true,
      afterProps: null,
      blockChangeDelayMs: 0,
      expectedStatus: "completed",
      expectedStopReason: null,
      expectedSummary:
        "interact consumed 1x bone_meal on oak_sapling at (2,64,0) (block state unchanged at oak_sapling(stage=1))",
    },
    {
      label: "composter[level=7] no-change reports factual ~1s settle hint and stays unknown",
      targetBlock: "composter",
      beforeProps: { level: 7 },
      item: null as string | null,
      consumeItem: false,
      afterProps: null,
      blockChangeDelayMs: 0,
      expectedStatus: "unknown",
      expectedStopReason: "effect_unconfirmed",
      expectedSummary:
        "interact returned without an observed change at (2,64,0); composter is at level=7 and transitions to harvestable level=8 after ~1s",
    },
    {
      label: "end_portal_frame[eye=true] no-change with ender_eye reports already filled hint",
      targetBlock: "end_portal_frame",
      beforeProps: { eye: true, facing: "north" },
      item: "ender_eye",
      consumeItem: false,
      afterProps: null,
      blockChangeDelayMs: 0,
      expectedStatus: "unknown",
      expectedStopReason: "effect_unconfirmed",
      expectedSummary:
        "interact returned without an observed change at (2,64,0); end_portal_frame already has eye=true (filled frames cannot accept another ender_eye)",
    },
    {
      label: "end_portal_frame[eye=false] no-change with empty hand reports requires ender_eye hint",
      targetBlock: "end_portal_frame",
      beforeProps: { eye: false, facing: "north" },
      item: null as string | null,
      consumeItem: false,
      afterProps: null,
      blockChangeDelayMs: 0,
      expectedStatus: "unknown",
      expectedStopReason: "effect_unconfirmed",
      expectedSummary:
        "interact returned without an observed change at (2,64,0); end_portal_frame has eye=false (requires holding ender_eye to fill)",
    },
    {
      label: "end_portal_frame[eye=false] no-change with non-ender_eye held item reports requires ender_eye hint",
      targetBlock: "end_portal_frame",
      beforeProps: { eye: false, facing: "north" },
      item: "stick",
      consumeItem: false,
      afterProps: null,
      blockChangeDelayMs: 0,
      expectedStatus: "unknown",
      expectedStopReason: "effect_unconfirmed",
      expectedSummary:
        "interact returned without an observed change at (2,64,0); end_portal_frame has eye=false (requires holding ender_eye to fill)",
    },
    {
      label: "negative: end_portal_frame[eye=false] no-change with ender_eye emits no misleading filled hint",
      targetBlock: "end_portal_frame",
      beforeProps: { eye: false, facing: "north" },
      item: "ender_eye",
      consumeItem: false,
      afterProps: null,
      blockChangeDelayMs: 0,
      expectedStatus: "unknown",
      expectedStopReason: "effect_unconfirmed",
      expectedSummary: "interact returned without an observed change at (2,64,0)",
    },
    {
      label: "negative: unconsumed bone_meal on stone stays unknown / effect_unconfirmed",
      targetBlock: "stone",
      beforeProps: {},
      item: "bone_meal",
      consumeItem: false,
      afterProps: null,
      blockChangeDelayMs: 0,
      expectedStatus: "unknown",
      expectedStopReason: "effect_unconfirmed",
      expectedSummary: "interact returned without an observed change at (2,64,0)",
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const transport = interactTransport({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: [block(row.targetBlock, TARGET, { stateId: 10, props: row.beforeProps })],
        items: row.item === null ? [] : [{ name: row.item, count: 4, slot: 36 }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.activateBlock = async () => {
        bot.calls.push({ method: "activateBlock", args: [TARGET] });
        if (row.consumeItem && row.item !== null) {
          const stack = bot.items.find((entry) => entry.name === row.item);
          if (stack) stack.count -= 1;
          if (bot.inventory.slots[36] && bot.inventory.slots[36] !== stack) {
            bot.inventory.slots[36].count -= 1;
          }
        }
        if (row.afterProps !== null) {
          const next = block(row.targetBlock, TARGET, { stateId: 11, props: row.afterProps });
          if (row.blockChangeDelayMs > 0) {
            setTimeout(() => bot.setBlock(next), row.blockChangeDelayMs);
          } else {
            bot.setBlock(next);
          }
        }
      };

      const result = await adapter.actions.interact({
        target: { kind: "block", position: TARGET, expectedBlock: row.targetBlock },
        item: row.item,
        ...(row.item === null ? {} : { inventorySlot: 36 }),
      });

      assert.equal(result.status, row.expectedStatus, result.summary);
      assert.equal(result.stopReason, row.expectedStopReason, result.summary);
      assert.equal(result.summary, row.expectedSummary);
      if (row.consumeItem && row.item !== null) {
        assert.deepEqual(result.resourceChanges, [{ item: row.item, before: 4, after: 3, delta: -1 }]);
      }
    });
  }
});

test("interact on a bed captures server action-bar rejections, respawn confirmations, and ignores unrelated messages", async (t) => {
  const BED_FOOT = { x: 4, y: 64, z: 0 };
  const BED_HEAD = { x: 5, y: 64, z: 0 };

  type ServerEventEmission =
    | { readonly event: "messagestr"; readonly text: string; readonly position: string; readonly jsonMsg?: Record<string, unknown>; readonly delayMs?: number }
    | { readonly event: "actionBar"; readonly jsonMsg: Record<string, unknown> | string; readonly delayMs?: number };

  const cases: readonly {
    readonly label: string;
    readonly targetBlock: string;
    readonly emissions: readonly ServerEventEmission[];
    readonly occupyAfterMs?: number;
    readonly expectedStatus: "completed" | "failed" | "unknown";
    readonly expectedObservedOutcome: "confirmed" | "not_observed";
    readonly expectedStopReason: string | null;
    readonly expectedSummary: string;
    readonly expectedServerMessageCount: number;
  }[] = [
    {
      label: "actionBar monsters-nearby rejection (translate key) fails deterministically",
      targetBlock: "white_bed",
      emissions: [
        {
          event: "actionBar",
          jsonMsg: {
            translate: "block.minecraft.bed.not_safe",
            toString: () => "You may not rest now; there are monsters nearby",
          },
        },
      ],
      expectedStatus: "failed",
      expectedObservedOutcome: "not_observed",
      expectedStopReason: "bed_monsters_nearby",
      expectedSummary:
        'interact on white_bed at (4,64,0) rejected by server: "You may not rest now; there are monsters nearby"',
      expectedServerMessageCount: 1,
    },
    {
      label: "deduplicates identical messagestr(game_info) + actionBar emitted by Mineflayer for one packet",
      targetBlock: "white_bed",
      emissions: [
        {
          event: "messagestr",
          text: "This bed is obstructed",
          position: "game_info",
          jsonMsg: { translate: "block.minecraft.bed.obstructed", toString: () => "This bed is obstructed" },
        },
        {
          event: "actionBar",
          jsonMsg: { translate: "block.minecraft.bed.obstructed", toString: () => "This bed is obstructed" },
        },
      ],
      expectedStatus: "failed",
      expectedObservedOutcome: "not_observed",
      expectedStopReason: "bed_obstructed",
      expectedSummary: 'interact on white_bed at (4,64,0) rejected by server: "This bed is obstructed"',
      expectedServerMessageCount: 1,
    },
    {
      label: "localized rejection recognized when messagestr lacks translate and paired actionBar supplies translate key",
      targetBlock: "white_bed",
      emissions: [
        {
          event: "messagestr",
          text: "§c你现在不能休息，床太远了",
          position: "game_info",
        },
        {
          event: "actionBar",
          jsonMsg: {
            translate: "block.minecraft.bed.too_far_away",
            toString: () => "§c你现在不能休息，床太远了",
          },
        },
      ],
      expectedStatus: "failed",
      expectedObservedOutcome: "not_observed",
      expectedStopReason: "bed_too_far_away",
      expectedSummary: 'interact on white_bed at (4,64,0) rejected by server: "你现在不能休息，床太远了"',
      expectedServerMessageCount: 1,
    },
    {
      label: "system Respawn point set followed by daytime actionBar rejection reports both facts",
      targetBlock: "white_bed",
      emissions: [
        {
          event: "messagestr",
          text: "Respawn point set",
          position: "system",
          jsonMsg: { translate: "block.minecraft.set_spawn", toString: () => "Respawn point set" },
        },
        {
          event: "messagestr",
          text: "You can sleep only at night or during thunderstorms",
          position: "game_info",
          jsonMsg: {
            translate: "block.minecraft.bed.no_sleep",
            toString: () => "You can sleep only at night or during thunderstorms",
          },
          delayMs: 25,
        },
      ],
      expectedStatus: "failed",
      expectedObservedOutcome: "not_observed",
      expectedStopReason: "bed_not_sleep_time",
      expectedSummary:
        'interact on white_bed at (4,64,0) rejected by server: "You can sleep only at night or during thunderstorms" (respawn point set)',
      expectedServerMessageCount: 2,
    },
    {
      label: "plain-text bed occupied rejection without translate key fails with bed_occupied",
      targetBlock: "white_bed",
      emissions: [
        {
          event: "messagestr",
          text: "This bed is occupied",
          position: "game_info",
        },
      ],
      expectedStatus: "failed",
      expectedObservedOutcome: "not_observed",
      expectedStopReason: "bed_occupied",
      expectedSummary: 'interact on white_bed at (4,64,0) rejected by server: "This bed is occupied"',
      expectedServerMessageCount: 1,
    },
    {
      label: "sleep.not_possible actionBar fails with bed_sleep_rejected",
      targetBlock: "white_bed",
      emissions: [
        {
          event: "actionBar",
          jsonMsg: {
            translate: "sleep.not_possible",
            toString: () => "No amount of rest can pass this night",
          },
        },
      ],
      expectedStatus: "failed",
      expectedObservedOutcome: "not_observed",
      expectedStopReason: "bed_sleep_rejected",
      expectedSummary:
        'interact on white_bed at (4,64,0) rejected by server: "No amount of rest can pass this night"',
      expectedServerMessageCount: 1,
    },
    {
      label: "standalone system Respawn point set without rejection confirms respawn point set",
      targetBlock: "white_bed",
      emissions: [
        {
          event: "messagestr",
          text: "Respawn point set",
          position: "system",
          jsonMsg: { translate: "block.minecraft.set_spawn", toString: () => "Respawn point set" },
        },
      ],
      expectedStatus: "completed",
      expectedObservedOutcome: "confirmed",
      expectedStopReason: null,
      expectedSummary:
        'interact on white_bed at (4,64,0) confirmed server message: "Respawn point set"',
      expectedServerMessageCount: 1,
    },
    {
      label: "Respawn point set followed by occupied=true completes with sleep note and respawn fact",
      targetBlock: "white_bed",
      emissions: [
        {
          event: "messagestr",
          text: "Respawn point set",
          position: "system",
          jsonMsg: { translate: "block.minecraft.set_spawn", toString: () => "Respawn point set" },
        },
      ],
      occupyAfterMs: 30,
      expectedStatus: "completed",
      expectedObservedOutcome: "confirmed",
      expectedStopReason: null,
      expectedSummary:
        "interact changed white_bed at (4,64,0) (occupied=false->true); sleeping skips night after ~5 real sec in bed once all overworld players are sleeping, not immediately upon interact; respawn point set",
      expectedServerMessageCount: 1,
    },
    {
      label: "unrecognized custom actionBar text on bed stays unknown but surfaces server message",
      targetBlock: "white_bed",
      emissions: [
        {
          event: "actionBar",
          jsonMsg: { text: "Custom plugin: bed resting disabled in this region" },
        },
      ],
      expectedStatus: "unknown",
      expectedObservedOutcome: "not_observed",
      expectedStopReason: "effect_unconfirmed",
      expectedSummary:
        'interact returned without an observed change at (4,64,0) (server action bar: "Custom plugin: bed resting disabled in this region")',
      expectedServerMessageCount: 1,
    },
    {
      label: "negative: unrelated system broadcasts, player chat, and multiplayer sleep banner are ignored",
      targetBlock: "white_bed",
      emissions: [
        { event: "messagestr", text: "Decision01 joined the game", position: "system" },
        { event: "messagestr", text: "<Decision01> monsters nearby", position: "chat" },
        {
          event: "actionBar",
          jsonMsg: { translate: "sleep.players_sleeping", toString: () => "1/2 players sleeping" },
        },
      ],
      expectedStatus: "unknown",
      expectedObservedOutcome: "not_observed",
      expectedStopReason: "effect_unconfirmed",
      expectedSummary: "interact returned without an observed change at (4,64,0)",
      expectedServerMessageCount: 0,
    },
    {
      label: "negative: non-bed block ignores actionBar messages and preserves unknown outcome",
      targetBlock: "stone",
      emissions: [
        {
          event: "actionBar",
          jsonMsg: {
            translate: "block.minecraft.bed.not_safe",
            toString: () => "You may not rest now; there are monsters nearby",
          },
        },
      ],
      expectedStatus: "unknown",
      expectedObservedOutcome: "not_observed",
      expectedStopReason: "effect_unconfirmed",
      expectedSummary: "interact returned without an observed change at (4,64,0)",
      expectedServerMessageCount: 0,
    },
  ];

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const blocks =
        row.targetBlock === "white_bed"
          ? [
              block("white_bed", BED_FOOT, { stateId: 1, props: { part: "foot", facing: "east", occupied: false } }),
              block("white_bed", BED_HEAD, { stateId: 2, props: { part: "head", facing: "east", occupied: false } }),
            ]
          : [block(row.targetBlock, BED_FOOT, { stateId: 1 })];
      const transport = interactTransport({
        position: { x: 3.5, y: 64, z: 0.5 },
        blocks,
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      Object.assign(bot, { time: { timeOfDay: 18000 }, isRaining: false, thunderState: 0 });
      const beforeActionBarListeners = bot.listenerCount("actionBar");
      const beforeMessageListeners = bot.listenerCount("messagestr");

      bot.activateBlock = async () => {
        bot.calls.push({ method: "activateBlock", args: [BED_FOOT] });
        for (const em of row.emissions) {
          const fire = () => {
            if (em.event === "messagestr") {
              bot.emit("messagestr", em.text, em.position, em.jsonMsg ?? null);
            } else {
              bot.emit("actionBar", em.jsonMsg, null);
            }
          };
          if ((em.delayMs ?? 0) > 0) setTimeout(fire, em.delayMs);
          else fire();
        }
        if (row.occupyAfterMs !== undefined) {
          setTimeout(() => {
            bot.setBlock(
              block("white_bed", BED_FOOT, { stateId: 3, props: { part: "foot", facing: "east", occupied: true } })
            );
          }, row.occupyAfterMs);
        }
      };

      const result = await adapter.actions.interact({
        target: { kind: "block", position: BED_FOOT, expectedBlock: row.targetBlock },
        item: null,
      });

      assert.equal(result.status, row.expectedStatus, result.summary);
      assert.equal(result.observedOutcome, row.expectedObservedOutcome, result.summary);
      assert.equal(result.stopReason, row.expectedStopReason, result.summary);
      assert.equal(result.summary, row.expectedSummary);
      const serverEffects = result.observedEffects.filter((e) => e.kind === "server.message");
      assert.equal(serverEffects.length, row.expectedServerMessageCount);
      assert.equal(
        result.evidenceRefs.some((ref) => ref.endsWith(":server_message")),
        row.expectedServerMessageCount > 0
      );
      assert.equal(bot.listenerCount("actionBar"), beforeActionBarListeners);
      assert.equal(bot.listenerCount("messagestr"), beforeMessageListeners);
    });
  }
});

test("bedNoChangeHint aligns with vanilla 1.20.1 bed head/foot reach, monster AABB, and obstruction checks", async (t) => {
  const BED_FOOT = { x: 4, y: 71, z: 0 };
  const BED_HEAD = { x: 5, y: 71, z: 0 };

  const cases = [
    {
      label: "monster standing 6 blocks below bed (y=65, height=1.7) intersects vanilla [y-5,y+5] AABB",
      playerPos: { x: 4.5, y: 71, z: 1.5 },
      clickedPos: BED_HEAD,
      extraBlocks: [],
      entities: [
        { id: 201, name: "creeper", type: "hostile", isValid: true, position: { x: 0.5, y: 65, z: 0.5 }, width: 0.6, height: 1.7 },
      ],
      expectedSummary:
        "interact returned without an observed change at (5,71,0) (hostile mob within 8m of bed (nearest: creeper at 7.8m; Minecraft prevents sleeping while monsters are nearby))",
    },
    {
      label: "clicking bed foot centers monster AABB on bed head and catches horizontal hitbox overlap at dx=8.2",
      playerPos: { x: 4.5, y: 71, z: 1.5 },
      clickedPos: BED_FOOT,
      extraBlocks: [],
      entities: [
        // Head center is x=5.5; monster at x=13.7 (width=0.6 -> minX=13.4 < 13.5) is 8.2m from head and 9.2m from foot
        { id: 202, name: "zombie", type: "hostile", isValid: true, position: { x: 13.7, y: 71, z: 0.5 }, width: 0.6, height: 1.95 },
      ],
      expectedSummary:
        "interact returned without an observed change at (4,71,0) (hostile mob within 8m of bed (nearest: zombie at 8.2m; Minecraft prevents sleeping while monsters are nearby))",
    },
    {
      label: "negative: monster 7 blocks below bed (y=64, height=1.7 -> top 65.7 < 66) is outside vanilla AABB",
      playerPos: { x: 4.5, y: 71, z: 1.5 },
      clickedPos: BED_HEAD,
      extraBlocks: [],
      entities: [
        { id: 203, name: "creeper", type: "hostile", isValid: true, position: { x: 5.5, y: 64, z: 0.5 }, width: 0.6, height: 1.7 },
      ],
      expectedSummary: "interact returned without an observed change at (5,71,0)",
    },
    {
      label: "clicking foot while standing within 3m of head (3.4m from foot) does not falsely report bed too far",
      playerPos: { x: 7.9, y: 71, z: 0.5 },
      clickedPos: BED_FOOT,
      extraBlocks: [],
      entities: [],
      expectedSummary: "interact returned without an observed change at (4,71,0)",
    },
    {
      label: "suffocating blocks directly above both head and foot report bed obstructed",
      playerPos: { x: 4.5, y: 71, z: 1.5 },
      clickedPos: BED_HEAD,
      extraBlocks: [
        { ...block("oak_slab", { x: 4, y: 72, z: 0 }, { props: { type: "double" } }), shapes: [[0, 0, 0, 1, 1, 1]] },
        { ...block("stone", { x: 5, y: 72, z: 0 }), shapes: [[0, 0, 0, 1, 1, 1]] },
      ],
      entities: [],
      expectedSummary:
        "interact returned without an observed change at (5,71,0) (bed is obstructed above (head: stone, foot: oak_slab))",
    },
    {
      label: "negative: half slab (partial shape) and glass above bed are non-suffocating and not reported as obstructed",
      playerPos: { x: 4.5, y: 71, z: 1.5 },
      clickedPos: BED_HEAD,
      extraBlocks: [
        { ...block("oak_slab", { x: 4, y: 72, z: 0 }, { props: { type: "top" } }), shapes: [[0, 0.5, 0, 1, 1, 1]] },
        block("glass", { x: 5, y: 72, z: 0 }),
      ],
      entities: [],
      expectedSummary: "interact returned without an observed change at (5,71,0)",
    },
    {
      label: "negative: solid block above only head while foot above is air is not obstructed in vanilla",
      playerPos: { x: 4.5, y: 71, z: 1.5 },
      clickedPos: BED_HEAD,
      extraBlocks: [
        block("air", { x: 4, y: 72, z: 0 }, { boundingBox: "empty", diggable: false }),
        block("stone", { x: 5, y: 72, z: 0 }),
      ],
      entities: [],
      expectedSummary: "interact returned without an observed change at (5,71,0)",
    },
    {
      label: "single observed bed half without partner still reports solid block directly above",
      playerPos: { x: 4.5, y: 71, z: 1.5 },
      clickedPos: BED_HEAD,
      singleHalfOnly: true,
      extraBlocks: [
        block("cobblestone", { x: 5, y: 72, z: 0 }),
      ],
      entities: [],
      expectedSummary:
        "interact returned without an observed change at (5,71,0) (bed is obstructed above (cobblestone))",
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const transport = interactTransport({
        position: row.playerPos,
        blocks: [
          ...("singleHalfOnly" in row && row.singleHalfOnly
            ? [block("white_bed", BED_HEAD, { stateId: 2, props: { occupied: false } })]
            : [
                block("white_bed", BED_FOOT, { stateId: 1, props: { part: "foot", facing: "east", occupied: false } }),
                block("white_bed", BED_HEAD, { stateId: 2, props: { part: "head", facing: "east", occupied: false } }),
              ]),
          ...row.extraBlocks,
        ],
        entities: row.entities.map((e) => ({ ...e })),
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      Object.assign(bot, { time: { timeOfDay: 18000 }, isRaining: false, thunderState: 0 });
      bot.activateBlock = async () => {
        bot.calls.push({ method: "activateBlock", args: [row.clickedPos] });
      };

      const result = await adapter.actions.interact({
        target: { kind: "block", position: row.clickedPos, expectedBlock: "white_bed" },
        item: null,
      });

      assert.equal(result.status, "unknown", result.summary);
      assert.equal(result.stopReason, "effect_unconfirmed");
      assert.equal(result.summary, row.expectedSummary);
    });
  }
});
