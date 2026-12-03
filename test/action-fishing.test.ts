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
  readonly onCast?: (ctx: {
    readonly client: EventEmitter;
    readonly entities: Record<number, { id: number; name: string; position: { x: number; y: number; z: number } }>;
  }) => void;
}

function createFakeFishingBot(options: FakeFishingBotOptions = {}) {
  const client = new EventEmitter();
  const botEvents = new EventEmitter();
  const entities: Record<number, { id: number; name: string; position: { x: number; y: number; z: number } }> = {
    1: { id: 1, name: "player", position: { x: 0.5, y: 64, z: 0.5 } },
  };
  const inventorySlots: Array<{ name: string; count: number; slot: number } | null> = Array(46).fill(null);
  if (options.hasRod !== false) {
    inventorySlots[36] = { name: "fishing_rod", count: 1, slot: 36 };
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
    entity: { id: 1, position: { x: 0.5, y: 64, z: 0.5 }, yaw: 0, pitch: 0, onGround: true, isValid: true },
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
