import assert from "node:assert/strict";
import test from "node:test";

import {
  createInMemoryEventQueue,
  createSessionEventBinding,
  normalizeGameSignal,
  type GameSignal,
  type PublishResult,
  type SessionEventDiagnostic,
} from "@ludensagent/core/events";

import {
  createMinecraftEventNormalizer,
  createMinecraftEventSource,
  minecraftEntityFact,
  type MinecraftEventFacts,
  type MinecraftRawEvent,
} from "../src/events/source.ts";

const SOURCE_ID = "minecraft-mineflayer";
const GAME_ID = "minecraft";
const SESSION_ID = "session-1";

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

const FACT_CASES: ReadonlyArray<{
  readonly facts: MinecraftEventFacts;
  readonly summary: string;
  readonly urgency: string;
  readonly coalesceKey?: string;
}> = [
  {
    facts: {
      type: "connection.spawned",
      username: "Curio",
      dimension: "overworld",
      gameVersion: "1.20.1",
    },
    summary: "player Curio spawned in overworld",
    urgency: "low",
  },
  {
    facts: {
      type: "connection.spawned",
      username: null,
      dimension: "the_nether",
      gameVersion: null,
    },
    summary: "player spawned in the_nether",
    urgency: "low",
  },
  {
    facts: { type: "connection.ended", reason: null },
    summary: "connection ended",
    urgency: "high",
  },
  {
    facts: { type: "connection.ended", reason: "socket closed" },
    summary: "connection ended: socket closed",
    urgency: "high",
  },
  {
    facts: { type: "connection.kicked", reason: "whitelist" },
    summary: "connection kicked: whitelist",
    urgency: "high",
  },
  {
    facts: { type: "connection.dimension_changed", from: "overworld", to: "the_nether" },
    summary: "dimension changed from overworld to the_nether",
    urgency: "normal",
  },
  {
    facts: {
      type: "entity.spawned",
      entity: {
        entityId: "7",
        name: "zombie",
        type: "hostile",
        position: { x: 1, y: 64, z: 0 },
        distance: 2.83,
      },
    },
    summary: "zombie appeared 2.8 blocks away",
    urgency: "low",
  },
  {
    facts: {
      type: "entity.spawned",
      entity: { entityId: "7", name: null, type: null, position: null, distance: null },
    },
    summary: "entity 7 appeared",
    urgency: "low",
  },
  {
    facts: {
      type: "entity.removed",
      entity: { entityId: "7", name: "zombie", type: "hostile", position: null, distance: null },
    },
    summary: "zombie is no longer tracked by the client",
    urgency: "low",
  },
  {
    facts: {
      type: "player.health_changed",
      health: 14,
      food: 18,
      previousHealth: 20,
      previousFood: 18,
    },
    summary: "player health changed from 20 to 14",
    urgency: "normal",
    coalesceKey: "player.health_decreased",
  },
  {
    facts: {
      type: "player.health_changed",
      health: 6,
      food: 18,
      previousHealth: 8,
      previousFood: 18,
    },
    summary: "player health changed from 8 to 6",
    urgency: "high",
    coalesceKey: "player.health_decreased",
  },
  {
    facts: {
      type: "player.health_changed",
      health: 16,
      food: 18,
      previousHealth: 14,
      previousFood: 18,
    },
    summary: "player health changed from 14 to 16",
    urgency: "low",
    coalesceKey: "player.health_increased",
  },
  {
    facts: {
      type: "player.health_changed",
      health: 12,
      food: 18,
      previousHealth: 14,
      previousFood: 18,
      oxygen: 0,
      previousOxygen: 0,
    },
    summary: "player health changed from 14 to 12 (oxygen 0/20)",
    urgency: "high",
    coalesceKey: "player.health_decreased",
  },
  {
    facts: {
      type: "player.health_changed",
      health: 20,
      food: 18,
      previousHealth: 20,
      previousFood: 18,
      oxygen: 8,
      previousOxygen: 10,
    },
    summary: "player oxygen dropped from 10 to 8/20",
    urgency: "high",
    coalesceKey: "player.oxygen_low",
  },
  {
    facts: {
      type: "player.health_changed",
      health: 20,
      food: 18,
      previousHealth: 20,
      previousFood: 18,
      oxygen: 15,
      previousOxygen: 16,
    },
    summary: "player health is 20",
    urgency: "normal",
  },
  {
    facts: {
      type: "player.health_changed",
      health: 20,
      food: 12,
      previousHealth: 20,
      previousFood: 18,
    },
    summary: "player food changed from 18 to 12",
    urgency: "normal",
    coalesceKey: "player.food_changed",
  },
  {
    facts: {
      type: "player.health_changed",
      health: 20,
      food: null,
      previousHealth: 20,
      previousFood: null,
    },
    summary: "player health is 20",
    urgency: "normal",
  },
  {
    facts: {
      type: "player.health_changed",
      health: null,
      food: 18,
      previousHealth: null,
      previousFood: null,
    },
    summary: "player food is 18",
    urgency: "normal",
  },
  {
    facts: {
      type: "player.health_changed",
      health: null,
      food: null,
      previousHealth: null,
      previousFood: null,
    },
    summary: "player health update had no reported values",
    urgency: "normal",
  },
  {
    facts: { type: "player.hurt", health: 16, sourceEntityId: "9", sourceName: "zombie" },
    summary: "player was hurt by zombie (id=9); health is 16",
    urgency: "high",
  },
  {
    facts: { type: "player.hurt", health: 12, sourceEntityId: "14", sourceName: null },
    summary: "player was hurt by entity id=14; health is 12",
    urgency: "high",
  },
  {
    facts: { type: "player.hurt", health: null, sourceEntityId: null, sourceName: null },
    summary: "player was hurt",
    urgency: "high",
  },
  {
    facts: {
      type: "player.equipment_broken", slot: "chestplate", itemName: "iron_chestplate",
      maxDurability: 240, lastObservedRemainingDurability: 12, enchants: ["protection", "unbreaking"],
    },
    summary: "equipped iron_chestplate in chestplate slot broke (max durability 240, last observed remaining durability 12, enchanted with protection, unbreaking)",
    urgency: "normal",
    coalesceKey: "player.equipment_broken:chestplate:iron_chestplate",
  },
  {
    facts: {
      type: "player.equipment_broken", slot: "boots", itemName: "iron_boots",
      maxDurability: null, lastObservedRemainingDurability: null,
    },
    summary: "equipped iron_boots in boots slot broke",
    urgency: "normal",
    coalesceKey: "player.equipment_broken:boots:iron_boots",
  },
  {
    facts: { type: "player.death" },
    summary: "player died (automatic respawn is disabled; manual respawn is available via player.respawn)",
    urgency: "high",
  },
  {
    facts: { type: "player.respawned", dimension: "overworld" },
    summary: "server respawned player in overworld",
    urgency: "low",
  },
  {
    facts: { type: "chat.message", username: "Alex", text: "hello" },
    summary: "chat from Alex: hello",
    urgency: "normal",
  },
  {
    facts: { type: "chat.message", username: null, text: "x".repeat(600) },
    summary: `chat from unknown: ${"x".repeat(511)}…`,
    urgency: "normal",
  },
];

test("source identity, epoch and sequence are stable and reset on epoch handover", async () => {
  let epoch = 1;
  let now = 1_000;
  const source = createMinecraftEventSource({
    sourceId: SOURCE_ID,
    sourceInstanceId: "owner-1",
    readEpoch: () => epoch,
    now: () => now,
  });
  const received: MinecraftRawEvent[] = [];
  const unsubscribe = await source.subscribe((raw) => {
    received.push(raw as MinecraftRawEvent);
  });

  source.record({
    type: "connection.spawned",
    username: "Curio",
    dimension: "overworld",
    gameVersion: "1.20.1",
  });
  now = 1_001;
  source.record({ type: "player.death" });

  assert.equal(source.id, SOURCE_ID);
  assert.equal(source.capabilities.sourceEpoch, `${SOURCE_ID}:owner-1:epoch:1`);
  assert.equal(source.capabilities.supportsReplay, false);
  assert.equal(source.replay, undefined);
  assert.deepEqual(received[0], {
    sourceId: SOURCE_ID,
    sourceEpoch: `${SOURCE_ID}:owner-1:epoch:1`,
    sourceEventId: `${SOURCE_ID}:owner-1:1:1`,
    sequence: 1,
    receivedAt: 1_000,
    facts: {
      type: "connection.spawned",
      username: "Curio",
      dimension: "overworld",
      gameVersion: "1.20.1",
    },
  });
  assert.equal(received[1]?.sequence, 2);
  assert.equal(received[1]?.receivedAt, 1_001);

  epoch = 2;
  assert.equal(source.capabilities.sourceEpoch, `${SOURCE_ID}:owner-1:epoch:2`);
  source.record({ type: "connection.dimension_changed", from: "overworld", to: "the_nether" });
  assert.equal(received[2]?.sourceEpoch, `${SOURCE_ID}:owner-1:epoch:2`);
  assert.equal(received[2]?.sourceEventId, `${SOURCE_ID}:owner-1:2:1`);
  assert.equal(received[2]?.sequence, 1);

  unsubscribe();
  unsubscribe();
  source.record({ type: "player.death" });
  assert.equal(received.length, 3);
});

test("listener failures are isolated and shutdown releases every subscription", async () => {
  const errors: unknown[] = [];
  const throwingObserver = createMinecraftEventSource({
    sourceId: SOURCE_ID,
    sourceInstanceId: "owner-1",
    readEpoch: () => 1,
    now: () => 1_000,
    onListenerError: () => {
      throw new Error("observer failed");
    },
  });
  await throwingObserver.subscribe(() => {
    throw new Error("listener failed");
  });
  throwingObserver.record({ type: "player.death" });
  await assert.rejects(
    throwingObserver.subscribe(null as unknown as (raw: unknown) => void),
    TypeError
  );

  const source = createMinecraftEventSource({
    sourceId: SOURCE_ID,
    sourceInstanceId: "owner-1",
    readEpoch: () => 1,
    now: () => 1_000,
    onListenerError: (error) => errors.push(error),
  });
  const received: unknown[] = [];
  await source.subscribe(() => {
    throw new Error("sync listener failed");
  });
  await source.subscribe(() => Promise.reject(new Error("async listener failed")));
  const unsubscribe = await source.subscribe((raw) => {
    received.push(raw);
  });

  source.record({ type: "player.death" });
  await nextTurn();
  assert.equal(received.length, 1);
  assert.equal(errors.length, 2);
  assert.match(String(errors[0]), /sync listener failed/);
  assert.match(String(errors[1]), /async listener failed/);

  unsubscribe();
  source.shutdown();
  assert.equal(source.isShutdown(), true);
  source.record({ type: "player.death" });
  const late = await source.subscribe(() => {
    throw new Error("must not receive events after shutdown");
  });
  late();
  assert.equal(received.length, 1);
});

test("unsubscribe during dispatch prevents later delivery to the removed listener", async () => {
  const source = createMinecraftEventSource({
    sourceId: SOURCE_ID,
    sourceInstanceId: "owner-1",
    readEpoch: () => 1,
    now: () => 1_000,
  });
  let secondReceived = 0;
  let unsubscribeSecond: () => void = () => undefined;
  await source.subscribe(() => {
    unsubscribeSecond();
  });
  unsubscribeSecond = await source.subscribe(() => {
    secondReceived += 1;
  });
  source.record({ type: "player.death" });
  assert.equal(secondReceived, 0);
  source.shutdown();
});

test("the normalizer binds the trusted session and maps every fact type", async () => {
  let epoch = 1;
  const source = createMinecraftEventSource({
    sourceId: SOURCE_ID,
    sourceInstanceId: "owner-1",
    readEpoch: () => epoch,
    now: () => 5_000,
  });
  const raws: MinecraftRawEvent[] = [];
  await source.subscribe((raw) => {
    raws.push(raw as MinecraftRawEvent);
  });
  for (const entry of FACT_CASES) source.record(entry.facts);

  const normalizer = createMinecraftEventNormalizer({
    sourceId: SOURCE_ID,
    gameId: GAME_ID,
    sessionId: SESSION_ID,
  });
  const breakQueue = createInMemoryEventQueue({ coalesceUnkeyedByType: {} });
  for (const [index, entry] of FACT_CASES.entries()) {
    const signal = normalizer.normalize(raws[index]);
    assert.ok(signal && !Array.isArray(signal));
    assert.equal(signal.sessionId, SESSION_ID);
    assert.equal(signal.gameId, GAME_ID);
    assert.equal(signal.source, SOURCE_ID);
    assert.equal(signal.type, entry.facts.type);
    assert.equal(signal.category, entry.facts.type.split(".")[0]);
    assert.equal(signal.summary, entry.summary);
    assert.equal(signal.urgency, entry.urgency);
    if (entry.facts.type === "player.equipment_broken") {
      assert.deepEqual(signal.payload, entry.facts);
      await breakQueue.enqueue(normalizeGameSignal(signal));
    }
    assert.equal(signal.timestamp, 5_000);
    assert.equal(signal.sourceEpoch, `${SOURCE_ID}:owner-1:epoch:1`);
    assert.equal(signal.sequence, index + 1);
    assert.equal(
      signal.handlingHint,
      entry.urgency === "high" ? "fast_wakeup" : "passive"
    );
    assert.equal(
      signal.coalesceKey,
      entry.coalesceKey ??
        (entry.facts.type === "player.hurt" ? "player.hurt" : undefined)
    );
    assert.equal(signal.evidence?.source, "game_event");
    assert.equal(signal.environmentBindingId, undefined);
  }
  assert.equal(await breakQueue.size(SESSION_ID), 2, "both pieces breaking in the same hit stay observable");

  const signal = normalizer.normalize(raws[0]);
  assert.ok(signal && !Array.isArray(signal));
  assert.deepEqual(signal.payload, FACT_CASES[0]?.facts);
  const chat = normalizer.normalize(raws[raws.length - 1]);
  assert.ok(chat && !Array.isArray(chat));
  assert.equal(
    (chat.payload as { text: string }).text,
    `${"x".repeat(511)}…`
  );
});

test("the normalizer rejects malformed identity and unknown facts", () => {
  const normalizer = createMinecraftEventNormalizer({
    sourceId: SOURCE_ID,
    gameId: GAME_ID,
    sessionId: SESSION_ID,
  });
  const valid: MinecraftRawEvent = {
    sourceId: SOURCE_ID,
    sourceEpoch: `${SOURCE_ID}:owner-1:epoch:1`,
    sourceEventId: `${SOURCE_ID}:owner-1:1:1`,
    sequence: 1,
    receivedAt: 5_000,
    facts: { type: "player.death" },
  };
  assert.ok(normalizer.normalize(valid));
  const broken = {
    type: "player.equipment_broken", slot: "helmet", itemName: "iron_helmet",
    maxDurability: 165, lastObservedRemainingDurability: 1,
  };
  for (const invalid of [
    { slot: "hotbar" }, { itemName: "" }, { itemName: 7 },
    { maxDurability: undefined }, { maxDurability: 0 }, { maxDurability: Infinity },
    { lastObservedRemainingDurability: undefined }, { lastObservedRemainingDurability: -1 },
    { lastObservedRemainingDurability: 166 }, { enchants: "protection" }, { enchants: [1] },
  ]) {
    assert.equal(normalizer.normalize({ ...valid, facts: { ...broken, ...invalid } }), null);
  }
  for (const raw of [
    null,
    {},
    { ...valid, sourceId: "other-source" },
    { ...valid, sourceEpoch: "" },
    { ...valid, sourceEventId: "" },
    { ...valid, sequence: 0 },
    { ...valid, sequence: 1.5 },
    { ...valid, receivedAt: Number.NaN },
    { ...valid, facts: null },
    { ...valid, facts: { type: "unknown.event" } },
    { ...valid, facts: { type: "connection.spawned", username: null, gameVersion: null } },
    { ...valid, facts: { type: "connection.ended", reason: 5 } },
    { ...valid, facts: { type: "connection.kicked", reason: 5 } },
    { ...valid, facts: { type: "connection.dimension_changed", from: "overworld" } },
    { ...valid, facts: { type: "entity.spawned", entity: null } },
    { ...valid, facts: { type: "entity.spawned", entity: { entityId: "1" } } },
    {
      ...valid,
      facts: {
        type: "entity.spawned",
        entity: {
          entityId: "1",
          name: null,
          type: null,
          position: { x: 1 },
          distance: null,
        },
      },
    },
    {
      ...valid,
      facts: {
        type: "player.health_changed",
        health: "20",
        food: 20,
        previousHealth: null,
        previousFood: null,
      },
    },
    {
      ...valid,
      facts: { type: "player.hurt", health: 1, sourceEntityId: null, sourceName: 5 },
    },
    { ...valid, facts: { type: "player.respawned", dimension: 5 } },
    { ...valid, facts: { type: "chat.message", username: null, text: 5 } },
  ]) {
    assert.equal(normalizer.normalize(raw), null);
  }
  assert.ok(
    normalizer.normalize({
      ...valid,
      facts: {
        type: "entity.spawned",
        entity: { entityId: "1", name: null, type: null, position: null, distance: null },
      },
    })
  );

  assert.throws(
    () => createMinecraftEventNormalizer({ sourceId: SOURCE_ID, gameId: GAME_ID, sessionId: "" }),
    TypeError
  );
  assert.throws(
    () => createMinecraftEventNormalizer({ sourceId: "", gameId: GAME_ID, sessionId: SESSION_ID }),
    TypeError
  );
  assert.throws(
    () => createMinecraftEventNormalizer({ sourceId: SOURCE_ID, gameId: "", sessionId: SESSION_ID }),
    TypeError
  );
  assert.throws(
    () =>
      createMinecraftEventSource({
        sourceId: "",
        sourceInstanceId: "owner-1",
        readEpoch: () => 1,
        now: () => 1,
      }),
    TypeError
  );
  assert.throws(
    () =>
      createMinecraftEventSource({
        sourceId: SOURCE_ID,
        sourceInstanceId: "",
        readEpoch: () => 1,
        now: () => 1,
      }),
    TypeError
  );
});

test("SDK entities are reduced to bounded facts without a visibility claim", () => {
  assert.equal(minecraftEntityFact(null, null), null);
  assert.equal(minecraftEntityFact({}, null), null);
  assert.equal(minecraftEntityFact({ id: 1.5 }, null), null);
  assert.deepEqual(
    minecraftEntityFact(
      {
        id: 7,
        name: "zombie",
        type: "hostile",
        position: { x: 3, y: 64, z: 4 },
      },
      { x: 0, y: 64, z: 0 }
    ),
    {
      entityId: "7",
      name: "zombie",
      type: "hostile",
      position: { x: 3, y: 64, z: 4 },
      distance: 5,
    }
  );
  assert.deepEqual(minecraftEntityFact({ id: 7, position: { x: 1 } }, null), {
    entityId: "7",
    name: null,
    type: null,
    position: null,
    distance: null,
  });
});

test("Core session binding accepts the current epoch and rejects a stale handover until reconnect", async () => {
  let epoch = 1;
  const source = createMinecraftEventSource({
    sourceId: SOURCE_ID,
    sourceInstanceId: "owner-1",
    readEpoch: () => epoch,
    now: () => 5_000,
  });
  const normalizer = createMinecraftEventNormalizer({
    sourceId: SOURCE_ID,
    gameId: GAME_ID,
    sessionId: SESSION_ID,
  });
  const published: GameSignal[] = [];
  const diagnostics: SessionEventDiagnostic[] = [];
  const publisher = {
    async publishSignal(signal: GameSignal): Promise<PublishResult> {
      published.push(signal);
      return {
        eventId: signal.id,
        accepted: true,
        duplicate: false,
        queueSize: published.length,
      };
    },
  };
  const binding = createSessionEventBinding({
    sessionId: SESSION_ID,
    source,
    normalizer,
    publisher,
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  });

  await binding.start();
  source.record({ type: "player.death" });
  await nextTurn();
  assert.equal(published.length, 1);
  assert.equal(binding.currentEpoch(), `${SOURCE_ID}:owner-1:epoch:1`);

  epoch = 2;
  source.record({ type: "player.respawned", dimension: "overworld" });
  await nextTurn();
  assert.equal(published.length, 1);
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.kind),
    ["stale_epoch"]
  );

  await binding.reconnect();
  source.record({ type: "player.respawned", dimension: "overworld" });
  await nextTurn();
  assert.equal(published.length, 2);
  assert.equal(binding.currentEpoch(), `${SOURCE_ID}:owner-1:epoch:2`);
  assert.equal(published[1]?.sourceEpoch, `${SOURCE_ID}:owner-1:epoch:2`);
  assert.equal(published[1]?.sequence, 2);

  await binding.dispose();
  assert.equal(source.isShutdown(), false, "Session dispose must not close the shared source");
});

test("damage urgency preserves hurt and health transition signals", async (t) => {
  const cases: ReadonlyArray<{
    label: string;
    damageType: string | null;
    health?: number | null;
    previousHealth?: number;
    sourceEntityId?: string;
    sourceName?: string;
    directSourceName?: string;
    oxygen?: number;
    previousOxygen?: number;
    expected: readonly ["normal" | "high", "low" | "normal" | "high"];
    expectedHealthCoalesceKey?: string;
    summaries?: readonly [string, string];
  }> = [
    { label: "one HP fall without attribution", damageType: "fall", expected: ["normal", "normal"] },
    {
      label: "namespaced fall preserves both reports",
      damageType: "minecraft:fall",
      expected: ["normal", "normal"],
      summaries: [
        "player was hurt by fall (environmental, no attacker); health is 19",
        "player health changed from 20 to 19 (by fall (environmental, no attacker))",
      ],
    },
    { label: "sweet berry bush chip", damageType: "sweet_berry_bush", expected: ["normal", "normal"] },
    { label: "cactus chip", damageType: "cactus", expected: ["normal", "normal"] },
    { label: "stalagmite chip", damageType: "stalagmite", expected: ["normal", "normal"] },
    { label: "elytra wall chip", damageType: "fly_into_wall", expected: ["normal", "normal"] },
    { label: "one heart from full health", damageType: "fall", health: 18, expected: ["normal", "normal"] },
    { label: "one heart ends at 15 HP", damageType: "fall", previousHealth: 17, health: 15, expected: ["normal", "normal"] },
    { label: "larger fall with 16 HP remaining", damageType: "fall", health: 16, expected: ["normal", "normal"] },
    { label: "chip takes health below 15 HP", damageType: "fall", previousHealth: 16, health: 14.5, expected: ["high", "normal"] },
    { label: "attacker ID accompanies fall damage", damageType: "fall", sourceEntityId: "7", expected: ["high", "normal"] },
    { label: "attacker name accompanies fall damage", damageType: "fall", sourceName: "zombie", expected: ["high", "normal"] },
    { label: "direct source accompanies fall damage", damageType: "fall", directSourceName: "arrow", expected: ["high", "normal"] },
    { label: "no known damage type", damageType: null, expected: ["high", "normal"] },
    { label: "fall with unknown health", damageType: "fall", health: null, expected: ["high", "normal"] },
    { label: "oxygen already at six during fall chip", damageType: "fall", oxygen: 6, previousOxygen: 6, expected: ["normal", "high"] },
    { label: "oxygen drops to seven during fall chip", damageType: "fall", oxygen: 7, previousOxygen: 8, expected: ["normal", "normal"] },
    {
      label: "healing with stale damage context",
      damageType: "fall",
      previousHealth: 18,
      expected: ["normal", "low"],
      expectedHealthCoalesceKey: "player.health_increased",
    },
    {
      label: "healing as oxygen drops to ten",
      damageType: "fall",
      previousHealth: 18,
      health: 19,
      previousOxygen: 11,
      oxygen: 10,
      expected: ["normal", "high"],
      expectedHealthCoalesceKey: "player.oxygen_low",
    },
    { label: "on_fire tick at 19 HP without attacker", damageType: "on_fire", health: 19, expected: ["normal", "normal"] },
    { label: "on_fire tick at 12 HP boundary without attacker", damageType: "minecraft:on_fire", previousHealth: 13, health: 12, expected: ["normal", "normal"] },
    { label: "on_fire tick below 12 HP escalates hurt", damageType: "on_fire", previousHealth: 12.5, health: 11.5, expected: ["high", "normal"] },
    { label: "on_fire tick at critical 6 HP escalates both", damageType: "on_fire", previousHealth: 7, health: 6, expected: ["high", "high"] },
    { label: "on_fire with attacker stays high hurt", damageType: "on_fire", health: 16, sourceName: "blaze", expected: ["high", "normal"] },
    ...["lava", "in_fire", "drown", "starve", "in_wall", "unknown_damage"].map((damageType) => ({
      label: `one HP from ${damageType}`,
      damageType,
      expected: ["high", "normal"] as const,
    })),
    { label: "critical health drop from lava escalates both", damageType: "lava", previousHealth: 8, health: 6, expected: ["high", "high"] },
  ];
  const source = createMinecraftEventSource({
    sourceId: SOURCE_ID,
    sourceInstanceId: "owner-chip",
    readEpoch: () => 1,
    now: () => 10_000,
  });
  t.after(() => source.shutdown());
  const raws: unknown[] = [];
  await source.subscribe((raw) => { raws.push(raw); });
  const normalizer = createMinecraftEventNormalizer({
    sourceId: SOURCE_ID,
    gameId: GAME_ID,
    sessionId: SESSION_ID,
  });

  for (const row of cases) {
    await t.test(row.label, () => {
      const {
        health = 19,
        previousHealth = 20,
        damageType,
        sourceEntityId = null,
        sourceName = null,
        directSourceName,
        oxygen,
        previousOxygen,
      } = row;
      const hurt = { type: "player.hurt", health, damageType, sourceEntityId, sourceName, directSourceName } as const;
      const changed = {
        type: "player.health_changed",
        health, previousHealth, food: 16, previousFood: 16, damageType,
        damageSourceEntityId: sourceEntityId,
        damageSourceName: sourceName,
        directSourceName, oxygen, previousOxygen,
      } as const;
      source.record(hurt);
      source.record(changed);
      const signals = raws.splice(0, 2).map((raw) => normalizer.normalize(raw));
      assert.equal(signals.length, 2);
      assert.equal(raws.length, 0);
      const [hurtSignal, healthSignal] = signals;
      assert.ok(hurtSignal && !Array.isArray(hurtSignal));
      assert.ok(healthSignal && !Array.isArray(healthSignal));
      assert.equal(hurtSignal.type, "player.hurt");
      assert.equal(healthSignal.type, "player.health_changed");
      assert.deepEqual([hurtSignal.urgency, healthSignal.urgency], row.expected);
      assert.deepEqual(
        [hurtSignal.handlingHint, healthSignal.handlingHint],
        row.expected.map((urgency) => urgency === "high" ? "fast_wakeup" : "passive")
      );
      assert.equal(hurtSignal.coalesceKey, "player.hurt");
      assert.equal(
        healthSignal.coalesceKey,
        row.expectedHealthCoalesceKey ?? (health !== null && health < previousHealth ? "player.health_decreased" : undefined)
      );
      assert.deepEqual(hurtSignal.payload, { ...hurt, cause: damageType, entityId: sourceEntityId });
      assert.deepEqual(healthSignal.payload, {
        ...changed, cause: damageType, sourceName, sourceEntityId, entityId: sourceEntityId,
      });
      if (row.summaries !== undefined) {
        assert.deepEqual([hurtSignal.summary, healthSignal.summary], row.summaries);
        for (const signal of [hurtSignal, healthSignal]) {
          assert.equal(signal.sourceEpoch, `${SOURCE_ID}:owner-chip:epoch:1`);
          assert.equal(signal.sourceEventId, `${SOURCE_ID}:owner-chip:1:${signal.sequence}`);
          assert.deepEqual(signal.evidence, { source: "game_event", observedAt: 10_000 });
        }
      }
    });
  }
});

test("INC-047: player.hurt and player.health_changed attribute environmental and entity damage causes clearly", () => {
  const normalizer = createMinecraftEventNormalizer({
    sourceId: SOURCE_ID,
    gameId: GAME_ID,
    sessionId: SESSION_ID,
  });
  let seq = 0;
  const normalizeFacts = (facts: Parameters<ReturnType<typeof createMinecraftEventSource>["record"]>[0]) => {
    seq += 1;
    const raw = {
      sourceId: SOURCE_ID,
      sourceEpoch: `${SOURCE_ID}:owner-dmg:epoch:1`,
      sourceEventId: `${SOURCE_ID}:owner-dmg:1:${seq}`,
      sequence: seq,
      receivedAt: 10_000 + seq,
      facts,
    };
    const out = normalizer.normalize(raw);
    assert.ok(out !== null && !Array.isArray(out));
    return out.summary;
  };

  for (const tc of [
    {
      label: "environmental fall hurt explicitly states no attacker",
      facts: {
        type: "player.hurt" as const,
        health: 14,
        sourceEntityId: null,
        sourceName: null,
        damageType: "fall",
      },
      expected: "player was hurt by fall (environmental, no attacker); health is 14",
    },
    {
      label: "mob_attack hurt includes attacker and cause",
      facts: {
        type: "player.hurt" as const,
        health: 15,
        sourceEntityId: "1234",
        sourceName: "zombie",
        damageType: "mob_attack",
      },
      expected: "player was hurt by zombie (id=1234) [cause=mob_attack]; health is 15",
    },
    {
      label: "skeleton arrow hurt includes shooter, direct projectile, and cause",
      facts: {
        type: "player.hurt" as const,
        health: 12,
        sourceEntityId: "5678",
        sourceName: "skeleton",
        directSourceName: "arrow",
        damageType: "arrow",
      },
      expected: "player was hurt by skeleton (id=5678) via arrow [cause=arrow]; health is 12",
    },
    {
      label: "unattributed arrow hurt reports projectile without inventing mob",
      facts: {
        type: "player.hurt" as const,
        health: 12,
        sourceEntityId: null,
        sourceName: null,
        directSourceName: "arrow",
        damageType: "arrow",
      },
      expected: "player was hurt via arrow [cause=arrow]; health is 12",
    },
    {
      label: "health drop carries environmental drown cause and oxygen",
      facts: {
        type: "player.health_changed" as const,
        health: 10,
        food: 20,
        previousHealth: 12,
        previousFood: 20,
        oxygen: 0,
        previousOxygen: 0,
        damageType: "drown",
      },
      expected: "player health changed from 12 to 10 (by drown (environmental, no attacker); oxygen 0/20)",
    },
    {
      label: "health increase ignores any stale damageType",
      facts: {
        type: "player.health_changed" as const,
        health: 16,
        food: 20,
        previousHealth: 15,
        previousFood: 20,
        damageType: "fall",
      },
      expected: "player health changed from 15 to 16",
    },
  ]) {
    assert.equal(normalizeFacts(tc.facts), tc.expected, tc.label);
  }
});

test("player.hurt and player.health_changed format incoming direction facts and validate direction fields", () => {
  const normalizer = createMinecraftEventNormalizer({
    sourceId: SOURCE_ID,
    gameId: GAME_ID,
    sessionId: SESSION_ID,
  });
  let seq = 0;
  const normalize = (facts: Record<string, unknown>) => {
    seq += 1;
    return normalizer.normalize({
      sourceId: SOURCE_ID,
      sourceEpoch: `${SOURCE_ID}:inst-dir:1`,
      sourceEventId: `${SOURCE_ID}:inst-dir:1:${seq}`,
      sequence: seq,
      receivedAt: 20_000 + seq,
      facts,
    });
  };

  for (const tc of [
    {
      label: "attacker entity with compass, elevation, and distance",
      facts: {
        type: "player.hurt",
        health: 14,
        sourceEntityId: "77",
        sourceName: "skeleton",
        directSourceName: "arrow",
        damageType: "arrow",
        incomingDirection: "NE",
        incomingVerticalDelta: 4,
        sourceDistance: 18.2,
        directionSource: "attacker_entity",
      },
      expected: "player was hurt by skeleton (id=77) via arrow from NE (+4y, ~18.2m) [cause=arrow]; health is 14",
    },
    {
      label: "projectile trajectory with compass only",
      facts: {
        type: "player.hurt",
        health: 10,
        sourceEntityId: "99",
        sourceName: "ghast",
        directSourceName: "fireball",
        damageType: "fireball",
        incomingDirection: "W",
        directionSource: "projectile_trajectory",
      },
      expected: "player was hurt by ghast (id=99) via fireball from W [cause=fireball]; health is 10",
    },
    {
      label: "unattributed non-environmental hurt with hurt_animation direction",
      facts: {
        type: "player.hurt",
        health: 15,
        sourceEntityId: null,
        sourceName: null,
        damageType: "arrow",
        incomingDirection: "SW",
        directionSource: "hurt_animation_yaw",
      },
      expected: "player was hurt from SW [cause=arrow, no attributed attacker entity]; health is 15",
    },
    {
      label: "hurt with only direction and no cause or attacker",
      facts: {
        type: "player.hurt",
        health: 17,
        sourceEntityId: null,
        sourceName: null,
        incomingDirection: "E",
        directionSource: "hurt_animation_yaw",
      },
      expected: "player was hurt from E; health is 17",
    },
    {
      label: "environmental fall suppresses horizontal direction in summary",
      facts: {
        type: "player.hurt",
        health: 16,
        sourceEntityId: null,
        sourceName: null,
        damageType: "fall",
        incomingDirection: "N",
      },
      expected: "player was hurt by fall (environmental, no attacker); health is 16",
    },
    {
      label: "health drop includes incoming direction in qualifier",
      facts: {
        type: "player.health_changed",
        health: 12,
        food: 20,
        previousHealth: 16,
        previousFood: 20,
        damageType: "arrow",
        damageSourceName: "skeleton",
        damageSourceEntityId: "77",
        directSourceName: "arrow",
        incomingDirection: "SE",
        incomingVerticalDelta: -2,
        sourceDistance: 12.5,
        directionSource: "attacker_entity",
      },
      expected: "player health changed from 16 to 12 (by skeleton (id=77) via arrow from SE (-2y, ~12.5m) [cause=arrow])",
    },
  ]) {
    const signal = normalize(tc.facts);
    assert.ok(signal !== null && !Array.isArray(signal), tc.label);
    assert.equal(signal.summary, tc.expected, tc.label);
  }

  // Invalid direction fields must be rejected by the normalizer.
  for (const [label, badFields] of [
    ["invalid compass", { incomingDirection: "UP" }],
    ["negative distance", { sourceDistance: -1 }],
    ["non-finite vertical delta", { incomingVerticalDelta: Number.NaN }],
    ["unknown directionSource", { directionSource: "guess" }],
  ] as const) {
    const res = normalize({
      type: "player.hurt",
      health: 14,
      sourceEntityId: null,
      sourceName: null,
      ...badFields,
    });
    assert.equal(res, null, `expected null for ${label}`);
  }
});

test("food ticks, passive healing, and distant melee approaches coalesce and avoid high-urgency wakeup noise", async (t) => {
  const normalizer = createMinecraftEventNormalizer({
    sourceId: SOURCE_ID,
    gameId: GAME_ID,
    sessionId: SESSION_ID,
  });
  let seq = 0;
  const normalize = (facts: MinecraftEventFacts) => {
    seq += 1;
    const signal = normalizer.normalize({
      sourceId: SOURCE_ID,
      sourceEpoch: `${SOURCE_ID}:owner-noise:epoch:1`,
      sourceEventId: `${SOURCE_ID}:owner-noise:1:${seq}`,
      sequence: seq,
      receivedAt: 30_000 + seq,
      facts,
    });
    assert.ok(signal !== null && !Array.isArray(signal));
    return signal;
  };
  const approachFacts = (
    entityId: string,
    entityName: string,
    distance: number,
    extra: Partial<Extract<MinecraftEventFacts, { readonly type: "entity.approached" }>> = {}
  ): MinecraftEventFacts => ({
    type: "entity.approached",
    entity: {
      entityId,
      name: entityName,
      type: "hostile",
      position: { x: distance, y: 64, z: 0 },
      distance,
    },
    entityId,
    entityName,
    entityType: "hostile",
    distance,
    position: { x: distance, y: 64, z: 0 },
    ...extra,
  });

  const cases: ReadonlyArray<{
    readonly label: string;
    readonly facts: MinecraftEventFacts;
    readonly urgency: string;
    readonly handlingHint: string;
    readonly coalesceKey: string;
  }> = [
    {
      label: "critical food drop to sprint-loss threshold stays high",
      facts: { type: "player.health_changed", health: 20, previousHealth: 20, food: 6, previousFood: 7 },
      urgency: "high",
      handlingHint: "fast_wakeup",
      coalesceKey: "player.food_changed",
    },
    {
      label: "food crossing below natural regen threshold is normal",
      facts: { type: "player.health_changed", health: 20, previousHealth: 20, food: 17, previousFood: 18 },
      urgency: "normal",
      handlingHint: "passive",
      coalesceKey: "player.food_changed",
    },
    {
      label: "routine mid-range food drain is low and coalesced",
      facts: { type: "player.health_changed", health: 20, previousHealth: 20, food: 14, previousFood: 15 },
      urgency: "low",
      handlingHint: "passive",
      coalesceKey: "player.food_changed",
    },
    {
      label: "food restoration after eating is low and coalesced",
      facts: { type: "player.health_changed", health: 20, previousHealth: 20, food: 18, previousFood: 12 },
      urgency: "low",
      handlingHint: "passive",
      coalesceKey: "player.food_changed",
    },
    {
      label: "passive health regeneration tick is low and coalesced",
      facts: { type: "player.health_changed", health: 19, previousHealth: 18, food: 20, previousFood: 20 },
      urgency: "low",
      handlingHint: "passive",
      coalesceKey: "player.health_increased",
    },
    {
      label: "distant melee zombie beyond 8m is normal passive observation",
      facts: approachFacts("101", "zombie", 9.5),
      urgency: "normal",
      handlingHint: "passive",
      coalesceKey: "entity.approached:101",
    },
    {
      label: "distant melee spider beyond 8m is normal passive observation",
      facts: approachFacts("102", "spider", 8.1),
      urgency: "normal",
      handlingHint: "passive",
      coalesceKey: "entity.approached:102",
    },
    {
      label: "close melee zombie at 8m boundary stays high",
      facts: approachFacts("103", "zombie", 8.0),
      urgency: "high",
      handlingHint: "fast_wakeup",
      coalesceKey: "entity.approached:103",
    },
    {
      label: "ranged skeleton at 12m stays high",
      facts: approachFacts("104", "skeleton", 12.0),
      urgency: "high",
      handlingHint: "fast_wakeup",
      coalesceKey: "entity.approached:104",
    },
    {
      label: "explosive creeper at 9.5m stays high",
      facts: approachFacts("105", "creeper", 9.5),
      urgency: "high",
      handlingHint: "fast_wakeup",
      coalesceKey: "entity.approached:105",
    },
    {
      label: "ranged skeleton behind a physical barrier downgrades to normal",
      facts: approachFacts("106", "skeleton", 6.0, {
        barrier: {
          block: "stone",
          label: "stone wall",
          position: { x: 3, y: 65, z: 0 },
        },
      }),
      urgency: "normal",
      handlingHint: "passive",
      coalesceKey: "entity.approached:106",
    },
  ];

  for (const row of cases) {
    await t.test(row.label, () => {
      const signal = normalize(row.facts);
      assert.equal(signal.urgency, row.urgency);
      assert.equal(signal.handlingHint, row.handlingHint);
      assert.equal(signal.coalesceKey, row.coalesceKey);
    });
  }
});
