import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import { WORLD_BATCH_LIMITS } from "@ludensagent/cognitive-resources/world/observation";

import type { MinecraftRawEvent } from "../src/events/source.ts";
import type { MinecraftContainerFact, MinecraftObservation } from "../src/index.ts";
import { createMinecraftAdapterModule, type MinecraftAdapterHost } from "../src/module.ts";
import { mapContainerFactsToBatches, mapMinecraftSnapshotToBatches } from "../src/observations/intake.ts";
import { block, createActionTransport } from "./fixtures/action-owner.ts";
import { createAdapter, createTransport, start } from "./fixtures/fake-transport.ts";
import { MODULE_CONNECTION, MODULE_IMPLEMENTATIONS, MODULE_WORLD } from "./fixtures/module-catalog.ts";

test("approach raycasts are bounded during position and rotation packets", async (t) => {
  const transport = createTransport();
  let now = 1_700_000_000_000;
  const adapter = createAdapter(transport, { now: () => now });
  let approaches = 0;
  await adapter.eventSource.subscribe((raw) => {
    if ((raw as MinecraftRawEvent).facts.type === "entity.approached") approaches += 1;
  });
  await start(adapter, transport);
  const bot = transport.bots[0]!;
  t.after(async () => {
    const closing = adapter.shutdown();
    bot.emit("end");
    await closing;
  });

  let blockReads = 0;
  let wall = true;
  const self = { id: 1, position: { x: 0.5, y: 64, z: 0.5 } };
  const mob = {
    id: 42, name: "zombie", type: "hostile", height: 1.7,
    position: { x: 4.5, y: 64, z: 0.5 },
  };
  Object.assign(bot, {
    entity: self,
    blockAt: ({ x }: { x: number }) => {
      blockReads += 1;
      return { name: wall && Math.floor(x) === 2 ? "stone" : "air" };
    },
  });

  const steps = [
    { label: "first sighting behind a wall", reads: true, approaches: 0 },
    { label: "rotation burst", reads: false, approaches: 0, burst: 20 },
    { label: "sub-quarter-block movement", reads: false, approaches: 0,
      change: () => { mob.position.x = 4.55; } },
    { label: "entity changes quantized cell", reads: true, approaches: 0,
      change: () => { mob.position.x = 4.75; } },
    { label: "eye changes quantized cell", reads: true, approaches: 0,
      change: () => { self.position.z = 0.75; } },
    { label: "entity id can be reused after removal", reads: true, approaches: 0,
      change: () => { bot.emit("entityGone", mob); } },
    { label: "unchanged pose retries after the window", reads: true, approaches: 1,
      change: () => { now += 200; wall = false; } },
    { label: "visible entity on cooldown", reads: false, approaches: 1, burst: 20,
      change: () => { mob.position.x = 5; } },
    { label: "cooldown expires", reads: true, approaches: 2,
      change: () => { now += 4_000; } },
    { label: "post-cooldown entity behind wall checks once", reads: true, approaches: 2,
      change: () => { now += 4_000; wall = true; } },
    { label: "post-cooldown occluded burst stays throttled", reads: false, approaches: 2, burst: 20 },
  ];
  for (const step of steps) {
    step.change?.();
    const before = blockReads;
    for (let packet = 0; packet < (step.burst ?? 1); packet += 1) {
      bot.emit("entityMoved", mob);
    }
    assert.equal(blockReads > before, step.reads, step.label);
    assert.equal(approaches, step.approaches, step.label);
  }
});

async function startHost(
  t: TestContext,
  { scans = false, yieldBeforeRay = false, container = false } = {}
) {
  const directory = await mkdtemp(join(tmpdir(), "minecraft-hotpath-"));
  let shutdown: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await shutdown?.();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  const chest = { x: 14, y: 64, z: 0 };
  if (container) {
    await writeFile(join(directory, "container-ledger.json"), JSON.stringify({
      version: 1,
      entries: [{
        worldIdentity: MODULE_WORLD.worldId, worldGeneration: MODULE_WORLD.generation,
        dimension: "overworld", sourceEpoch: 0, position: chest, blockName: "chest",
        observedAt: Date.now(), stale: false, confirmedEmpty: true, slots: [],
      }],
    }));
  }
  const transport = createActionTransport({
    position: { x: 0.5, y: 64, z: 0.5 }, minY: -64, height: 384,
    blocks: container ? [block("chest", chest)] : [],
    entities: [{
      id: 42, name: "zombie", type: "hostile", isValid: true,
      position: { x: 0.5, y: 64, z: -7.5 }, height: 1.7,
    }],
  });
  const schedule = { coalesceWindowMs: 1, minScanIntervalMs: 0, idleRescanMs: 5_000 };
  const sliceBudgetMs = yieldBeforeRay ? 0 : 50;
  const module = createMinecraftAdapterModule({
    createBot: transport.createBot,
    spatial: scans,
    spatialCheckpointIntervalMs: 0,
    ...(scans ? {
      visibility: {
        schedule,
        scan: { gridColumns: 1, gridRows: 1, maxPlannedRays: 1, sliceBudgetMs, softDeadlineMs: 1_000 },
      },
      entities: { schedule, scan: { sliceBudgetMs, softDeadlineMs: 1_000 } },
    } : {}),
  });
  const host = await module.createHost({
    connection: MODULE_CONNECTION,
    dataDir: directory,
    worldIdentity: MODULE_WORLD,
    baseImplementations: { entries: MODULE_IMPLEMENTATIONS },
    clock: () => Date.now(),
  }) as MinecraftAdapterHost;
  async function openLease() {
    const index = transport.bots.length;
    const lease = host.openLease({ portId: "port", scopeId: "scope" });
    shutdown = async () => {
      const closing = lease.gameAdapterPort.shutdown?.();
      // Let any outstanding scan slice see the shutdown abort signal.
      await nextTurn();
      t.mock.timers.tick(1);
      await closing;
    };
    const ready = lease.gameAdapterPort.initialize?.();
    const createDeadline = performance.now() + 3_000;
    while (transport.bots.length === index && performance.now() < createDeadline) {
      await nextTurn();
    }
    const bot = transport.bots[index];
    assert.ok(bot, "Host should create the transport during initialization");
    bot.emit("spawn");
    await ready;
    return bot;
  }
  const bot = await openLease();
  return { host, bot, chest, openLease, closeLease: () => shutdown?.() };
}

test("hurt signals carry a fresh light snapshot and keep the first follow-up deadline", async (t) => {
  for (const signal of ["player.hurt", "player.health_changed"] as const) {
    await t.test(signal, async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
      const { host, bot } = await startHost(t, { scans: true });
      const events: string[] = [];
      const positionsAtHurt: unknown[] = [];
      let position: unknown;
      assert.ok(host.eventSource);
      await host.eventSource.source.subscribe((raw) => {
        events.push((raw as MinecraftRawEvent).facts.type);
        if (events.at(-1) === signal) positionsAtHurt.push(position);
      });
      let batches = 0;
      assert.ok(host.subscribeObservations);
      host.subscribeObservations((batch) => {
        batches += 1;
        const fact = batch.observations.find((entry) => entry.property.name === "self.position");
        if (fact && "value" in fact && fact.value.type === "json") position = fact.value.value;
      });
      await nextTurn();
      const baselineBatches = batches;
      const visibility = host.readVisibilityDiagnostics().lastScan;
      const entities = host.readPerceptionDiagnostics().lastEntityScan;
      assert.ok(visibility);
      assert.ok(entities);
      let blockReads = 0;
      const readBlock = bot.blockAt.bind(bot);
      bot.blockAt = (position) => {
        blockReads += 1;
        return readBlock(position);
      };

      const hurt = () => {
        if (signal === "player.hurt") {
          bot.emit("entityHurt", bot.entity);
        } else {
          bot.health -= 1;
          bot.emit("health");
        }
        assert.equal(events.at(-1), signal);
      };
      const steps = [
        { advance: 0, x: 1.5, publishedX: 1.5, refreshed: true },
        { advance: 99, x: 2.5, publishedX: 1.5, refreshed: false },
        { advance: 1, x: 3.5, publishedX: 3.5, refreshed: true },
        { advance: 100, x: 4.5, publishedX: 4.5, refreshed: true },
        { advance: 19, x: 5.5, publishedX: 4.5, refreshed: false },
      ];
      for (const step of steps) {
        t.mock.timers.tick(step.advance);
        bot.setPosition(step.x, 64, 0.5);
        const beforeHurt = batches;
        const readsBeforeHurt = blockReads;
        hurt();
        assert.deepEqual(positionsAtHurt.at(-1), { x: step.publishedX, y: 64, z: 0.5 }, `at x=${step.x}`);
        assert.equal(batches > beforeHurt, step.refreshed, `at x=${step.x}`);
        const hurtReads = blockReads - readsBeforeHurt;
        assert.equal(hurtReads > 0, step.refreshed, `block reads at x=${step.x}`);
        assert.ok(hurtReads < 150, `expected a light refresh, saw ${hurtReads} block reads`);
        bot.emit("chat", "tester", "routine refresh during a hurt burst");
      }
      bot.emit("move");
      await nextTurn();
      assert.strictEqual(host.readVisibilityDiagnostics().lastScan, visibility);
      assert.strictEqual(host.readPerceptionDiagnostics().lastEntityScan, entities);

      assert.ok(batches > baselineBatches);
      t.mock.timers.tick(1);
      assert.deepEqual(position, { x: 5.5, y: 64, z: 0.5 }, "follow-up snapshot delivers at the first 220 ms deadline");
      const afterHurt = batches;
      bot.emit("death");
      assert.equal(events.at(-1), "player.death");
      t.mock.timers.tick(20);
      assert.ok(batches > afterHurt, "death retains its fast snapshot during grace");

      t.mock.timers.tick(250);
      bot.setPosition(7.5, 64, 0.5);
      bot.emit("move");
      t.mock.timers.tick(1);
      await nextTurn();
      assert.notStrictEqual(host.readVisibilityDiagnostics().lastScan, visibility);
      assert.notStrictEqual(host.readPerceptionDiagnostics().lastEntityScan, entities);

      const readableEntities = bot.entities;
      bot.entities = new Proxy(readableEntities, {
        ownKeys() {
          throw new Error("entity data unavailable during capture");
        },
      });
      const beforeFailedCapture = batches;
      hurt();
      assert.equal(batches, beforeFailedCapture, "a transient capture failure still forwards the event");
      bot.entities = readableEntities;
      bot.setPosition(8.5, 64, 0.5);
      t.mock.timers.tick(220);
      assert.deepEqual(position, { x: 8.5, y: 64, z: 0.5 }, "the follow-up recovers from a capture failure");
    });
  }
});

test("a replacement owner scans immediately even if the closed owner was hurt", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const { host, bot, openLease, closeLease } = await startHost(t, { scans: true });
  const firstScan = host.readVisibilityDiagnostics().lastScan;
  assert.ok(firstScan);
  bot.emit("entityHurt", bot.entity);
  await closeLease();
  await openLease();
  assert.equal(host.readVisibilityDiagnostics().lastScan?.trigger, "initial");
  assert.notStrictEqual(host.readVisibilityDiagnostics().lastScan, firstScan);
});

test("visibility and entity scan slices yield through the timer queue", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { host } = await startHost(t, { scans: true, yieldBeforeRay: true });
  await nextTurn();
  assert.equal(host.readVisibilityDiagnostics().lastScan, null);
  assert.equal(host.readPerceptionDiagnostics().lastEntityScan, null);

  let scansAtPhysicsTimer: unknown[] | undefined;
  setTimeout(() => {
    scansAtPhysicsTimer = [host.readVisibilityDiagnostics().lastScan, host.readPerceptionDiagnostics().lastEntityScan];
  }, 0);
  t.mock.timers.tick(1);
  assert.deepEqual(scansAtPhysicsTimer, [null, null]);
  await nextTurn();
  assert.ok(host.readVisibilityDiagnostics().lastScan);
  assert.ok(host.readPerceptionDiagnostics().lastEntityScan);
});

test("light snapshots throttle container reconciliation and full snapshots refresh it", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const { host, bot, chest } = await startHost(t, { container: true });
  let delivered = 0;
  assert.ok(host.subscribeObservations);
  for (let subscriber = 0; subscriber < 2; subscriber += 1) {
    const unsubscribe = host.subscribeObservations((batch) => {
      delivered += batch.observations.filter((obs) => obs.property.name === "container.contents").length;
    });
    unsubscribe();
  }
  assert.equal(delivered, 2, "each new subscriber receives the known container baseline");

  for (const step of [
    { label: "first light snapshot inside throttle window", event: "chat", elapsed: 200, reads: false },
    { label: "subsequent light snapshot inside throttle window", event: "chat", elapsed: 200, reads: false },
    { label: "light snapshot after throttle expires", event: "chat", elapsed: 1_600, reads: true },
    { label: "full snapshot bypasses light throttle", event: "respawn", elapsed: 1, reads: true },
  ]) {
    bot.calls.length = 0;
    bot.emit(step.event, "tester", "hello");
    t.mock.timers.tick(step.elapsed);
    const readChest = bot.calls.some(({ method, args: [position] }) =>
      method === "blockAt" && position !== null && typeof position === "object" &&
      "x" in position && "y" in position && "z" in position &&
      position.x === chest.x && position.y === chest.y && position.z === chest.z);
    assert.equal(readChest, step.reads, step.label);
  }
});

test("L5 batching counts UTF-8 bytes and serializes each assertion once", async (t) => {
  const transport = createTransport();
  const adapter = createAdapter(transport);
  const snapshot = adapter.captureSnapshot();
  const config = {
    world: { ...MODULE_WORLD, adapterId: snapshot.sourceId },
    recordedAt: snapshot.capturedAt,
  };
  const mappers = {
    snapshot: (values: string[]) => mapMinecraftSnapshotToBatches({
      ...snapshot,
      observations: values.map((value, index): MinecraftObservation => ({
        key: `fact.${index}`,
        subject: { kind: "self" },
        property: { namespace: "minecraft", name: `fact.${index}` },
        status: "observed",
        value: { type: "string", value },
        origin: "local_sensor",
        observedAt: snapshot.capturedAt,
        method: "sensor",
        evidenceRef: `fact.${index}`,
      })),
    }, config),
    containers: (values: string[]) => mapContainerFactsToBatches(
      values.map((blockName, index): MinecraftContainerFact => ({
        worldIdentity: MODULE_WORLD.worldId,
        worldGeneration: MODULE_WORLD.generation,
        dimension: "overworld",
        sourceEpoch: 1,
        position: { x: index, y: 64, z: 0 },
        blockName,
        observedAt: snapshot.capturedAt,
        stale: false,
        confirmedEmpty: true,
        slots: [],
      })), config
    ),
  };

  for (const [label, map] of Object.entries(mappers)) {
    await t.test(label, (t) => {
      const { maxObservations, maxSerializedBytes } = WORLD_BATCH_LIMITS;
      const payload = '雪😀"\\\n'.repeat(64);
      const [baseline] = map([payload, payload]);
      assert.ok(baseline);
      const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
      const exact = payload + "x".repeat(maxSerializedBytes - bytes(baseline));
      for (const [suffix, lengths] of [["", [2]], ["x", [1, 1]]] as const) {
        const batches = map([payload, exact + suffix]);
        assert.deepEqual(batches.map((batch) => batch.observations.length), lengths);
        for (const batch of batches) assert.ok(bytes(batch) <= maxSerializedBytes);
        if (suffix === "") assert.equal(bytes(batches[0]), maxSerializedBytes);
      }
      const [single] = map([payload]);
      const oversized = payload + "x".repeat(maxSerializedBytes - bytes(single) + 1);
      if (label === "snapshot") {
        assert.throws(() => map([oversized]), {
          message: "one observation exceeds the L5 serialized batch limit",
        });
      } else {
        // The container mapper leaves oversized singleton validation to L5.
        assert.deepEqual(map([oversized, payload]).map((batch) => batch.observations.length), [1, 1]);
      }

      let serializedAssertions = 0;
      const stringify = JSON.stringify;
      const spy = t.mock.method(JSON, "stringify", (value: unknown) => {
        if (typeof value === "object" && value !== null) {
          if ("kind" in value && value.kind === "assertion") serializedAssertions += 1;
          if ("observations" in value && Array.isArray(value.observations)) {
            serializedAssertions += value.observations.length;
          }
        }
        return stringify(value);
      });
      const batches = map(Array.from({ length: maxObservations + 1 }, () => "小"));
      spy.mock.restore();
      assert.deepEqual(batches.map((batch) => batch.observations.length), [maxObservations, 1]);
      assert.equal(serializedAssertions, maxObservations + 1);
    });
  }
});
