import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { createCapabilityBody, stubNavigation } from "./fixtures/capability-body.ts";
import {
  block,
  createActionAdapter,
  createActionTransport,
  methods,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

function openAirCorridor() {
  const air = [];
  for (let x = 0; x <= 6; x += 1) {
    for (const y of [64, 65]) {
      air.push(
        block("air", { x, y, z: 0 }, { boundingBox: "empty", diggable: false })
      );
    }
  }
  return air;
}

test("entity.engage observes exposed skeletons while respecting solid terrain", async (t) => {
  const cells = (name: string, x: number, z: number) =>
    [64, 65].map((y) => block(name, { x, y, z }));
  const cases = [
    ...["short_grass", "tall_grass", "fern", "snow", "oak_stairs",
      "cobblestone_wall", "oak_trapdoor", "oak_door", "red_bed"].map((name) => ({
      label: name,
      blocks: cells(name, 3, 0),
      target: { x: 5.5, y: 64, z: 0.5 },
      visible: true,
    })),
    {
      label: "torso and head visible above a bottom slab",
      blocks: [block("oak_slab", { x: 3, y: 64, z: 0 }, { props: { type: "bottom" } })],
      target: { x: 5.5, y: 64, z: 0.5 },
      visible: true,
    },
    {
      label: "solid wall made of double slabs",
      blocks: [64, 65].map((y) =>
        block("oak_slab", { x: 3, y, z: 0 }, { props: { type: "double" } })
      ),
      target: { x: 5.5, y: 64, z: 0.5 },
      visible: false,
    },
    {
      label: "skeleton peeking around a tree trunk",
      blocks: cells("oak_log", 3, 0),
      target: { x: 5.5, y: 64, z: 1.223 },
      visible: true,
    },
    {
      label: "skeleton with only its torso edge visible under a branch",
      blocks: [...cells("oak_log", 3, 0), block("oak_log", { x: 3, y: 65, z: 1 })],
      target: { x: 5.5, y: 63.25, z: 1.223 },
      visible: true,
    },
    {
      label: "solid wall",
      blocks: [...cells("stone", 3, 0), ...cells("dirt", 3, 1)],
      target: { x: 5.5, y: 64, z: 1.223 },
      visible: false,
    },
    {
      label: "solid terrain at a side ray endpoint",
      blocks: [...cells("stone", 3, 0), ...cells("stone", 5, -1)],
      target: { x: 5.5, y: 64, z: 0.1 },
      visible: false,
    },
    {
      label: "solid cave ceiling",
      blocks: [0, 1, 2, 3, 4, 5].map((x) => block("stone", { x, y: 67, z: 0 })),
      target: { x: 5.5, y: 69, z: 0.5 },
      visible: false,
    },
  ];
  for (const { label, blocks, target, visible } of cases) {
    await t.test(label, async (t) => {
      const transport = createActionTransport({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: [...openAirCorridor(), ...blocks],
        entities: [
          { id: 14623, type: "mob", name: "skeleton", position: target, height: 1.99, isValid: true },
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const result = await createMinecraftCapabilities({ body: adapter }).engageEntity({
        delegationId: "surface-visibility",
        entityId: 14623,
      });
      assert.equal(result.stopReason, visible ? "out_of_reach" : "target_not_observed", result.summary);
      assert.equal(methods(bot).includes("attack"), false);
    });
  }
});

test("entity.engage delegates a terrain approach to the observed entity cell", async (t) => {
  for (const [label, y, duration, wallTime] of [
    ["one block up", 65, 1_000, 1_000],
    ["one block down", 63, 8_000, 2_500],
  ] as const) {
    await t.test(label, async () => {
      const body = createCapabilityBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        entities: [{ id: 42, type: "mob", name: "skeleton", position: { x: 5.5, y, z: 0.5 } }],
      });
      const navigation = stubNavigation(body, { moveTo: { x: 3.5, y, z: 0.5 } });
      const capabilities = createMinecraftCapabilities({ body, navigation, now: () => 1_000 });
      const result = await capabilities.engageEntity({
        delegationId: "terrain-approach", entityId: 42, maxSwings: 1, maxDurationMs: duration,
      });
      assert.equal(result.swings, 1, result.summary);
      assert.deepEqual(body.calls, ["hit:42"]);
      assert.equal(navigation.requests.length, 1);
      const [approach] = navigation.requests;
      assert.deepEqual(approach.target, { kind: "cell", position: { x: 5, y, z: 0 } });
      assert.deepEqual(approach.allowedModes, ["walk", "step", "drop", "jump"]);
      assert.deepEqual(approach.budget, { maxWallTimeMs: wallTime, maxSearchNodes: 1_200, maxSearchEdges: 6_400 });
    });
  }
});

test("entity.engage closes distance, honors evidence and abort semantics, enforces minHealth, and never switches targets", async (t) => {
  await t.test(
    "closes distance via navigation, equips requested weapon, and reports unknown/target_no_longer_observed when unverified Mineflayer swings precede disappearance",
    async () => {
      const transport = createActionTransport({
        blocks: openAirCorridor(),
        items: [{ name: "iron_sword", count: 1, slot: 36 }],
        entities: [
          {
            id: 42,
            type: "mob",
            name: "skeleton",
            position: { x: 5.5, y: 64, z: 0.5 },
            isValid: true,
          },
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      let navCalls = 0;
      let attackCalls = 0;
      const origAttack = bot.attack.bind(bot);
      bot.attackHasNoEffect = true;
      bot.attack = (entity) => {
        attackCalls += 1;
        // Target survives swing 1 and disappears on swing 2.
        if (attackCalls >= 2) {
          bot.attackHasNoEffect = false;
          origAttack(entity);
          delete bot.entities[42];
        } else {
          origAttack(entity);
        }
      };
      const capabilities = createMinecraftCapabilities({
        body: adapter,
        navigation: {
          async travelTo() {
            navCalls += 1;
            (bot.entity.position as { x: number; y: number; z: number }).x = 3.5;
            return {
              status: "ARRIVED",
              stopReason: null,
              summary: "moved close to skeleton",
            } as never;
          },
        },
      });

      const result = await capabilities.engageEntity({
        delegationId: "op-engage-1",
        entityId: 42,
        expectedName: "skeleton",
        tool: { item: "iron_sword", inventorySlot: 36 },
        maxSwings: 4,
        maxDurationMs: 5_000,
        minHealth: 6,
      });

      assert.equal(result.status, "unknown");
      assert.equal(result.stopReason, "target_no_longer_observed");
      assert.equal(result.targetRemoved, false);
      assert.equal(result.swings, 2);
      assert.equal(result.hitsConfirmed, 0);
      assert.equal(navCalls, 1);
      assert.equal(methods(bot).includes("equip"), true);
      await adapter.shutdown();
    }
  );

  await t.test(
    "distinguishes tracked removal after a confirmed hit from lost sight",
    async (t) => {
      for (const removed of [true, false]) {
        await t.test(removed ? "target removed" : "target moves behind a wall", async (t) => {
          const transport = createActionTransport({
            blocks: [
              ...openAirCorridor(),
              ...[64, 65].map((y) => block("stone", { x: 4, y, z: 0 })),
            ],
            entities: [
              {
                id: 42,
                type: "mob",
                name: "skeleton",
                position: { x: 2.0, y: 64, z: 0.5 },
                isValid: true,
              },
            ],
          });
          const adapter = createActionAdapter(transport);
          const bot = await startActionAdapter(adapter, transport);
          t.after(() => adapter.shutdown());
          const attack = bot.attack.bind(bot);
          bot.attackHasNoEffect = !removed;
          bot.attack = (entity) => {
            if (removed) delete bot.entities[entity.id];
            else entity.position = { x: 5.5, y: 64, z: 0.5 };
            bot.emit("entityHurt", entity, bot.entity);
            attack(entity);
          };

          const result = await createMinecraftCapabilities({ body: adapter }).engageEntity({
            delegationId: "op-engage-confirmed",
            entityId: 42,
            maxSwings: 3,
          });
          assert.equal(result.status, removed ? "completed" : "partial", result.summary);
          assert.equal(result.stopReason, removed ? null : "target_no_longer_observed");
          assert.equal(result.targetRemoved, removed);
          assert.equal(result.swings, 1);
          assert.equal(result.hitsConfirmed, 1);
        });
      }
    }
  );

  await t.test(
    "reports unknown (not blocked) when maxSwings is reached with unverified swings and target still present",
    async () => {
      const transport = createActionTransport({
        blocks: openAirCorridor(),
        entities: [
          {
            id: 42,
            type: "mob",
            name: "skeleton",
            position: { x: 2.0, y: 64, z: 0.5 },
            isValid: true,
          },
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      bot.attackHasNoEffect = true;
      const capabilities = createMinecraftCapabilities({ body: adapter });

      const result = await capabilities.engageEntity({
        delegationId: "op-engage-max-swings",
        entityId: 42,
        maxSwings: 2,
        maxDurationMs: 5_000,
      });

      assert.equal(result.status, "unknown");
      assert.equal(result.stopReason, "max_swings_reached");
      assert.equal(result.targetRemoved, false);
      assert.equal(result.swings, 2);
      assert.equal(result.hitsConfirmed, 0);
      await adapter.shutdown();
    }
  );

  await t.test(
    "reports cancelled + aborted when aborted during swing cooldown",
    async () => {
      const transport = createActionTransport({
        blocks: openAirCorridor(),
        entities: [
          {
            id: 42,
            type: "mob",
            name: "skeleton",
            position: { x: 2.0, y: 64, z: 0.5 },
            isValid: true,
          },
        ],
      });
      const adapter = createActionAdapter(transport);
      await startActionAdapter(adapter, transport);
      const controller = new AbortController();
      const bodyWithFastHit = Object.assign(Object.create(adapter), {
        captureSnapshot: adapter.captureSnapshot.bind(adapter),
        actions: {
          ...adapter.actions,
          async hitEntity() {
            setTimeout(() => controller.abort(), 30);
            return {
              actionId: "act-hit-1",
              kind: "hit_entity",
              status: "unknown",
              sdkOutcome: "returned",
              observedOutcome: "not_observed",
              stopReason: "effect_unconfirmed",
              effectsKnown: true,
              attribution: "not_observed",
              evidenceRefs: ["readback:1"],
              summary: "hit dispatched",
            } as never;
          },
        },
      });
      const capabilities = createMinecraftCapabilities({
        body: bodyWithFastHit,
      });

      const result = await capabilities.engageEntity({
        delegationId: "op-engage-abort-cooldown",
        entityId: 42,
        maxSwings: 4,
        maxDurationMs: 5_000,
        signal: controller.signal,
      });

      assert.equal(result.status, "cancelled");
      assert.equal(result.stopReason, "aborted");
      assert.equal(result.swings, 1);
      await adapter.shutdown();
    }
  );

  await t.test(
    "stops immediately when health <= minHealth without taking over strategy",
    async () => {
      const transport = createActionTransport({
        entities: [
          {
            id: 42,
            type: "mob",
            name: "skeleton",
            position: { x: 2.0, y: 64, z: 0.5 },
            isValid: true,
          },
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      bot.health = 6;
      const capabilities = createMinecraftCapabilities({ body: adapter });

      const result = await capabilities.engageEntity({
        delegationId: "op-engage-low-hp",
        entityId: 42,
        minHealth: 8,
      });

      assert.equal(result.status, "blocked");
      assert.equal(result.stopReason, "min_health_reached");
      assert.equal(result.swings, 0);
      assert.equal(methods(bot).includes("attack"), false);
      assert.equal(methods(bot).includes("activateItem"), false);
      await adapter.shutdown();
    }
  );

  await t.test(
    "negative autonomy: never switches targets or equips unrequested weapons when requested entityId is absent",
    async () => {
      const transport = createActionTransport({
        items: [{ name: "iron_sword", count: 1, slot: 36 }],
        entities: [
          {
            id: 99,
            type: "hostile",
            name: "zombie",
            position: { x: 1.5, y: 64, z: 0.5 },
            isValid: true,
          },
          { id: 100, type: "hostile", name: "spider", position: { x: 2.5, y: 64, z: 0.5 }, isValid: true },
          { id: 101, type: "hostile", name: "skeleton", position: { x: 3.5, y: 64, z: 0.5 }, isValid: true },
          { id: 102, type: "animal", name: "cow", position: { x: 1, y: 64, z: 0.5 }, isValid: true },
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      const capabilities = createMinecraftCapabilities({ body: adapter });

      const result = await capabilities.engageEntity({
        delegationId: "op-engage-missing",
        entityId: 42,
        maxSwings: 4,
      });

      assert.equal(result.status, "blocked");
      assert.equal(result.stopReason, "target_not_observed");
      assert.equal(result.swings, 0);
      assert.equal(
        result.summary,
        "entity 42 is not currently observed (nearby observed: zombie id=99 1.0m, spider id=100 2.0m, skeleton id=101 3.0m)"
      );
      assert.equal(
        methods(bot).includes("attack"),
        false,
        "must never attack bystander entity 99"
      );
      assert.equal(
        methods(bot).includes("equip"),
        false,
        "must never equip unrequested weapon"
      );
      await adapter.shutdown();
    }
  );

  await t.test("reports when the snapshot contains no nearby entities", async () => {
    const body = createCapabilityBody({ entities: [] });
    const result = await createMinecraftCapabilities({ body }).engageEntity({
      delegationId: "op-engage-empty", entityId: 42,
    });
    assert.equal(result.stopReason, "target_not_observed");
    assert.match(result.summary, /no nearby entities currently observed/);
    assert.equal(result.swings, 0);
    assert.deepEqual(body.calls, []);
  });

  await t.test("reports zero health when minHealth blocks engagement with a missing target", async () => {
    const body = createCapabilityBody({ entities: [], health: 0 });
    const result = await createMinecraftCapabilities({ body }).engageEntity({
      delegationId: "op-engage-dead",
      entityId: 42,
      minHealth: 0,
    });
    assert.equal(result.stopReason, "min_health_reached");
    assert.match(result.summary, /player health is 0 \(dead\)/);
    assert.deepEqual(body.calls, []);
  });
});
