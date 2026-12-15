import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { type TestContext } from "node:test";

import { createAdapter, createTransport, start } from "./fixtures/fake-transport.ts";
import { createActionAdapter, createActionTransport, type FakeItem } from "./fixtures/action-owner.ts";
import {
  createMinecraftEventSource,
  MINECRAFT_EVENT_TYPES,
  type MinecraftEventFacts,
  type MinecraftRawEvent,
} from "../src/events/source.ts";
import { readMinecraftVisibilitySeam } from "../src/perception/visibility-seam.ts";
import type { GameSignal } from "@ludensagent/core/events";

const NOW = 1_700_000_000_000;

function rawEvents(): {
  readonly events: MinecraftRawEvent[];
  subscribe(adapter: ReturnType<typeof createAdapter>): Promise<() => void>;
} {
  const events: MinecraftRawEvent[] = [];
  return {
    events,
    async subscribe(adapter) {
      return adapter.eventSource.subscribe((raw) => {
        events.push(raw as MinecraftRawEvent);
      });
    },
  };
}

async function equipmentOwner(t: TestContext, items: FakeItem[] = []) {
  let time = NOW;
  const transport = createActionTransport({ items, position: { x: 0, y: 64, z: 0 } });
  const adapter = createActionAdapter(transport, { now: () => time });
  const source = rawEvents();
  await source.subscribe(adapter);
  const initialized = adapter.initialize();
  const bot = transport.bots[0];
  // Mineflayer installs its inventory plugin after createBot returns.
  const inventory = Object.assign(new EventEmitter(), bot.inventory);
  Object.assign(bot, { inventory });
  bot.emit("spawn");
  await initialized;
  t.after(() => adapter.shutdown());
  return {
    adapter, bot, inventory,
    advance: (ms: number) => { time += ms; },
    breaks: () => source.events.map((event) => event.facts).filter((fact) => fact.type === "player.equipment_broken"),
  };
}

test("equipment breakage during hurt reports each worn piece and the currently equipped hands", async (t) => {
  const { adapter, bot, inventory, breaks } = await equipmentOwner(t);
  bot.entities[2] = { id: 2, name: "zombie", type: "hostile", isValid: true, position: { x: 1, y: 64, z: 0 } };
  bot.blockAt = () => ({ name: "air", boundingBox: "empty" });
  const attack = adapter.actions.hitEntity({ entityId: 2, preserveLook: true });
  bot.emit("entityHurt", bot.entity);
  bot.quickBarSlot = 3;
  const pieces = [
    [5, "helmet", "iron_helmet", 165, 164, 1],
    [6, "chestplate", "iron_chestplate", 240, 204, 36],
    [7, "leggings", "iron_leggings", 225, 223, 2],
    [8, "boots", "iron_boots", 195, 192, 3],
    [39, "main_hand", "iron_pickaxe", 250, 246, 4],
    [45, "off_hand", "shield", 336, 331, 5],
  ] as const;
  for (const [index, , name, maxDurability, durabilityUsed] of pieces) {
    inventory.emit("updateSlot", index, {
      name, count: 1, maxDurability, durabilityUsed,
      enchants: name === "iron_helmet" ? [{ name: "protection", lvl: 1 }] : [],
    }, null);
  }
  assert.equal((await attack).sdkOutcome, "returned");
  assert.deepEqual(breaks(), pieces.map(([, slot, itemName, maxDurability, , remaining]) => ({
    type: "player.equipment_broken", slot, itemName, maxDurability, lastObservedRemainingDurability: remaining,
    ...(slot === "helmet" ? { enchants: ["protection"] } : {}),
  })));
});

test("a recent local item break sound corroborates a high-damage break or unknown prior wear", async (t) => {
  const { bot, inventory, advance, breaks } = await equipmentOwner(t);
  const chestplate = { name: "iron_chestplate", count: 1, maxDurability: 240, durabilityUsed: 5 };
  const remove = () => inventory.emit("updateSlot", 6, chestplate, null);
  remove();
  bot.entity.position = null;
  bot.emit("soundEffectHeard", "entity.item.break", { x: 0, y: 64, z: 0 });
  remove();
  bot.setPosition(0, 64, 0);
  for (const [name, position] of [
    ["entity.item.pickup", null],
    ["entity.item.break", { x: 0, y: 68, z: 0 }],
    ["entity.item.break", { x: NaN, y: 64, z: 0 }],
  ] as const) {
    bot.emit("soundEffectHeard", name, position, 1, 1);
    remove();
  }
  bot.emit("soundEffectHeard", "minecraft:entity.item.break", { x: 3, y: 64, z: 0 }, 1, 1);
  advance(1_000);
  remove();
  advance(1);
  remove();
  bot.emit("soundEffectHeard", "entity.item.break");
  inventory.emit("updateSlot", 8, { name: "golden_boots", maxDurability: 91 }, null);
  await Promise.resolve();
  assert.deepEqual(breaks(), [
    { type: "player.equipment_broken", slot: "chestplate", itemName: "iron_chestplate", maxDurability: 240,
      lastObservedRemainingDurability: 235 },
    { type: "player.equipment_broken", slot: "boots", itemName: "golden_boots", maxDurability: 91,
      lastObservedRemainingDurability: null },
  ]);
});

test("a dimension change discards pending removals and sounds from the previous world", async (t) => {
  const { bot, inventory, breaks } = await equipmentOwner(t);
  bot.emit("soundEffectHeard", "entity.item.break");
  const shield = { name: "shield", maxDurability: 336, durabilityUsed: 10 };
  inventory.emit("updateSlot", 45, shield, null);
  bot.game.dimension = "the_nether";
  bot.emit("game");
  inventory.emit("updateSlot", 45, shield, null);
  await Promise.resolve();
  assert.deepEqual(breaks(), []);
});

test("inventory moves, dead players and ordinary consumption do not report broken equipment", async (t) => {
  const { bot, inventory, breaks } = await equipmentOwner(t);
  const helmet = { slot: 5, name: "iron_helmet", count: 1, maxDurability: 165, durabilityUsed: 164 };
  bot.emit("soundEffectHeard", "entity.item.break");
  for (const [label, change] of [
    ["open chest", { currentWindow: { type: "minecraft:generic_9x3" } }],
    ["zero health", { health: 0 }],
    ["dead flag", { isAlive: false }],
  ] as const) {
    Object.assign(bot, change);
    inventory.emit("updateSlot", 5, helmet, null);
    Object.assign(bot, { currentWindow: null, health: 20, isAlive: true });
    await Promise.resolve();
    assert.deepEqual(breaks(), [], label);
  }
  inventory.selectedItem = helmet;
  inventory.emit("updateSlot", 5, helmet, null);
  inventory.selectedItem = null;
  inventory.emit("updateSlot", 5, helmet, null);
  // Window.swapSelectedItem assigns the cursor after emitting the empty slot.
  inventory.selectedItem = helmet;
  await Promise.resolve();
  assert.deepEqual(breaks(), [], "cursor held before or after the synchronous slot callback");
  inventory.selectedItem = null;
  for (const [slot, before, after] of [
    [5, helmet, helmet], [5, null, null], [5, helmet, undefined],
    [9, helmet, null], [37, helmet, null],
    [36, { name: "bread", count: 1 }, null],
    [36, { name: "stone", count: 1, maxDurability: 0 }, null],
  ] as const) {
    inventory.emit("updateSlot", slot, before, after);
  }
  await Promise.resolve();
  assert.deepEqual(breaks(), []);
});

test("death and respawn inventory resets discard old evidence and observe the next life once", async (t) => {
  const { bot, inventory, breaks } = await equipmentOwner(t, [
    { slot: 8, name: "iron_boots", count: 1, maxDurability: 195, durabilityUsed: 194 },
  ]);
  const boots = inventory.slots[8]!;
  bot.emit("soundEffectHeard", "entity.item.break");
  inventory.emit("updateSlot", 8, boots, null);
  bot.emit("death");
  inventory.emit("updateSlot", 8, boots, null);
  bot.emit("respawn");
  bot.emit("soundEffectHeard", "entity.item.break");
  inventory.emit("updateSlot", 8, boots, null);
  bot.emit("spawn");
  bot.emit("spawn");
  // The first inventory sync can clear a stack retained by Mineflayer from the previous life.
  inventory.emit("updateSlot", 8, boots, null);
  inventory.emit("updateSlot", 8, { ...boots, durabilityUsed: 0 }, null);
  const newBoots = { ...boots };
  inventory.emit("updateSlot", 8, null, newBoots);
  inventory.emit("updateSlot", 8, newBoots, null);
  await Promise.resolve();
  assert.deepEqual(breaks(), [{
    type: "player.equipment_broken", slot: "boots", itemName: "iron_boots",
    maxDurability: 195, lastObservedRemainingDurability: 1,
  }]);
});

test("wear alone cannot identify a break during an adapter inventory action", async (t) => {
  for (const operation of ["equip", "toss", "transfer", "click"] as const) {
    await t.test(operation, async (t) => {
      const sword = { slot: 36, name: "iron_sword", count: 1, maxDurability: 250, durabilityUsed: 249 };
      const { adapter, bot, inventory, breaks } = await equipmentOwner(t, [sword]);
      const click = bot.clickWindow.bind(bot);
      bot.clickWindow = async (...args) => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        return click(...args);
      };
      const slot = { namespace: "player" as const, slot: 36 };
      const actions = {
        equip: () => adapter.actions.equip({ destination: "off-hand", item: "iron_sword" }),
        toss: () => adapter.actions.toss({ slot, count: 1 }),
        click: () => adapter.actions.windowClick({ slot, button: 1, mode: 4 }),
        transfer: () => adapter.actions.transfer({ source: slot, destination: { namespace: "player", slot: 9 }, count: 1 }),
      };
      const pending = actions[operation]();
      // Server updates run outside the SDK continuation that initiated the move.
      inventory.emit("updateSlot", 36, sword, null);
      assert.equal((await pending).status, "completed");
      assert.deepEqual(breaks(), []);
      inventory.emit("updateSlot", 36, sword, null);
      await Promise.resolve();
      assert.equal(breaks().length, 1, "the guard expires with the action");
    });
  }
});

test("a break sound corroborates a server removal during equip, while the SDK's own slot move stays silent", async (t) => {
  const helmet = { slot: 5, name: "iron_helmet", count: 1, maxDurability: 165, durabilityUsed: 164 };
  const { adapter, bot, inventory, breaks } = await equipmentOwner(t, [helmet]);
  bot.unequip = async () => {
    inventory.slots[5] = null;
    inventory.emit("updateSlot", 5, helmet, null);
  };
  const unequip = adapter.actions.equip({ destination: "head", item: "empty" });
  bot.emit("soundEffectHeard", "entity.item.break");
  inventory.emit("updateSlot", 8, { name: "iron_boots", count: 1, maxDurability: 195, durabilityUsed: 10 }, null);
  assert.equal((await unequip).status, "completed");
  assert.deepEqual(breaks().map((fact) => fact.slot), ["boots"]);
});

test("ending the connection or shutting down releases its inventory subscription", async (t) => {
  for (const method of ["end", "shutdown"] as const) {
    await t.test(method, async (t) => {
      const { adapter, bot, inventory, breaks } = await equipmentOwner(t);
      assert.equal(inventory.listenerCount("updateSlot"), 1);
      assert.equal(bot.listenerCount("soundEffectHeard"), 1);
      const worn = { name: "shield", count: 1, maxDurability: 336, durabilityUsed: 335 };
      inventory.emit("updateSlot", 45, worn, null);
      if (method === "end") bot.emit("end");
      else await adapter.shutdown();
      assert.equal(inventory.listenerCount("updateSlot"), 0);
      assert.equal(bot.listenerCount("soundEffectHeard"), 0);
      bot.emit("spawn");
      inventory.emit("updateSlot", 45, worn, null);
      await Promise.resolve();
      assert.deepEqual(breaks(), []);
    });
  }
});

test("the owner manifest declares the implemented event surface", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport);
  assert.deepEqual(adapter.manifest.eventTypes, [...MINECRAFT_EVENT_TYPES]);
  assert.deepEqual(adapter.manifest.capabilities, [
    "observation.snapshot",
    "observation.event_source",
    "observation.game_clock",
    "observation.blocks",
    "action.look",
    "action.press_keys",
    "action.move_step",
    "action.walk_waypoints",
    "action.mine_cell",
    "action.place_cell",
    "action.interact",
    "action.use_item",
    "action.use_item_hold",
    "action.hit_entity",
    "action.equip",
    "action.dismount",
    "action.steer_vehicle",
    "action.respawn",
    "action.chat_send",
    "action.window_click",
    "action.inventory_transfer",
    "action.inventory_toss",
    "action.inventory_merge",
    "action.craft_recipe",
    "action.furnace_operate",
    "action.brewing_operate",
    "action.trade_offer",
    "action.anvil_operate",
    "action.enchant_operate",
    "observation.window_inventory",
  ]);
});

test("the owner samples a read-only roster from the ready connection", async (t) => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  const offline = { status: "offline", otherPlayers: [], totalOtherCount: 0, observedAt: NOW };
  assert.deepEqual(adapter.readOnlinePlayers(), offline);

  await start(adapter, transport);
  const bot = transport.bots[0]!;
  t.after(async () => {
    const closing = adapter.shutdown();
    bot.emit("end");
    await closing;
    assert.deepEqual(adapter.readOnlinePlayers(), offline);
  });

  const unavailable = { status: "unavailable", otherPlayers: [], totalOtherCount: 0, observedAt: NOW };
  assert.deepEqual(adapter.readOnlinePlayers(), unavailable, "missing roster");
  for (const [label, players] of [
    ["null", null],
    ["array", ["Alex"]],
    ["string", "Alex"],
  ] as const) {
    Object.assign(bot, { players });
    assert.deepEqual(adapter.readOnlinePlayers(), unavailable, label);
  }

  for (const { label, username, players, expected } of [
    {
      label: "solo with the configured username fallback",
      username: " ",
      players: { Ludens: {}, ludens: {} },
      expected: [],
    },
    {
      label: "entry username, key fallback, first casing, control codes, and Unicode limit",
      username: "  ActualLudens  ",
      players: {
        long: { username: "Z" + "\u{1F600}".repeat(48) },
        first: { username: " BoB " },
        duplicate: { username: "bob" },
        self: { username: " \u00a7aACTUALLUDENS " },
        Chloe: { username: " ", displayName: "Other" },
        spectator: { username: "Decision01", gamemode: 3 },
        alpha: { username: " \u00a7aAl\u0000p\u0003ha\r\n\t \u00a0Beta\u007f\u00a7 " },
        empty: { username: "\u00a7a\u0000\u007f\u00a7" },
      },
      expected: ["Alpha Beta", "BoB", "Chloe", "Z" + "\u{1F600}".repeat(47)],
    },
  ]) {
    Object.assign(bot, { username, players });
    const fact = adapter.readOnlinePlayers();
    assert.deepEqual(fact, {
      status: "online",
      otherPlayers: expected,
      totalOtherCount: expected.length,
      observedAt: NOW,
    }, label);
    assert.ok(Object.isFrozen(fact) && Object.isFrozen(fact.otherPlayers), label);
  }
});

test("public chat ignores self echoes and records only cleaned peer text", async (t) => {
  for (const self of [
    { label: "SDK username", username: "  ActualLudens  ", echo: " actuaLLUDENS ", formattedEcho: "§aActualLudens" },
    { label: "configured username fallback", username: " ", echo: " lUDENS ", formattedEcho: "§rLudens" },
  ]) {
    await t.test(self.label, async () => {
      const transport = createTransport("injected", { username: self.username });
      const adapter = createAdapter(transport);
      const source = rawEvents();
      await source.subscribe(adapter);
      await start(adapter, transport);
      const bot = transport.bots[0];

      bot.emit("chat", self.echo, "my own chat");
      bot.emit("chat", self.formattedEcho, "my formatted chat");
      bot.emit("chat", null, "no sender");
      bot.emit("chat", "  ", "blank sender");
      bot.emit("chat", "Alex", null);
      bot.emit("chat", "Alex", "§c\u0000\u0003\u007f\r\n\t§");
      bot.emit("chat", "§a\u0000§", "no visible sender");
      bot.emit("chat", "  §bAl\u0000ex   Beta§r  ", "  §aHe\u0000ll\u0003o   \r\n\t  world!\u007f§ ");
      bot.emit("chat", "Steve", "😀".repeat(513));
      bot.emit("chat", "Steve", "a".repeat(511) + " b");

      assert.deepEqual(source.events.filter((event) => event.facts.type === "chat.message").map((event) => event.facts), [
        { type: "chat.message", username: "Alex Beta", text: "Hello world!" },
        { type: "chat.message", username: "Steve", text: "😀".repeat(512) },
        { type: "chat.message", username: "Steve", text: "a".repeat(511) },
      ]);

      const closing = adapter.shutdown();
      bot.emit("end");
      await closing;
    });
  }
});

test("connection, player and chat facts carry stable source identity", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  const source = rawEvents();
  await source.subscribe(adapter);

  await start(adapter, transport);
  const bot = transport.bots[0];
  Object.assign(bot, { health: 20, food: 20, username: "Curio" });
  bot.emit("health");
  Object.assign(bot, { health: 14, food: 18 });
  bot.emit("health");
  bot.emit("death");
  bot.emit("chat", "Alex", "hello");
  bot.emit("respawn");

  assert.deepEqual(
    source.events.map((event) => event.facts.type),
    [
      "connection.spawned",
      "player.health_changed",
      "player.health_changed",
      "player.death",
      "chat.message",
      "player.respawned",
    ]
  );
  const spawnedEvent = source.events[0];
  assert.equal(spawnedEvent?.sourceId, "minecraft-mineflayer");
  assert.match(
    spawnedEvent?.sourceEpoch ?? "",
    /^minecraft-mineflayer:[0-9a-f-]{36}:epoch:1$/
  );
  assert.match(
    spawnedEvent?.sourceEventId ?? "",
    /^minecraft-mineflayer:[0-9a-f-]{36}:1:1$/
  );
  assert.equal(spawnedEvent?.sequence, 1);
  assert.equal(spawnedEvent?.receivedAt, NOW);
  assert.deepEqual(spawnedEvent?.facts, {
    type: "connection.spawned",
    username: "Ludens",
    dimension: "overworld",
    gameVersion: "1.20.1",
  });
  const health = source.events[1]?.facts;
  assert.deepEqual(health, {
    type: "player.health_changed",
    health: 20,
    food: 20,
    previousHealth: null,
    previousFood: null,
  });
  assert.deepEqual(source.events[2]?.facts, {
    type: "player.health_changed",
    health: 14,
    food: 18,
    previousHealth: 20,
    previousFood: 20,
  });
  assert.deepEqual(source.events[3]?.facts, { type: "player.death" });
  assert.deepEqual(source.events[4]?.facts, {
    type: "chat.message",
    username: "Alex",
    text: "hello",
  });
  assert.deepEqual(source.events[5]?.facts, {
    type: "player.respawned",
    dimension: "overworld",
  });

  const normalizer = adapter.createEventNormalizer("session-1");
  const signals = source.events
    .map((event) => normalizer.normalize(event))
    .filter((signal): signal is GameSignal => signal !== null && !Array.isArray(signal));
  assert.equal(signals.length, source.events.length);
  assert.equal(signals.every((signal) => signal.sessionId === "session-1"), true);
  assert.equal(signals.every((signal) => signal.source === "minecraft-mineflayer"), true);
});

test("damage signals expose reflex aliases while the owner keeps its original facts", async () => {
  const adapter = createAdapter(createTransport());
  const normalizer = adapter.createEventNormalizer("session-1");
  const source = createMinecraftEventSource({
    sourceId: adapter.eventSource.id, sourceInstanceId: "test", readEpoch: () => 1, now: () => NOW,
  });
  const signals: GameSignal[] = [];
  const rawFacts: MinecraftEventFacts[] = [];
  await source.subscribe((raw) => {
    const signal = normalizer.normalize(raw);
    if (signal && !Array.isArray(signal)) signals.push(signal);
    rawFacts.push((raw as MinecraftRawEvent).facts);
  });

  const hurt = { type: "player.hurt", health: 16, sourceName: null, sourceEntityId: null } as const;
  const health = { type: "player.health_changed", health: 16, previousHealth: 20, food: 18, previousFood: 18 } as const;
  for (const [label, facts, aliases] of [
    ["mob", { ...hurt, damageType: "mob_attack", sourceName: "zombie", sourceEntityId: "7" },
      { cause: "mob_attack", entityId: "7" }],
    ["projectile", { ...hurt, damageType: "arrow", sourceName: "skeleton", sourceEntityId: "9", directSourceName: "arrow" },
      { cause: "arrow", entityId: "9" }],
    ["fall", { ...hurt, damageType: "fall" }, { cause: "fall", entityId: null }],
    ["unknown cause", hurt, { cause: null, entityId: null }],
    ["health loss", { ...health, damageType: "arrow", damageSourceName: "skeleton", damageSourceEntityId: "9" },
      { cause: "arrow", sourceName: "skeleton", sourceEntityId: "9", entityId: "9" }],
    ["unknown damage source", { ...health, damageType: "fall", damageSourceName: null, damageSourceEntityId: null },
      { cause: "fall", sourceName: null, sourceEntityId: null, entityId: null }],
    ["only entity ID known", { ...health, damageSourceEntityId: "7" }, { sourceEntityId: "7", entityId: "7" }],
    ["healing", { ...health, previousHealth: 14 }, {}],
  ] as const) {
    source.record(Object.freeze(facts));
    assert.deepEqual(rawFacts.pop(), facts, label);
    assert.deepEqual(signals.pop()?.payload, { ...facts, ...aliases }, label);
  }
  source.shutdown();
});

test("dimension changes rotate the source epoch before the fact is emitted", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  const source = rawEvents();
  await source.subscribe(adapter);
  await start(adapter, transport);
  const bot = transport.bots[0];
  Object.assign(bot, { game: { dimension: "the_nether" } });

  assert.match(adapter.eventSource.capabilities?.sourceEpoch ?? "", /^minecraft-mineflayer:[0-9a-f-]{36}:epoch:1$/);
  bot.emit("game");
  assert.match(adapter.eventSource.capabilities?.sourceEpoch ?? "", /^minecraft-mineflayer:[0-9a-f-]{36}:epoch:2$/);
  const dimension = source.events.at(-1);
  assert.deepEqual(dimension?.facts, {
    type: "connection.dimension_changed",
    from: "overworld",
    to: "the_nether",
  });
  assert.match(dimension?.sourceEpoch ?? "", /^minecraft-mineflayer:[0-9a-f-]{36}:epoch:2$/);
  assert.equal(dimension?.sequence, 1);

  const count = source.events.length;
  bot.emit("end", "socket closed");
  assert.equal(source.events.at(-1)?.facts.type, "connection.ended");
  assert.equal(source.events.at(-1)?.sequence, 2);
  bot.emit("spawn");
  bot.emit("death");
  bot.emit("game");
  assert.equal(source.events.length, count + 1, "retired connection facts are dropped");
  await adapter.shutdown();
});

test("entity and hurt facts are bounded, self-excluding and radius-scoped", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  const source = rawEvents();
  await source.subscribe(adapter);
  await start(adapter, transport);
  const bot = transport.bots[0];
  Object.assign(bot, {
    entity: { id: 1, position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62 },
    entities: {},
    players: { Decision01: { username: "Decision01", gamemode: 3 } },
  });

  bot.emit("entitySpawn", {
    id: 5,
    name: "player",
    type: "player",
    username: "Decision01",
    position: { x: 2.5, y: 64, z: 0.5 },
  });
  bot.emit("entitySpawn", {
    id: 6,
    name: "player",
    type: "player",
    username: "§achatGPT§r",
    position: { x: 2.5, y: 64, z: 0.5 },
  });
  bot.emit("entitySpawn", {
    id: 7,
    name: "zombie",
    type: "hostile",
    position: { x: 3.5, y: 64, z: 0.5 },
  });
  bot.emit("entitySpawn", {
    id: 8,
    name: "far",
    type: "passive",
    position: { x: 40, y: 64, z: 0.5 },
  });
  bot.emit("entitySpawn", {
    id: 1,
    name: "self",
    type: "player",
    position: { x: 0.5, y: 64, z: 0.5 },
  });
  bot.emit("entitySpawn", {
    id: 9,
    name: "item",
    type: "object",
    position: { x: 1.5, y: 64, z: 0.5 },
  });
  bot.emit("entitySpawn", {
    id: 10,
    name: "item",
    type: "other",
    position: { x: 1.5, y: 64, z: 0.5 },
  });
  bot.emit("entityGone", {
    id: 10,
    name: "item",
    type: "other",
    position: { x: 1.5, y: 64, z: 0.5 },
  });
  bot.emit("entitySpawn", {
    id: 11,
    name: "experience_orb",
    type: "other",
    position: { x: 1.5, y: 64, z: 0.5 },
  });
  bot.emit("entitySpawn", {
    id: 12,
    name: "falling_block",
    type: "other",
    position: { x: 1.5, y: 64, z: 0.5 },
  });
  bot.emit("entityGone", {
    id: 12,
    name: "falling_block",
    type: "other",
    position: { x: 1.5, y: 64, z: 0.5 },
  });
  bot.emit("entityGone", {
    id: 7,
    name: "zombie",
    type: "hostile",
    position: { x: 3.5, y: 64, z: 0.5 },
  });
  Object.assign(bot, { health: 16 });
  bot.emit("entityHurt", bot.entity, {
    id: 7,
    name: "zombie",
    type: "hostile",
    position: { x: 3.5, y: 64, z: 0.5 },
  });
  bot.emit("entityHurt", { id: 9, name: "item", type: "object" }, null);
  bot.emit("health");

  assert.deepEqual(
    source.events.map((event) => event.facts.type),
    [
      "connection.spawned",
      "entity.spawned",
      "entity.spawned",
      "entity.removed",
      "player.hurt",
      "player.health_changed",
    ]
  );
  const peerSpawned = source.events[1]!;
  assert.equal(
    peerSpawned.facts.type === "entity.spawned" && peerSpawned.facts.entity.username,
    "chatGPT"
  );
  const normalizer = adapter.createEventNormalizer("session-peer");
  const normalizedPeer = normalizer.normalize(peerSpawned);
  assert.ok(normalizedPeer && !Array.isArray(normalizedPeer));
  assert.equal(normalizedPeer.summary, "player (chatGPT) appeared 2.0 blocks away");
  const appeared = source.events[2]?.facts;
  assert.equal(appeared.type, "entity.spawned");
  assert.equal(appeared.type === "entity.spawned" && appeared.entity.entityId, "7");
  assert.equal(appeared.type === "entity.spawned" && appeared.entity.distance, 3);
  const hurt = source.events[4]?.facts;
  assert.equal(hurt.type, "player.hurt");
  assert.equal(hurt.type === "player.hurt" && hurt.sourceName, "zombie");
  assert.equal(hurt.type === "player.hurt" && hurt.health, 16);
  const closing = adapter.shutdown();
  transport.bots[0].emit("end");
  await closing;
});

test("the owner view hides record/shutdown and two owners get distinct source epochs", async () => {
  const first = createTransport();
  const firstAdapter = createAdapter(first, { now: () => NOW });
  const firstSource = rawEvents();
  await firstSource.subscribe(firstAdapter);
  await start(firstAdapter, first);

  const second = createTransport();
  const secondAdapter = createAdapter(second, { now: () => NOW });
  const secondSource = rawEvents();
  await secondSource.subscribe(secondAdapter);
  await start(secondAdapter, second);

  assert.equal("record" in firstAdapter.eventSource, false);
  assert.equal("shutdown" in firstAdapter.eventSource, false);
  assert.notEqual(
    firstSource.events[0]?.sourceEpoch,
    secondSource.events[0]?.sourceEpoch
  );
  assert.notEqual(
    firstSource.events[0]?.sourceEventId,
    secondSource.events[0]?.sourceEventId
  );

  for (const entry of [first, second]) {
    const adapter = entry === first ? firstAdapter : secondAdapter;
    const closing = adapter.shutdown();
    entry.bots[0].emit("end");
    await closing;
  }
});

test("configured and observed game versions stay distinct", async () => {
  const transport = createTransport("injected", { version: "1.20.2" });
  const adapter = createAdapter(transport, { now: () => NOW });
  const source = rawEvents();
  await source.subscribe(adapter);

  const initialized = adapter.initialize();
  assert.equal(adapter.readEnvironmentIdentity().gameVersion.value, "1.20.1");
  transport.bots[0].emit("spawn");
  await initialized;
  assert.equal(adapter.readEnvironmentIdentity().gameVersion.value, "1.20.2");
  const spawned = source.events[0]?.facts;
  assert.equal(spawned?.type === "connection.spawned" && spawned.gameVersion, "1.20.2");

  const closing = adapter.shutdown();
  transport.bots[0].emit("end");
  await closing;
});

test("owner shutdown stops event delivery, and no events exist before initialize", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  const source = rawEvents();
  await source.subscribe(adapter);

  transport.bots.length = 0;
  assert.equal(source.events.length, 0);
  const closing = adapter.shutdown();
  await closing;
  assert.equal(source.events.length, 0);

  const secondTransport = createTransport();
  const second = createAdapter(secondTransport, { now: () => NOW });
  const secondSource = rawEvents();
  await secondSource.subscribe(second);
  await start(second, secondTransport);
  const before = secondSource.events.length;
  const stopping = second.shutdown();
  secondTransport.bots[0].emit("death");
  secondTransport.bots[0].emit("end", "disconnect.quitting");
  await stopping;
  assert.equal(secondSource.events.length, before + 1);
  assert.equal(secondSource.events.at(-1)?.facts.type, "connection.ended");
  assert.equal(second.eventSource.isShutdown(), true);
});

test("spawn uses the observed username and pre-spawn game facts stay silent", async () => {
  const transport = createTransport("injected", { username: "Curio" });
  const adapter = createAdapter(transport, { now: () => NOW });
  const source = rawEvents();
  await source.subscribe(adapter);

  const initialized = adapter.initialize();
  const bot = transport.bots[0];
  Object.assign(bot, { game: { dimension: "overworld" } });
  bot.emit("game");
  bot.emit("chat", "Alex", "pre-spawn chat");
  bot.emit("spawn");
  await initialized;

  const spawned = source.events[0]?.facts;
  assert.equal(spawned?.type, "connection.spawned");
  assert.equal(spawned?.type === "connection.spawned" && spawned.username, "Curio");
  assert.equal(source.events.length, 1);

  bot.emit("messagestr", "Alex has made the advancement [Diamonds!]");
  const selfAdvancement = "Curio has made the advancement [Getting an Upgrade]";
  bot.emit("messagestr", selfAdvancement);
  assert.deepEqual(source.events.slice(1).map((event) => event.facts), [
    { type: "chat.message", username: null, text: selfAdvancement },
  ]);

  const closing = adapter.shutdown();
  bot.emit("end");
  await closing;
});

test("kicked facts are recorded before the connection is retired", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  const source = rawEvents();
  await source.subscribe(adapter);

  const initialized = adapter.initialize();
  transport.bots[0].emit("kicked", "whitelist");
  await assert.rejects(initialized, (error: unknown) => {
    return (error as { code?: string }).code === "kicked";
  });
  assert.deepEqual(source.events.at(-1)?.facts, {
    type: "connection.kicked",
    reason: "whitelist",
  });
  assert.match(
    source.events.at(-1)?.sourceEpoch ?? "",
    /^minecraft-mineflayer:[0-9a-f-]{36}:epoch:1$/
  );
});

test("malformed event inputs are dropped and missing metadata stays null", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  const source = rawEvents();
  await source.subscribe(adapter);
  await start(adapter, transport);
  const bot = transport.bots[0];
  Object.assign(bot, { entity: { id: 1.5, position: {} } });

  bot.emit("entitySpawn", {
    id: 2,
    name: "cow",
    type: "passive",
    position: { x: 1, y: 64, z: 0 },
  });
  bot.emit("entitySpawn", null);
  bot.emit("entitySpawn", 42);
  bot.emit("entityGone", { id: 3 });
  bot.emit("entityHurt", bot.entity, null);
  bot.emit("chat", "Alex", "hello");

  assert.deepEqual(
    source.events.map((event) => event.facts.type),
    ["connection.spawned", "player.hurt", "chat.message"]
  );
  assert.deepEqual(source.events[1]?.facts, {
    type: "player.hurt",
    health: null,
    sourceEntityId: null,
    sourceName: null,
  });
  assert.deepEqual(source.events[2]?.facts, {
    type: "chat.message",
    username: "Alex",
    text: "hello",
  });

  const closing = adapter.shutdown();
  bot.emit("end");
  await closing;
});

test("breath emits low-oxygen health_changed fast_wakeup facts while high oxygen stays silent", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  const source = rawEvents();
  await source.subscribe(adapter);
  const initialized = adapter.initialize();
  const bot = transport.bots[0];
  Object.assign(bot, { health: 20, food: 20, oxygenLevel: 20 });
  bot.emit("spawn");
  await initialized;

  // High oxygen drops (> 10) must not spam events.
  Object.assign(bot, { oxygenLevel: 15 });
  bot.emit("breath");
  assert.equal(source.events.length, 1);

  // Entering low oxygen (<= 10) emits a high-urgency health_changed signal.
  Object.assign(bot, { oxygenLevel: 9 });
  bot.emit("breath");
  // Duplicate oxygen value does not spam.
  bot.emit("breath");
  assert.equal(source.events.length, 2);
  assert.deepEqual(source.events[1]?.facts, {
    type: "player.health_changed",
    health: 20,
    food: 20,
    previousHealth: 20,
    previousFood: 20,
    oxygen: 9,
    previousOxygen: 15,
  });

  // First health drop after spawn carries previousHealth from spawn baseline.
  Object.assign(bot, { health: 18, oxygenLevel: 0 });
  bot.emit("health");
  assert.equal(source.events.length, 3);
  assert.deepEqual(source.events[2]?.facts, {
    type: "player.health_changed",
    health: 18,
    food: 20,
    previousHealth: 20,
    previousFood: 20,
    oxygen: 0,
    previousOxygen: 9,
  });

  const normalizer = adapter.createEventNormalizer("session-1");
  const lowO2Signal = normalizer.normalize(source.events[1]);
  assert.ok(lowO2Signal && !Array.isArray(lowO2Signal));
  assert.equal(lowO2Signal.urgency, "high");
  assert.equal(lowO2Signal.handlingHint, "fast_wakeup");
  assert.equal(lowO2Signal.coalesceKey, "player.oxygen_low");

  const hpDropSignal = normalizer.normalize(source.events[2]);
  assert.ok(hpDropSignal && !Array.isArray(hpDropSignal));
  assert.equal(hpDropSignal.urgency, "high");
  assert.equal(hpDropSignal.handlingHint, "fast_wakeup");
  assert.equal(hpDropSignal.coalesceKey, "player.health_decreased");

  const closing = adapter.shutdown();
  bot.emit("end");
  await closing;
});

test("breath ignores cross-entity bot.oxygenLevel pollution when player entity.metadata has full air_supply", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  const source = rawEvents();
  await source.subscribe(adapter);
  const initialized = adapter.initialize();
  const bot = transport.bots[0];
  Object.assign(bot, {
    health: 20,
    food: 20,
    oxygenLevel: 20,
    entity: { ...(bot.entity as Record<string, unknown>), metadata: [0] },
  });
  bot.emit("spawn");
  await initialized;

  // Simulate upstream mineflayer bug: another entity's air_supply overwrites bot.oxygenLevel
  // and fires `breath`, while the player's own entity.metadata[1] remains omitted (full 300 ticks).
  Object.assign(bot, { oxygenLevel: 8 });
  bot.emit("breath");
  Object.assign(bot, { oxygenLevel: 7 });
  bot.emit("breath");
  assert.equal(source.events.length, 1, "polluted bot.oxygenLevel must not emit false low-oxygen events");

  // When the player's own entity.metadata[1] actually drops to 105 ticks (7/20), emit low oxygen.
  (bot.entity as { metadata: unknown[] }).metadata[1] = 105;
  bot.emit("breath");
  assert.equal(source.events.length, 2);
  assert.deepEqual(source.events[1]?.facts, {
    type: "player.health_changed",
    health: 20,
    food: 20,
    previousHealth: 20,
    previousFood: 20,
    oxygen: 7,
    previousOxygen: 20,
  });

  const closing = adapter.shutdown();
  bot.emit("end");
  await closing;
});

test("player.death carries observed factual context and clears stale hurt source on respawn", async () => {
  let clockMs = NOW;
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => clockMs });
  const source = rawEvents();
  await source.subscribe(adapter);
  await start(adapter, transport);
  const bot = transport.bots[0];
  Object.assign(bot, {
    health: 4,
    food: 0,
    oxygenLevel: 0,
    entity: { id: 1, position: { x: -1160.2, y: 61.1, z: 399.8 }, eyeHeight: 1.62 },
  });

  bot.emit("entityHurt", bot.entity, { id: 99, name: "zombie" });
  clockMs += 3_000;
  bot.emit("death");

  const firstDeath = source.events.find((e) => e.facts.type === "player.death");
  assert.deepEqual(firstDeath?.facts, {
    type: "player.death",
    position: "(-1161,61,399)",
    lastHurtSource: "zombie",
    oxygen: 0,
    food: 0,
  });
  const normalizer = adapter.createEventNormalizer("session-1");
  const signal = normalizer.normalize(firstDeath!);
  assert.ok(signal && !Array.isArray(signal));
  assert.match(signal.summary, /at \(-1161,61,399\)/);
  assert.match(signal.summary, /last_hurt_by=zombie/);
  assert.match(signal.summary, /oxygen=0\/20/);
  assert.match(signal.summary, /food=0\/20/);

  // Respawn clears stale lastHurtSource and oxygen; carried items at death are summarized.
  bot.emit("respawn");
  const deathSlots: Array<Record<string, unknown> | null> = Array.from({ length: 46 }, () => null);
  deathSlots[9] = { name: "cobblestone", count: 32, stackSize: 64 };
  deathSlots[10] = { name: "cobblestone", count: 16, stackSize: 64 };
  deathSlots[11] = { name: "torch", count: 8, stackSize: 64 };
  deathSlots[12] = { name: "dirt", count: 12, stackSize: 64 };
  deathSlots[13] = { name: "rotten_flesh", count: 3, stackSize: 64 };
  deathSlots[14] = { name: "stick", count: 5, stackSize: 64 };
  deathSlots[15] = { name: "raw_iron", count: 2, stackSize: 64 };
  deathSlots[36] = { name: "stone_sword", count: 1, maxDurability: 131, stackSize: 1 };
  deathSlots[37] = { name: "stone_pickaxe", count: 1, maxDurability: 131, stackSize: 1 };
  Object.assign(bot, {
    health: 20,
    food: 20,
    oxygenLevel: 20,
    inventory: { ...bot.inventory, slots: deathSlots },
  });
  clockMs += 2_000;
  bot.emit("death");
  const secondDeath = source.events.filter((e) => e.facts.type === "player.death")[1];
  assert.deepEqual(secondDeath?.facts, {
    type: "player.death",
    position: "(-1161,61,399)",
    preDeathInventory:
      "stone_pickaxe x1, stone_sword x1, cobblestone x48, dirt x12, torch x8, stick x5, +2 more",
  });
  const secondSignal = normalizer.normalize(secondDeath!);
  assert.ok(secondSignal && !Array.isArray(secondSignal));
  assert.match(
    secondSignal.summary,
    /pre_death_inventory=\[stone_pickaxe x1, stone_sword x1, cobblestone x48, dirt x12, torch x8, stick x5, \+2 more\]/
  );

  const closing = adapter.shutdown();
  bot.emit("end");
  await closing;
});

test("entity.approached emits for visible close-range mobs, suppresses occluded mobs, and applies hysteresis/cooldown", async () => {
  let clockMs = NOW;
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => clockMs });
  const source = rawEvents();
  await source.subscribe(adapter);
  await start(adapter, transport);
  const bot = transport.bots[0];
  let wallAtX2 = true;
  Object.assign(bot, {
    entity: { id: 1, position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62 },
    blockAt: (pos: { x: number; y: number; z: number }) => {
      if (wallAtX2 && Math.floor(pos.x) === 2 && Math.floor(pos.z) === 0 && Math.floor(pos.y) >= 64 && Math.floor(pos.y) <= 66) {
        return { name: "stone" };
      }
      return { name: "air" };
    },
  });

  const creeper = {
    id: 42,
    name: "creeper",
    type: "hostile",
    height: 1.7,
    position: { x: 4.5, y: 64, z: 0.5 },
  };
  // Behind a stone wall -> zero x-ray: no entity.approached emitted.
  bot.emit("entityMoved", creeper);
  assert.equal(source.events.filter((e) => e.facts.type === "entity.approached").length, 0);

  // After the stationary occlusion retry window, the removed wall exposes the mob.
  clockMs += 200;
  wallAtX2 = false;
  bot.emit("entityMoved", creeper);
  const approached = source.events.filter((e) => e.facts.type === "entity.approached");
  assert.equal(approached.length, 1);
  assert.equal(approached[0]?.facts.type === "entity.approached" && approached[0].facts.entityId, "42");
  assert.equal(approached[0]?.facts.type === "entity.approached" && approached[0].facts.entityName, "creeper");
  const normalizer = adapter.createEventNormalizer("session-1");
  const signal = normalizer.normalize(approached[0]!);
  assert.ok(signal && !Array.isArray(signal));
  assert.equal(signal.urgency, "high");
  assert.equal(signal.handlingHint, "fast_wakeup");
  assert.equal(signal.coalesceKey, "entity.approached:42");

  // Within 15s hostile cooldown -> suppressed even after 10s.
  clockMs += 10_000;
  bot.emit("entityMoved", creeper);
  assert.equal(source.events.filter((e) => e.facts.type === "entity.approached").length, 1);

  // After 15s hostile cooldown expires while still stationary at the same distance -> still suppressed (no pillar wakeup storm).
  clockMs += 5_000;
  bot.emit("entityMoved", creeper);
  assert.equal(source.events.filter((e) => e.facts.type === "entity.approached").length, 1);

  // Moving meaningfully closer (>= 2.0m) after cooldown expires -> re-emits.
  bot.emit("entityMoved", { ...creeper, position: { x: 2.0, y: 64, z: 0.5 } });
  assert.equal(source.events.filter((e) => e.facts.type === "entity.approached").length, 2);

  // Moves outside hostile exit radius (> 13m) then re-enters within 10m -> re-armed even before cooldown expires.
  bot.emit("entityMoved", { ...creeper, position: { x: 14.5, y: 64, z: 0.5 } });
  bot.emit("entityMoved", { ...creeper, position: { x: 9.5, y: 64, z: 0.5 } });
  assert.equal(source.events.filter((e) => e.facts.type === "entity.approached").length, 3);

  // Crossing from > 8m into <= 8m urgent range -> re-emits immediately even within cooldown.
  bot.emit("entityMoved", { ...creeper, position: { x: 7.5, y: 64, z: 0.5 } });
  assert.equal(source.events.filter((e) => e.facts.type === "entity.approached").length, 4);

  // Cleanup on entityGone removes tracker entry.
  bot.emit("entityGone", creeper);
  bot.emit("entityMoved", { ...creeper, position: { x: 3.5, y: 64, z: 0.5 } });
  assert.equal(source.events.filter((e) => e.facts.type === "entity.approached").length, 5);

  // Projectiles (e.g. small_fireball, arrow) do not emit spawned/approached/removed flood events.
  const fireball = {
    id: 99,
    name: "small_fireball",
    type: "projectile",
    position: { x: 3.5, y: 65, z: 0.5 },
  };
  const beforeProjectile = source.events.length;
  bot.emit("entitySpawn", fireball);
  bot.emit("entityMoved", fireball);
  bot.emit("entityGone", fireball);
  assert.equal(source.events.length, beforeProjectile);

  const closing = adapter.shutdown();
  bot.emit("end");
  await closing;
});

test("entity.approached emits on stepped hostile urgent thresholds (8m, 5.5m, 3.5m) within cooldown without oscillation spam", async (t) => {
  let clockMs = NOW;
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => clockMs });
  const source = rawEvents();
  await source.subscribe(adapter);
  await start(adapter, transport);
  const bot = transport.bots[0];
  t.after(async () => {
    const closing = adapter.shutdown();
    bot.emit("end");
    await closing;
  });
  Object.assign(bot, {
    entity: { id: 1, position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62 },
    blockAt: () => ({ name: "air" }),
  });

  const approachEvents = (entityId: string) =>
    source.events.filter(
      (e) => e.facts.type === "entity.approached" && e.facts.entityId === entityId
    );

  const hostileSteps = [
    { label: "enter at 9.5m", x: 10.0, dtMs: 0, expectCount: 1 },
    { label: "cross 8m threshold (7.7m)", x: 8.2, dtMs: 200, expectCount: 2 },
    { label: "mid-band at 6.0m suppressed inside cooldown", x: 6.5, dtMs: 200, expectCount: 2 },
    { label: "cross 5.5m threshold (5.4m)", x: 5.9, dtMs: 200, expectCount: 3 },
    { label: "step back out past 5.5m (5.8m) suppressed", x: 6.3, dtMs: 200, expectCount: 3 },
    { label: "oscillate back under 5.5m (5.4m) does not re-spam", x: 5.9, dtMs: 200, expectCount: 3 },
    { label: "hover at 4.1m suppressed", x: 4.6, dtMs: 200, expectCount: 3 },
    { label: "cross 3.5m threshold (3.4m)", x: 3.9, dtMs: 200, expectCount: 4 },
    { label: "further move inside 3.5m (2.6m) suppressed inside cooldown", x: 3.1, dtMs: 200, expectCount: 4 },
  ] as const;

  for (const step of hostileSteps) {
    clockMs += step.dtMs;
    bot.emit("entityMoved", {
      id: 77,
      name: "creeper",
      type: "hostile",
      height: 1.7,
      position: { x: step.x, y: 64, z: 0.5 },
    });
    assert.equal(approachEvents("77").length, step.expectCount, step.label);
  }

  // Non-hostile entities must not bypass their cooldown on hostile thresholds.
  const passiveSteps = [
    { label: "passive enter at 5.8m", x: 6.3, dtMs: 100, expectCount: 1 },
    { label: "passive cross 5.5m (5.2m) stays in cooldown", x: 5.7, dtMs: 200, expectCount: 1 },
    { label: "passive cross 3.5m (3.2m) stays in cooldown", x: 3.7, dtMs: 200, expectCount: 1 },
  ] as const;
  for (const step of passiveSteps) {
    clockMs += step.dtMs;
    bot.emit("entityMoved", {
      id: 78,
      name: "cow",
      type: "animal",
      height: 1.4,
      position: { x: step.x, y: 64, z: 0.5 },
    });
    assert.equal(approachEvents("78").length, step.expectCount, step.label);
  }
});

test("entity.approached reports barrier evidence for visible cows", async (t) => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  const source = rawEvents();
  await source.subscribe(adapter);
  await start(adapter, transport);
  const bot = transport.bots[0];
  t.after(async () => {
    const closing = adapter.shutdown();
    bot.emit("end");
    await closing;
  });
  const normalizer = adapter.createEventNormalizer("session-1");
  const fencePosition = { x: 97, y: 67, z: -251 };
  const cases = [
    {
      id: 42, block: { name: "acacia_fence" },
      barrier: { block: "acacia_fence", label: "acacia_fence", position: fencePosition },
      suffix: " (behind acacia_fence at 97,67,-251)",
    },
    {
      id: 43, block: { name: "acacia_fence_gate", getProperties: () => ({ open: false }) },
      barrier: { block: "acacia_fence_gate", label: "acacia_fence_gate(closed)", position: fencePosition, open: false },
      suffix: " (behind acacia_fence_gate(closed) at 97,67,-251)",
    },
    { id: 44, block: { name: "acacia_fence_gate", getProperties: () => ({ open: true }) }, suffix: "" },
    { id: 45, block: { name: "air" }, suffix: "" },
    {
      id: 46, block: { name: "acacia_fence_gate", getProperties: () => { throw new Error("unreadable state"); } },
      barrier: { block: "acacia_fence_gate", label: "acacia_fence_gate", position: fencePosition },
      suffix: " (behind acacia_fence_gate at 97,67,-251)",
    },
  ];
  for (const { id, block, barrier, suffix } of cases) {
    Object.assign(bot, {
      entity: { id: 1, position: { x: 98.5, y: 67, z: -250.3 } },
      blockAt: ({ x, y, z }: { x: number; y: number; z: number }) =>
        x === 97 && y === 67 && z === -251 ? block : { name: "air" },
    });
    bot.emit("entityMoved", {
      id, name: "cow", type: "animal", height: 1.4, position: { x: 96.5, y: 67, z: -250.4 },
    });
    const raw = source.events.at(-1);
    assert.ok(raw?.facts.type === "entity.approached", String(id));
    assert.equal(raw.facts.entityId, String(id));
    assert.equal(Object.hasOwn(raw.facts, "barrier"), barrier !== undefined, String(id));
    assert.deepEqual(raw.facts.barrier, barrier, String(id));
    const signal = normalizer.normalize(raw);
    assert.ok(signal && !Array.isArray(signal), String(id));
    assert.deepEqual(signal.payload, raw.facts, String(id));
    assert.equal(signal.summary, `cow (id=${id}) approached within 2.0 blocks${suffix}`, String(id));
  }
});

test("event source validation rejects a malformed entity.approached barrier", () => {
  const adapter = createAdapter(createTransport());
  const normalizer = adapter.createEventNormalizer("session-1");
  const position = { x: 96.5, y: 67, z: -250.4 };
  const raw = {
    sourceId: adapter.eventSource.id,
    sourceEpoch: "test-epoch",
    sourceEventId: "test-approach",
    sequence: 1,
    receivedAt: NOW,
    facts: {
      type: "entity.approached",
      entity: { entityId: "42", name: "cow", type: "animal", position, distance: 2 },
      entityId: "42",
      entityName: "cow",
      entityType: "animal",
      distance: 2,
      position,
    },
  } satisfies MinecraftRawEvent;
  assert.ok(normalizer.normalize(raw));
  const fence = { block: "acacia_fence", label: "acacia_fence", position: { x: 97, y: 67, z: -251 } };
  for (const [label, barrier] of [
    ["non-string block", { ...fence, block: 42 }],
    ["non-string label", { ...fence, label: null }],
    ["null", null],
    ["array", []],
    ["missing position", { block: "acacia_fence", label: "acacia_fence" }],
    ["fractional x", { ...fence, position: { ...fence.position, x: 97.5 } }],
    ["fractional y", { ...fence, position: { ...fence.position, y: 67.5 } }],
    ["fractional z", { ...fence, position: { ...fence.position, z: -251.5 } }],
    ["non-boolean open", { ...fence, open: "false" }],
  ] as const) {
    assert.equal(normalizer.normalize({ ...raw, facts: { ...raw.facts, barrier } }), null, label);
  }
});

test("entity.fuse emits on visible creeper swelling and audible entity.creeper.primed sound with deduplication", async () => {
  let clockMs = NOW;
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => clockMs });
  const source = rawEvents();
  await source.subscribe(adapter);
  await start(adapter, transport);
  const bot = transport.bots[0];
  let wallBetween = true;
  const creeper: Record<string, unknown> = {
    id: 77,
    name: "creeper",
    type: "hostile",
    height: 1.7,
    position: { x: 4.5, y: 64, z: 0.5 },
    metadata: new Array(17).fill(null),
  };
  (creeper.metadata as unknown[])[16] = 1;
  Object.assign(bot, {
    entity: { id: 1, position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62 },
    entities: { 77: creeper },
    blockAt: (pos: { x: number; y: number; z: number }) => {
      if (wallBetween && Math.floor(pos.x) === 2 && Math.floor(pos.z) === 0 && Math.floor(pos.y) >= 64 && Math.floor(pos.y) <= 66) {
        return { name: "stone" };
      }
      return { name: "air" };
    },
  });

  // Occluded creeper metadata update does NOT emit visual fuse (zero x-ray).
  bot.emit("entityUpdate", creeper);
  assert.equal(source.events.filter((e) => e.facts.type === "entity.fuse").length, 0);

  // Audible entity.creeper.primed sound DOES emit even around a wall (sound is audible),
  // but MUST NOT leak occluded entityId from bot.entities (zero x-ray).
  bot.emit("soundEffectHeard", "minecraft:entity.creeper.primed", { x: 4.5, y: 64, z: 0.5 }, 1, 0.5);
  const fuseEvents = () => source.events.filter((e) => e.facts.type === "entity.fuse");
  assert.equal(fuseEvents().length, 1);
  const firstFuse = fuseEvents()[0]?.facts;
  assert.equal(firstFuse?.type === "entity.fuse" && firstFuse.source, "sound");
  assert.equal(firstFuse?.type === "entity.fuse" && firstFuse.entityId, null);

  // Distant (>10m) sound is ignored.
  clockMs += 2_000;
  bot.emit("soundEffectHeard", "minecraft:entity.creeper.primed", { x: 20.5, y: 64, z: 0.5 }, 1, 0.5);
  assert.equal(fuseEvents().length, 1);

  // When unoccluded, audible sound correlates the visible creeper entityId and deduplicates visual update within 1500ms.
  wallBetween = false;
  bot.emit("soundEffectHeard", "minecraft:entity.creeper.primed", { x: 4.5, y: 64, z: 0.5 }, 1, 0.5);
  assert.equal(fuseEvents().length, 2);
  const visibleSoundFuse = fuseEvents()[1]?.facts;
  assert.equal(visibleSoundFuse?.type === "entity.fuse" && visibleSoundFuse.source, "sound");
  assert.equal(visibleSoundFuse?.type === "entity.fuse" && visibleSoundFuse.entityId, "77");
  bot.emit("entityUpdate", creeper);
  assert.equal(fuseEvents().length, 2);

  // After cooldown and defuse -> re-ignition emits visual fuse with high urgency.
  (creeper.metadata as unknown[])[16] = -1;
  bot.emit("entityUpdate", creeper);
  clockMs += 2_000;
  (creeper.metadata as unknown[])[16] = 1;
  bot.emit("entityUpdate", creeper);
  assert.equal(fuseEvents().length, 3);
  const visualFuse = fuseEvents()[2]?.facts;
  assert.equal(visualFuse?.type === "entity.fuse" && visualFuse.source, "visual");
  const normalizer = adapter.createEventNormalizer("session-1");
  const signal = normalizer.normalize(fuseEvents()[2]!);
  assert.ok(signal && !Array.isArray(signal));
  assert.equal(signal.urgency, "high");
  assert.equal(signal.handlingHint, "fast_wakeup");
  assert.equal(signal.coalesceKey, "entity.fuse:77");

  const closing = adapter.shutdown();
  bot.emit("end");
  await closing;
});

test("1-based minecraft-data sound registry corrects 0-based sound_effect IDs for sound signals and creeper fuse", async () => {
  const sounds: Record<number, { readonly name: string }> = {
    1: { name: "entity.allay.ambient_with_item" },
    318: { name: "entity.creeper.hurt" },
    319: { name: "entity.creeper.primed" },
    1451: { name: "entity.zoglin.step" },
    1452: { name: "entity.zombie.ambient" },
  };
  const runScenario = async (registrySounds: Record<number, { readonly name: string }>) => {
    const baseTransport = createTransport();
    const client = new EventEmitter();
    const customTransport: typeof baseTransport = {
      calls: baseTransport.calls,
      bots: baseTransport.bots,
      createBot: (options) => {
        const bot = baseTransport.createBot(options) as (typeof baseTransport.bots)[number] & {
          _client?: EventEmitter;
          registry?: { sounds: Record<number, { readonly name: string }> };
        };
        bot._client = client;
        bot.registry = { sounds: registrySounds };
        // Simulate Mineflayer's sound.js plugin listener registered BEFORE adapter.attach().
        client.on(
          "sound_effect",
          (packet: {
            sound?: { soundId?: number; data?: { soundName?: string } };
            soundId?: number;
            x: number;
            y: number;
            z: number;
            volume: number;
            pitch: number;
          }) => {
            const inlineName = packet.sound?.data?.soundName;
            const rawId = packet.sound ? packet.sound.soundId : packet.soundId;
            const resolved =
              inlineName ?? (rawId !== undefined ? registrySounds[rawId]?.name : undefined);
            if (resolved) {
              bot.emit(
                "soundEffectHeard",
                resolved,
                { x: packet.x / 8, y: packet.y / 8, z: packet.z / 8 },
                packet.volume,
                packet.pitch
              );
            }
          }
        );
        return bot;
      },
    };
    const wired = createAdapter(customTransport, { now: () => NOW });
    const wiredEvents = rawEvents();
    await wiredEvents.subscribe(wired);
    const heardNames: string[] = [];
    const seam = readMinecraftVisibilitySeam(wired);
    assert.ok(seam);
    seam.subscribeSound((signal) => {
      if (signal.kind === "named_sound") {
        heardNames.push(signal.name);
      }
    });

    await start(wired, customTransport);
    const bot = customTransport.bots.at(-1)!;
    Object.assign(bot, {
      entity: { id: 1, position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62 },
      entities: {},
    });

    // 0-based ID 1451 -> Mineflayer mislabels as entity.zoglin.step when 1-based -> corrected to entity.zombie.ambient.
    client.emit("sound_effect", {
      sound: { soundId: 1451 },
      x: 40,
      y: 512,
      z: 8,
      volume: 1,
      pitch: 1,
    });
    // 0-based ID 318 -> Mineflayer mislabels as entity.creeper.hurt when 1-based -> corrected to entity.creeper.primed and emits entity.fuse.
    client.emit("sound_effect", {
      sound: { soundId: 318 },
      x: 32,
      y: 512,
      z: 4,
      volume: 1,
      pitch: 0.5,
    });
    // 0-based ID 0 -> sounds[0] is undefined in 1-based registry -> directly dispatched as sounds[1].name.
    client.emit("sound_effect", {
      sound: { soundId: 0 },
      x: 16,
      y: 512,
      z: 4,
      volume: 1,
      pitch: 1,
    });
    // Inline named sound passes through untouched.
    client.emit("sound_effect", {
      sound: { data: { soundName: "minecraft:custom.bell" } },
      x: 16,
      y: 512,
      z: 4,
      volume: 1,
      pitch: 1,
    });

    const fuseEvents = wiredEvents.events.filter((e) => e.facts.type === "entity.fuse");
    const closing = wired.shutdown();
    bot.emit("end");
    await closing;
    return { heardNames, fuseEvents };
  };

  // 1-based registry (Minecraft 1.20.1 minecraft-data layout): shifts +1 cleanly.
  const shifted = await runScenario(sounds);
  assert.deepEqual(shifted.heardNames, [
    "entity.zombie.ambient",
    "entity.creeper.primed",
    "entity.allay.ambient_with_item",
    "minecraft:custom.bell",
  ]);
  assert.equal(shifted.fuseEvents.length, 1);
  assert.equal(
    shifted.fuseEvents[0]?.facts.type === "entity.fuse" && shifted.fuseEvents[0].facts.source,
    "sound"
  );

  // 0-based registry (sounds[0] defined): no +1 shift applied.
  const zeroBased = await runScenario({ 0: { name: "entity.zero.sound" }, ...sounds });
  assert.deepEqual(zeroBased.heardNames, [
    "entity.zoglin.step",
    "entity.creeper.hurt",
    "entity.zero.sound",
    "minecraft:custom.bell",
  ]);
  assert.equal(zeroBased.fuseEvents.length, 0);
});

test("respawn resets retained entity.metadata[1] air_supply after drowning so post-respawn snapshots do not stay stuck at 0/20", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  const source = rawEvents();
  await source.subscribe(adapter);
  const initialized = adapter.initialize();
  const bot = transport.bots[0];
  const metadata: unknown[] = [0, 300];
  Object.assign(bot, {
    health: 20,
    food: 20,
    oxygenLevel: 20,
    entity: {
      id: 1,
      position: { x: -80.5, y: 35, z: 209.5 },
      eyeHeight: 1.62,
      onGround: true,
      metadata,
    },
  });
  bot.emit("spawn");
  await initialized;

  // Drown: server updates slot 1 (air_supply) to -20 and oxygenLevel to 0, then player dies.
  metadata[1] = -20;
  Object.assign(bot, { health: 0, oxygenLevel: 0 });
  bot.emit("death");

  const drownDeath = source.events.find((e) => e.facts.type === "player.death");
  assert.equal(drownDeath?.facts.type === "player.death" ? drownDeath.facts.oxygen : null, 0);

  // Respawn on dry land: server creates a fresh ServerPlayer at default airSupply=300
  // and omits unchanged default slot 1 from entity_metadata packets.
  Object.assign(bot, {
    health: 20,
    food: 20,
    entity: {
      ...(bot.entity as Record<string, unknown>),
      position: { x: -80.5, y: 72, z: 142.5 },
      metadata,
    },
  });
  bot.emit("respawn");

  const snap = adapter.captureSnapshot();
  const oxyObs = snap.observations.find((o) => o.key === "self.oxygen");
  const statusObs = snap.observations.find((o) => o.key === "self.status_summary");
  assert.equal(
    oxyObs?.value?.type === "number" ? oxyObs.value.value : null,
    20,
    "self.oxygen must reset to 20/20 after respawn without needing eye submersion"
  );
  assert.match(
    statusObs?.value?.type === "string" ? statusObs.value.value : "",
    /oxygen=20\/20/
  );

  // Subsequent dry-land health damage (e.g. in_wall) must not report stale oxygen 0/20.
  Object.assign(bot, { health: 18 });
  bot.emit("health");
  const healthEvents = source.events.filter((e) => e.facts.type === "player.health_changed");
  const lastHealthEvent = healthEvents[healthEvents.length - 1];
  assert.equal(
    lastHealthEvent?.facts.type === "player.health_changed" ? lastHealthEvent.facts.oxygen : undefined,
    undefined
  );

  const closing = adapter.shutdown();
  bot.emit("end");
  await closing;
});

test("cross-dimension player.respawn survives dimension transition while non-respawn actions and disconnects still abort (INC-054)", async () => {
  const {
    createActionAdapter,
    createActionTransport,
    startActionAdapter,
  } = await import("./fixtures/action-owner.ts");

  // Case 1: Death in the_nether -> respawn crosses into overworld (game fires before health=20)
  {
    const transport = createActionTransport({ dimension: "the_nether" });
    const adapter = createActionAdapter(transport);
    const source = rawEvents();
    await source.subscribe(adapter);
    const bot = await startActionAdapter(adapter, transport);
    try {
      const epochBefore = adapter.captureSnapshot().sourceEpoch;
      bot.isAlive = false;
      bot.health = 0;
      bot.emit("death");
      bot.failRespawn = true;
      const origRespawn = bot.respawn.bind(bot);
      bot.respawn = () => {
        origRespawn();
        // Mirror real MC 1.20.1 Nether->Overworld respawn packet ordering:
        // 1) packet_respawn triggers `game` dimension change while health is still 0.
        setTimeout(() => {
          bot.game.dimension = "overworld";
          bot.emit("game");
        }, 15);
        // 2) update_health + respawn arrive ~25ms later with recovered health=20 at Overworld bed.
        setTimeout(() => {
          bot.entity.position = { x: 78.5, y: 67, z: -237.5 };
          bot.isAlive = true;
          bot.health = 20;
          bot.emit("respawn");
          bot.emit("spawn");
        }, 40);
      };

      const receipt = await adapter.actions.respawn!({ timeoutMs: 2_000 });
      assert.equal(receipt.status, "completed", `expected completed respawn, got: ${receipt.status} (${receipt.stopReason}) ${receipt.summary}`);
      assert.equal(receipt.observedOutcome, "confirmed");
      assert.equal(receipt.stopReason, null);
      assert.match(receipt.summary, /respawn confirmed \(health=20 at \(78\.5,67\.0,-237\.5\)\)/);
      assert.equal(
        adapter.readActionDiagnostics().filter((d) => d.kind === "environment_changed_during_action").length,
        0,
        "expected cross-dimension respawn must not record environment_changed_during_action"
      );
      const dimEvent = source.events.find((e) => e.facts.type === "connection.dimension_changed");
      assert.ok(dimEvent && dimEvent.facts.type === "connection.dimension_changed", "connection.dimension_changed must still be recorded");
      assert.equal(dimEvent.facts.from, "the_nether");
      assert.equal(dimEvent.facts.to, "overworld");
      assert.ok(
        adapter.captureSnapshot().sourceEpoch > epochBefore,
        "dimension transition must still rotate sourceEpoch"
      );
    } finally {
      const closing = adapter.shutdown();
      bot.emit("end");
      await closing;
    }
  }

  // Case 2: Negative safety — non-respawn action (pressKeys) still aborts on dimension change
  {
    const transport = createActionTransport({ dimension: "the_nether" });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    try {
      const running = adapter.actions.pressKeys({
        keys: { forward: true },
        durationMs: 500,
        timeoutMs: 2_000,
      });
      setTimeout(() => {
        bot.game.dimension = "overworld";
        bot.emit("game");
      }, 25);
      const receipt = await running;
      assert.equal(receipt.stopReason, "environment_changed");
      assert.ok(
        adapter.readActionDiagnostics().some((d) => d.kind === "environment_changed_during_action"),
        "non-respawn action must still record environment_changed_during_action on dimension change"
      );
    } finally {
      const closing = adapter.shutdown();
      bot.emit("end");
      await closing;
    }
  }

  // Case 3: Negative safety — connection loss during respawn still aborts with connection_lost
  {
    const transport = createActionTransport({ dimension: "the_nether" });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    try {
      bot.isAlive = false;
      bot.health = 0;
      bot.emit("death");
      bot.failRespawn = true;
      const running = adapter.actions.respawn!({ timeoutMs: 2_000 });
      setTimeout(() => {
        bot.emit("end", "socketClosed");
      }, 25);
      const receipt = await running;
      assert.equal(receipt.status, "cancelled");
      assert.equal(receipt.stopReason, "connection_lost");
    } finally {
      await adapter.shutdown();
    }
  }
});

test("entity.approached detects unoccluded aerial ghasts up to 64 blocks while respecting occlusion and non-ghast bounds", async (t) => {
  for (const tc of [
    {
      label: "unoccluded ghast at 55 blocks emits entity.approached",
      entity: { id: 91, name: "ghast", type: "hostile", position: { x: 44.5, y: 97, z: 0.5 }, height: 4 },
      occluded: false,
      expectEmitted: true,
    },
    {
      label: "occluded ghast behind solid cover does not emit",
      entity: { id: 92, name: "ghast", type: "hostile", position: { x: 44.5, y: 97, z: 0.5 }, height: 4 },
      occluded: true,
      expectEmitted: false,
    },
    {
      label: "ghast beyond 64 blocks (70 blocks) does not emit",
      entity: { id: 93, name: "ghast", type: "hostile", position: { x: 70.5, y: 64, z: 0.5 }, height: 4 },
      occluded: false,
      expectEmitted: false,
    },
    {
      label: "non-ghast hostile at 40 blocks does not emit",
      entity: { id: 94, name: "zombie", type: "hostile", position: { x: 40.5, y: 64, z: 0.5 }, height: 1.95 },
      occluded: false,
      expectEmitted: false,
    },
  ]) {
    await t.test(tc.label, async () => {
      const transport = createTransport();
      const adapter = createAdapter(transport, { now: () => NOW });
      const source = rawEvents();
      await source.subscribe(adapter);
      await start(adapter, transport);
      const bot = transport.bots[0];
      Object.assign(bot, {
        entity: { id: 1, position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62 },
        entities: { [tc.entity.id]: tc.entity },
        blockAt: (pos: { x: number; y: number; z: number }) => {
          const y = Math.floor(pos.y);
          return tc.occluded && y === 67 ? { name: "cobblestone" } : { name: "air" };
        },
      });
      bot.emit("entityMoved", tc.entity);
      const approached = source.events.filter((e) => e.facts.type === "entity.approached");
      assert.equal(approached.length === 1, tc.expectEmitted, tc.label);
      if (tc.expectEmitted) {
        assert.equal(approached[0]?.facts.entityName, "ghast");
      }
      const closing = adapter.shutdown();
      bot.emit("end", "client");
      await closing;
    });
  }

  await t.test("ghast moving beyond 72 blocks clears hysteresis and re-emits on re-approach", async () => {
    const transport = createTransport();
    const adapter = createAdapter(transport, { now: () => NOW });
    const source = rawEvents();
    await source.subscribe(adapter);
    await start(adapter, transport);
    const bot = transport.bots[0];
    const ghast = { id: 95, name: "ghast", type: "hostile", position: { x: 44.5, y: 97, z: 0.5 }, height: 4 };
    Object.assign(bot, {
      entity: { id: 1, position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62 },
      entities: { [ghast.id]: ghast },
      blockAt: () => ({ name: "air" }),
    });
    bot.emit("entityMoved", ghast);
    assert.equal(source.events.filter((e) => e.facts.type === "entity.approached").length, 1);
    // Moving past exit radius (>72 blocks) must clear tracked state even within cooldown.
    ghast.position = { x: 80.5, y: 64, z: 0.5 };
    bot.emit("entityMoved", ghast);
    // Re-entering <=64 blocks immediately emits again because exit cleanup cleared hysteresis.
    ghast.position = { x: 44.5, y: 97, z: 0.5 };
    bot.emit("entityMoved", ghast);
    assert.equal(source.events.filter((e) => e.facts.type === "entity.approached").length, 2);
    const closing = adapter.shutdown();
    bot.emit("end", "client");
    await closing;
  });
});

test("player.death records observed Overworld local light facts and omits light outside Overworld or when unreadable", async () => {
  const cases = [
    {
      label: "enclosed Overworld cave at night reports light=0/15 (block=0, sky=0) independent of night",
      dimension: "overworld",
      time: { timeOfDay: 18_000, isDay: false },
      feetBlock: { name: "air", light: 0, skyLight: 0 },
      lastHurtBy: "creeper",
      expectedLight: "light=0/15 (block=0, sky=0)",
    },
    {
      label: "surface Overworld at night reports effective light with night tag",
      dimension: "overworld",
      time: { timeOfDay: 18_000, isDay: false },
      feetBlock: { name: "air", light: 0, skyLight: 15 },
      lastHurtBy: "skeleton",
      expectedLight: "light=4/15 (block=0, sky=15, night)",
    },
    {
      label: "Nether omits Overworld light fact",
      dimension: "the_nether",
      time: { timeOfDay: 18_000, isDay: false },
      feetBlock: { name: "air", light: 0, skyLight: 0 },
      lastHurtBy: "blaze",
      expectedLight: undefined,
    },
    {
      label: "throwing blockAt omits light fact without failing death capture",
      dimension: "overworld",
      time: { timeOfDay: 6_000, isDay: true },
      feetBlock: "throw" as const,
      lastHurtBy: "zombie",
      expectedLight: undefined,
    },
  ] as const;

  for (const tc of cases) {
    let clockMs = NOW;
    const transport = createTransport();
    const adapter = createAdapter(transport, { now: () => clockMs });
    const source = rawEvents();
    await source.subscribe(adapter);
    await start(adapter, transport);
    const bot = transport.bots[0];
    const slots: Array<Record<string, unknown> | null> = Array.from({ length: 46 }, () => null);
    slots[36] = { name: "iron_sword", count: 1, maxDurability: 250, stackSize: 1 };
    Object.assign(bot, {
      health: 4,
      food: 20,
      oxygenLevel: 20,
      game: { dimension: tc.dimension },
      time: tc.time,
      entity: { id: 1, position: { x: 12.4, y: 41.0, z: -8.6 }, eyeHeight: 1.62 },
      inventory: { ...bot.inventory, slots },
      blockAt: () => {
        if (tc.feetBlock === "throw") throw new Error("unloaded chunk");
        return tc.feetBlock;
      },
    });
    // Trigger dimension sync before death if non-overworld.
    if (tc.dimension !== "overworld") {
      bot.emit("game");
    }
    bot.emit("entityHurt", bot.entity, { id: 77, name: tc.lastHurtBy });
    clockMs += 1_000;
    bot.emit("death");

    const death = source.events.find((e) => e.facts.type === "player.death");
    assert.ok(death && death.facts.type === "player.death", tc.label);
    assert.equal(death.facts.light, tc.expectedLight, tc.label);
    const normalizer = adapter.createEventNormalizer("session-light");
    const signal = normalizer.normalize(death);
    assert.ok(signal && !Array.isArray(signal), tc.label);
    if (tc.expectedLight !== undefined) {
      assert.ok(signal.summary.includes(tc.expectedLight), `${tc.label}: ${signal.summary}`);
      // Light fact must appear before pre_death_inventory so 120-char setback summaries retain it.
      const lightIndex = signal.summary.indexOf(tc.expectedLight);
      const invIndex = signal.summary.indexOf("pre_death_inventory=");
      assert.ok(lightIndex >= 0 && invIndex > lightIndex, `${tc.label}: light before inventory`);
    } else {
      assert.doesNotMatch(signal.summary, /light=/, tc.label);
    }

    const closing = adapter.shutdown();
    bot.emit("end", "client");
    await closing;
  }
});
