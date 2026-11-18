import assert from "node:assert/strict";
import test from "node:test";

import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
  type ActionFakeBot,
} from "./fixtures/action-owner.ts";

function hide(bot: ActionFakeBot, method: string): void {
  Object.defineProperty(bot, method, { value: undefined, configurable: true });
}

test("every unsupported transport method fails closed before a side effect", async () => {
  const cases = [
    {
      label: "mine_cell without dig",
      method: "dig",
      setup: { blocks: [block("stone", { x: 2, y: 63, z: 0 })] },
      invoke: (bot: ActionFakeBot, adapter: ReturnType<typeof createActionAdapter>) =>
        adapter.actions.mineCell({ position: { x: 2, y: 63, z: 0 } }),
    },
    {
      label: "place_cell without placeBlock",
      method: "placeBlock",
      setup: {
        blocks: [
          block("stone", { x: 0, y: 64, z: 0 }),
          block("air", { x: 1, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
        ],
        items: [{ name: "stone", count: 2, slot: 36 }],
      },
      invoke: (_bot: ActionFakeBot, adapter: ReturnType<typeof createActionAdapter>) =>
        adapter.actions.placeCell({
          position: { x: 1, y: 64, z: 0 },
          item: "stone",
          support: { x: 0, y: 64, z: 0 },
          face: "east",
        }),
    },
    {
      label: "interact without activateBlock",
      method: "activateBlock",
      setup: { blocks: [block("oak_door", { x: 1, y: 64, z: 0 })] },
      invoke: (_bot: ActionFakeBot, adapter: ReturnType<typeof createActionAdapter>) =>
        adapter.actions.interact({
          target: { kind: "block", position: { x: 1, y: 64, z: 0 } },
          item: null,
        }),
    },
    {
      label: "interact without activateEntity",
      method: "activateEntity",
      setup: {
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
      invoke: (_bot: ActionFakeBot, adapter: ReturnType<typeof createActionAdapter>) =>
        adapter.actions.interact({ target: { kind: "entity", entityId: 7 }, item: null }),
    },
    {
      label: "use_item without activateItem",
      method: "activateItem",
      setup: { items: [{ name: "snowball", count: 2, slot: 36 }] },
      invoke: (_bot: ActionFakeBot, adapter: ReturnType<typeof createActionAdapter>) =>
        adapter.actions.useItem({ item: "snowball", inventorySlot: 36, target: { kind: "self" } }),
    },
    {
      label: "hit_entity without attack",
      method: "attack",
      setup: {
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
      invoke: (_bot: ActionFakeBot, adapter: ReturnType<typeof createActionAdapter>) =>
        adapter.actions.hitEntity({ entityId: 7 }),
    },
    {
      label: "equip without equip",
      method: "equip",
      setup: { items: [{ name: "shield", count: 1, slot: 38 }] },
      invoke: (_bot: ActionFakeBot, adapter: ReturnType<typeof createActionAdapter>) =>
        adapter.actions.equip({ item: "shield", destination: "off-hand" }),
    },
    {
      label: "dismount without dismount",
      method: "dismount",
      setup: {},
      invoke: (_bot: ActionFakeBot, adapter: ReturnType<typeof createActionAdapter>) =>
        adapter.actions.dismount({}),
    },
  ] as const;

  for (const item of cases) {
    const transport = createActionTransport(item.setup as never);
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    hide(bot, item.method);
    const result = await item.invoke(bot, adapter);
    assert.equal(result.status, "rejected", item.label);
    assert.equal(result.stopReason, "unsupported", item.label);
    assert.equal(result.sdkOutcome, "not_invoked", item.label);
    await adapter.shutdown();
  }
});

test("remaining invalid inputs are rejected before any SDK side effect", async () => {
  const cases = [
    {
      label: "interact negative entity id",
      invoke: (adapter: ReturnType<typeof createActionAdapter>) =>
        adapter.actions.interact({ target: { kind: "entity", entityId: -1 }, item: null }),
    },
    {
      label: "interact invalid inventory slot",
      invoke: (adapter: ReturnType<typeof createActionAdapter>) =>
        adapter.actions.interact({
          target: { kind: "block", position: { x: 1, y: 64, z: 0 } },
          item: "stone",
          inventorySlot: 99,
        }),
    },
    {
      label: "use_item invalid inventory slot",
      invoke: (adapter: ReturnType<typeof createActionAdapter>) =>
        adapter.actions.useItem({
          item: "snowball",
          inventorySlot: 99,
          target: { kind: "self" },
        }),
    },
    {
      label: "hit_entity negative id",
      invoke: (adapter: ReturnType<typeof createActionAdapter>) =>
        adapter.actions.hitEntity({ entityId: -1 }),
    },
    {
      label: "hit_entity empty expected name",
      invoke: (adapter: ReturnType<typeof createActionAdapter>) =>
        adapter.actions.hitEntity({ entityId: 7, expectedName: "" }),
    },
    {
      label: "equip empty item",
      invoke: (adapter: ReturnType<typeof createActionAdapter>) =>
        adapter.actions.equip({ item: "", destination: "hand" }),
    },
    {
      label: "equip invalid slot",
      invoke: (adapter: ReturnType<typeof createActionAdapter>) =>
        adapter.actions.equip({ item: "shield", destination: "off-hand", inventorySlot: 99 }),
    },
  ] as const;

  for (const item of cases) {
    const transport = createActionTransport({
      blocks: [
        block("oak_door", { x: 1, y: 64, z: 0 }),
        block("stone", { x: 0, y: 64, z: 0 }),
      ],
      items: [
        { name: "stone", count: 2, slot: 36 },
        { name: "snowball", count: 2, slot: 37 },
        { name: "shield", count: 1, slot: 38 },
      ],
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
    const result = await item.invoke(adapter);
    assert.equal(result.status, "rejected", item.label);
    assert.equal(result.stopReason, "invalid_input", item.label);
    assert.equal(result.sdkOutcome, "not_invoked", item.label);
    assert.equal(bot.calls.filter((call) => call.method !== "blockAt").length, 0, item.label);
    await adapter.shutdown();
  }
});

test("out-of-reach checks fail closed without canDigBlock", async () => {
  const transport = createActionTransport({
    position: { x: 8.5, y: 64, z: 8.5 },
    blocks: [block("stone", { x: 2, y: 63, z: 0 })],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  hide(bot, "canDigBlock");
  const result = await adapter.actions.mineCell({ position: { x: 2, y: 63, z: 0 } });
  assert.equal(result.status, "rejected");
  assert.equal(result.stopReason, "out_of_reach");
  assert.equal(bot.calls.filter((call) => call.method === "dig").length, 0);
  await adapter.shutdown();
});

test("an entity beyond interaction reach is rejected without walking toward it", async () => {
  const transport = createActionTransport({
    entities: [
      {
        id: 7,
        name: "cow",
        type: "animal",
        isValid: true,
        position: { x: 10, y: 64, z: 0 },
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
  assert.equal(result.status, "rejected");
  assert.equal(result.stopReason, "out_of_reach");
  assert.equal(bot.calls.filter((call) => call.method === "setControlState").length, 0);
  assert.equal(bot.calls.filter((call) => call.method === "activateEntity").length, 0);
  await adapter.shutdown();
});

test("equip reports an unreadable inventory", async () => {
  const transport = createActionTransport({
    items: [{ name: "shield", count: 1, slot: 38 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.inventory.items = () => {
    throw new Error("inventory broken");
  };
  const result = await adapter.actions.equip({ item: "shield", destination: "off-hand" });
  assert.equal(result.status, "rejected");
  assert.equal(result.stopReason, "inventory_unreadable");
  await adapter.shutdown();
});


test("use_item on a block without activateBlock fails closed before the item is used", async () => {
  const transport = createActionTransport({
    blocks: [block("oak_door", { x: 1, y: 64, z: 0 }, { props: { open: false } })],
    items: [{ name: "snowball", count: 2, slot: 36 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  Object.defineProperty(bot, "activateBlock", { value: undefined, configurable: true });

  const result = await adapter.actions.useItem({
    item: "snowball",
    inventorySlot: 36,
    target: { kind: "block", position: { x: 1, y: 64, z: 0 } },
  });
  assert.equal(result.status, "rejected");
  assert.equal(result.stopReason, "unsupported");
  assert.equal(bot.calls.filter((call) => call.method === "activateItem").length, 0);
  await adapter.shutdown();
});
