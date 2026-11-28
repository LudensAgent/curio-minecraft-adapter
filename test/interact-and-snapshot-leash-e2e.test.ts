import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { type TestContext } from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { createMinecraftAdapter } from "../src/index.ts";
import type { MinecraftObservationSnapshot } from "../src/perception/snapshot.ts";
import { ActionFakeBot, block } from "./fixtures/action-owner.ts";
import { CONFIG } from "./fixtures/fake-transport.ts";

const COW = {
  id: 191360,
  name: "cow",
  type: "animal",
  isValid: true,
  position: { x: 0.5, y: 64, z: -1.5 },
  height: 1.4,
};
const COW_TARGET = { kind: "entity", entityId: COW.id, expectedName: "cow" } as const;

function createPacketBot(options: ConstructorParameters<typeof ActionFakeBot>[0]) {
  const bot = new ActionFakeBot(options);
  const client = Object.assign(new EventEmitter(), { write: bot._client.write.bind(bot._client) });
  Object.defineProperty(bot, "_client", { value: client });
  return { bot, client };
}

async function start(t: TestContext, bot: ActionFakeBot) {
  const adapter = createMinecraftAdapter(CONFIG, { createBot: () => bot });
  t.after(() => adapter.shutdown());
  const initialized = adapter.initialize();
  bot.emit("spawn");
  await initialized;
  return adapter;
}

function summary(snapshot: MinecraftObservationSnapshot, key: string): string {
  const value = snapshot.observations.find((fact) => fact.key === key)?.value;
  assert.ok(value?.type === "string", key);
  return value.value;
}

test("interacting with a lead confirms the tether and immediately exposes it through live perception", async (t) => {
  const { bot, client } = createPacketBot({
    entities: [COW],
    items: [{ name: "lead", count: 2, slot: 36 }],
  });
  bot.heldItem = bot.items[0];
  const adapter = await start(t, bot);
  const capabilities = createMinecraftCapabilities({ body: adapter });
  bot.activateEntity = async (entity) => {
    assert.equal(entity.id, COW.id);
    assert.equal(bot.heldItem?.name, "lead");
    bot.items[0].count -= 1;
    client.emit("attach_entity", { entityId: entity.id, vehicleId: 1 });
  };

  const result = await adapter.actions.interact({ target: COW_TARGET, item: "lead" });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.observedOutcome, "confirmed");
  assert.equal(result.attribution, "exact_target_effect");
  assert.equal(result.summary, "interact attached lead to cow (entity 191360; leashed_to=self)");
  const effect = result.observedEffects.find(({ kind }) => kind === "entity.leash");
  assert.equal(effect?.target, "entity:191360");
  assert.equal(effect.source, "readback");
  assert.deepEqual(effect.observed, { leashed: true, holderEntityId: 1, leashedTo: "self" });
  assert.ok(result.observedEffects.some(({ kind }) => kind === "inventory.delta"));
  assert.deepEqual(result.resourceChanges, [{ item: "lead", before: 2, after: 1, delta: -1 }]);
  assert.ok(result.evidenceRefs.includes(`readback:${result.actionId}:leash_after`));
  assert.equal(client.listenerCount("attach_entity"), 1);

  const snapshot = adapter.captureSnapshot({ includeNotableBlocks: false });
  assert.match(summary(snapshot, "self.status_summary"), /leashed=\[cow#191360@/);
  assert.match(summary(snapshot, "nearby.summary"), /cow id=191360\(leashed_to=self\)/);
  assert.match(capabilities.observeEntities({ filterType: "passive" }).summary, /cow#191360\(leashed_to=self\)/);
});

test("detaching a lead confirms the packet effect without an inventory change", async (t) => {
  const { bot, client } = createPacketBot({ entities: [COW] });
  const adapter = await start(t, bot);
  const capabilities = createMinecraftCapabilities({ body: adapter });
  client.emit("attach_entity", { entityId: COW.id, vehicleId: 1 });
  assert.match(summary(adapter.captureSnapshot(), "self.status_summary"), /leashed=\[cow#191360@/);

  bot.activateEntity = async (entity) => {
    assert.equal(entity.id, COW.id);
    assert.equal(bot.heldItem, null);
    // The server drops the lead in the world without adding it to inventory.
    setImmediate(() => client.emit("attach_entity", { entityId: entity.id, vehicleId: -1 }));
  };
  const result = await adapter.actions.interact({ target: COW_TARGET, item: null });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.observedOutcome, "confirmed");
  assert.equal(result.attribution, "exact_target_effect");
  assert.equal(result.summary, "interact detached lead from cow (entity 191360; unleashed)");
  const effect = result.observedEffects.find(({ kind }) => kind === "entity.leash");
  assert.equal(effect?.target, "entity:191360");
  assert.equal(effect.source, "readback");
  assert.deepEqual(effect.observed, { leashed: false, holderEntityId: null });
  assert.deepEqual(result.resourceChanges, []);
  assert.ok(result.evidenceRefs.includes(`readback:${result.actionId}:leash_after`));
  assert.equal(client.listenerCount("attach_entity"), 1);

  const snapshot = adapter.captureSnapshot({ includeNotableBlocks: false });
  assert.doesNotMatch(summary(snapshot, "self.status_summary"), /leashed=\[/);
  assert.match(summary(snapshot, "nearby.summary"), /cow id=191360\b/);
  assert.doesNotMatch(summary(snapshot, "nearby.summary"), /leashed_to=/);
  assert.doesNotMatch(capabilities.observeEntities({ filterType: "passive" }).summary, /leashed_to=/);
});

test("a leash packet identifies a fence holder with no self ID or inventory readback", async (t) => {
  const knot = { ...COW, id: 90, name: "leash_knot", type: "object" };
  const { bot, client } = createPacketBot({ entities: [COW, knot] });
  const adapter = await start(t, bot);
  bot.activateEntity = async () => {
    delete bot.entity.id;
    bot.hideInventory = true;
    client.emit("attach_entity", { entityId: COW.id, vehicleId: knot.id });
  };

  const result = await adapter.actions.interact({ target: COW_TARGET, item: null });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.effectsKnown, true);
  assert.equal(result.attribution, "exact_target_effect");
  assert.deepEqual(
    result.observedEffects.find(({ kind }) => kind === "entity.leash")?.observed,
    { leashed: true, holderEntityId: 90, leashedTo: "fence" }
  );
  assert.equal(client.listenerCount("attach_entity"), 1);
});

test("only well-formed packets for the interacted entity confirm a leash effect", async (t) => {
  const { bot, client } = createPacketBot({ entities: [COW] });
  const adapter = await start(t, bot);
  bot.activateEntity = async () => {
    const ignoredPackets = [
      null,
      [],
      { entityId: 42, vehicleId: 1 },
      { entityId: "191360", vehicleId: 1 },
      { entityId: 191360.5, vehicleId: 1 },
      { entityId: COW.id, vehicleId: "1" },
      { entityId: COW.id, vehicleId: 1.5 },
      { entityId: COW.id, vehicleId: 0 },
      { entityId: COW.id, vehicleId: COW.id },
    ];
    for (const packet of ignoredPackets) client.emit("attach_entity", packet);
  };

  const result = await adapter.actions.interact({ target: COW_TARGET, item: null });
  assert.equal(result.status, "unknown", result.summary);
  assert.equal(result.stopReason, "effect_unconfirmed");
  assert.equal(result.observedOutcome, "not_observed");
  assert.equal(result.observedEffects.some(({ kind }) => kind === "entity.leash"), false);
  assert.equal(client.listenerCount("attach_entity"), 1);
});

test("cancelling entity interaction removes the observer before another packet arrives", async (t) => {
  const { bot, client } = createPacketBot({ entities: [COW] });
  const adapter = await start(t, bot);
  const controller = new AbortController();
  let listenerCountDuringActivation: number | undefined;
  let listenerCountAfterAbort: number | undefined;
  bot.activateEntity = async () => {
    listenerCountDuringActivation = client.listenerCount("attach_entity");
    controller.abort();
    listenerCountAfterAbort = client.listenerCount("attach_entity");
    client.emit("attach_entity", { entityId: COW.id, vehicleId: 1 });
  };

  const result = await adapter.actions.interact({
    target: COW_TARGET,
    item: null,
    signal: controller.signal,
  });
  assert.equal(listenerCountDuringActivation, 2);
  assert.equal(listenerCountAfterAbort, 1);
  assert.equal(result.status, "cancelled", result.summary);
  assert.equal(result.stopReason, "aborted");
  assert.equal(result.observedEffects.some(({ kind }) => kind === "entity.leash"), false);
  assert.equal(client.listenerCount("attach_entity"), 1);
});

test("leash state is unavailable during spawn sync and after disconnect", async (t) => {
  const { bot, client } = createPacketBot({ entities: [COW] });
  const adapter = createMinecraftAdapter(CONFIG, { createBot: () => bot });
  t.after(() => adapter.shutdown());
  const initialized = adapter.initialize();
  client.emit("attach_entity", { entityId: COW.id, vehicleId: 1 });
  const starting = adapter.captureSnapshot();
  assert.equal(starting.onlineState, "unknown");
  assert.doesNotMatch(JSON.stringify(starting.observations), /leashed(?:_to|=)/);

  bot.emit("spawn");
  await initialized;
  assert.match(summary(adapter.captureSnapshot(), "self.status_summary"), /leashed=\[cow#191360@/);

  bot.end("remote disconnect");
  const offline = adapter.captureSnapshot();
  assert.equal(offline.onlineState, "offline");
  assert.doesNotMatch(JSON.stringify(offline.observations), /leashed(?:_to|=)/);
  assert.equal(client.listenerCount("attach_entity"), 0);
});

test("entity interaction without a packet client verifies inventory and windows", async (t) => {
  const cases = [
    { mode: "inventory", attribution: "observed_but_unattributed", effect: "inventory.delta" },
    { mode: "window", attribution: "exact_target_effect", effect: "window.opened" },
  ] as const;

  for (const { mode, attribution, effect } of cases) {
    await t.test(mode, async (t) => {
      const bot = new ActionFakeBot({
        entities: [COW],
        items: [{ name: "wheat", count: 2, slot: 36 }],
      });
      Reflect.deleteProperty(bot, "_client");
      const adapter = await start(t, bot);
      if (mode === "inventory") bot.heldItem = bot.items[0];
      bot.activateEntity = async () => {
        if (mode === "inventory") {
          bot.items[0].count -= 1;
        } else {
          bot.currentWindow = { ...bot.inventory, id: 1, type: "minecraft:chest" };
        }
      };
      bot.closeWindow = () => {
        bot.currentWindow = null;
      };
      const result = await adapter.actions.interact({
        target: COW_TARGET,
        item: mode === "inventory" ? "wheat" : null,
      });
      assert.equal(result.status, "completed", result.summary);
      assert.equal(result.attribution, attribution);
      assert.ok(result.observedEffects.some(({ kind }) => kind === effect), effect);
      assert.equal(result.observedEffects.some(({ kind }) => kind === "entity.leash"), false);
    });
  }
});

test("a full backpack only suggests held items that can safely activate a fence gate", async (t) => {
  const gate = { x: 1, y: 64, z: 0 };
  for (const [held, detail] of [
    ["stone_pickaxe", 'interacting with acacia_fence_gate does not require an empty hand; pass item="stone_pickaxe" instead of emptyHand=true to activate it while keeping your held item'],
    ["constructor", 'interacting with acacia_fence_gate does not require an empty hand; pass item="constructor" instead of emptyHand=true to activate it while keeping your held item'],
    ["water_bucket", "held water_bucket cannot activate acacia_fence_gate safely; free a slot or equip a non-fluid, non-seed item to interact with acacia_fence_gate"],
    ["lava_bucket", "held lava_bucket cannot activate acacia_fence_gate safely; free a slot or equip a non-fluid, non-seed item to interact with acacia_fence_gate"],
    ["wheat_seeds", "held wheat_seeds cannot activate acacia_fence_gate safely; free a slot or equip a non-fluid, non-seed item to interact with acacia_fence_gate"],
  ] as const) {
    await t.test(held, async (t) => {
      const bot = new ActionFakeBot({
        blocks: [block("acacia_fence_gate", gate, { props: { open: false } })],
        items: Array.from({ length: 36 }, (_, index) => ({
          name: index + 9 === 36 ? held : "cobblestone",
          count: 1,
          slot: index + 9,
        })),
      });
      bot.heldItem = bot.items[27];
      const adapter = await start(t, bot);
      const result = await adapter.actions.interact({
        target: { kind: "block", position: gate, expectedBlock: "acacia_fence_gate" },
        item: null,
      });
      assert.equal(result.status, "rejected", result.summary);
      assert.equal(result.stopReason, "empty_hand_unavailable");
      assert.equal(result.summary, `all main inventory and hotbar slots are occupied; the held item cannot be stored (${detail})`);
      assert.equal(bot.calls.some(({ method }) => method === "activateBlock"), false);
    });
  }
});
