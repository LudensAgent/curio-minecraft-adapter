import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { GameSignal } from "@ludensagent/core/events";

import { createMinecraftAdapter } from "../src/index.ts";
import { createMinecraftAdapterModule } from "../src/module.ts";
import { block, createActionTransport } from "./fixtures/action-owner.ts";
import { CONFIG, FakeBot } from "./fixtures/fake-transport.ts";
import { MODULE_WORLD, moduleHostInput } from "./fixtures/module-catalog.ts";

test("the owner reports nearby explosion packets with bounded, deduplicated offsets", async (t) => {
  const client = new EventEmitter();
  let sdkPacket: unknown;
  const sdkListener = (packet: unknown) => { sdkPacket = packet; };
  client.on("explosion", sdkListener);
  const bot = Object.assign(new FakeBot({ version: "1.20.1", dimension: "overworld" }), {
    _client: client,
    entity: { position: { x: 76.4, y: 67.2, z: -248.1 } },
  });
  const adapter = createMinecraftAdapter(CONFIG, { createBot: () => bot });
  t.after(async () => {
    const closing = adapter.shutdown();
    bot.emit("end");
    await closing;
  });
  const normalizer = adapter.createEventNormalizer("session");
  const signals: GameSignal[] = [];
  let sdkPacketAtSignal: unknown;
  await adapter.eventSource.subscribe((raw) => {
    const signal = normalizer.normalize(raw);
    if (!Array.isArray(signal) && signal?.type === "world.explosion") {
      sdkPacketAtSignal = sdkPacket;
      signals.push(signal);
    }
  });

  const packet = {
    x: 76.4,
    y: 67.2,
    z: -244.1,
    radius: 3,
    affectedBlockOffsets: [
      { x: 0, y: 0, z: 0 },
      { x: 1, y: -1, z: 2 },
      { x: -2, y: 2, z: -1 },
      { x: 1, y: -1, z: 2 },
      { x: 0.5, y: 0, z: 0 },
      null,
    ],
  };
  const initialized = adapter.initialize();
  client.emit("explosion", { ...packet });
  bot.emit("spawn");
  await initialized;
  assert.equal(signals.length, 0, "pre-spawn explosion");
  assert.equal(client.listenerCount("explosion"), 2);

  client.emit("explosion", packet);
  assert.equal(sdkPacketAtSignal, packet, "the SDK listener runs before the adapter emits");
  const near = signals.shift();
  assert.equal(near?.category, "world");
  assert.equal(near?.urgency, "high");
  assert.equal(near?.handlingHint, "fast_wakeup");
  assert.equal(near?.summary, "explosion at (76.4, 67.2, -244.1) (4.0 blocks away) affected 3 block(s)");
  assert.deepEqual(near?.payload, {
    type: "world.explosion",
    position: { x: 76.4, y: 67.2, z: -244.1 },
    distance: 4,
    radius: 3,
    affectedBlockCount: 3,
    affectedBlocks: [
      { x: 76, y: 67, z: -245 },
      { x: 77, y: 66, z: -243 },
      { x: 74, y: 69, z: -246 },
    ],
  });

  bot.entity.position = { x: 0, y: 64, z: 0 };
  for (const [distance, urgency, handlingHint, affectedX] of [
    [16, "high", "fast_wakeup", 14],
    [17, "normal", "passive", 15],
    [48, "normal", "passive", 46],
  ] as const) {
    client.emit("explosion", {
      x: distance, y: 64, z: 0, radius: -1,
      records: [{ x: -2, y: 0, z: 1 }],
    });
    const signal = signals.shift();
    assert.equal(signal?.urgency, urgency, `distance ${distance}`);
    assert.equal(signal?.handlingHint, handlingHint, `distance ${distance}`);
    assert.deepEqual(signal?.payload, {
      type: "world.explosion",
      position: { x: distance, y: 64, z: 0 },
      distance,
      radius: null,
      affectedBlockCount: 1,
      affectedBlocks: [{ x: affectedX, y: 64, z: 1 }],
    }, `distance ${distance}`);
  }

  client.emit("explosion", {
    x: 0, y: 64, z: 0,
    affectedBlockOffsets: Array.from({ length: 66 }, (_, x) => ({ x, y: 0, z: 0 })),
  });
  const payload = signals.shift()?.payload;
  assert.deepEqual(payload, {
    type: "world.explosion",
    position: { x: 0, y: 64, z: 0 },
    distance: 0,
    radius: null,
    affectedBlockCount: 66,
    affectedBlocks: Array.from({ length: 64 }, (_, x) => ({ x, y: 64, z: 0 })),
  });

  for (const rejected of [
    { x: 49, y: 64, z: 0 },
    { x: "0", y: 64, z: 0 },
    { x: 0, y: Infinity, z: 0 },
    { x: 0, y: 64 },
    null,
  ]) {
    client.emit("explosion", rejected);
    assert.equal(signals.length, 0, `unexpected event for ${JSON.stringify(rejected)}`);
  }

  bot.entity.position = { x: NaN, y: 64, z: 0 };
  client.emit("explosion", { x: 0, y: 64, z: 0 });
  const unlocated = signals.shift();
  assert.equal(unlocated?.handlingHint, "passive");
  assert.equal(unlocated?.summary, "explosion at (0.0, 64.0, 0.0) affected 0 block(s)");

  const closing = adapter.shutdown();
  assert.deepEqual(client.listeners("explosion"), [sdkListener]);
  client.emit("explosion", { x: 0, y: 64, z: 0 });
  bot.emit("end");
  await closing;
  assert.equal(signals.length, 0, "late explosion during shutdown");
});

test("the host refreshes visible blast damage and leaves occluded ore unknown", async (t) => {
  for (const [label, reportedOffsets] of [
    ["packet offsets", { affectedBlockOffsets: [{ x: 0, y: 0, z: 0 }, { x: 3, y: 0, z: 1 }] }],
    ["radius fallback", {}],
  ] as const) {
    await t.test(label, async (t) => {
      const eye = { x: 0, y: 65, z: 0 };
      const door = { x: -1, y: 65, z: 0 };
      const planks = { x: 2, y: 65, z: 1 };
      const exposed = { x: -2, y: 65, z: 0 };
      const wall = { x: 0, y: 65, z: 1 };
      const hidden = { x: 0, y: 65, z: 2 };
      const transport = createActionTransport({
        blocks: [
          block("air", eye),
          block("air", { x: 1, y: 65, z: 0 }),
          block("air", { x: 1, y: 65, z: 1 }),
          block("oak_door", door, { props: { open: false } }),
          block("acacia_planks", planks),
          block("cobblestone", exposed),
          block("stone", wall),
          block("diamond_ore", hidden),
        ],
      });
      const directory = await mkdtemp(join(process.cwd(), ".explosion-spatial-"));
      let now = 1_700_000_000_000;
      const module = createMinecraftAdapterModule({
        createBot: (options) => {
          const bot = transport.createBot(options);
          const spawned = transport.bots.at(-1)!;
          queueMicrotask(() => spawned.emit("spawn"));
          return bot;
        },
        spatial: true,
      });
      const host = await module.createHost({
        ...await moduleHostInput(directory, transport),
        clock: () => now,
      });
      t.after(async () => {
        await host.shutdown();
        await rm(directory, { recursive: true, force: true });
      });
      const lease = host.openLease({ portId: "port", scopeId: "scope" });
      await lease.gameAdapterPort.initialize?.();
      const spatial = host.spatialFacts;
      const identity = host.readSpatialIdentity?.("overworld");
      assert.ok(spatial && identity && host.observeSpatialRegion);
      const scope = identity.scope;
      const readCell = async ({ x, y, z }: { x: number; y: number; z: number }) => {
        const coordinates = [x, y, z] as const;
        const { snapshot } = await spatial.readWindow({
          scope,
          target: {
            kind: "metric-window",
            bounds: {
              kind: "bounds-3d",
              frameRef: scope.frameRef,
              min: coordinates,
              max: coordinates,
            },
          },
          fields: ["occupancy", "material"],
          limits: {
            maxElements: 1,
            maxPartitions: 1,
            maxSnapshotBytes: 1_000_000,
            maxResultBytes: 1_000_000,
            timeoutMs: 5_000,
          },
        }, {
          scope: { type: "world", worldId: MODULE_WORLD.worldId },
          spatialScope: scope,
        });
        return snapshot;
      };

      await host.observeSpatialRegion({ min: exposed, max: { ...hidden, x: planks.x } });
      assert.equal((await readCell(door)).elements[0]?.material, "oak_door");
      assert.equal((await readCell(planks)).elements[0]?.material, "acacia_planks");
      assert.equal((await readCell(wall)).elements[0]?.state, "occupied");
      assert.equal((await readCell(exposed)).coverage.unknown, 1);
      assert.equal((await readCell(hidden)).coverage.unknown, 1);

      const events = host.eventSource;
      assert.ok(events);
      const normalizer = events.createNormalizer("session");
      const signals: GameSignal[] = [];
      await events.source.subscribe((raw) => {
        const signal = normalizer.normalize(raw);
        if (Array.isArray(signal)) signals.push(...signal);
        else if (signal !== null) signals.push(signal);
      });
      const bot = transport.bots[0]!;
      bot._client.on("explosion", () => {
        queueMicrotask(() => {
          bot.setBlock(block("air", door, { stateId: 0 }));
          bot.setBlock(block("air", planks, { stateId: 0 }));
        });
      });
      now += 1_000;
      const packet = { x: -0.5, y: 65.3, z: 0.9, radius: 3, ...reportedOffsets };
      bot._client.emit("explosion", packet);
      assert.deepEqual(signals.map(({ type, urgency }) => [type, urgency]), [["world.explosion", "high"]]);

      // Wait only on spatial reads. The packet is the sole trigger for a refresh.
      const deadline = performance.now() + 1_000;
      let doorRead = await readCell(door);
      while (doorRead.coverage.observedEmpty !== 1 && performance.now() < deadline) {
        await delay(5);
        doorRead = await readCell(door);
      }
      assert.equal(doorRead.coverage.observedEmpty, 1, "the visible door was cleared");
      assert.equal(doorRead.elements[0]?.state, "empty");
      const planksRead = await readCell(planks);
      assert.equal(planksRead.coverage.observedEmpty, 1, "the visible planks were cleared");
      assert.equal(planksRead.elements[0]?.state, "empty");
      assert.equal((await readCell(exposed)).elements[0]?.material, "cobblestone");
      assert.equal((await readCell(wall)).elements[0]?.state, "occupied");
      const hiddenRead = await readCell(hidden);
      assert.equal(hiddenRead.coverage.unknown, 1);
      assert.equal(hiddenRead.elements[0]?.material, undefined);
    });
  }
});

test("world.explosion separates pre-explosion solid blocks from sky air cleared synchronously by Mineflayer blocks.js", async (t) => {
  const client = new EventEmitter();
  const bot = Object.assign(new FakeBot({ version: "1.20.1", dimension: "overworld" }), {
    _client: client,
    entity: { position: { x: 100.5, y: 74, z: 30.5 } },
  });
  // Simulate Mineflayer blocks.js mutating world state and firing synchronous blockUpdate before adapter's explosion listener.
  const preWorld = new Map<string, string>([
    ["100,72,30", "dirt"],
    ["101,72,30", "grass_block"],
    ["100,71,30", "stone"],
    ["100,75,30", "air"],
    ["101,75,30", "air"],
    ["100,76,30", "cave_air"],
  ]);
  client.on("explosion", (packet: { x: number; y: number; z: number; affectedBlockOffsets: Array<{ x: number; y: number; z: number }> }) => {
    const bx = Math.floor(packet.x);
    const by = Math.floor(packet.y);
    const bz = Math.floor(packet.z);
    for (const off of packet.affectedBlockOffsets) {
      const pos = { x: bx + off.x, y: by + off.y, z: bz + off.z };
      const oldName = preWorld.get(`${pos.x},${pos.y},${pos.z}`) ?? "air";
      preWorld.set(`${pos.x},${pos.y},${pos.z}`, "air");
      bot.emit("blockUpdate", { name: oldName, position: pos }, { name: "air", position: pos });
    }
  });

  const adapter = createMinecraftAdapter(CONFIG, { createBot: () => bot });
  t.after(async () => {
    const closing = adapter.shutdown();
    bot.emit("end");
    await closing;
  });
  const normalizer = adapter.createEventNormalizer("session");
  const signals: GameSignal[] = [];
  await adapter.eventSource.subscribe((raw) => {
    const signal = normalizer.normalize(raw);
    if (!Array.isArray(signal) && signal?.type === "world.explosion") signals.push(signal);
  });

  const init = adapter.initialize();
  bot.emit("spawn");
  await init;
  assert.equal(client.listenerCount("explosion"), 2);

  client.emit("explosion", {
    x: 100.2,
    y: 74.1,
    z: 30.4,
    radius: 3,
    affectedBlockOffsets: [
      { x: 0, y: -2, z: 0 },
      { x: 1, y: -2, z: 0 },
      { x: 0, y: -3, z: 0 },
      { x: 0, y: 1, z: 0 },
      { x: 1, y: 1, z: 0 },
      { x: 0, y: 2, z: 0 },
    ],
  });

  assert.equal(signals.length, 1);
  const payload = signals[0]!.payload as { affectedBlockCount: number; destroyedBlocks?: Array<{ x: number; y: number; z: number }> };
  assert.equal(payload.affectedBlockCount, 6);
  assert.deepEqual(payload.destroyedBlocks, [
    { x: 100, y: 72, z: 30 },
    { x: 101, y: 72, z: 30 },
    { x: 100, y: 71, z: 30 },
  ]);
});
