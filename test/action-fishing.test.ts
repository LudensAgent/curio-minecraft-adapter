import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { createMinecraftActionRuntime } from "../src/actions/runtime.ts";
import type { MinecraftActionBotView } from "../src/actions/bot.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";

const NOW = 1_700_000_000_000;

interface FakeFishingBotOptions {
  readonly hasRod?: boolean;
  readonly hasClient?: boolean;
  readonly pickupDelayMs?: number;
  readonly catchItem?: { readonly name: string; readonly count: number } | null;
  readonly fillInventory?: boolean;
  readonly rodDurabilityUsed?: number;
  readonly playerPosition?: { readonly x: number; readonly y: number; readonly z: number };
  readonly blockAt?: (x: number, y: number, z: number) => string | null;
  readonly onCast?: (ctx: {
    readonly client: EventEmitter;
    readonly entities: Record<
      number,
      {
        id: number;
        name: string;
        type?: string;
        position: { x: number; y: number; z: number };
        onGround?: boolean;
        getDroppedItem?: () => { name: string; count: number } | null;
      }
    >;
  }) => void;
  readonly onReel?: (ctx: {
    readonly entities: Record<
      number,
      {
        id: number;
        name: string;
        type?: string;
        position: { x: number; y: number; z: number };
        onGround?: boolean;
        getDroppedItem?: () => { name: string; count: number } | null;
      }
    >;
    readonly rod: { name: string; count: number; slot: number; durabilityUsed?: number } | null;
  }) => void;
}

function createFakeFishingBot(options: FakeFishingBotOptions = {}) {
  const client = new EventEmitter();
  const botEvents = new EventEmitter();
  const playerPos = options.playerPosition ?? { x: 0.5, y: 64, z: 0.5 };
  const entities: Record<
    number,
    {
      id: number;
      name: string;
      type?: string;
      position: { x: number; y: number; z: number };
      onGround?: boolean;
      getDroppedItem?: () => { name: string; count: number } | null;
    }
  > = {
    1: { id: 1, name: "player", position: { ...playerPos } },
  };
  const inventorySlots: Array<{ name: string; count: number; slot: number; durabilityUsed?: number } | null> =
    Array(46).fill(null);
  if (options.fillInventory) {
    for (let slot = 9; slot <= 44; slot += 1) {
      inventorySlots[slot] = { name: "cobblestone", count: 64, slot };
    }
  }
  if (options.hasRod !== false) {
    inventorySlots[36] = {
      name: "fishing_rod",
      count: 1,
      slot: 36,
      ...(options.rodDurabilityUsed === undefined ? {} : { durabilityUsed: options.rodDurabilityUsed }),
    };
  }
  const activateCalls: boolean[] = [];

  // Replicate MC 1.20.1 1-based sounds table (sounds[0] === undefined, sounds[1] is ID 0).
  const sounds: Record<number, { name: string } | undefined> = {
    0: undefined,
    1: { name: "ambient.cave" },
    458: { name: "entity.fishing_bobber.retrieve" },
    459: { name: "entity.fishing_bobber.splash" },
    460: { name: "entity.fishing_bobber.throw" },
  };
  const registry = {
    entitiesByName: {
      fishing_bobber: {
        id: 123,
        name: "fishing_bobber",
        metadataKeys: [
          "shared_flags",
          "air_supply",
          "custom_name",
          "custom_name_visible",
          "silent",
          "no_gravity",
          "pose",
          "ticks_frozen",
          "hooked_entity",
          "biting",
        ],
      },
    },
    particlesByName: {
      bubble: { id: 4, name: "bubble" },
      fishing: { id: 27, name: "fishing" },
    },
    sounds,
  };

  let bobberOut = false;
  const bot: MinecraftActionBotView = {
    entity: { id: 1, position: { ...playerPos }, yaw: 0, pitch: 0, onGround: true, isValid: true },
    entities,
    health: 20,
    food: 18,
    isAlive: true,
    quickBarSlot: 0,
    heldItem: inventorySlots[36],
    inventory: {
      slots: inventorySlots,
      items: () => inventorySlots.filter((s): s is NonNullable<typeof s> => s !== null),
    },
    registry,
    setQuickBarSlot(slot: number) {
      (bot as { quickBarSlot: number; heldItem: unknown }).quickBarSlot = slot;
      (bot as { heldItem: unknown }).heldItem = inventorySlots[36 + slot];
    },
    activateItem(offHand = false) {
      activateCalls.push(offHand);
      if (!bobberOut) {
        bobberOut = true;
        options.onCast?.({ client, entities });
      } else {
        bobberOut = false;
        delete entities[900];
        options.onReel?.({ entities, rod: inventorySlots[36] ?? null });
        if (options.catchItem) {
          const item = options.catchItem;
          const deliver = () => {
            inventorySlots[37] = { name: item.name, count: item.count, slot: 37 };
          };
          if ((options.pickupDelayMs ?? 0) > 0) {
            setTimeout(deliver, options.pickupDelayMs);
          } else {
            deliver();
          }
        }
      }
    },
    ...(options.blockAt === undefined
      ? {}
      : {
          blockAt: (pos: { x: number; y: number; z: number }) => {
            const name = options.blockAt!(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z));
            return name === null ? null : { name };
          },
        }),
    ...(options.hasClient === false
      ? {}
      : {
          _client: {
            on: (event, listener) => client.on(event, listener),
            removeListener: (event, listener) => client.removeListener(event, listener),
          },
        }),
    on: (event, listener) => botEvents.on(event, listener),
    once: (event, listener) => botEvents.once(event, listener),
    removeListener: (event, listener) => botEvents.removeListener(event, listener),
  };

  const connectionToken = {};
  const runtime = createMinecraftActionRuntime({
    readContext: () => ({
      state: "ready",
      connectionToken,
      onlineState: "online",
      bot,
      worldIdentity: "world-fish",
      worldGeneration: "gen-1",
      dimension: "overworld",
      sourceEpoch: 1,
      environmentRevision: "rev-1",
    }),
    isCurrent: () => true,
    captureSnapshot: () => ({ captureId: "cap_fish", capturedAt: Date.now(), observations: [] }) as never,
    subscribeEvents: () => () => {},
    now: () => Date.now(),
  });

  return { bot, client, entities, activateCalls, runtime };
}

test("fishCast detects all three MC 1.20.1 bite signals, reels once, and reports observed catch", async (t) => {
  const signalCases = [
    {
      label: "entity_metadata biting=true on own bobber",
      expectedSignal: "entity_metadata",
      catchItem: { name: "cod", count: 1 },
      pickupDelayMs: 60,
      trigger: (client: EventEmitter) => {
        client.emit("entity_metadata", { entityId: 900, metadata: [{ key: 9, type: 8, value: true }] });
      },
    },
    {
      label: "sound_effect 1.20.1 off-by-one soundId=458 resolves to entity.fishing_bobber.splash near bobber",
      expectedSignal: "sound_splash",
      catchItem: { name: "salmon", count: 1 },
      pickupDelayMs: 0,
      trigger: (client: EventEmitter) => {
        // Distant splash from another player (> 2.5 blocks away) must be ignored first.
        client.emit("sound_effect", { soundId: 458, x: 200 * 8, y: 63 * 8, z: 0 });
        // Own bobber splash at (4.5, 63, 0.5).
        client.emit("sound_effect", { soundId: 458, x: Math.round(4.5 * 8), y: 63 * 8, z: Math.round(0.5 * 8) });
      },
    },
    {
      label: "world_particles 6 fishing particles near bobber",
      expectedSignal: "particles",
      catchItem: null,
      pickupDelayMs: 0,
      trigger: (client: EventEmitter) => {
        // Count !== 6 or far away must be ignored.
        client.emit("world_particles", { particleId: 27, particles: 2, x: 4.5, y: 63, z: 0.5 });
        client.emit("world_particles", { particleId: 27, particles: 6, x: 20, y: 63, z: 0.5 });
        // Actual 6-particle bite splash at bobber.
        client.emit("world_particles", { particleId: 27, particles: 6, x: 4.6, y: 63, z: 0.5 });
      },
    },
  ] as const;

  for (const row of signalCases) {
    await t.test(row.label, async () => {
      const env = createFakeFishingBot({
        catchItem: row.catchItem,
        pickupDelayMs: row.pickupDelayMs,
        onCast: ({ client, entities }) => {
          setTimeout(() => {
            entities[900] = { id: 900, name: "fishing_bobber", position: { x: 4.5, y: 63, z: 0.5 } };
            client.emit("spawn_entity", { entityId: 900, type: 123, objectData: 1, x: 4.5, y: 63, z: 0.5 });
            setTimeout(() => row.trigger(client), 20);
          }, 15);
        },
      });
      assert.ok(env.runtime.port.fishCast, "action surface exposes fishCast");
      const receipt = await env.runtime.port.fishCast!({
        maxWaitMs: 3_000,
        timeoutMs: 6_000,
      });

      assert.equal(receipt.status, "completed", receipt.summary);
      assert.equal(receipt.stopReason, null, receipt.summary);
      // Exactly 1 cast + 1 reel (never a loop).
      assert.deepEqual(env.activateCalls, [false, false]);
      const fishEffect = receipt.observedEffects.find((e) => e.kind === "fishing.result")?.observed as
        | { biteObserved: boolean; biteSignal: string | null; caughtItems: Array<{ item: string; count: number }> }
        | undefined;
      assert.ok(fishEffect, "fishing.result effect emitted");
      assert.equal(fishEffect.biteObserved, true);
      assert.equal(fishEffect.biteSignal, row.expectedSignal);
      if (row.catchItem) {
        assert.deepEqual(fishEffect.caughtItems, [{ item: row.catchItem.name, count: row.catchItem.count }]);
        assert.match(receipt.summary, new RegExp(`caught ${row.catchItem.name} x${row.catchItem.count}`));
      } else {
        assert.deepEqual(fishEffect.caughtItems, []);
        assert.match(receipt.summary, /no inventory increase observed/);
      }
      // Listeners cleaned up cleanly.
      for (const evt of ["spawn_entity", "entity_metadata", "sound_effect", "named_sound_effect", "world_particles", "entity_destroy"]) {
        assert.equal(env.client.listenerCount(evt), 0, `listener leak on ${evt}`);
      }
    });
  }
});

test("fishCast handles timeout, cancellation, bobber_lost, and missing _client cleanly", async (t) => {
  await t.test("timeout reels in cleanly and returns partial no_bite", async () => {
    const env = createFakeFishingBot({
      onCast: ({ client, entities }) => {
        entities[900] = { id: 900, name: "fishing_bobber", position: { x: 4.5, y: 63, z: 0.5 } };
        client.emit("spawn_entity", { entityId: 900, type: 123, objectData: 1, x: 4.5, y: 63, z: 0.5 });
      },
    });
    const receipt = await env.runtime.port.fishCast!({ maxWaitMs: 1_000, timeoutMs: 4_000 });
    assert.equal(receipt.status, "partial", receipt.summary);
    assert.equal(receipt.stopReason, "no_bite", receipt.summary);
    assert.deepEqual(env.activateCalls, [false, false]);
    const fishEffect = receipt.observedEffects.find((e) => e.kind === "fishing.result")?.observed as {
      biteObserved: boolean;
    };
    assert.equal(fishEffect.biteObserved, false);
  });

  await t.test("AbortSignal cancels wait and reels in bobber cleanly", async () => {
    const controller = new AbortController();
    const env = createFakeFishingBot({
      onCast: ({ client, entities }) => {
        entities[900] = { id: 900, name: "fishing_bobber", position: { x: 4.5, y: 63, z: 0.5 } };
        client.emit("spawn_entity", { entityId: 900, type: 123, objectData: 1, x: 4.5, y: 63, z: 0.5 });
        setTimeout(() => controller.abort(), 40);
      },
    });
    const receipt = await env.runtime.port.fishCast!({
      maxWaitMs: 5_000,
      timeoutMs: 8_000,
      signal: controller.signal,
    });
    assert.equal(receipt.status, "cancelled", receipt.summary);
    assert.deepEqual(env.activateCalls, [false, false]);
  });

  await t.test("early entity_destroy returns bobber_lost without double-activating", async () => {
    const env = createFakeFishingBot({
      onCast: ({ client, entities }) => {
        entities[900] = { id: 900, name: "fishing_bobber", position: { x: 4.5, y: 63, z: 0.5 } };
        client.emit("spawn_entity", { entityId: 900, type: 123, objectData: 1, x: 4.5, y: 63, z: 0.5 });
        setTimeout(() => {
          delete entities[900];
          client.emit("entity_destroy", { entityIds: [900] });
        }, 30);
      },
    });
    const receipt = await env.runtime.port.fishCast!({ maxWaitMs: 3_000, timeoutMs: 6_000 });
    assert.equal(receipt.status, "partial", receipt.summary);
    assert.equal(receipt.stopReason, "bobber_lost", receipt.summary);
    // Only 1 activateItem call (cast); must NOT re-cast after bobber already vanished.
    assert.deepEqual(env.activateCalls, [false]);
  });

  await t.test("missing _client fails closed as unsupported instead of fabricating a bite", async () => {
    const env = createFakeFishingBot({ hasClient: false });
    const receipt = await env.runtime.port.fishCast!({ maxWaitMs: 1_000, timeoutMs: 4_000 });
    assert.equal(receipt.status, "rejected", receipt.summary);
    assert.equal(receipt.stopReason, "unsupported", receipt.summary);
    assert.deepEqual(env.activateCalls, []);
  });

  await t.test("invalid maxWaitMs is rejected and named_sound_effect splash is recognized", async () => {
    const env = createFakeFishingBot({
      catchItem: { name: "tropical_fish", count: 1 },
      onCast: ({ client, entities }) => {
        entities[900] = { id: 900, name: "fishing_bobber", position: { x: 4.5, y: 63, z: 0.5 } };
        client.emit("spawn_entity", { entityId: 900, type: 123, objectData: 1, x: 4.5, y: 63, z: 0.5 });
        setTimeout(() => {
          client.emit("named_sound_effect", {
            soundName: "minecraft:entity.fishing_bobber.splash",
            x: Math.round(4.5 * 8),
            y: 63 * 8,
            z: Math.round(0.5 * 8),
          });
        }, 15);
      },
    });
    const invalid = await env.runtime.port.fishCast!({ maxWaitMs: 500, timeoutMs: 4_000 });
    assert.equal(invalid.status, "rejected");
    assert.equal(invalid.stopReason, "invalid_input");

    const ok = await env.runtime.port.fishCast!({ maxWaitMs: 2_000, timeoutMs: 5_000 });
    assert.equal(ok.status, "completed", ok.summary);
    assert.match(ok.summary, /caught tropical_fish x1/);
  });

  await t.test("synchronous settlement during activateItem does not leak a pending timer", async () => {
    const env = createFakeFishingBot({
      catchItem: { name: "pufferfish", count: 1 },
      onCast: ({ client, entities }) => {
        entities[900] = { id: 900, name: "fishing_bobber", position: { x: 4.5, y: 63, z: 0.5 } };
        client.emit("spawn_entity", { entityId: 900, type: 123, objectData: 1, x: 4.5, y: 63, z: 0.5 });
        client.emit("entity_metadata", { entityId: 900, metadata: [{ key: 9, type: 8, value: true }] });
      },
    });
    const receipt = await env.runtime.port.fishCast!({ maxWaitMs: 30_000, timeoutMs: 35_000 });
    assert.equal(receipt.status, "completed", receipt.summary);
    assert.match(receipt.summary, /caught pufferfish x1/);
  });
});

test("fishOnce capability aims downward at water surface, defaults maxWaitMs to 25000, and surfaces bite and catch", async () => {
  const lookCalls: Array<{ yaw: number; pitch: number }> = [];
  const fishCastCalls: Array<{ maxWaitMs: number }> = [];
  const baseBody = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    slots: [{ slot: 36, name: "fishing_rod", count: 1 }],
    blockAt: (x, y, z) => (y === 62 && x >= 1 && x <= 5 && z === 0 ? "water" : y <= 61 ? "stone" : "air"),
  });
  const body = {
    ...baseBody,
    actions: {
      ...baseBody.actions,
      look: async (req: { yaw: number; pitch: number }) => {
        lookCalls.push({ yaw: req.yaw, pitch: req.pitch });
        return baseBody.actions.look(req);
      },
      fishCast: async (req: { maxWaitMs: number }) => {
        fishCastCalls.push({ maxWaitMs: req.maxWaitMs });
        return {
          actionId: "act_fish_1",
          kind: "fish_cast" as const,
          status: "completed" as const,
          accepted: true,
          started: true,
          sdkOutcome: "returned" as const,
          observedOutcome: "observed" as const,
          stopReason: null,
          expectedEffects: [],
          observedEffects: [
            {
              kind: "fishing.result",
              target: "self",
              observed: {
                biteObserved: true,
                biteSignal: "sound_splash",
                reeled: true,
                caughtItems: [{ item: "cod", count: 1 }],
              },
              source: "readback" as const,
              observedAt: NOW,
            },
          ],
          effectsKnown: true,
          attribution: "observed" as const,
          evidenceRefs: ["readback:act_fish_1:fishing"],
          summary: "fishing bite observed (sound_splash) and reeled in; caught cod x1",
          startedAt: NOW,
          completedAt: NOW + 1_000,
          context: {
            worldIdentity: "world-1",
            worldGeneration: "gen-1",
            dimension: "overworld",
            sourceEpoch: 1,
            environmentRevision: "rev-1",
          },
        };
      },
    },
  };

  const result = await createMinecraftCapabilities({ body, now: () => NOW }).fishOnce({
    aim: { x: 4, y: 62, z: 0 },
  });

  assert.equal(lookCalls.length, 1);
  // Water at y=62.85 from eye y=65.62 over 4m horizontal MUST look DOWN (negative pitch in Mineflayer).
  assert.ok(lookCalls[0]!.pitch < -0.4 && lookCalls[0]!.pitch > -0.9, `expected downward pitch, got ${lookCalls[0]!.pitch}`);
  assert.deepEqual(fishCastCalls, [{ maxWaitMs: 25_000 }]);
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.stopReason, null);
  assert.equal(result.usePerformed, true);
  assert.equal(result.biteObserved, true);
  assert.equal(result.biteSignal, "sound_splash");
  assert.deepEqual(result.caughtItems, [{ item: "cod", count: 1 }]);
  assert.match(result.summary, /caught cod x1/);
});

test("fishCast fails fast with bobber_not_in_water on dry blocks and reports openSky/openWater facts on no_bite", async (t) => {
  await t.test("grounded bobber on dry farmland reels in early without waiting maxWaitMs", async () => {
    const started = Date.now();
    const env = createFakeFishingBot({
      blockAt: (x, y, z) => (x === 4 && y === 63 && z === 0 ? "farmland" : y <= 62 ? "dirt" : "air"),
      onCast: ({ client, entities }) => {
        entities[900] = {
          id: 900,
          name: "fishing_bobber",
          position: { x: 4.5, y: 63.9375, z: 0.5 },
          onGround: true,
        };
        client.emit("spawn_entity", { entityId: 900, type: 123, objectData: 1, x: 4.5, y: 63.9375, z: 0.5 });
      },
    });
    const receipt = await env.runtime.port.fishCast!({ maxWaitMs: 25_000, timeoutMs: 30_000 });
    const elapsed = Date.now() - started;
    assert.equal(receipt.status, "partial", receipt.summary);
    assert.equal(receipt.stopReason, "bobber_not_in_water", receipt.summary);
    assert.ok(elapsed < 3_000, `expected fast reel-in, took ${elapsed}ms`);
    assert.deepEqual(env.activateCalls, [false, false]);
    assert.match(receipt.summary, /landed out of water at \(4,63,0\) on farmland/);
    const obs = receipt.observedEffects.find((e) => e.kind === "fishing.result")?.observed as {
      bobberInWater: boolean;
      bobberBlock: string;
      bobberPos: { x: number; y: number; z: number };
    };
    assert.equal(obs.bobberInWater, false);
    assert.equal(obs.bobberBlock, "farmland");
    assert.deepEqual(obs.bobberPos, { x: 4, y: 63, z: 0 });
  });

  await t.test("stationary dry bobber without onGround fails fast, while unloaded chunks do not fabricate bobber_not_in_water", async () => {
    const dryEnv = createFakeFishingBot({
      blockAt: (x, y, z) => (x === 4 && y === 62 && z === 0 ? "grass_block" : "air"),
      onCast: ({ client, entities }) => {
        entities[900] = { id: 900, name: "fishing_bobber", position: { x: 4.5, y: 63.0, z: 0.5 }, onGround: false };
        client.emit("spawn_entity", { entityId: 900, type: 123, objectData: 1, x: 4.5, y: 63.0, z: 0.5 });
      },
    });
    const dryReceipt = await dryEnv.runtime.port.fishCast!({ maxWaitMs: 10_000, timeoutMs: 15_000 });
    assert.equal(dryReceipt.status, "partial", dryReceipt.summary);
    assert.equal(dryReceipt.stopReason, "bobber_not_in_water", dryReceipt.summary);
    assert.match(dryReceipt.summary, /on grass_block/);

    const unloadedEnv = createFakeFishingBot({
      blockAt: () => null,
      onCast: ({ client, entities }) => {
        entities[900] = { id: 900, name: "fishing_bobber", position: { x: 4.5, y: 63.0, z: 0.5 }, onGround: true };
        client.emit("spawn_entity", { entityId: 900, type: 123, objectData: 1, x: 4.5, y: 63.0, z: 0.5 });
      },
    });
    const unloadedReceipt = await unloadedEnv.runtime.port.fishCast!({ maxWaitMs: 1_000, timeoutMs: 4_000 });
    assert.equal(unloadedReceipt.status, "partial", unloadedReceipt.summary);
    assert.equal(unloadedReceipt.stopReason, "no_bite", "unloaded chunk must not fabricate bobber_not_in_water");
  });

  await t.test("mid-air flying bobber (including prismarine-entity default onGround=true) does not abort prematurely and detects bite after splashing into water", async () => {
    const flightCases = [
      { label: "onGround=false over open air", onGround: false, midAirBlock: "air" },
      { label: "prismarine-entity default onGround=true over open air", onGround: true, midAirBlock: "air" },
      { label: "prismarine-entity default onGround=true passing over shoreline grass at t=200ms", onGround: true, midAirBlock: "grass" },
    ] as const;

    for (const row of flightCases) {
      const env = createFakeFishingBot({
        catchItem: { name: "cod", count: 1 },
        blockAt: (x, y, z) => {
          if (x === 2 && y === 66 && z === 0) return row.midAirBlock;
          return y <= 62 && y >= 61 && Math.abs(x - 4) <= 2 && Math.abs(z) <= 2 ? "water" : "air";
        },
        onCast: ({ client, entities }) => {
          entities[900] = {
            id: 900,
            name: "fishing_bobber",
            position: { x: 2.5, y: 66.0, z: 0.5 },
            onGround: row.onGround,
          };
          client.emit("spawn_entity", { entityId: 900, type: 123, objectData: 1, x: 2.5, y: 66.0, z: 0.5 });
          setTimeout(() => {
            entities[900]!.position = { x: 4.5, y: 63.05, z: 0.5 };
          }, 250);
          setTimeout(() => {
            client.emit("entity_metadata", { entityId: 900, metadata: [{ key: 9, type: 8, value: true }] });
          }, 500);
        },
      });
      const receipt = await env.runtime.port.fishCast!({ maxWaitMs: 3_000, timeoutMs: 6_000 });
      assert.equal(receipt.status, "completed", `${row.label}: ${receipt.summary}`);
      const obs = receipt.observedEffects.find((e) => e.kind === "fishing.result")?.observed as {
        bobberInWater: boolean;
        openSky: boolean;
        openWater: boolean;
        waterSurfaceCells: number;
      };
      assert.equal(obs.bobberInWater, true, row.label);
      assert.equal(obs.openSky, true, row.label);
      assert.equal(obs.openWater, true, row.label);
      assert.equal(obs.waterSurfaceCells, 25, row.label);
    }

    // Bobber descending in air directly above water (fracY > FLOAT_SURFACE_MAX_FRAC_Y) past LANDING_SETTLE_MS (800ms)
    // must NOT treat water below as a grounded dry surface ("landed out of water ... on water").
    const aboveWaterEnv = createFakeFishingBot({
      catchItem: { name: "cod", count: 1 },
      blockAt: (x, y, z) =>
        y <= 62 && y >= 61 && Math.abs(x - 4) <= 2 && Math.abs(z) <= 2 ? "water" : "air",
      onCast: ({ client, entities }) => {
        entities[900] = {
          id: 900,
          name: "fishing_bobber",
          position: { x: 4.5, y: 63.6, z: 0.5 },
          onGround: true,
        };
        client.emit("spawn_entity", { entityId: 900, type: 123, objectData: 1, x: 4.5, y: 63.6, z: 0.5 });
        setTimeout(() => {
          entities[900]!.position = { x: 4.5, y: 63.05, z: 0.5 };
        }, 950);
        setTimeout(() => {
          client.emit("entity_metadata", { entityId: 900, metadata: [{ key: 9, type: 8, value: true }] });
        }, 1_150);
      },
    });
    const aboveWaterReceipt = await aboveWaterEnv.runtime.port.fishCast!({ maxWaitMs: 3_000, timeoutMs: 6_000 });
    assert.equal(aboveWaterReceipt.status, "completed", `air above water >800ms: ${aboveWaterReceipt.summary}`);
    const aboveWaterObs = aboveWaterReceipt.observedEffects.find((e) => e.kind === "fishing.result")?.observed as {
      bobberInWater: boolean;
    };
    assert.equal(aboveWaterObs.bobberInWater, true);
  });

  const envCases = [
    {
      label: "1x1 farm irrigation water reports localSurface=1/25, openSky=true, openWater=false",
      bobberPos: { x: 4.5, y: 62.85, z: 0.5 },
      blockAt: (x: number, y: number, z: number) =>
        x === 4 && y === 62 && z === 0 ? "water" : y <= 62 ? "farmland" : "air",
      expectedOpenSky: true,
      expectedOpenWater: false,
      expectedSummary: /localSurface=1\/25, openSky=true, openWater5x4x5=false/,
    },
    {
      label: "canopy-covered swamp water reports openSky=false with blocker and openWater=false",
      bobberPos: { x: 4.5, y: 63.05, z: 0.5 },
      blockAt: (x: number, y: number, z: number) => {
        if (x === 4 && y === 67 && z === 0) return "mangrove_leaves";
        if (y === 62 || y === 61) return "water";
        return "air";
      },
      expectedOpenSky: false,
      expectedOpenWater: true,
      expectedSummary: /localSurface=25\/25, openSky=false blocked by mangrove_leaves@\(4,67,0\), openWater5x4x5=true/,
    },
    {
      label: "5x4x5 open-sky deep lake reports localSurface=25/25, openSky=true, openWater=true",
      bobberPos: { x: 4.5, y: 63.05, z: 0.5 },
      blockAt: (_x: number, y: number, _z: number) => (y === 62 || y === 61 ? "water" : "air"),
      expectedOpenSky: true,
      expectedOpenWater: true,
      expectedSummary: /localSurface=25\/25, openSky=true, openWater5x4x5=true/,
    },
  ] as const;

  for (const row of envCases) {
    await t.test(row.label, async () => {
      const env = createFakeFishingBot({
        blockAt: row.blockAt,
        onCast: ({ client, entities }) => {
          entities[900] = { id: 900, name: "fishing_bobber", position: { ...row.bobberPos } };
          client.emit("spawn_entity", {
            entityId: 900,
            type: 123,
            objectData: 1,
            x: row.bobberPos.x,
            y: row.bobberPos.y,
            z: row.bobberPos.z,
          });
        },
      });
      const receipt = await env.runtime.port.fishCast!({ maxWaitMs: 1_000, timeoutMs: 4_000 });
      assert.equal(receipt.status, "partial", receipt.summary);
      assert.equal(receipt.stopReason, "no_bite", receipt.summary);
      assert.match(receipt.summary, row.expectedSummary);
      const obs = receipt.observedEffects.find((e) => e.kind === "fishing.result")?.observed as {
        bobberInWater: boolean;
        openSky: boolean;
        openWater: boolean;
      };
      assert.equal(obs.bobberInWater, true);
      assert.equal(obs.openSky, row.expectedOpenSky);
      assert.equal(obs.openWater, row.expectedOpenWater);
    });
  }
});

test("fishOnce applies gravity arc compensation, allows maxWaitMs up to 60000, and surfaces bobber environment fields", async () => {
  const lookCalls: Array<{ yaw: number; pitch: number }> = [];
  const fishCastCalls: Array<{ maxWaitMs: number; timeoutMs: number }> = [];
  const baseBody = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    slots: [{ slot: 36, name: "fishing_rod", count: 1 }],
    blockAt: (x, y, z) => (y === 62 && x >= 1 && x <= 10 && z === 0 ? "water" : y <= 61 ? "stone" : "air"),
  });
  const body = {
    ...baseBody,
    actions: {
      ...baseBody.actions,
      look: async (req: { yaw: number; pitch: number }) => {
        lookCalls.push({ yaw: req.yaw, pitch: req.pitch });
        return baseBody.actions.look(req);
      },
      fishCast: async (req: { maxWaitMs: number; timeoutMs: number }) => {
        fishCastCalls.push({ maxWaitMs: req.maxWaitMs, timeoutMs: req.timeoutMs });
        return {
          actionId: "act_fish_dry",
          kind: "fish_cast" as const,
          status: "partial" as const,
          accepted: true,
          started: true,
          sdkOutcome: "returned" as const,
          observedOutcome: "not_observed" as const,
          stopReason: "bobber_not_in_water",
          expectedEffects: [],
          observedEffects: [
            {
              kind: "fishing.result",
              target: "self",
              observed: {
                biteObserved: false,
                biteSignal: null,
                reeled: true,
                caughtItems: [],
                bobberPos: { x: 8, y: 63, z: 0 },
                bobberInWater: false,
                bobberBlock: "farmland",
                openSky: null,
                openWater: null,
              },
              source: "readback" as const,
              observedAt: NOW,
            },
          ],
          effectsKnown: true,
          attribution: "not_observed" as const,
          evidenceRefs: ["readback:act_fish_dry:fishing"],
          summary: "fishing bobber landed out of water at (8,63,0) on farmland and was reeled in after 400ms",
          startedAt: NOW,
          completedAt: NOW + 400,
          context: {
            worldIdentity: "world-1",
            worldGeneration: "gen-1",
            dimension: "overworld",
            sourceEpoch: 1,
            environmentRevision: "rev-1",
          },
        };
      },
    },
  };

  const result = await createMinecraftCapabilities({ body, now: () => NOW }).fishOnce({
    aim: { x: 8, y: 62, z: 0 },
    maxWaitMs: 60_000,
  });

  assert.equal(lookCalls.length, 1);
  // Straight-line pitch at 8m horizontal, dy=-2.77 is atan2(-2.77, 8) = -0.333 rad;
  // gravity compensation (+1.28 blocks) raises pitch noticeably (~-0.184 rad) while staying downward.
  const straightPitch = Math.atan2(62.85 - 65.62, 8);
  assert.ok(lookCalls[0]!.pitch > straightPitch + 0.1 && lookCalls[0]!.pitch < 0, `unexpected pitch ${lookCalls[0]!.pitch}`);
  assert.deepEqual(fishCastCalls, [{ maxWaitMs: 60_000, timeoutMs: 66_000 }]);
  assert.equal(result.status, "partial");
  assert.equal(result.stopReason, "bobber_not_in_water");
  assert.equal(result.usePerformed, true);
  assert.deepEqual(result.bobberPos, { x: 8, y: 63, z: 0 });
  assert.equal(result.bobberInWater, false);
  assert.equal(result.bobberBlock, "farmland");

  const tooLong = await createMinecraftCapabilities({ body, now: () => NOW }).fishOnce({
    aim: { x: 8, y: 62, z: 0 },
    maxWaitMs: 60_001,
  });
  assert.equal(tooLong.status, "rejected");
  assert.equal(tooLong.stopReason, "invalid_input");
});

test("fishCast reports factual zero-catch diagnostics for full inventory, new drops, rod wear, and high-bank casts", async (t) => {
  const cases = [
    {
      label: "full inventory + spawned lily_pad drop + rod durability -1",
      fillInventory: true,
      rodDurabilityUsed: 20,
      playerPosition: { x: 0.5, y: 63, z: 0.5 },
      bobberPos: { x: 3.5, y: 62.2, z: 0.5 },
      spawnDropOnReel: { id: 950, name: "lily_pad", count: 1, position: { x: 2.2, y: 62.5, z: 0.5 } },
      incrementRodWear: true,
      expectedMatches: [
        /inventory is full \(0 empty slots/,
        /fishing_rod durability -1 \(catch triggered\)/,
        /nearby new drop\(s\): lily_pad x1 entityId=950/,
      ],
      expectedEmptySlots: 0,
      expectedRodDelta: 1,
      expectedNewDropCount: 1,
    },
    {
      label: "high-bank cast (+2y, 7.5m away) with free slots and occluded catch",
      fillInventory: false,
      rodDurabilityUsed: 10,
      playerPosition: { x: -98.5, y: 64, z: 88.6 },
      bobberPos: { x: -95, y: 62, z: 82 },
      spawnDropOnReel: null,
      incrementRodWear: true,
      expectedMatches: [
        /fishing_rod durability -1 \(catch triggered\)/,
        /cast from \+2y, 7\.5m away; catch arc may hit shoreline bank/,
      ],
      expectedNotMatches: [/inventory is full/],
      expectedEmptySlots: 35,
      expectedRodDelta: 1,
      expectedNewDropCount: 0,
    },
    {
      label: "level cast with open inventory and no drop or wear keeps baseline message",
      fillInventory: false,
      rodDurabilityUsed: 10,
      playerPosition: { x: 0.5, y: 63, z: 0.5 },
      bobberPos: { x: 3.0, y: 62.2, z: 0.5 },
      spawnDropOnReel: null,
      incrementRodWear: false,
      expectedMatches: [/catch may have landed nearby as a drop or missed/],
      expectedNotMatches: [/inventory is full|shoreline bank|nearby new drop/],
      expectedEmptySlots: 35,
      expectedRodDelta: undefined,
      expectedNewDropCount: 0,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const { runtime } = createFakeFishingBot({
        fillInventory: row.fillInventory,
        rodDurabilityUsed: row.rodDurabilityUsed,
        playerPosition: row.playerPosition,
        catchItem: null,
        blockAt: (x, y, z) =>
          Math.floor(row.bobberPos.x) === x && Math.floor(row.bobberPos.y) === y && Math.floor(row.bobberPos.z) === z
            ? "water"
            : "air",
        onCast: ({ client, entities }) => {
          // Pre-existing unrelated drop must not be reported as a newly caught drop.
          entities[940] = {
            id: 940,
            name: "item",
            type: "object",
            position: { x: row.playerPosition.x + 1, y: row.playerPosition.y, z: row.playerPosition.z },
            getDroppedItem: () => ({ name: "dirt", count: 1 }),
          };
          entities[900] = { id: 900, name: "fishing_bobber", position: { ...row.bobberPos } };
          client.emit("spawn_entity", {
            entityId: 900,
            type: 123,
            objectData: 1,
            x: row.bobberPos.x,
            y: row.bobberPos.y,
            z: row.bobberPos.z,
          });
          setTimeout(() => {
            client.emit("named_sound_effect", {
              soundName: "minecraft:entity.fishing_bobber.splash",
              x: Math.round(row.bobberPos.x * 8),
              y: Math.round(row.bobberPos.y * 8),
              z: Math.round(row.bobberPos.z * 8),
            });
          }, 25);
        },
        onReel: ({ entities, rod }) => {
          if (row.incrementRodWear && rod !== null) {
            rod.durabilityUsed = (rod.durabilityUsed ?? 0) + 1;
          }
          if (row.spawnDropOnReel !== null) {
            const drop = row.spawnDropOnReel;
            entities[drop.id] = {
              id: drop.id,
              name: "item",
              type: "object",
              position: { ...drop.position },
              getDroppedItem: () => ({ name: drop.name, count: drop.count }),
            };
          }
        },
      });
      const result = await runtime.port.fishCast({ maxWaitMs: 3_000 });
      assert.equal(result.status, "completed", result.summary);
      for (const pattern of row.expectedMatches) {
        assert.match(result.summary, pattern, `${row.label}: ${result.summary}`);
      }
      if ("expectedNotMatches" in row) {
        for (const pattern of row.expectedNotMatches) {
          assert.doesNotMatch(result.summary, pattern, `${row.label}: ${result.summary}`);
        }
      }
      const effect = result.observedEffects.find((entry) => entry.kind === "fishing.result")?.observed as
        | Record<string, unknown>
        | undefined;
      assert.ok(effect !== undefined);
      assert.equal(effect.emptyInventorySlots, row.expectedEmptySlots, row.label);
      assert.equal(effect.rodDurabilityUsedDelta, row.expectedRodDelta, row.label);
      const drops = Array.isArray(effect.nearbyNewDrops) ? effect.nearbyNewDrops : [];
      assert.equal(drops.length, row.expectedNewDropCount, row.label);
      assert.equal(drops.some((entry: Record<string, unknown>) => entry.entityId === 940), false);
    });
  }
});
