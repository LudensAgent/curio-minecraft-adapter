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
        { name: "snowball", count: 2, slot: 37 },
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
