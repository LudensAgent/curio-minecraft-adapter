import assert from "node:assert/strict";
import test from "node:test";

import { selfEyePosition, selfPosition } from "../src/actions/targets.ts";
import {
  block,
  createActionAdapter,
  createActionTransport,
  methods,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

const DOOR = { x: 1, y: 64, z: 0 };

function useTransport(options: Parameters<typeof createActionTransport>[0] = {}) {
  return createActionTransport({
    blocks: [
      block("oak_door", DOOR, { props: { open: false } }),
      block("water", { x: 2, y: 64, z: 0 }, { boundingBox: "empty" }),
    ],
    items: [{ name: "snowball", count: 4, slot: 36 }],
    ...options,
  });
}

function modelBackpackEquip(bot: Awaited<ReturnType<typeof startActionAdapter>>) {
  const equip = bot.equip.bind(bot);
  bot.equip = async (item, destination) => {
    const source = item.slot;
    await equip(item, destination);
    if (source !== 12 || destination !== "hand" || bot.heldItem?.slot !== source) return;
    // Mirror Mineflayer moving the selected stack into the main hand.
    const previous = bot.items.find((entry) => entry.slot === 36);
    if (previous) previous.slot = source;
    bot.inventory.slots[source] = previous ?? null;
    bot.heldItem.slot = 36;
    bot.inventory.slots[36] = bot.heldItem;
  };
}

test("use_item rejects malformed inputs and unsupported fluid targets before the SDK", async (t) => {
  const cases = [
    { label: "empty item", request: { item: "", target: { kind: "self" } }, reason: "invalid_input" },
    { label: "bad slot", request: { item: "snowball", inventorySlot: 99, target: { kind: "self" } }, reason: "invalid_input" },
    { label: "bad target", request: { item: "snowball", target: { kind: "nameish" } }, reason: "invalid_input" },
    {
      label: "block not loaded",
      request: { item: "snowball", target: { kind: "block", position: { x: 20, y: 64, z: 20 } } },
      reason: "target_not_loaded",
    },
    {
      label: "wrong expected block",
      request: { item: "snowball", target: { kind: "block", position: DOOR, expectedBlock: "stone" } },
      reason: "target_mismatch",
    },
    {
      label: "fluid target",
      request: { item: "snowball", target: { kind: "block", position: { x: 2, y: 64, z: 0 } } },
      reason: "unsupported_fluid_target",
    },
  ] as const;

  for (const item of cases) {
    await t.test(item.label, async () => {
      const transport = useTransport();
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      const result = await adapter.actions.useItem(item.request as never);
      assert.equal(result.status, "rejected");
      assert.equal(result.stopReason, item.reason);
      assert.equal(methods(bot).includes("activateItem"), false);
      assert.equal(methods(bot).includes("activateBlock"), false);
      await adapter.shutdown();
    });
  }
});

test("use_item rejects a missing or mismatched item without choosing another", async (t) => {
  await t.test("missing", async () => {
    const transport = useTransport({ items: [{ name: "dirt", count: 2, slot: 36 }] });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.useItem({ item: "snowball", target: { kind: "self" } });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "missing_item");
    assert.equal(methods(bot).includes("activateItem"), false);
    await adapter.shutdown();
  });

  await t.test("slot mismatch", async () => {
    const transport = useTransport({ items: [{ name: "dirt", count: 2, slot: 36 }] });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.useItem({
      item: "snowball",
      inventorySlot: 36,
      target: { kind: "self" },
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "inventory_slot_mismatch");
    await adapter.shutdown();
  });

  await t.test("ambiguous stacks", async () => {
    const transport = useTransport({
      items: [
        { name: "snowball", count: 2, slot: 36 },
        { name: "snowball", count: 2, slot: 37, nbt: { type: "compound", value: { CustomModelData: { type: "int", value: 7 } } } },
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.useItem({ item: "snowball", target: { kind: "self" } });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "inventory_slot_required");
    await adapter.shutdown();
  });
});

test("use_item explains placed block interaction only for a relevant missing item", async (t) => {
  const cases = [
    { target: "white_bed", item: "white_bed", hint: true },
    { target: "white_bed", item: "white_bed", slot: 36, reason: "inventory_slot_empty", hint: true },
    {
      target: "white_bed", item: "white_bed", slot: 36, reason: "inventory_slot_mismatch", hint: true,
      items: [{ slot: 36, name: "cobblestone", count: 4 }],
    },
    { target: "oak_fence_gate", item: "oak_fence_gate", hint: true },
    { target: "red_bed", item: "white_bed", hint: true },
    { target: "lever", item: "lever", hint: true },
    { target: "white_bed", item: "flint_and_steel", hint: false },
    { target: "water", item: "bucket", hint: false },
    { target: null, item: "white_bed", hint: false },
    { target: "iron_door", item: "iron_door", hint: false },
  ];

  for (const { target, item, slot, hint, items = [], reason = "missing_item" } of cases) {
    await t.test(`${item} on ${target ?? "self"}, slot ${slot ?? "unspecified"}: ${reason}`, async (t) => {
      const transport = useTransport({
        blocks: target === null ? [] : [block(target, DOOR)],
        items,
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const result = await adapter.actions.useItem({
        item,
        inventorySlot: slot,
        target: target === null ? { kind: "self" } : { kind: "block", position: DOOR },
      });
      assert.equal(result.status, "rejected", result.summary);
      assert.equal(result.stopReason, reason, result.summary);
      if (hint) {
        const prefix = reason === "missing_item" ? `the inventory does not contain ${item}` : `cannot use ${item}: ${reason}`;
        assert.ok(result.summary.startsWith(prefix), result.summary);
        assert.match(result.summary, /item\.use uses a held inventory item/);
        assert.ok(result.summary.includes(`placed ${target} at (1,64,0)`), result.summary);
        assert.match(result.summary, /interact with emptyHand: true or a held item/);
      } else {
        assert.equal(result.summary, `the inventory does not contain ${item}`);
      }
      assert.equal(result.sdkOutcome, "not_invoked");
      assert.deepEqual(methods(bot).filter((name) =>
        ["activateBlock", "activateItem", "equip", "clickWindow"].includes(name)
      ), []);
    });
  }
});

test("use_item reports main-hand changes after selecting another slot", async (t) => {
  const cases = [
    {
      label: "torch on the hotbar",
      item: "torch",
      slot: 37,
      status: "completed",
      suffix: "; main hand now holds torch (replaced diamond_sword)",
    },
    {
      label: "water bucket in the backpack with no observed use effect",
      item: "water_bucket",
      slot: 12,
      status: "unknown",
      suffix: "; main hand now holds water_bucket (replaced diamond_sword)",
    },
    {
      label: "target changes during preparation",
      item: "torch",
      slot: 37,
      status: "failed",
      suffix: "; main hand now holds torch (replaced diamond_sword)",
    },
  ] as const;
  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const pourCell = { x: 0, y: 64, z: 2 };
      const transport = useTransport({
        items: [
          { name: "diamond_sword", count: 1, slot: 36 },
          { name: row.item, count: 2, slot: row.slot },
        ],
        blocks: [
          block("oak_door", DOOR, { props: { open: false } }),
          block("stone", { x: 0, y: 63, z: 2 }),
          block("air", pourCell, { boundingBox: "empty" }),
        ],
      });
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.heldItem = bot.inventory.slots[36] ?? null;
      modelBackpackEquip(bot);
      bot.useItemConsumes = false;
      if (row.status === "failed") {
        bot.afterEquip = () => bot.setBlock(block("stone", DOOR));
      }

      const result = await adapter.actions.useItem({
        item: row.item,
        inventorySlot: row.slot,
        target: { kind: "block", position: row.item === "water_bucket" ? pourCell : DOOR },
      });
      assert.equal(result.status, row.status, result.summary);
      assert.ok(result.summary.endsWith(row.suffix), result.summary);
      assert.equal(bot.heldItem?.name, row.item);
    });
  }
});

test("use_item on self reports the observed resource change", async () => {
  const transport = useTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  const result = await adapter.actions.useItem({
    item: "snowball",
    inventorySlot: 36,
    target: { kind: "self" },
  });

  assert.equal(result.status, "completed");
  assert.equal(result.observedOutcome, "confirmed");
  assert.equal(result.attribution, "exact_target_effect");
  assert.deepEqual(result.resourceChanges, [
    { item: "snowball", before: 4, after: 3, delta: -1 },
  ]);
  assert.equal(methods(bot).includes("activateItem"), true);
  assert.equal(methods(bot).includes("deactivateItem"), true);
  assert.equal(bot.calls.filter((call) => call.method === "activateItem").length, 1);
  await adapter.shutdown();
});

test("use_item on self without an observed resource change stays unknown", async () => {
  const transport = useTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.useItemConsumes = false;

  const result = await adapter.actions.useItem({
    item: "snowball",
    inventorySlot: 36,
    target: { kind: "self" },
  });
  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "effect_unconfirmed");
  assert.equal(result.sdkOutcome, "returned");
  assert.equal(result.observedOutcome, "not_observed");
  await adapter.shutdown();
});

test("use_item on an exact block verifies the block change, not just the call", async () => {
  const transport = useTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  const result = await adapter.actions.useItem({
    item: "snowball",
    inventorySlot: 36,
    target: { kind: "block", position: DOOR },
  });

  assert.equal(result.status, "completed");
  assert.equal(result.observedOutcome, "confirmed");
  assert.equal(result.attribution, "exact_target_effect");
  assert.equal(bot.getBlock(DOOR)?.props.open, true);
  assert.equal(bot.calls.filter((call) => call.method === "activateBlock").length, 1);
  await adapter.shutdown();
});

test("cancelling use_item deactivates the item and reports the observed effect", async () => {
  const transport = useTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  const controller = new AbortController();

  const pending = adapter.actions.useItem({
    item: "snowball",
    inventorySlot: 36,
    target: { kind: "self" },
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  controller.abort();
  const result = await pending;

  assert.equal(result.status, "completed");
  assert.equal(result.stopReason, null);
  assert.equal(methods(bot).includes("deactivateItem"), true);
  assert.equal(result.effectsKnown, true);
  assert.deepEqual(result.resourceChanges, [
    { item: "snowball", before: 4, after: 3, delta: -1 },
  ]);
  assert.equal(bot.calls.filter((call) => call.method === "activateItem").length, 1);
  await adapter.shutdown();
});

test("use_item_hold activates one exact item, holds for the bounded time and releases it", async () => {
  const transport = useTransport({ items: [{ name: "shield", count: 1, slot: 36 }] });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.useItemConsumes = false;

  const result = await adapter.actions.useItemHold({
    item: "shield",
    inventorySlot: 36,
    durationMs: 120,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.actionType, "use_item_hold");
  assert.equal(result.sdkOutcome, "returned");
  assert.equal(result.observedOutcome, "confirmed");
  assert.equal(bot.calls.filter((call) => call.method === "activateItem").length, 1);
  assert.equal(bot.calls.filter((call) => call.method === "deactivateItem").length, 1);
  await adapter.shutdown();
});

test("use_item_hold validates the duration and releases the item when cancelled", async () => {
  const transport = useTransport({ items: [{ name: "bow", count: 1, slot: 36 }] });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.useItemConsumes = false;

  const invalid = await adapter.actions.useItemHold({ item: "bow", durationMs: 10 });
  assert.equal(invalid.status, "rejected");
  assert.equal(invalid.stopReason, "invalid_input");
  assert.equal(methods(bot).includes("activateItem"), false);

  const preCancelled = new AbortController();
  preCancelled.abort();
  const preResult = await adapter.actions.useItemHold({
    item: "bow",
    inventorySlot: 36,
    durationMs: 1000,
    signal: preCancelled.signal,
  });
  assert.equal(preResult.status, "cancelled");
  assert.equal(preResult.sdkOutcome, "not_invoked");
  assert.equal(methods(bot).includes("activateItem"), false);

  const controller = new AbortController();
  const pending = adapter.actions.useItemHold({
    item: "bow",
    inventorySlot: 36,
    durationMs: 10_000,
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  controller.abort();
  const result = await pending;
  assert.equal(result.status, "cancelled");
  assert.equal(result.effectsKnown, true);
  assert.equal(methods(bot).includes("deactivateItem"), true);
  await adapter.shutdown();
});

test("use_item_hold reports observed main-hand replacements", async (t) => {
  const cases = [
    {
      label: "backpack food remains",
      item: "melon_slice",
      count: 2,
      slot: 12,
      sword: true,
      finalHeld: "melon_slice",
      status: "completed",
      suffix: "; main hand now holds melon_slice (replaced diamond_sword)",
    },
    {
      label: "backpack food is exhausted",
      item: "bread",
      count: 1,
      slot: 12,
      sword: true,
      finalHeld: null,
      status: "completed",
      suffix: "; main hand is now empty (replaced diamond_sword)",
    },
    {
      label: "cancelled during hold",
      item: "melon_slice",
      count: 2,
      slot: 12,
      sword: true,
      finalHeld: "melon_slice",
      status: "cancelled",
      suffix: "; main hand now holds melon_slice (replaced diamond_sword)",
    },
    {
      label: "already held",
      item: "apple",
      count: 2,
      slot: 36,
      sword: false,
      finalHeld: "apple",
      status: "completed",
    },
    {
      label: "initially empty",
      item: "apple",
      count: 2,
      slot: 12,
      sword: false,
      finalHeld: "apple",
      status: "completed",
    },
    {
      label: "off-hand hold",
      item: "apple",
      count: 2,
      slot: 45,
      sword: true,
      finalHeld: "diamond_sword",
      status: "completed",
    },
    {
      label: "main-hand readback unavailable",
      item: "melon_slice",
      count: 2,
      slot: 12,
      sword: true,
      finalHeld: undefined,
      status: "unknown",
    },
  ] as const;
  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const transport = useTransport({
        items: [
          { name: row.item, count: row.count, slot: row.slot },
          ...(row.sword ? [{ name: "diamond_sword", count: 1, slot: 36 }] : []),
        ],
      });
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.heldItem = bot.inventory.slots[36] ?? null;
      modelBackpackEquip(bot);
      bot.food = 16;
      bot.useItemConsumes = row.status === "completed" && row.slot !== 45;
      const controller = new AbortController();
      const activate = bot.activateItem.bind(bot);
      bot.activateItem = () => {
        activate();
        if (row.status === "cancelled") controller.abort();
        if (row.status === "unknown") {
          Reflect.deleteProperty(bot, "heldItem");
        }
        if (bot.useItemConsumes) {
          bot.food = 18;
          if (bot.heldItem?.count === 0) {
            bot.inventory.slots[36] = null;
            bot.heldItem = null;
          }
        }
      };

      const result = await adapter.actions.useItemHold({
        item: row.item,
        inventorySlot: row.slot,
        hand: row.slot === 45 ? "off-hand" : "main",
        durationMs: 50,
        signal: controller.signal,
      });
      assert.equal(result.status, row.status, result.summary);
      if ("suffix" in row) {
        assert.ok(result.summary.endsWith(row.suffix), result.summary);
      } else {
        assert.doesNotMatch(result.summary, /\(replaced /);
      }
      assert.equal(bot.heldItem?.name ?? bot.heldItem, row.finalHeld);
      if (row.sword && row.slot === 12) {
        assert.equal(bot.inventory.slots[12]?.name, "diamond_sword");
      }
    });
  }
});

test("use_item_hold reports completed when consuming the last item in a stack and records food delta", async () => {
  const transport = useTransport({ items: [{ name: "apple", count: 1, slot: 36 }] });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.food = 16;
  const originalActivate = bot.activateItem.bind(bot);
  bot.activateItem = () => {
    originalActivate();
    // Simulate server clearing the now-empty hotbar stack and restoring food during the hold.
    bot.items.splice(0, bot.items.length);
    bot.inventory.slots[36] = null;
    bot.heldItem = null;
    bot.food = 20;
  };

  const result = await adapter.actions.useItemHold({
    item: "apple",
    inventorySlot: 36,
    durationMs: 120,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.observedOutcome, "confirmed");
  assert.deepEqual(result.resourceChanges, [
    { item: "apple", before: 1, after: 0, delta: -1 },
  ]);
  assert.match(result.summary, /consumed, food 16->20/);
  assert.ok(
    result.observedEffects.some((effect) => effect.kind === "self.food"),
    "expected self.food readback effect when food changes"
  );
  await adapter.shutdown();
});

test("use_item on a block with a consumable food hints item.use_hold when no effect is observed", async () => {
  const transport = useTransport({
    items: [{ name: "apple", count: 1, slot: 36 }],
    blocks: [block("grass_block", { x: 2, y: 63, z: 0 })],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.activateBlockConsumes = false;

  const result = await adapter.actions.useItem({
    item: "apple",
    inventorySlot: 36,
    target: { kind: "block", position: { x: 2, y: 63, z: 0 } },
  });

  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "effect_unconfirmed");
  assert.match(result.summary, /item\.use_hold\(\{ item: "apple", durationMs: 1800 \}\)/);
  await adapter.shutdown();
});

test("use_item on a consumable with observed effect omits use_hold hint and use_item_hold omits self.food when food is unchanged", async (t) => {
  await t.test("use_item with carrot that plants/consumes omits item.use_hold hint", async () => {
    const farmlandPos = { x: 2, y: 63, z: 0 };
    const cropPos = { x: 2, y: 64, z: 0 };
    const transport = useTransport({
      items: [{ name: "carrot", count: 2, slot: 36 }],
      blocks: [
        block("farmland", farmlandPos),
        block("air", cropPos, { boundingBox: "empty", diggable: false }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const origActivateBlock = bot.activateBlock.bind(bot);
    bot.activateBlock = async (targetBlock) => {
      await origActivateBlock(targetBlock);
      bot.blocks.set("2,64,0", block("carrots", cropPos, { boundingBox: "empty" }));
    };

    const result = await adapter.actions.useItem({
      item: "carrot",
      inventorySlot: 36,
      target: { kind: "block", position: farmlandPos },
    });

    assert.equal(result.status, "completed");
    assert.equal(result.summary.includes("item.use_hold"), false);
    assert.equal(
      (result.diagnostics ?? []).some((line) => line.includes("item.use_hold")),
      false
    );
    await adapter.shutdown();
  });

  await t.test("use_item_hold with unchanged food emits no self.food effect or food delta summary", async () => {
    const transport = useTransport({ items: [{ name: "apple", count: 1, slot: 36 }] });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.food = 18;
    bot.useItemConsumes = false;

    const result = await adapter.actions.useItemHold({
      item: "apple",
      inventorySlot: 36,
      durationMs: 120,
    });

    assert.equal(result.status, "completed");
    assert.equal(
      result.observedEffects.some((effect) => effect.kind === "self.food"),
      false
    );
    assert.equal(result.summary.includes("food 18->18"), false);
    assert.equal(result.summary.includes("not a directly edible"), false);
    await adapter.shutdown();
  });

  await t.test("use_item_hold rejects non-hold-usable items before dispatch while allowing hold-usable tools and foods", async (t) => {
    const cases = [
      { label: "cobblestone rejected as wait-timer misuse", item: "cobblestone", expectedStatus: "rejected" as const },
      { label: "stick rejected before activateItem", item: "stick", expectedStatus: "rejected" as const },
      { label: "empty rejected before activateItem", item: "empty", expectedStatus: "rejected" as const },
      { label: "raw wheat rejected before activateItem", item: "wheat", expectedStatus: "rejected" as const },
      { label: "oak_planks rejected before activateItem", item: "oak_planks", expectedStatus: "rejected" as const },
      { label: "shield proceeds cleanly", item: "shield", expectedStatus: "completed" as const },
      { label: "bow proceeds cleanly", item: "bow", expectedStatus: "completed" as const },
      { label: "registry foodsByName item proceeds cleanly", item: "custom_berry", registryFood: true, expectedStatus: "completed" as const },
    ];
    for (const row of cases) {
      await t.test(row.label, async (t) => {
        const transport = useTransport({
          items: [{ name: row.item, count: 2, slot: 36 }],
        });
        const adapter = createActionAdapter(transport);
        t.after(() => adapter.shutdown());
        const bot = await startActionAdapter(adapter, transport);
        bot.food = 15;
        bot.useItemConsumes = false;
        if (row.registryFood) {
          (bot as unknown as Record<string, unknown>).registry = {
            foodsByName: { [row.item]: { name: row.item, foodPoints: 2 } },
          };
        }

        const result = await adapter.actions.useItemHold({
          item: row.item,
          inventorySlot: 36,
          durationMs: 120,
        });
        assert.equal(result.status, row.expectedStatus, result.summary);
        if (row.expectedStatus === "rejected") {
          assert.equal(result.stopReason, "invalid_input");
          assert.match(result.summary, /does not support continuous right-click hold use/);
          assert.match(result.summary, /session__schedule_wakeup/);
          assert.equal(methods(bot).includes("activateItem"), false);
        } else {
          assert.equal(methods(bot).includes("activateItem"), true);
        }
      });
    }
  });
});

test("use_item requires farmland with air above for wheat seeds", async (t) => {
  const position = { x: 2, y: 63, z: 0 };
  const abovePosition = { x: 2, y: 64, z: 0 };

  for (const { soil, above, reason, message } of [
    {
      soil: "grass_block",
      above: "air",
      reason: "not_plantable",
      message: /requires farmland.*block\.place at \(2,64,0\) support=\(2,63,0\) face="up"/,
    },
    {
      soil: "farmland",
      above: "torch",
      reason: "blocked_above",
      message: /on farmland \(2,63,0\): cell above \(2,64,0\) is occupied by torch/,
    },
  ]) {
    await t.test(`on ${soil} with ${above} above`, async (t) => {
      const transport = useTransport({
        items: [{ name: "wheat_seeds", count: 4, slot: 36 }],
        blocks: [block(soil, position), block(above, abovePosition, { boundingBox: "empty" })],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());

      const result = await adapter.actions.useItem({
        item: "wheat_seeds",
        inventorySlot: 36,
        target: { kind: "block", position },
      });
      assert.equal(result.status, "rejected", result.summary);
      assert.equal(result.stopReason, reason);
      assert.match(result.summary, message);
      assert.equal(methods(bot).includes("activateBlock"), false);
      assert.equal(methods(bot).includes("activateItem"), false);
    });
  }
});

test("use_item plants an exact crop cell only above reachable farmland", async (t) => {
  const soil = { x: 2, y: 63, z: 0 };
  const crop = { x: 2, y: 64, z: 0 };
  for (const scenario of [
    { label: "wheat at the crop cell", item: "wheat_seeds", planted: "wheat" },
    { label: "carrot at explicitly expected cave air", item: "carrot", planted: "carrots", air: "cave_air", expectedBlock: "cave_air" },
    { label: "air above dirt", support: "dirt", reason: "not_plantable" },
    { label: "air above grass", support: "grass_block", reason: "not_plantable" },
    { label: "dirt targeted directly", support: "dirt", position: soil, reason: "not_plantable" },
    { label: "air above unloaded support", support: null, reason: "not_plantable" },
    { label: "reachable air above unreachable support", feet: { x: 2.5, y: 66.5, z: 0.5 }, reason: "out_of_reach" },
    { label: "explicit farmland expected at the crop cell", expectedBlock: "farmland", reason: "target_mismatch" },
  ]) {
    await t.test(scenario.label, async (t) => {
      const item = scenario.item ?? "wheat_seeds";
      const air = scenario.air ?? "air";
      const support = scenario.support === undefined ? "farmland" : scenario.support;
      const transport = useTransport({
        position: scenario.feet,
        items: [{ name: item, count: 2, slot: 36 }],
        blocks: [
          ...(support === null ? [] : [block(support, soil)]),
          block(air, crop, { boundingBox: "empty" }),
          block("farmland", { ...soil, x: 1 }),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const clicks: unknown[] = [];
      bot.activateBlock = async (clicked) => {
        clicks.push({ block: clicked.name, position: clicked.position, item: bot.heldItem?.name });
        if (scenario.planted && bot.heldItem) {
          bot.setBlock(block(scenario.planted, crop, { boundingBox: "empty" }));
          bot.heldItem.count -= 1;
        }
      };

      const result = await adapter.actions.useItem({
        item,
        target: { kind: "block", position: scenario.position ?? crop, expectedBlock: scenario.expectedBlock },
      });
      if (scenario.reason !== undefined) {
        assert.equal(result.status, "rejected", result.summary);
        assert.equal(result.stopReason, scenario.reason);
        assert.equal(result.sdkOutcome, "not_invoked");
        assert.deepEqual(clicks, []);
        assert.equal(bot.getBlock(soil)?.name ?? null, support);
        assert.equal(bot.getBlock(crop)?.name, air);
        assert.equal(bot.items[0].count, 2);
      } else {
        assert.equal(result.status, "completed", result.summary);
        assert.deepEqual(clicks, [{ block: "farmland", position: soil, item }]);
        assert.equal(result.observedOutcome, "confirmed");
        const cropReadbacks = result.observedEffects.filter((effect) =>
          effect.kind === "block.identity" && effect.target === "2,64,0");
        assert.partialDeepStrictEqual(cropReadbacks.map((effect) => effect.observed), [
          { name: air }, { name: scenario.planted },
        ]);
        assert.deepEqual(result.resourceChanges, [{ item, before: 2, after: 1, delta: -1 }]);
      }
    });
  }
});

test("use_item rechecks both the crop cell and its farmland after equipping seeds", async (t) => {
  const soil = { x: 2, y: 63, z: 0 };
  const crop = { x: 2, y: 64, z: 0 };
  for (const [label, position, replacement, reason] of [
    ["crop cell becomes occupied", crop, "carrots", "stale_target"],
    ["support becomes dirt", soil, "dirt", "stale_target"],
    ["crop cell unloads", crop, null, "target_unreadable"],
    ["support unloads", soil, null, "target_unreadable"],
  ] as const) {
    await t.test(label, async (t) => {
      const transport = useTransport({
        items: [{ name: "wheat_seeds", count: 2, slot: 36 }],
        blocks: [block("farmland", soil), block("air", crop)],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.afterEquip = () => {
        if (replacement === null) bot.removeBlock(position);
        else bot.setBlock(block(replacement, position));
      };
      const result = await adapter.actions.useItem({
        item: "wheat_seeds", inventorySlot: 36, target: { kind: "block", position: crop, expectedBlock: "air" },
      });
      assert.equal(result.status, "failed", result.summary);
      assert.equal(result.stopReason, reason);
      assert.equal(result.expectedEffects[0]?.target, "2,64,0");
      assert.equal(methods(bot).includes("activateBlock"), false);
      assert.equal(bot.items[0].count, 2);
    });
  }
});

test("use_item and interact confirm crop planted in cell above farmland", async () => {
  const farmlandPos = { x: 2, y: 63, z: 0 };
  const cropPos = { x: 2, y: 64, z: 0 };
  const transport = useTransport({
    items: [{ name: "wheat_seeds", count: 4, slot: 36 }],
    blocks: [
      {
        name: "farmland",
        position: farmlandPos,
        stateId: 10,
        diggable: true,
        boundingBox: "block",
        props: { moisture: 7 },
      },
      {
        name: "air",
        position: cropPos,
        stateId: 0,
        diggable: false,
        boundingBox: "empty",
        props: {},
      },
    ],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.activateBlock = async (block: { position: { x: number; y: number; z: number } }) => {
    bot.calls.push({ method: "activateBlock", args: [block.position] });
    // Planting wheat_seeds on farmland leaves farmland unchanged and places wheat at y+1.
    bot.setBlock({
      name: "wheat",
      position: cropPos,
      stateId: 20,
      diggable: true,
      boundingBox: "empty",
      props: { age: 0 },
    });
    const stack = bot.items.find((entry) => entry.name === "wheat_seeds");
    if (stack) stack.count -= 1;
  };

  const useResult = await adapter.actions.useItem({
    item: "wheat_seeds",
    inventorySlot: 36,
    target: { kind: "block", position: farmlandPos },
  });
  assert.equal(useResult.status, "completed", useResult.summary);
  assert.equal(useResult.observedOutcome, "confirmed");

  // Reset crop cell and confirm block interact also detects y+1 crop placement.
  bot.setBlock({
    name: "air",
    position: cropPos,
    stateId: 0,
    diggable: false,
    boundingBox: "empty",
    props: {},
  });
  const interactResult = await adapter.actions.interact({
    item: "wheat_seeds",
    inventorySlot: 36,
    target: { kind: "block", position: farmlandPos },
  });
  assert.equal(interactResult.status, "completed", interactResult.summary);
  assert.equal(interactResult.observedOutcome, "confirmed");
  await adapter.shutdown();
});

test("use_item requires air above grass_block when tilling with a stone hoe", async (t) => {
  const position = { x: -163, y: 63, z: -40 };
  const abovePosition = { x: -163, y: 64, z: -40 };

  for (const aboveName of ["torch", "air"]) {
    await t.test(`with ${aboveName} above`, async (t) => {
      const transport = useTransport({
        position: { x: -162, y: 63, z: -40 },
        items: [{ name: "stone_hoe", count: 1, slot: 36 }],
        blocks: [block("grass_block", position), block(aboveName, abovePosition, { boundingBox: "empty" })],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());

      if (aboveName === "air") {
        bot.activateBlock = async (targetBlock) => {
          bot.calls.push({ method: "activateBlock", args: [targetBlock] });
          bot.setBlock(block("farmland", position));
        };
      }

      const result = await adapter.actions.useItem({
        item: "stone_hoe",
        inventorySlot: 36,
        target: { kind: "block", position },
      });
      const activations = methods(bot).filter((method) => method === "activateBlock" || method === "activateItem");
      if (aboveName === "torch") {
        assert.equal(result.status, "rejected", result.summary);
        assert.equal(result.stopReason, "blocked_above");
        assert.match(result.summary, /\(-163,64,-40\).*occupied by torch.*tilling requires air above/);
        assert.deepEqual(activations, []);
      } else {
        assert.equal(result.status, "completed", result.summary);
        assert.equal(result.observedOutcome, "confirmed");
        assert.deepEqual(activations, ["activateBlock"]);
      }
    });
  }
});

test("use_item settles durable tool use via durabilityUsed without waiting for item count loss", async () => {
  const dirtPos = { x: 2, y: 63, z: 0 };
  const transport = useTransport({
    items: [{ name: "wooden_hoe", count: 1, slot: 36, durabilityUsed: 0, maxDurability: 59 } as never],
    blocks: [
      block("grass_block", dirtPos),
      block("air", { x: 2, y: 64, z: 0 }, { boundingBox: "empty" }),
    ],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.activateBlock = async (targetBlock: { position: { x: number; y: number; z: number } }) => {
    bot.calls.push({ method: "activateBlock", args: [targetBlock.position] });
    bot.setBlock(block("farmland", dirtPos));
    if (bot.heldItem) {
      (bot.heldItem as { durabilityUsed?: number }).durabilityUsed = 1;
    }
  };

  const startedAt = Date.now();
  const result = await adapter.actions.useItem({
    item: "wooden_hoe",
    inventorySlot: 36,
    target: { kind: "block", position: dirtPos, expectedBlock: "grass_block" },
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.observedOutcome, "confirmed");
  assert.equal(result.effectsKnown, true);
  assert.deepEqual(result.diagnostics, []);
  assert.ok(elapsedMs < 350, `expected fast durability settle, got ${elapsedMs}ms`);
  await adapter.shutdown();
});

test("use_item supports water and lava fluid scoop/pour and enforces fluid preconditions", async (t) => {
  await t.test("scoop water and lava source blocks with bucket", async () => {
    for (const fluid of ["water", "lava"] as const) {
      const fluidPos = { x: 2, y: 64, z: 0 };
      const expectedBucket = fluid === "water" ? "water_bucket" : "lava_bucket";
      const transport = useTransport({
        items: [{ name: "bucket", count: 1, slot: 36 }],
        blocks: [
          block(fluid, fluidPos, { boundingBox: "empty", props: { level: 0 } }),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      bot.activateItem = () => {
        bot.calls.push({ method: "activateItem", args: [] });
        bot.setBlock(block("air", fluidPos, { boundingBox: "empty" }));
        bot.items.splice(0, bot.items.length, { name: expectedBucket, count: 1, slot: 36 });
        bot.inventory.slots[36] = { name: expectedBucket, count: 1, slot: 36 };
        bot.heldItem = bot.inventory.slots[36];
      };

      const result = await adapter.actions.useItem({
        item: "bucket",
        inventorySlot: 36,
        target: { kind: "block", position: fluidPos, expectedBlock: fluid },
      });
      assert.equal(result.status, "completed", `${fluid}: ${result.summary}`);
      assert.equal(result.observedOutcome, "confirmed");
      assert.equal(methods(bot).includes("look"), true);
      assert.equal(methods(bot).includes("activateItem"), true);
      assert.equal(methods(bot).includes("activateBlock"), false);
      assert.deepEqual(result.resourceChanges, [
        { item: "bucket", before: 1, after: 0, delta: -1 },
        { item: expectedBucket, before: 0, after: 1, delta: 1 },
      ]);
      await adapter.shutdown();
    }
  });

  for (const scene of [
    {
      label: "report the three nearest visible water sources in order",
      fluid: "water", level: "7", observed: "flowing water (level 7)", barrier: "stone",
      sources: [[3, 65, 0], [-3, 64, 0], [0, 65, -2], [1, 65, 0], [0, 65, 2]],
      hint: "; observed water source(s) within reach: (1,65,0), (0,65,-2), (-3,64,0)",
    },
    {
      label: "report the lava source exactly 4.5m away and exclude the one just beyond reach",
      fluid: "lava", level: 8, metadataOnly: true, observed: "falling lava (level 8)", barrier: "air",
      sources: [[-5, 65, 0], [4, 65, -1]],
      hint: "; observed lava source(s) within reach: (-5,65,0)",
    },
    {
      label: "no observed water source through stone or beyond vertical reach",
      fluid: "water", level: 2, observed: "flowing water (level 2)", barrier: "stone",
      sources: [[0, 65, 3], [0, 60, 0]],
      hint: "; no observed water source (level 0) within 4.5m reach",
    },
    {
      label: "no observed lava source across unloaded cells",
      fluid: "lava", level: 12, observed: "falling lava (level 12)", barrier: "unloaded",
      sources: [[0, 65, 3]],
      hint: "; no observed lava source (level 0) within 4.5m reach",
    },
    {
      label: "no observed water source through a stone ceiling",
      fluid: "water", level: 3, observed: "flowing water (level 3)", barrier: "ceiling",
      sources: [[0, 68, 0]],
      hint: "; no observed water source (level 0) within 4.5m reach",
    },
    {
      label: "no observed water source from inside stone",
      fluid: "water", level: 7, observed: "flowing water (level 7)", barrier: "blocked eye",
      sources: [[2, 65, 0]],
      hint: "; no observed water source (level 0) within 4.5m reach",
    },
    {
      label: "no observed source from an unloaded eye cell",
      fluid: "water", level: 7, observed: "flowing water (level 7)", barrier: "unloaded eye",
      sources: [[1, 65, 0]],
      hint: "; no observed water source (level 0) within 4.5m reach",
    },
    {
      label: "omit the reach claim when the eye position is unknown",
      fluid: "water", level: 1, observed: "flowing water (level 1)", barrier: "air",
      sources: [[1, 65, 0]], unknownEye: true, hint: "",
    },
  ] as const) {
    await t.test(scene.label, async (t) => {
      const fluidPos = { x: 2, y: 64, z: 0 };
      const targetState = "metadataOnly" in scene
        ? { metadata: scene.level }
        : { props: { level: scene.level } };
      const transport = useTransport({
        position: { x: 0, y: 64, z: 0.5 },
        items: [{ name: "bucket", count: 1, slot: 36 }],
        blocks: [
          { ...block(scene.fluid, fluidPos, { boundingBox: "empty" }), ...targetState },
          ...scene.sources.map(([x, y, z]) =>
            block(scene.fluid, { x, y, z }, { boundingBox: "empty", props: { level: "0" } })),
          block(scene.fluid, { x: -1, y: 65, z: -1 }, { boundingBox: "empty" }),
          block(scene.fluid === "water" ? "lava" : "water", { x: 0, y: 66, z: 0 }, { props: { level: 0 } }),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.entity.eyeHeight = "unknownEye" in scene ? undefined : 1.5;
      const read = bot.blockAt.bind(bot);
      bot.blockAt = (pos) => {
        const eyeCell = pos.x === 0 && pos.y === 65 && pos.z === 0;
        if ((pos.z === 1 && scene.barrier === "unloaded") || (eyeCell && scene.barrier === "unloaded eye")) return null;
        if ((pos.y === 66 && scene.barrier === "ceiling") || (eyeCell && scene.barrier === "blocked eye")) {
          return block("stone", pos);
        }
        return read(pos) ?? block(pos.z === 1 && scene.barrier === "stone" ? "stone" : "air", pos);
      };
      const result = await adapter.actions.useItem({
        item: "bucket",
        inventorySlot: 36,
        target: { kind: "block", position: fluidPos },
      });
      assert.equal(result.status, "rejected");
      assert.equal(result.stopReason, "not_fluid_source");
      assert.equal(result.summary,
        `cannot scoop ${scene.observed} at (2,64,0); target a source block (level 0)${scene.hint}`);
      assert.equal(result.sdkOutcome, "not_invoked");
      assert.deepEqual(methods(bot).filter((name) =>
        ["look", "equip", "activateBlock", "activateItem"].includes(name)), []);
    });
  }

  await t.test("pour water_bucket and lava_bucket into empty cell with floor support and onto solid block", async () => {
    for (const entry of [
      { bucket: "water_bucket", fluid: "water", targetCell: { x: 2, y: 64, z: 0 }, placeCell: { x: 2, y: 64, z: 0 } },
      { bucket: "lava_bucket", fluid: "lava", targetCell: { x: 2, y: 63, z: 0 }, placeCell: { x: 2, y: 64, z: 0 } },
    ] as const) {
      const transport = useTransport({
        items: [{ name: entry.bucket, count: 1, slot: 36 }],
        blocks: [
          block("stone", { x: 2, y: 63, z: 0 }),
          block("air", { x: 2, y: 64, z: 0 }, { boundingBox: "empty" }),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      bot.activateItem = () => {
        bot.calls.push({ method: "activateItem", args: [] });
        bot.setBlock(block(entry.fluid, entry.placeCell, { boundingBox: "empty", props: { level: 0 } }));
        bot.items.splice(0, bot.items.length, { name: "bucket", count: 1, slot: 36 });
        bot.inventory.slots[36] = { name: "bucket", count: 1, slot: 36 };
        bot.heldItem = bot.inventory.slots[36];
      };

      const result = await adapter.actions.useItem({
        item: entry.bucket,
        inventorySlot: 36,
        target: { kind: "block", position: entry.targetCell },
      });
      assert.equal(result.status, "completed", `${entry.bucket}: ${result.summary}`);
      assert.equal(result.observedOutcome, "confirmed");
      assert.equal(bot.getBlock(entry.placeCell)?.name, entry.fluid);
      assert.deepEqual(result.resourceChanges, [
        { item: "bucket", before: 0, after: 1, delta: 1 },
        { item: entry.bucket, before: 1, after: 0, delta: -1 },
      ]);
      await adapter.shutdown();
    }
  });

  await t.test("reject fluid pour in mid-air with no_adjacent_support", async () => {
    const airCell = { x: 2, y: 66, z: 0 };
    const transport = useTransport({
      items: [{ name: "water_bucket", count: 1, slot: 36 }],
      blocks: [
        block("air", airCell, { boundingBox: "empty" }),
        block("air", { x: 2, y: 65, z: 0 }, { boundingBox: "empty" }),
        block("air", { x: 2, y: 67, z: 0 }, { boundingBox: "empty" }),
        block("air", { x: 1, y: 66, z: 0 }, { boundingBox: "empty" }),
        block("air", { x: 3, y: 66, z: 0 }, { boundingBox: "empty" }),
        block("air", { x: 2, y: 66, z: -1 }, { boundingBox: "empty" }),
        block("air", { x: 2, y: 66, z: 1 }, { boundingBox: "empty" }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.useItem({
      item: "water_bucket",
      inventorySlot: 36,
      target: { kind: "block", position: airCell },
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "no_adjacent_support");
    assert.equal(methods(bot).includes("activateItem"), false);
    await adapter.shutdown();
  });

  await t.test("reject fluid pour when OUTLINE blocks such as wheat occlude every support face", async () => {
    const hole = { x: 87, y: 81, z: 34 };
    const transport = useTransport({
      position: { x: 87.2, y: 81.94, z: 35.56 },
      items: [{ name: "water_bucket", count: 1, slot: 36 }],
      blocks: [
        block("dirt", { x: 87, y: 80, z: 34 }),
        block("air", hole, { boundingBox: "empty" }),
        block("farmland", { x: 87, y: 81, z: 35 }),
        block("wheat", { x: 87, y: 82, z: 35 }, { boundingBox: "empty" }),
        block("wheat", { x: 87, y: 82, z: 34 }, { boundingBox: "empty" }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    try {
      const result = await adapter.actions.useItem({
        item: "water_bucket",
        inventorySlot: 36,
        target: { kind: "block", position: hole, expectedBlock: "air" },
      });
      assert.equal(result.status, "rejected", result.summary);
      assert.equal(result.stopReason, "target_occluded", result.summary);
      assert.match(result.summary, /occluded by wheat at \(87,82,3[45]\)/);
      assert.equal(methods(bot).includes("activateItem"), false);
    } finally {
      await adapter.shutdown();
    }
  });

  await t.test("honors explicit target.face on solid block instead of defaulting to top face", async () => {
    const wall = { x: 2, y: 64, z: 0 };
    const westCell = { x: 1, y: 64, z: 0 };
    const transport = useTransport({
      position: { x: 0, y: 64, z: 0.5 },
      items: [{ name: "water_bucket", count: 1, slot: 36 }],
      blocks: [
        block("cobblestone", wall),
        block("air", westCell, { boundingBox: "empty" }),
        block("air", { x: 2, y: 65, z: 0 }, { boundingBox: "empty" }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    try {
      bot.activateItem = () => {
        bot.calls.push({ method: "activateItem", args: [] });
        bot.setBlock(block("water", westCell, { boundingBox: "empty", props: { level: 0 } }));
        bot.items.splice(0, bot.items.length, { name: "bucket", count: 1, slot: 36 });
        bot.inventory.slots[36] = { name: "bucket", count: 1, slot: 36 };
        bot.heldItem = bot.inventory.slots[36];
      };
      const result = await adapter.actions.useItem({
        item: "water_bucket",
        inventorySlot: 36,
        target: { kind: "block", position: wall, face: "west" },
      });
      assert.equal(result.status, "completed", result.summary);
      assert.equal(result.observedOutcome, "confirmed");
      assert.equal(bot.getBlock(westCell)?.name, "water");
      assert.equal(bot.getBlock({ x: 2, y: 65, z: 0 })?.name, "air");
    } finally {
      await adapter.shutdown();
    }
  });

  await t.test("fails with misplaced_fluid_pour when target only receives falling water and reports misplaced source", async () => {
    const hole = { x: 2, y: 64, z: 0 };
    const misplacedSource = { x: 2, y: 66, z: 0 };
    const transport = useTransport({
      position: { x: 0, y: 64, z: 0.5 },
      items: [{ name: "water_bucket", count: 1, slot: 36 }],
      blocks: [
        block("dirt", { x: 2, y: 63, z: 0 }),
        block("air", hole, { boundingBox: "empty" }),
        block("air", misplacedSource, { boundingBox: "empty" }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    try {
      bot.activateItem = () => {
        bot.calls.push({ method: "activateItem", args: [] });
        bot.setBlock(block("water", misplacedSource, { boundingBox: "empty", props: { level: 0 } }));
        bot.setBlock(block("water", hole, { boundingBox: "empty", props: { level: 8 } }));
        bot.items.splice(0, bot.items.length, { name: "bucket", count: 1, slot: 36 });
        bot.inventory.slots[36] = { name: "bucket", count: 1, slot: 36 };
        bot.heldItem = bot.inventory.slots[36];
      };
      const result = await adapter.actions.useItem({
        item: "water_bucket",
        inventorySlot: 36,
        target: { kind: "block", position: hole, expectedBlock: "air" },
      });
      assert.equal(result.status, "failed", result.summary);
      assert.equal(result.stopReason, "misplaced_fluid_pour");
      assert.equal(result.observedOutcome, "not_observed");
      assert.match(result.summary, /falling, level 8/);
      assert.match(result.summary, /newly observed water source at \(2,66,0\)/);
    } finally {
      await adapter.shutdown();
    }
  });
});

test("use_item_hold closes a stale open window when cursor is empty and rejects cursor_occupied when cursor holds an item", async (t) => {
  await t.test("stale open merchant window with empty cursor is closed before equipping and holding item", async () => {
    const transport = useTransport({
      items: [{ name: "apple", count: 2, slot: 25 }],
      entities: [
        {
          id: 19,
          name: "wandering_trader",
          type: "mob",
          isValid: true,
          position: { x: 1, y: 64, z: 0 },
          height: 1.95,
        },
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.food = 18;
    await bot.openEntity(bot.entities[19]!);
    assert.notEqual(bot.currentWindow, null);
    const origEquip = bot.equip.bind(bot);
    bot.equip = async (targetItem, destination) => {
      assert.equal(bot.currentWindow, null, "prepareHeldItem must close stale currentWindow before equip");
      await origEquip(targetItem, destination);
      // Mirror real Mineflayer moving a main-inventory stack into a hotbar slot.
      const moved = bot.items.find((entry) => entry.slot === targetItem.slot);
      if (moved) {
        bot.inventory.slots[targetItem.slot] = null;
        moved.slot = 36;
        bot.inventory.slots[36] = moved;
        bot.heldItem = moved;
      }
    };

    const result = await adapter.actions.useItemHold({
      item: "apple",
      inventorySlot: 25,
      durationMs: 120,
    });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(bot.currentWindow, null);
    await adapter.shutdown();
  });

  await t.test("open window with occupied cursor rejects cursor_occupied without closing window", async () => {
    const transport = useTransport({
      items: [{ name: "apple", count: 2, slot: 25 }],
      entities: [
        {
          id: 19,
          name: "wandering_trader",
          type: "mob",
          isValid: true,
          position: { x: 1, y: 64, z: 0 },
          height: 1.95,
        },
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.food = 18;
    const win = await bot.openEntity(bot.entities[19]!);
    win.selectedItem = { name: "bread", count: 2, slot: -1 };

    const result = await adapter.actions.useItemHold({
      item: "apple",
      inventorySlot: 25,
      durationMs: 120,
    });
    assert.equal(result.status, "rejected", result.summary);
    assert.equal(result.stopReason, "cursor_occupied");
    assert.match(result.summary, /bread x2/);
    assert.equal(bot.currentWindow, win);
    assert.equal(methods(bot).includes("equip"), false);
    assert.equal(methods(bot).includes("activateItem"), false);
    await adapter.shutdown();
  });
});

test("use_item rejects pickaxes/swords on blocks, hoes on non-tillable blocks, and consumables on self before markStarted, and hints block.mine/block.place on no-effect block use", async (t) => {
  for (const tc of [
    {
      label: "iron_pickaxe on stone rejects not_block_usable",
      item: "iron_pickaxe",
      blockName: "stone",
      expectedStopReason: "not_block_usable",
      expectedHint: /block\.mine/,
    },
    {
      label: "iron_sword on cobblestone rejects not_block_usable",
      item: "iron_sword",
      blockName: "cobblestone",
      expectedStopReason: "not_block_usable",
      expectedHint: /block\.mine/,
    },
    {
      label: "wooden_hoe on stone rejects not_tillable",
      item: "wooden_hoe",
      blockName: "stone",
      expectedStopReason: "not_tillable",
      expectedHint: /dirt, grass_block/,
    },
    {
      label: "wooden_hoe on existing farmland rejects not_tillable",
      item: "wooden_hoe",
      blockName: "farmland",
      expectedStopReason: "not_tillable",
      expectedHint: /cannot till farmland/,
    },
  ] as const) {
    await t.test(tc.label, async () => {
      const targetPos = { x: 2, y: 63, z: 0 };
      const transport = useTransport({
        items: [{ name: tc.item, count: 1, slot: 36 }],
        blocks: [block(tc.blockName, targetPos)],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      const result = await adapter.actions.useItem({
        item: tc.item,
        inventorySlot: 36,
        target: { kind: "block", position: targetPos },
      });
      assert.equal(result.status, "rejected", result.summary);
      assert.equal(result.stopReason, tc.expectedStopReason);
      assert.match(result.summary, tc.expectedHint);
      assert.equal(methods(bot).includes("activateBlock"), false);
      await adapter.shutdown();
    });
  }

  await t.test("apple on self rejects requires_continuous_hold before activateItem", async () => {
    const transport = useTransport({
      items: [{ name: "apple", count: 2, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.food = 18;
    const result = await adapter.actions.useItem({
      item: "apple",
      inventorySlot: 36,
      target: { kind: "self" },
    });
    assert.equal(result.status, "rejected", result.summary);
    assert.equal(result.stopReason, "requires_continuous_hold");
    assert.match(result.summary, /item\.use_hold/);
    assert.equal(methods(bot).includes("activateItem"), false);
    await adapter.shutdown();
  });

  await t.test("hunger-gated foods reject food_already_full at 20/20 while always-consumables and hungry eating proceed", async (t) => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly mode: "use" | "hold";
      readonly item: string;
      readonly food: number | undefined;
      readonly expectedStatus: "rejected" | "completed";
      readonly expectedStopReason?: string;
    }> = [
      { label: "use_hold bread at 20/20 rejects food_already_full", mode: "hold", item: "bread", food: 20, expectedStatus: "rejected", expectedStopReason: "food_already_full" },
      { label: "use_hold namespaced cooked_beef at 20/20 rejects food_already_full", mode: "hold", item: "minecraft:cooked_beef", food: 20, expectedStatus: "rejected", expectedStopReason: "food_already_full" },
      { label: "use_item bread on self at 20/20 rejects food_already_full", mode: "use", item: "bread", food: 20, expectedStatus: "rejected", expectedStopReason: "food_already_full" },
      { label: "use_hold bread at 19/20 proceeds", mode: "hold", item: "bread", food: 19, expectedStatus: "completed" },
      { label: "use_hold bread with unobserved food fails open", mode: "hold", item: "bread", food: undefined, expectedStatus: "completed" },
      { label: "use_hold golden_apple at 20/20 proceeds", mode: "hold", item: "golden_apple", food: 20, expectedStatus: "completed" },
      { label: "use_hold potion at 20/20 proceeds", mode: "hold", item: "potion", food: 20, expectedStatus: "completed" },
      { label: "use_hold milk_bucket at 20/20 proceeds", mode: "hold", item: "milk_bucket", food: 20, expectedStatus: "completed" },
      { label: "use_hold chorus_fruit at 20/20 proceeds", mode: "hold", item: "chorus_fruit", food: 20, expectedStatus: "completed" },
      { label: "use_hold honey_bottle at 20/20 proceeds", mode: "hold", item: "honey_bottle", food: 20, expectedStatus: "completed" },
      { label: "use_hold suspicious_stew at 20/20 proceeds", mode: "hold", item: "suspicious_stew", food: 20, expectedStatus: "completed" },
    ];
    for (const row of cases) {
      await t.test(row.label, async () => {
        const transport = useTransport({
          items: [{ name: row.item, count: 2, slot: 36 }],
        });
        const adapter = createActionAdapter(transport);
        const bot = await startActionAdapter(adapter, transport);
        if (row.food === undefined) {
          Reflect.deleteProperty(bot, "food");
        } else {
          bot.food = row.food;
        }
        bot.useItemConsumes = false;
        const result =
          row.mode === "use"
            ? await adapter.actions.useItem({
                item: row.item,
                inventorySlot: 36,
                target: { kind: "self" },
              })
            : await adapter.actions.useItemHold({
                item: row.item,
                inventorySlot: 36,
                durationMs: 60,
              });
        assert.equal(result.status, row.expectedStatus, result.summary);
        if (row.expectedStopReason !== undefined) {
          assert.equal(result.stopReason, row.expectedStopReason);
          assert.match(result.summary, /food is already full \(20\/20\)/);
          assert.match(result.summary, /food >= 18/);
          assert.equal(methods(bot).includes("activateItem"), false);
        } else {
          assert.equal(methods(bot).includes("activateItem"), true);
        }
        await adapter.shutdown();
      });
    }
  });

  await t.test("cobblestone on stone with no effect observed includes block.mine and block.place hint", async () => {
    const targetPos = { x: 2, y: 63, z: 0 };
    const transport = useTransport({
      items: [{ name: "cobblestone", count: 4, slot: 36 }],
      blocks: [block("stone", targetPos)],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.activateBlockConsumes = false;
    const result = await adapter.actions.useItem({
      item: "cobblestone",
      inventorySlot: 36,
      target: { kind: "block", position: targetPos },
    });
    assert.equal(result.status, "unknown", result.summary);
    assert.equal(result.stopReason, "effect_unconfirmed");
    assert.match(result.summary, /block\.mine/);
    assert.match(result.summary, /block\.place/);
    await adapter.shutdown();
  });

  for (const tc of [
    {
      label: "iron_sword on self rejects not_self_usable with entity.hit/engage hint",
      item: "iron_sword",
      expectedHint: /entity\.hit.*entity\.engage/,
    },
    {
      label: "stone_pickaxe on self rejects not_self_usable with block.mine hint",
      item: "stone_pickaxe",
      expectedHint: /block\.mine/,
    },
    {
      label: "iron_axe on self rejects not_self_usable with block.mine hint",
      item: "iron_axe",
      expectedHint: /block\.mine/,
    },
  ] as const) {
    await t.test(tc.label, async () => {
      const transport = useTransport({
        items: [{ name: tc.item, count: 1, slot: 36 }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      const result = await adapter.actions.useItem({
        item: tc.item,
        inventorySlot: 36,
        target: { kind: "self" },
      });
      assert.equal(result.status, "rejected", result.summary);
      assert.equal(result.stopReason, "not_self_usable");
      assert.match(result.summary, tc.expectedHint);
      assert.equal(methods(bot).includes("activateItem"), false);
      await adapter.shutdown();
    });
  }
});

test("use_item synchronizes look tick before fluid activateItem, rejects occluded scoops, aims at visible water surface, and omits block.mine hint", async (t) => {
  await t.test("scoop and pour wait for a physics tick after look before calling activateItem", async () => {
    for (const mode of ["scoop", "pour"] as const) {
      const targetPos = { x: 2, y: 64, z: 0 };
      const transport = useTransport({
        items: [{ name: mode === "scoop" ? "bucket" : "water_bucket", count: 1, slot: 36 }],
        blocks:
          mode === "scoop"
            ? [block("water", targetPos, { boundingBox: "empty", props: { level: 0 } })]
            : [
                block("stone", { x: 2, y: 63, z: 0 }),
                block("air", targetPos, { boundingBox: "empty" }),
              ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      bot.activateItem = () => {
        bot.calls.push({ method: "activateItem", args: [] });
        const nextItem = mode === "scoop" ? "water_bucket" : "bucket";
        bot.setBlock(
          block(mode === "scoop" ? "air" : "water", targetPos, {
            boundingBox: "empty",
            ...(mode === "scoop" ? {} : { props: { level: 0 } }),
          })
        );
        bot.items.splice(0, bot.items.length, { name: nextItem, count: 1, slot: 36 });
        bot.inventory.slots[36] = { name: nextItem, count: 1, slot: 36 };
        bot.heldItem = bot.inventory.slots[36];
      };
      const result = await adapter.actions.useItem({
        item: mode === "scoop" ? "bucket" : "water_bucket",
        inventorySlot: 36,
        target: { kind: "block", position: targetPos },
      });
      assert.equal(result.status, "completed", `${mode}: ${result.summary}`);
      const seq = methods(bot);
      const lookIdx = seq.indexOf("look");
      const waitIdx = seq.indexOf("waitForTicks");
      const activateIdx = seq.indexOf("activateItem");
      assert.ok(lookIdx >= 0 && waitIdx > lookIdx && activateIdx > waitIdx,
        `${mode}: expected look -> waitForTicks -> activateItem, got ${JSON.stringify(seq)}`);
      await adapter.shutdown();
    }
  });

  await t.test("cancellation during the look-sync wait stops before activateItem", async () => {
    const waterPos = { x: 2, y: 64, z: 0 };
    const transport = useTransport({
      items: [{ name: "bucket", count: 1, slot: 36 }],
      blocks: [block("water", waterPos, { boundingBox: "empty", props: { level: 0 } })],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const controller = new AbortController();
    bot.waitForTicks = async (ticks) => {
      bot.calls.push({ method: "waitForTicks", args: [ticks] });
      controller.abort();
      await new Promise(() => {});
    };
    const result = await adapter.actions.useItem({
      item: "bucket",
      inventorySlot: 36,
      target: { kind: "block", position: waterPos },
      signal: controller.signal,
    });
    assert.equal(result.status, "cancelled", result.summary);
    assert.equal(methods(bot).includes("waitForTicks"), true);
    assert.equal(methods(bot).includes("activateItem"), false);
    await adapter.shutdown();
  });

  await t.test("occluded fluid scoop rejects target_occluded before look or activateItem", async () => {
    const waterPos = { x: 2, y: 64, z: 0 };
    const transport = useTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      items: [{ name: "bucket", count: 1, slot: 36 }],
      blocks: [
        block("crafting_table", { x: 1, y: 65, z: 0 }),
        block("stone", { x: 1, y: 64, z: 0 }),
        block("water", waterPos, { boundingBox: "empty", props: { level: 0 } }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.useItem({
      item: "bucket",
      inventorySlot: 36,
      target: { kind: "block", position: waterPos, expectedBlock: "water" },
    });
    assert.equal(result.status, "rejected", result.summary);
    assert.equal(result.stopReason, "target_occluded");
    assert.match(result.summary, /crafting_table.*\(1,65,0\)|stone.*\(1,64,0\)/);
    assert.equal(methods(bot).includes("look"), false);
    assert.equal(methods(bot).includes("activateItem"), false);
    await adapter.shutdown();
  });

  await t.test("scoop over a solid ledge selects the unobstructed upper fluid surface aim point", async () => {
    const waterPos = { x: 2, y: 63, z: 0 };
    const transport = useTransport({
      position: { x: 0.5, y: 63, z: 0.5 },
      items: [{ name: "bucket", count: 1, slot: 36 }],
      blocks: [
        block("stone", { x: 1, y: 63, z: 0 }),
        block("air", { x: 1, y: 64, z: 0 }, { boundingBox: "empty" }),
        block("water", waterPos, { boundingBox: "empty", props: { level: 0 } }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.activateItem = () => {
      bot.calls.push({ method: "activateItem", args: [] });
      bot.setBlock(block("air", waterPos, { boundingBox: "empty" }));
      bot.items.splice(0, bot.items.length, { name: "water_bucket", count: 1, slot: 36 });
      bot.inventory.slots[36] = { name: "water_bucket", count: 1, slot: 36 };
      bot.heldItem = bot.inventory.slots[36];
    };
    const result = await adapter.actions.useItem({
      item: "bucket",
      inventorySlot: 36,
      target: { kind: "block", position: waterPos, expectedBlock: "water" },
    });
    assert.equal(result.status, "completed", result.summary);
    const lookCall = bot.calls.find((c) => c.method === "look");
    assert.ok(lookCall !== undefined);
    const aimedPitch = lookCall.args[1] as number;
    const centerPitch = Math.atan2(63.5 - 64.62, 2);
    assert.ok(aimedPitch > centerPitch + 0.05, `expected surface pitch > center pitch (${aimedPitch} vs ${centerPitch})`);
    await adapter.shutdown();
  });

  await t.test("fluid effect_unconfirmed summary omits misleading block.mine/block.place hint", async () => {
    const waterPos = { x: 2, y: 64, z: 0 };
    const transport = useTransport({
      items: [{ name: "bucket", count: 1, slot: 36 }],
      blocks: [block("water", waterPos, { boundingBox: "empty", props: { level: 0 } })],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.activateItem = () => {
      bot.calls.push({ method: "activateItem", args: [] });
    };
    const result = await adapter.actions.useItem({
      item: "bucket",
      inventorySlot: 36,
      target: { kind: "block", position: waterPos },
    });
    assert.equal(result.status, "unknown", result.summary);
    assert.equal(result.stopReason, "effect_unconfirmed");
    assert.doesNotMatch(result.summary, /block\.mine|block\.place/);
    await adapter.shutdown();
  });

  await t.test("fluid scoop falls back to bounded sleep when waitForTicks is absent", async () => {
    const waterPos = { x: 2, y: 64, z: 0 };
    const transport = useTransport({
      items: [{ name: "bucket", count: 1, slot: 36 }],
      blocks: [block("water", waterPos, { boundingBox: "empty", props: { level: 0 } })],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    (bot as { waitForTicks?: unknown }).waitForTicks = undefined;
    bot.activateItem = () => {
      bot.calls.push({ method: "activateItem", args: [] });
      bot.setBlock(block("air", waterPos, { boundingBox: "empty" }));
      bot.items.splice(0, bot.items.length, { name: "water_bucket", count: 1, slot: 36 });
      bot.inventory.slots[36] = { name: "water_bucket", count: 1, slot: 36 };
      bot.heldItem = bot.inventory.slots[36];
    };
    const startedAt = Date.now();
    const result = await adapter.actions.useItem({
      item: "bucket",
      inventorySlot: 36,
      target: { kind: "block", position: waterPos },
    });
    assert.equal(result.status, "completed", result.summary);
    assert.ok(Date.now() - startedAt >= 45, "expected bounded look-sync fallback delay before activateItem");
    await adapter.shutdown();
  });

  await t.test("fluid scoop prefers unobstructed upper aim over outline blocks and reports ray blockers on effect_unconfirmed", async (st) => {
    const waterPos = { x: 2, y: 63, z: 0 };
    const cases = [
      {
        label: "wheat along center ray reports factual outline blocker on effect_unconfirmed without false target_occluded rejection",
        blocks: [
          block("wheat", { x: 1, y: 64, z: 0 }, { boundingBox: "empty", props: { age: 7 } }),
          block("wheat", { x: 1, y: 63, z: 0 }, { boundingBox: "empty", props: { age: 7 } }),
          block("water", waterPos, { boundingBox: "empty", props: { level: 0 } }),
        ],
        expectMatch: /aim ray passed through wheat at \(1,64,0\)/,
        expectNotMatch: null as RegExp | null,
      },
      {
        label: "closer water source along ray reports water source blocker on effect_unconfirmed",
        blocks: [
          block("water", { x: 1, y: 64, z: 0 }, { boundingBox: "empty", props: { level: 0 } }),
          block("water", { x: 1, y: 63, z: 0 }, { boundingBox: "empty", props: { level: 0 } }),
          block("water", waterPos, { boundingBox: "empty", props: { level: 0 } }),
        ],
        expectMatch: /aim ray passed through water source at \(1,64,0\)/,
        expectNotMatch: null as RegExp | null,
      },
      {
        label: "flowing water along ray is ignored by SOURCE_ONLY and omits blocker hint",
        blocks: [
          block("water", { x: 1, y: 64, z: 0 }, { boundingBox: "empty", props: { level: 2 } }),
          block("water", { x: 1, y: 63, z: 0 }, { boundingBox: "empty", props: { level: 2 } }),
          block("water", waterPos, { boundingBox: "empty", props: { level: 0 } }),
        ],
        expectMatch: null as RegExp | null,
        expectNotMatch: /aim ray passed through/,
      },
    ];
    for (const row of cases) {
      await st.test(row.label, async () => {
        const transport = useTransport({
          position: { x: 0.5, y: 63, z: 0.5 },
          items: [{ name: "bucket", count: 1, slot: 36 }],
          blocks: row.blocks,
        });
        const adapter = createActionAdapter(transport);
        const bot = await startActionAdapter(adapter, transport);
        bot.activateItem = () => {
          bot.calls.push({ method: "activateItem", args: [] });
        };
        const result = await adapter.actions.useItem({
          item: "bucket",
          inventorySlot: 36,
          target: { kind: "block", position: waterPos, expectedBlock: "water" },
        });
        assert.equal(result.status, "unknown", result.summary);
        assert.equal(result.stopReason, "effect_unconfirmed");
        assert.equal(methods(bot).includes("activateItem"), true);
        if (row.expectMatch !== null) {
          assert.match(result.summary, row.expectMatch);
        }
        if (row.expectNotMatch !== null) {
          assert.doesNotMatch(result.summary, row.expectNotMatch);
        }
        await adapter.shutdown();
      });
    }

    await st.test("wheat blocking only the lower center ray selects the clear upper water surface aim point", async () => {
      const transport = useTransport({
        position: { x: 0.5, y: 63, z: 0.5 },
        items: [{ name: "bucket", count: 1, slot: 36 }],
        blocks: [
          block("wheat", { x: 1, y: 63, z: 0 }, { boundingBox: "empty", props: { age: 7 } }),
          block("air", { x: 1, y: 64, z: 0 }, { boundingBox: "empty" }),
          block("water", waterPos, { boundingBox: "empty", props: { level: 0 } }),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      bot.activateItem = () => {
        bot.calls.push({ method: "activateItem", args: [] });
        bot.setBlock(block("air", waterPos, { boundingBox: "empty" }));
        bot.items.splice(0, bot.items.length, { name: "water_bucket", count: 1, slot: 36 });
        bot.inventory.slots[36] = { name: "water_bucket", count: 1, slot: 36 };
        bot.heldItem = bot.inventory.slots[36];
      };
      const result = await adapter.actions.useItem({
        item: "bucket",
        inventorySlot: 36,
        target: { kind: "block", position: waterPos, expectedBlock: "water" },
      });
      assert.equal(result.status, "completed", result.summary);
      const lookCall = bot.calls.find((c) => c.method === "look");
      assert.ok(lookCall !== undefined);
      const aimedPitch = lookCall.args[1] as number;
      const centerPitch = Math.atan2(63.5 - 64.62, 2);
      assert.ok(aimedPitch > centerPitch + 0.05, `expected upper surface pitch > center pitch (${aimedPitch} vs ${centerPitch})`);
      await adapter.shutdown();
    });
  });
});

test("use_item_hold confirms container-transforming items while failing closed on unrelated hand changes", async (t) => {
  for (const tc of [
    {
      label: "milk_bucket drunk into bucket confirms completed",
      item: "milk_bucket",
      replacement: "bucket",
      consumeOriginal: true,
      gainReplacement: true,
      foodBefore: 20,
      foodAfter: 20,
      expectedStatus: "completed" as const,
      expectedStopReason: null,
    },
    {
      label: "potion consumed into glass_bottle confirms completed",
      item: "potion",
      replacement: "glass_bottle",
      consumeOriginal: true,
      gainReplacement: true,
      foodBefore: 20,
      foodAfter: 20,
      expectedStatus: "completed" as const,
      expectedStopReason: null,
    },
    {
      label: "mushroom_stew eaten into bowl confirms completed with food delta",
      item: "mushroom_stew",
      replacement: "bowl",
      consumeOriginal: true,
      gainReplacement: true,
      foodBefore: 10,
      foodAfter: 16,
      expectedStatus: "completed" as const,
      expectedStopReason: null,
    },
    {
      label: "unrelated hand swap without gaining the replacement item stays unknown",
      item: "milk_bucket",
      replacement: "stone",
      consumeOriginal: false,
      gainReplacement: false,
      foodBefore: 20,
      foodAfter: 20,
      expectedStatus: "unknown" as const,
      expectedStopReason: "held_item_unconfirmed",
    },
    {
      label: "consuming milk_bucket while holding a pre-existing un-gained item stays unknown",
      item: "milk_bucket",
      replacement: "stone",
      consumeOriginal: true,
      gainReplacement: false,
      foodBefore: 20,
      foodAfter: 20,
      expectedStatus: "unknown" as const,
      expectedStopReason: "held_item_unconfirmed",
    },
  ]) {
    await t.test(tc.label, async () => {
      const initialItems = [
        { name: tc.item, count: 1, slot: 36 },
        ...(!tc.gainReplacement ? [{ name: tc.replacement, count: 4, slot: 37 }] : []),
      ];
      const transport = useTransport({
        items: initialItems,
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      bot.food = tc.foodBefore;
      bot.activateItem = () => {
        bot.calls.push({ method: "activateItem", args: [] });
        bot.food = tc.foodAfter;
        if (tc.consumeOriginal && tc.gainReplacement) {
          const next = { name: tc.replacement, count: 1, slot: 36 };
          bot.items.splice(0, bot.items.length, next);
          bot.inventory.slots[36] = next;
          bot.heldItem = next;
        } else if (tc.consumeOriginal && !tc.gainReplacement) {
          bot.items.splice(0, 1);
          bot.inventory.slots[36] = null;
          bot.heldItem = bot.inventory.slots[37];
        } else {
          bot.heldItem = bot.inventory.slots[37];
        }
      };
      const result = await adapter.actions.useItemHold({
        item: tc.item,
        inventorySlot: 36,
        durationMs: 60,
      });
      assert.equal(result.status, tc.expectedStatus, `${tc.label}: ${result.summary}`);
      assert.equal(result.stopReason, tc.expectedStopReason, `${tc.label}: ${result.summary}`);
      await adapter.shutdown();
    });
  }
});

test("INC-042: boat and raft placement via item.use aims, invokes activateItem, reports spawned entity, and rejects invalid targets cleanly", async (t) => {
  const cases = [
    {
      label: "acacia_boat on water aims, waits a tick, activates item, and confirms spawned boat entityId",
      item: "acacia_boat",
      target: { kind: "block" as const, position: { x: 2, y: 64, z: 0 }, expectedBlock: "water" },
      blocks: [block("water", { x: 2, y: 64, z: 0 }, { boundingBox: "empty" })],
      spawnEntity: { id: 701, name: "boat", position: { x: 2.5, y: 64.9, z: 0.5 } },
      consumes: true,
      expectStatus: "completed",
      expectStopReason: null,
      expectSummary: /placed boat \(entityId=701\) at \(2\.5,64\.9,0\.5\)/,
      expectCalls: ["look", "waitForTicks", "activateItem"],
    },
    {
      label: "oak_chest_boat on solid grass_block uses activateItem (not activateBlock) and confirms spawned chest_boat",
      item: "oak_chest_boat",
      target: { kind: "block" as const, position: { x: 2, y: 64, z: 0 } },
      blocks: [block("grass_block", { x: 2, y: 64, z: 0 })],
      spawnEntity: { id: 702, name: "chest_boat", position: { x: 2.5, y: 65.0, z: 0.5 } },
      consumes: true,
      expectStatus: "completed",
      expectStopReason: null,
      expectSummary: /placed chest_boat \(entityId=702\) at \(2\.5,65\.0,0\.5\)/,
      expectCalls: ["look", "waitForTicks", "activateItem"],
    },
    {
      label: "bamboo_raft on water completes via inventory consumption even before entity packet arrives",
      item: "bamboo_raft",
      target: { kind: "block" as const, position: { x: 2, y: 64, z: 0 } },
      blocks: [block("water", { x: 2, y: 64, z: 0 }, { boundingBox: "empty" })],
      spawnEntity: null,
      consumes: true,
      expectStatus: "completed",
      expectStopReason: null,
      expectSummary: /use_item bamboo_raft had an observed effect on 2,64,0/,
      expectCalls: ["look", "waitForTicks", "activateItem"],
    },
    {
      label: "negative: acacia_boat on water with no spawn and no consumption reports space/occlusion hint",
      item: "acacia_boat",
      target: { kind: "block" as const, position: { x: 2, y: 64, z: 0 } },
      blocks: [block("water", { x: 2, y: 64, z: 0 }, { boundingBox: "empty" })],
      spawnEntity: null,
      consumes: false,
      expectStatus: "unknown",
      expectStopReason: "effect_unconfirmed",
      expectSummary: /check that 2x2 space above \(2,64,0\) is clear/,
      expectCalls: ["look", "waitForTicks", "activateItem"],
    },
    {
      label: "negative: acacia_boat on self without effect points to target kind block",
      item: "acacia_boat",
      target: { kind: "self" as const },
      blocks: [],
      spawnEntity: null,
      consumes: false,
      expectStatus: "unknown",
      expectStopReason: "effect_unconfirmed",
      expectSummary: /pass target: \{ kind: "block", position: \{ x, y, z \} \}/,
      expectCalls: ["activateItem"],
    },
    {
      label: "negative: acacia_boat on lava rejects with unsupported_fluid_target before SDK",
      item: "acacia_boat",
      target: { kind: "block" as const, position: { x: 2, y: 64, z: 0 } },
      blocks: [block("lava", { x: 2, y: 64, z: 0 }, { boundingBox: "empty" })],
      spawnEntity: null,
      consumes: false,
      expectStatus: "rejected",
      expectStopReason: "unsupported_fluid_target",
      expectSummary: /cannot place acacia_boat on lava/,
      expectCalls: [],
    },
    {
      label: "negative: acacia_boat in air rejects with not_placeable before SDK",
      item: "acacia_boat",
      target: { kind: "block" as const, position: { x: 2, y: 65, z: 0 } },
      blocks: [block("air", { x: 2, y: 65, z: 0 }, { boundingBox: "empty" })],
      spawnEntity: null,
      consumes: false,
      expectStatus: "rejected",
      expectStopReason: "not_placeable",
      expectSummary: /cannot place acacia_boat in air/,
      expectCalls: [],
    },
    {
      label: "negative: acacia_boat occluded by solid stone wall rejects with target_occluded before SDK",
      item: "acacia_boat",
      target: { kind: "block" as const, position: { x: 3, y: 65, z: 0 } },
      blocks: [
        block("stone", { x: 1, y: 65, z: 0 }),
        block("stone", { x: 2, y: 65, z: 0 }),
        block("water", { x: 3, y: 65, z: 0 }, { boundingBox: "empty" }),
      ],
      spawnEntity: null,
      consumes: false,
      expectStatus: "rejected",
      expectStopReason: "target_occluded",
      expectSummary: /line of sight is occluded by stone/,
      expectCalls: [],
    },
  ] as const;

  for (const tc of cases) {
    await t.test(tc.label, async () => {
      const transport = createActionTransport({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: tc.blocks,
        items: [{ name: tc.item, count: 1, slot: 36 }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      bot.useItemConsumes = tc.consumes;
      const origActivateItem = bot.activateItem.bind(bot);
      bot.activateItem = () => {
        origActivateItem();
        if (tc.spawnEntity !== null) {
          bot.entities[tc.spawnEntity.id] = {
            id: tc.spawnEntity.id,
            name: tc.spawnEntity.name,
            type: "object",
            position: tc.spawnEntity.position,
            isValid: true,
          };
        }
      };
      const result = await adapter.actions.useItem({
        item: tc.item,
        target: tc.target,
      });
      assert.equal(result.status, tc.expectStatus, `${tc.label}: ${result.summary}`);
      assert.equal(result.stopReason, tc.expectStopReason, `${tc.label}: ${result.summary}`);
      assert.match(result.summary, tc.expectSummary, `${tc.label}: ${result.summary}`);
      const called = methods(bot);
      assert.equal(called.includes("activateBlock"), false, `${tc.label}: unexpected activateBlock`);
      for (const expectedCall of tc.expectCalls) {
        assert.equal(called.includes(expectedCall), true, `${tc.label}: missing ${expectedCall} in ${called.join(",")}`);
      }
      if (tc.expectCalls.length === 0) {
        assert.equal(called.includes("activateItem"), false, `${tc.label}: unexpected activateItem`);
      }
      if (tc.spawnEntity !== null) {
        const spawned = result.observedEffects.find((e) => e.kind === "entity.spawned");
        assert.ok(spawned !== undefined, `${tc.label}: missing entity.spawned readback`);
      }
      await adapter.shutdown();
    });
  }

  await t.test("interact with acacia_boat targeting water rejects with not_interactable and directs to item.use", async () => {
    const transport = createActionTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks: [block("water", { x: 2, y: 64, z: 0 }, { boundingBox: "empty" })],
      items: [{ name: "acacia_boat", count: 1, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.interact({
      item: "acacia_boat",
      target: { kind: "block", position: { x: 2, y: 64, z: 0 }, expectedBlock: "water" },
    });
    assert.equal(result.status, "rejected", result.summary);
    assert.equal(result.stopReason, "not_interactable", result.summary);
    assert.match(result.summary, /use item\.use with item="acacia_boat"/, result.summary);
    assert.equal(methods(bot).includes("activateBlock"), false);
    await adapter.shutdown();
  });
});

test("useItem with ender_pearl targeting a block aims at its center and throws via activateItem", async () => {
  const transport = createActionTransport({
    position: { x: 0.5, y: 65, z: 0.5 },
    blocks: [block("end_gateway", { x: 0, y: 64, z: -2 }, { boundingBox: "empty" })],
    items: [{ name: "ender_pearl", count: 2, slot: 36 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  const origActivate = bot.activateItem.bind(bot);
  bot.activateItem = () => {
    origActivate();
    const pearl = bot.inventory.slots[36];
    if (pearl) pearl.count -= 1;
  };
  const result = await adapter.actions.useItem({
    item: "ender_pearl",
    target: { kind: "block", position: { x: 0, y: 64, z: -2 } },
  });
  assert.equal(result.status, "completed", result.summary);
  const called = methods(bot);
  assert.equal(called.includes("look"), true, `expected look in ${called.join(",")}`);
  assert.equal(called.includes("activateItem"), true, `expected activateItem in ${called.join(",")}`);
  assert.equal(called.includes("activateBlock"), false, `unexpected activateBlock in ${called.join(",")}`);
  // Target is due North (-Z) and lower than eye (y=66.62 -> 64.5): Mineflayer yaw ≈ 0, pitch < 0.
  assert.ok(Math.abs(Number(bot.entity.yaw)) < 0.05, `expected North yaw ≈ 0, got ${String(bot.entity.yaw)}`);
  assert.ok(Number(bot.entity.pitch) < -0.5, `expected downward pitch < -0.5, got ${String(bot.entity.pitch)}`);
  await adapter.shutdown();
});

test("useItem allows FARMLAND_CROP_ITEMS on composter and confirms probabilistic item-consuming block uses", async (t) => {
  const TARGET = { x: 2, y: 64, z: 0 };
  const cases = [
    {
      label: "wheat_seeds on composter[level=2] consumed without level change completes honestly",
      targetBlock: "composter",
      beforeProps: { level: 2 },
      item: "wheat_seeds",
      consumeItem: true,
      afterProps: null as Readonly<Record<string, unknown>> | null,
      expectedStatus: "completed",
      expectedStopReason: null,
      expectedSummary:
        "use_item wheat_seeds consumed 1x wheat_seeds on 2,64,0 (block state unchanged at composter(level=2/8))",
    },
    {
      label: "potato on composter[level=3] raising level=4 reports observed effect",
      targetBlock: "composter",
      beforeProps: { level: 3 },
      item: "potato",
      consumeItem: true,
      afterProps: { level: 4 },
      expectedStatus: "completed",
      expectedStopReason: null,
      expectedSummary: "use_item potato had an observed effect on 2,64,0",
    },
    {
      label: "bone_meal on oak_sapling[stage=1] consumed without growth completes honestly",
      targetBlock: "oak_sapling",
      beforeProps: { stage: 1 },
      item: "bone_meal",
      consumeItem: true,
      afterProps: null,
      expectedStatus: "completed",
      expectedStopReason: null,
      expectedSummary:
        "use_item bone_meal consumed 1x bone_meal on 2,64,0 (block state unchanged at oak_sapling(stage=1))",
    },
    {
      label: "negative: unconsumed wheat_seeds on composter stays unknown / effect_unconfirmed",
      targetBlock: "composter",
      beforeProps: { level: 7 },
      item: "wheat_seeds",
      consumeItem: false,
      afterProps: null,
      expectedStatus: "unknown",
      expectedStopReason: "effect_unconfirmed",
      expectedSummary: null,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const transport = createActionTransport({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: [block(row.targetBlock, TARGET, { stateId: 20, props: row.beforeProps })],
        items: [{ name: row.item, count: 5, slot: 36 }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.activateBlock = async () => {
        bot.calls.push({ method: "activateBlock", args: [TARGET] });
        if (row.consumeItem) {
          const stack = bot.items.find((entry) => entry.name === row.item);
          if (stack) stack.count -= 1;
          if (bot.inventory.slots[36] && bot.inventory.slots[36] !== stack) {
            bot.inventory.slots[36].count -= 1;
          }
        }
        if (row.afterProps !== null) {
          bot.setBlock(block(row.targetBlock, TARGET, { stateId: 21, props: row.afterProps }));
        }
      };

      const result = await adapter.actions.useItem({
        item: row.item,
        inventorySlot: 36,
        target: { kind: "block", position: TARGET, expectedBlock: row.targetBlock },
      });

      assert.equal(result.status, row.expectedStatus, result.summary);
      assert.equal(result.stopReason, row.expectedStopReason, result.summary);
      if (row.expectedSummary !== null) {
        assert.equal(result.summary, row.expectedSummary);
      }
      if (row.consumeItem) {
        assert.deepEqual(result.resourceChanges, [{ item: row.item, before: 5, after: 4, delta: -1 }]);
      }
    });
  }
});

test("boat placement shifts aim inside shore-adjacent water cells and rejects impossible placements before SDK", async (t) => {
  const WATER_TOP_OFFSET = 8 / 9;
  const BOAT_HALF_WIDTH = 0.6875;

  const shiftCases = [
    {
      label: "1-wall west shore shifts aim east so boat hull clears (0,62,0)",
      playerPos: { x: 0.5, y: 63, z: 0.5 },
      target: { x: 1, y: 62, z: 0 },
      solids: [{ x: 0, y: 62, z: 0 }],
    },
    {
      label: "2-wall SW corner (live curio-test-1214 geometry) shifts aim NE clear of both walls",
      playerPos: { x: 68.5, y: 63, z: -13.5 },
      target: { x: 69, y: 62, z: -14 },
      solids: [
        { x: 68, y: 62, z: -14 },
        { x: 69, y: 62, z: -13 },
        { x: 68, y: 62, z: -13 },
      ],
    },
    {
      label: "diagonal-only SW corner shifts aim NE away from corner block",
      playerPos: { x: 0.5, y: 63, z: 1.5 },
      target: { x: 1, y: 62, z: 0 },
      solids: [{ x: 0, y: 62, z: 1 }],
    },
    {
      label: "open water keeps centered aim",
      playerPos: { x: 0.5, y: 63, z: 0.5 },
      target: { x: 2, y: 62, z: 0 },
      solids: [],
    },
  ] as const;

  for (const tc of shiftCases) {
    await t.test(tc.label, async (t) => {
      const solidKeys = new Set(tc.solids.map((s) => `${s.x},${s.y},${s.z}`));
      const blocks = [
        block("water", tc.target, { boundingBox: "empty" }),
        ...tc.solids.map((s) => block("dirt", s)),
      ];
      for (let dx = -1; dx <= 1; dx += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          if (dx === 0 && dz === 0) continue;
          const pos = { x: tc.target.x + dx, y: tc.target.y, z: tc.target.z + dz };
          if (!solidKeys.has(`${pos.x},${pos.y},${pos.z}`)) {
            blocks.push(block("water", pos, { boundingBox: "empty" }));
          }
          blocks.push(block("air", { x: pos.x, y: pos.y + 1, z: pos.z }, { boundingBox: "empty" }));
        }
      }
      blocks.push(block("air", { x: tc.target.x, y: tc.target.y + 1, z: tc.target.z }, { boundingBox: "empty" }));

      const transport = createActionTransport({
        position: tc.playerPos,
        blocks,
        items: [{ name: "oak_boat", count: 1, slot: 36 }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.useItemConsumes = true;
      const origActivateItem = bot.activateItem.bind(bot);
      bot.activateItem = () => {
        origActivateItem();
        bot.entities[701] = {
          id: 701,
          name: "boat",
          type: "object",
          position: { x: tc.target.x + 0.75, y: tc.target.y + 0.89, z: tc.target.z + 0.5 },
          isValid: true,
        };
      };

      const result = await adapter.actions.useItem({
        item: "oak_boat",
        target: { kind: "block", position: tc.target },
      });
      assert.equal(result.status, "completed", `${tc.label}: ${result.summary}`);
      const lookCall = bot.calls.find((c) => c.method === "look");
      assert.ok(lookCall !== undefined, `${tc.label}: expected look call`);
      const [yaw, pitch] = lookCall.args as [number, number];
      const eye = { x: tc.playerPos.x, y: tc.playerPos.y + 1.62, z: tc.playerPos.z };
      const dirX = -Math.sin(yaw) * Math.cos(pitch);
      const dirY = Math.sin(pitch);
      const dirZ = -Math.cos(yaw) * Math.cos(pitch);
      assert.ok(dirY < 0, `${tc.label}: expected downward aim toward water surface`);
      const tPlane = (tc.target.y + WATER_TOP_OFFSET - eye.y) / dirY;
      const hitX = eye.x + dirX * tPlane;
      const hitZ = eye.z + dirZ * tPlane;
      assert.equal(Math.floor(hitX), tc.target.x, `${tc.label}: hitX=${hitX} outside target cell`);
      assert.equal(Math.floor(hitZ), tc.target.z, `${tc.label}: hitZ=${hitZ} outside target cell`);
      for (const s of tc.solids) {
        const overlapsX = hitX + BOAT_HALF_WIDTH > s.x && hitX - BOAT_HALF_WIDTH < s.x + 1;
        const overlapsZ = hitZ + BOAT_HALF_WIDTH > s.z && hitZ - BOAT_HALF_WIDTH < s.z + 1;
        assert.equal(
          overlapsX && overlapsZ,
          false,
          `${tc.label}: boat hull at (${hitX.toFixed(3)},${hitZ.toFixed(3)}) collides with solid (${s.x},${s.y},${s.z})`
        );
      }
      if (tc.solids.length === 0) {
        assert.ok(Math.abs(hitX - (tc.target.x + 0.5)) < 0.05, `${tc.label}: open water should stay centered`);
        assert.ok(Math.abs(hitZ - (tc.target.z + 0.5)) < 0.05, `${tc.label}: open water should stay centered`);
      }
    });
  }

  const rejectCases = [
    {
      label: "submerged water cell (water above) rejects with not_placeable before SDK",
      playerPos: { x: 0.5, y: 63, z: 0.5 },
      target: { x: 2, y: 61, z: 0 },
      blocks: [
        block("water", { x: 2, y: 61, z: 0 }, { boundingBox: "empty" }),
        block("water", { x: 2, y: 62, z: 0 }, { boundingBox: "empty" }),
      ],
      expectStopReason: "not_placeable",
      expectSummary: /submerged|water above|surface water/i,
    },
    {
      label: "solid block directly above water rejects with blocked_above before SDK",
      playerPos: { x: 0.5, y: 63, z: 0.5 },
      target: { x: 2, y: 62, z: 0 },
      blocks: [
        block("water", { x: 2, y: 62, z: 0 }, { boundingBox: "empty" }),
        block("stone", { x: 2, y: 63, z: 0 }),
      ],
      expectStopReason: "blocked_above",
      expectSummary: /blocked above by stone/i,
    },
    {
      label: "player eye submerged in water rejects with target_occluded before SDK",
      playerPos: { x: 0.5, y: 60.5, z: 0.5 },
      target: { x: 2, y: 62, z: 0 },
      blocks: [
        block("water", { x: 0, y: 62, z: 0 }, { boundingBox: "empty" }),
        block("water", { x: 2, y: 62, z: 0 }, { boundingBox: "empty" }),
      ],
      expectStopReason: "target_occluded",
      expectSummary: /eye.*water|submerged/i,
    },
    {
      label: "1-wide canal (solids on both W and E) rejects with space_obstructed before SDK",
      playerPos: { x: 1.5, y: 63, z: 1.5 },
      target: { x: 1, y: 62, z: 0 },
      blocks: [
        block("water", { x: 1, y: 62, z: 0 }, { boundingBox: "empty" }),
        block("dirt", { x: 0, y: 62, z: 0 }),
        block("dirt", { x: 2, y: 62, z: 0 }),
      ],
      expectStopReason: "space_obstructed",
      expectSummary: /1\.375.*dirt.*\(0,62,0\)|dirt.*\(2,62,0\)/i,
    },
  ] as const;

  for (const tc of rejectCases) {
    await t.test(tc.label, async (t) => {
      const transport = createActionTransport({
        position: tc.playerPos,
        blocks: tc.blocks,
        items: [{ name: "oak_boat", count: 1, slot: 36 }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());

      const result = await adapter.actions.useItem({
        item: "oak_boat",
        target: { kind: "block", position: tc.target },
      });
      assert.equal(result.status, "rejected", `${tc.label}: ${result.summary}`);
      assert.equal(result.stopReason, tc.expectStopReason, `${tc.label}: ${result.summary}`);
      assert.match(result.summary, tc.expectSummary, `${tc.label}: ${result.summary}`);
      assert.equal(methods(bot).includes("activateItem"), false, `${tc.label}: SDK must not be invoked`);
    });
  }
});

test("selfPosition and selfEyePosition prefer active mounted vehicle position over frozen player entity position", () => {
  const cases = [
    {
      label: "mounted valid boat overrides frozen player entity position",
      bot: {
        entity: { position: { x: 69.43, y: 62.9, z: -13.97 }, eyeHeight: 1.62 },
        vehicle: { id: 450498, name: "boat", isValid: true, position: { x: 120.5, y: 62.56, z: -70.5 } },
      },
      expectedPos: { x: 120.5, y: 62.56, z: -70.5 },
      expectedEye: { x: 120.5, y: 62.56 + 1.62, z: -70.5 },
    },
    {
      label: "unmounted falls back to bot.entity.position",
      bot: {
        entity: { position: { x: 69.43, y: 62.9, z: -13.97 }, eyeHeight: 1.62 },
        vehicle: null,
      },
      expectedPos: { x: 69.43, y: 62.9, z: -13.97 },
      expectedEye: { x: 69.43, y: 62.9 + 1.62, z: -13.97 },
    },
    {
      label: "invalidated vehicle falls back to bot.entity.position",
      bot: {
        entity: { position: { x: 69.43, y: 62.9, z: -13.97 }, eyeHeight: 1.62 },
        vehicle: { id: 450498, name: "boat", isValid: false, position: { x: 120.5, y: 62.56, z: -70.5 } },
      },
      expectedPos: { x: 69.43, y: 62.9, z: -13.97 },
      expectedEye: { x: 69.43, y: 62.9 + 1.62, z: -13.97 },
    },
  ] as const;

  for (const tc of cases) {
    assert.deepEqual(selfPosition(tc.bot), tc.expectedPos, tc.label);
    assert.deepEqual(selfEyePosition(tc.bot), tc.expectedEye, tc.label);
  }
});
