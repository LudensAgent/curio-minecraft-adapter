import assert from "node:assert/strict";
import test from "node:test";

import {
  block,
  createActionAdapter,
  createActionTransport,
  methods,
  startActionAdapter,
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

test("interact closes merchant windows and reports trading support for the entity", async (t) => {
  const cases = [
    {
      name: "wandering_trader",
      guidance: /wandering_trader trades are unsupported by the current transport/,
    },
    {
      name: "villager",
      guidance: /use trade\.offer directly/,
    },
  ];
  for (const { name, guidance } of cases) {
    await t.test(name, async (t) => {
      const entity = {
        id: 19,
        name,
        type: "mob",
        isValid: true,
        position: { x: 1, y: 64, z: 0 },
        height: 1.95,
      };
      const transport = interactTransport({ entities: [entity] });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const origActivateEntity = bot.activateEntity.bind(bot);
      bot.activateEntity = async (target) => {
        await origActivateEntity(target);
        await bot.openEntity(target);
      };

      const result = await adapter.actions.interact({
        target: { kind: "entity", entityId: entity.id, expectedName: name },
        item: null,
      });

      assert.equal(result.status, "completed", result.summary);
      assert.equal(result.observedOutcome, "confirmed");
      assert.equal(result.stopReason, null);
      assert.equal(result.attribution, "exact_target_effect");
      assert.equal(bot.currentWindow, null, "opened merchant window should be closed after interact");
      assert.ok(
        result.observedEffects.some(
          (effect) => effect.kind === "window.opened" && effect.observed === "minecraft:merchant"
        ),
        "expected window.opened observed effect"
      );
      assert.match(result.summary, /minecraft:merchant/);
      assert.match(result.summary, /and closed it/);
      assert.match(result.summary, guidance);
      if (name === "wandering_trader") {
        assert.doesNotMatch(result.summary, /use trade\.offer directly/);
      }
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
