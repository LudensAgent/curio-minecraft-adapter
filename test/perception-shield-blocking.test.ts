// Snapshot capture covers posture facts and hand summaries. The adapter fixture
// covers owner state and disconnect handling against a controlled transport.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  captureMinecraftSnapshot,
  type CaptureMinecraftSnapshotInput,
  type MinecraftObservationSnapshot,
} from "../src/perception/snapshot.ts";
import { block, createActionAdapter, createActionTransport, startActionAdapter, type FakeItem } from "./fixtures/action-owner.ts";

const shield = { name: "shield", count: 1 };
const fullDurability = { durabilityUsed: 0, maxDurability: 336 };
const offHandShield = { ...shield, ...fullDurability, slot: 45 };
const pickaxe = { name: "iron_pickaxe", count: 1, slot: 36 };

function observation(snapshot: MinecraftObservationSnapshot, key: string) {
  return snapshot.observations.find((entry) => entry.key === key);
}

function assertPosture(snapshot: MinecraftObservationSnapshot, expected: boolean | null, label?: string) {
  assert.deepEqual(observation(snapshot, "self.shield_blocking"), {
    key: "self.shield_blocking",
    subject: { kind: "self" },
    property: { namespace: "minecraft", name: "self.shield_blocking" },
    origin: "local_sensor",
    method: "actions.blocking",
    observedAt: snapshot.capturedAt,
    evidenceRef: "self.shield_blocking",
    ...(expected === null
      ? { status: "unknown", diagnostic: "sustained shield release unconfirmed" }
      : { status: "observed", value: { type: "boolean", value: expected } }),
  }, label);
}

function heldSummary(snapshot: MinecraftObservationSnapshot) {
  return observation(snapshot, "self.held_item_summary")?.value;
}

const snapshotInput = {
  onlineState: "online",
  capturedAt: 10_000,
  captureId: "cap-shield",
  snapshotSeq: 1,
  sourceId: "test-source",
  sourceEpoch: 1,
  environmentRevision: "rev-1",
  worldIdentity: "world-1",
  dimension: "overworld",
  observedGameVersion: "1.20.1",
  configuredGameVersion: "1.20.1",
  selfEntityId: 1,
  options: { includeNotableBlocks: false },
  bot: {
    entity: {
      position: { x: 0.5, y: 64, z: 0.5 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0.5,
      pitch: -0.2,
      eyeHeight: 1.62,
      height: 1.8,
      onGround: true,
      isInWater: false,
      isInLava: false,
      elytraFlying: false,
    },
    health: 20,
    food: 20,
    foodSaturation: 5,
    oxygenLevel: 20,
    isAlive: true,
    vehicle: null,
    entities: {},
    blockAt: (position) => ({ name: position.y === 63 ? "stone" : "air", position }),
    blockAtCursor: () => null,
    entityAtCursor: () => null,
  },
} satisfies CaptureMinecraftSnapshotInput;

function hands(heldItem: FakeItem, offHand: FakeItem) {
  const slots = Array.from({ length: 46 }, (_, index) =>
    index === 36 ? heldItem : index === 45 ? offHand : null
  );
  return { ...snapshotInput.bot, heldItem, inventory: { slots } };
}

test("snapshot omits unsupplied and offline shield posture", () => {
  const bot = hands(pickaxe, offHandShield);
  const standalone = captureMinecraftSnapshot({ ...snapshotInput, bot, shieldBlocking: undefined });
  assert.equal(observation(standalone, "self.shield_blocking"), undefined);
  assert.deepEqual(heldSummary(standalone), {
    type: "string",
    value: "iron_pickaxe x1 [s36, in inventory]; off-hand: shield x1 (durability 336/336)",
  });

  const offline = captureMinecraftSnapshot({ ...snapshotInput, bot, onlineState: "offline", shieldBlocking: true });
  assert.equal(observation(offline, "self.shield_blocking"), undefined);
  assert.equal(heldSummary(offline), undefined);
});

test("snapshot reports shield posture for each hand and preserves other item summaries", () => {
  const loadouts = [
    {
      label: "off-hand shield with durability",
      bot: hands(pickaxe, offHandShield),
      summary: "iron_pickaxe x1 [s36, in inventory]; off-hand: shield x1 (durability 336/336, POSTURE)",
    },
    {
      label: "off-hand shield without durability",
      bot: hands(pickaxe, { ...shield, slot: 45 }),
      summary: "iron_pickaxe x1 [s36, in inventory]; off-hand: shield x1 (POSTURE)",
    },
    {
      label: "main-hand shield with durability",
      bot: hands({ ...shield, ...fullDurability, slot: 36 }, { name: "torch", count: 1, slot: 45 }),
      summary: "shield x1 (durability 336/336, POSTURE) [s36, in inventory]; off-hand: torch x1",
    },
    {
      label: "main-hand shield without durability",
      bot: hands({ ...shield, slot: 36 }, { name: "torch", count: 1, slot: 45 }),
      summary: "shield x1 (POSTURE) [s36, in inventory]; off-hand: torch x1",
    },
    {
      label: "no shield in either hand",
      bot: hands(pickaxe, { name: "totem_of_undying", count: 1, slot: 45 }),
      summary: "iron_pickaxe x1 [s36, in inventory]; off-hand: totem_of_undying x1",
    },
  ];
  const postures = [
    [false, "blocking=false", "complete"],
    [true, "blocking=true", "complete"],
    [null, "blocking=unknown", "partial"],
  ] as const;

  for (const { label, bot, summary } of loadouts) {
    for (const [shieldBlocking, detail, completeness] of postures) {
      const description = `${label}, ${detail}`;
      const snapshot = captureMinecraftSnapshot({ ...snapshotInput, bot, shieldBlocking });
      assertPosture(snapshot, shieldBlocking, description);
      assert.deepEqual(heldSummary(snapshot), { type: "string", value: summary.replace("POSTURE", detail) }, description);
      assert.equal(snapshot.completeness, completeness, `${description}; unavailable observations: ${
        snapshot.observations.filter((entry) => entry.status !== "observed").map((entry) => entry.key).join(", ")
      }`);
    }
  }
});

test("adapter snapshots follow sustained shield guard across release and shutdown", async (t) => {
  const transport = createActionTransport({
    items: [offHandShield],
    blocks: [block("air", { x: 0, y: 65, z: 0 }), block("air", { x: 1, y: 65, z: 0 })],
  });
  const adapter = createActionAdapter(transport);
  t.after(() => adapter.shutdown());
  const bot = await startActionAdapter(adapter, transport);
  bot.entities[42] = {
    id: 42,
    type: "hostile",
    name: "zombie",
    isValid: true,
    position: { x: 1.5, y: 64, z: 0.5 },
  };
  bot.attack = (entity) => {
    bot.emit("entityHurt", entity, bot.entity);
  };

  const stages = [
    { label: "initial", posture: false, summary: "blocking=false", act: undefined },
    {
      label: "raised",
      posture: true,
      summary: "blocking=true",
      act: async () => {
        assert.equal((await adapter.actions.shieldGuard({ state: "raise" })).status, "completed");
      },
    },
    {
      label: "released by hitEntity",
      posture: false,
      summary: "blocking=false",
      act: async () => {
        const receipt = await adapter.actions.hitEntity({ entityId: 42 });
        assert.equal(receipt.status, "completed", receipt.summary);
      },
    },
    {
      label: "lowered",
      posture: false,
      summary: "blocking=false",
      act: async () => {
        assert.equal((await adapter.actions.shieldGuard({ state: "raise" })).status, "completed");
        assert.equal((await adapter.actions.shieldGuard({ state: "lower" })).status, "completed");
      },
    },
    {
      label: "release unconfirmed",
      posture: null,
      summary: "blocking=unknown",
      act: async () => {
        bot.deactivateItem = () => { throw new Error("release write failed"); };
        assert.equal((await adapter.actions.shieldGuard({ state: "raise" })).status, "completed");
        await adapter.actions.shieldGuard({ state: "lower" });
        assert.equal(adapter.actions.blocking, null);
      },
    },
  ] as const;
  for (const { label, posture, summary, act } of stages) {
    await act?.();
    const snapshot = adapter.captureSnapshot({ includeNotableBlocks: false });
    assert.equal(snapshot.onlineState, "online", label);
    assertPosture(snapshot, posture, label);
    assert.deepEqual(heldSummary(snapshot), {
      type: "string",
      value: `empty (bare hand); off-hand: shield x1 (durability 336/336, ${summary})`,
    }, label);
  }

  await adapter.shutdown();
  const offline = adapter.captureSnapshot();
  assert.equal(offline.onlineState, "offline");
  assert.equal(observation(offline, "self.shield_blocking"), undefined);
  assert.equal(heldSummary(offline), undefined);
});

test("shield posture clears on observed death or loss of the guarded item", async (t) => {
  for (const cause of ["death", "off-hand shield lost", "main-hand shield lost"] as const) {
    await t.test(cause, async (t) => {
      const main = cause === "main-hand shield lost";
      const transport = createActionTransport({ items: [main ? { ...offHandShield, slot: 36 } : offHandShield] });
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      const raised = await adapter.actions.shieldGuard({ state: "raise", hand: main ? "main" : "off-hand" });
      assert.equal(raised.status, "completed", raised.summary);
      if (cause === "death") bot.isAlive = false;
      else if (main) bot.heldItem = null;
      else bot.inventory.slots[45] = null;
      const callsBeforeCapture = bot.calls.length;
      assertPosture(adapter.captureSnapshot(), false);
      assert.equal(bot.calls.slice(callsBeforeCapture).some(({ method }) => method === "deactivateItem"), false);
      assert.equal(adapter.actions.blocking, false);
    });
  }
});

test("only a pure hotbar equip preserves off-hand shield use", async (t) => {
  for (const scenario of [
    { label: "off-hand guard during hotbar selection", hand: "off-hand", destination: "hand",
      item: "iron_pickaxe", slot: 37, operations: ["equip"], blocking: true },
    { label: "main-hand guard during hotbar selection", hand: "main", destination: "hand",
      item: "iron_pickaxe", slot: 44, operations: ["deactivateItem", "equip"], blocking: false },
    { label: "off-hand guard during backpack swap", hand: "off-hand", destination: "hand",
      item: "iron_pickaxe", slot: 27, operations: ["deactivateItem", "clickWindow", "setQuickBarSlot"], blocking: false },
    { label: "off-hand guard during off-hand equip", hand: "off-hand", destination: "off-hand",
      item: "iron_pickaxe", slot: 37, operations: ["deactivateItem", "equip"], blocking: false },
    { label: "off-hand guard when clearing the main hand", hand: "off-hand", destination: "hand",
      item: "empty", slot: 37, operations: ["deactivateItem", "setQuickBarSlot"], blocking: false },
    { label: "off-hand guard when a container closes before hotbar selection", hand: "off-hand", destination: "hand",
      item: "iron_pickaxe", slot: 37, withWindow: true, operations: ["deactivateItem", "equip"], blocking: false },
  ] as const) {
    const { label, hand, destination, item, slot, operations, blocking } = scenario;
    await t.test(label, async (t) => {
      const transport = createActionTransport({
        items: [
          ...(hand === "main" ? [{ ...offHandShield, slot: 36 }] : [offHandShield, { name: "stone", count: 1, slot: 36 }]),
          ...(item === "empty" ? [] : [{ ...pickaxe, slot }]),
        ],
      });
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.heldItem = bot.inventory.slots[36] ?? null;
      if (slot === 27) {
        Object.assign(bot, { updateHeldItem: () => {
          bot.heldItem = bot.inventory.slots[36 + bot.quickBarSlot] ?? null;
        } });
        bot.clickWindow = async (source, button, mode) => {
          bot.calls.push({ method: "clickWindow", args: [source, button, mode] });
          assert.equal(mode, 2);
          const selected = 36 + button;
          const [from, to] = [bot.inventory.slots[source], bot.inventory.slots[selected]];
          bot.inventory.slots[source] = to ? { ...to, slot: source } : null;
          bot.inventory.slots[selected] = from ? { ...from, slot: selected } : null;
        };
      }
      assert.equal((await adapter.actions.shieldGuard({ state: "raise", hand })).status, "completed");
      assert.equal(adapter.actions.blocking, true);
      const withWindow = "withWindow" in scenario;
      if (withWindow) bot.currentWindow = { ...bot.inventory, id: 1 };
      const callStart = bot.calls.length;
      const result = await adapter.actions.equip({ item, destination, inventorySlot: slot });
      assert.equal(result.status, "completed", result.summary);
      assert.deepEqual(bot.calls.slice(callStart).map(({ method }) => method)
        .filter((method) => ["deactivateItem", "equip", "clickWindow", "setQuickBarSlot"].includes(method)), operations);
      assert.equal(bot._client.writes.some(({ name }) => name === "close_window"), withWindow);
      assertPosture(adapter.captureSnapshot(), blocking);
    });
  }
});

test("server shield-disable packets clear posture and its listeners without writing a release", async (t) => {
  for (const scenario of [
    { label: "cooldown matches equipped item ID", event: "set_cooldown", itemType: 1116, registryId: 1117,
      ignored: [{ itemID: 1117, cooldownTicks: 20 }, { itemID: 1116, cooldownTicks: 0 },
        { itemID: 1116, cooldownTicks: -1 }, { itemID: 1116, cooldownTicks: NaN }, { itemID: 1116, cooldownTicks: "20" }],
      matching: { itemID: 1116, cooldownTicks: 20 } },
    { label: "cooldown falls back to registry when the stack type is missing", event: "set_cooldown", itemType: undefined, registryId: 1116,
      ignored: [{ itemID: 1117, cooldownTicks: 20 }], matching: { itemID: 1116, cooldownTicks: 20 } },
    { label: "cooldown falls back to registry when the stack type is fractional", event: "set_cooldown", itemType: 1116.5, registryId: 1116,
      ignored: [{ itemID: 1116.5, cooldownTicks: 20 }], matching: { itemID: 1116, cooldownTicks: 20 } },
    { label: "cooldown requires a finite integer shield ID", event: "set_cooldown", itemType: Infinity, registryId: Infinity,
      ignored: [{ itemID: Infinity, cooldownTicks: 20 }, { itemID: 1116, cooldownTicks: 20 }], matching: null },
    { label: "shield-disabled status matches only the local player", event: "entity_status", itemType: undefined, registryId: 1116,
      ignored: [{ entityId: 2, entityStatus: 30 }, { entityId: 1, entityStatus: 29 }, { entityId: 1, entityStatus: "30" }],
      matching: { entityId: 1, entityStatus: 30 } },
    { label: "explicit lower detaches both server listeners", event: "entity_status", itemType: undefined, registryId: 1116,
      ignored: [], matching: null },
  ] as const) {
    await t.test(scenario.label, async (t) => {
      const transport = createActionTransport({ items: [{ ...offHandShield, type: scenario.itemType }] });
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.registry.itemsByName.shield = { id: scenario.registryId };
      const client = bot._client;
      const on = t.mock.method(client, "on");
      const removeListener = t.mock.method(client, "removeListener");
      const controller = new AbortController();
      const raised = await adapter.actions.shieldGuard({ state: "raise", signal: controller.signal });
      assert.equal(raised.status, "completed", raised.summary);
      const events = ["set_cooldown", "entity_status"];
      const registrations = on.mock.calls.map(({ arguments: args }) => args).filter(([event]) => events.includes(event));
      assert.deepEqual(registrations.map(([event]) => event).sort(), [...events].sort());
      assertPosture(adapter.captureSnapshot(), true);
      for (const packet of [null, ...scenario.ignored]) {
        client.emit(scenario.event, packet);
        assert.equal(adapter.actions.blocking, true, JSON.stringify(packet));
      }
      const releases = () => bot.calls.filter(({ method }) => method === "deactivateItem").length;
      if (scenario.matching !== null) {
        client.emit(scenario.event, scenario.matching);
        assertPosture(adapter.captureSnapshot(), false);
        controller.abort();
        assert.equal(releases(), 0);
      } else {
        const lower = await adapter.actions.shieldGuard({ state: "lower" });
        assert.equal(lower.status, "completed", lower.summary);
        assertPosture(adapter.captureSnapshot(), false);
        assert.equal(releases(), 1);
      }
      const removals = removeListener.mock.calls.map(({ arguments: args }) => args).filter(([event]) => events.includes(event));
      assert.deepEqual(removals, registrations);
    });
  }
});

test("shield activation interrupted by cancellation leaves no packet listeners", async (t) => {
  const transport = createActionTransport({ items: [offHandShield] });
  const adapter = createActionAdapter(transport);
  t.after(() => adapter.shutdown());
  const bot = await startActionAdapter(adapter, transport);
  const on = t.mock.method(bot._client, "on");
  const removeListener = t.mock.method(bot._client, "removeListener");
  const controller = new AbortController();
  const activate = bot.activateItem.bind(bot);
  bot.activateItem = () => {
    activate();
    controller.abort();
  };

  const result = await adapter.actions.shieldGuard({ state: "raise", signal: controller.signal });
  assert.equal(result.status, "unknown", result.summary);
  assert.equal(result.stopReason, "aborted");
  assertPosture(adapter.captureSnapshot(), false);
  for (const event of ["set_cooldown", "entity_status"]) {
    const registered = on.mock.calls.filter(({ arguments: [name] }) => name === event);
    const removed = removeListener.mock.calls.filter(({ arguments: [name] }) => name === event);
    assert.deepEqual(removed.map(({ arguments: args }) => args), registered.map(({ arguments: args }) => args), event);
  }
  assert.equal(bot.calls.filter(({ method }) => method === "deactivateItem").length, 1);
});

test("window opening, clicks and item toss lower a shield before their SDK calls", async (t) => {
  const chest = { x: 1, y: 64, z: 0 };
  const transport = createActionTransport({
    items: [offHandShield, { name: "stone", count: 4, slot: 36 }],
    blocks: [block("chest", chest), block("air", { ...chest, y: 65 })],
    containers: { "1,64,0": Array(27).fill(null) },
  });
  const adapter = createActionAdapter(transport);
  t.after(() => adapter.shutdown());
  const bot = await startActionAdapter(adapter, transport);
  const click = bot.clickWindow.bind(bot);
  bot.clickWindow = (slot, button, mode) => {
    assert.equal(adapter.actions.blocking, false);
    return click(slot, button, mode);
  };
  const open = bot.openBlock.bind(bot);
  bot.openBlock = (block) => {
    assert.equal(adapter.actions.blocking, false);
    return open(block);
  };
  const slot = { namespace: "player", slot: 36 } as const;
  for (const perform of [
    () => adapter.actions.windowClick({ slot: { namespace: "player", slot: 37 }, button: 0, mode: 0 }),
    () => adapter.actions.toss({ slot, count: 1 }),
    () => adapter.actions.transfer({
      source: slot, destination: { namespace: "window", slot: 0 }, count: 1,
      container: { position: chest, expectedBlock: "chest" }, closeContainer: true,
    }),
  ]) {
    assert.equal((await adapter.actions.shieldGuard({ state: "raise" })).status, "completed");
    const result = await perform();
    assert.equal(result.status, "completed", result.summary);
    assert.equal(adapter.actions.blocking, false);
  }
});
