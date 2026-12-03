import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftBaseTemplates } from "../src/base/index.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { meleeSwingCooldownMsFor } from "../src/capabilities/interaction.ts";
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

function createEngagementTransport() {
  return createActionTransport({
    blocks: [...openAirCorridor(), ...[64, 65].map((y) => block("stone", { x: 4, y, z: 0 }))],
    entities: [{ id: 42, type: "mob", name: "skeleton", position: { x: 2, y: 64, z: 0.5 }, isValid: true }],
  });
}

test("entity.engage reports the observed main hand without equipping an unrequested weapon", async (t) => {
  for (const [label, initial, tool, cancel, expectedItem] of [
    ["food through completion", "melon_slice", undefined, false, "melon_slice"],
    ["food through cancellation", "melon_slice", undefined, true, "melon_slice"],
    ["requested backpack sword", "melon_slice", { item: "diamond_sword" }, false, "diamond_sword"],
    ["empty hand with a backpack sword", null, undefined, false, null],
  ] as const) {
    await t.test(label, async (t) => {
      const transport = createActionTransport({
        blocks: openAirCorridor(),
        items: [
          { name: "diamond_sword", slot: 12, count: 1 },
          ...(initial === null ? [] : [{ name: initial, slot: 36, count: 1 }]),
        ],
        entities: [{ id: 42, type: "mob", name: "skeleton", position: { x: 2, y: 64, z: 0.5 }, isValid: true }],
      });
      const adapter = createActionAdapter(transport);
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.heldItem = bot.inventory.slots[36];
      bot.attackHasNoEffect = cancel;
      const controller = new AbortController();
      const attackedWith: (string | null)[] = [];
      const attack = bot.attack.bind(bot);
      bot.attack = (entity) => {
        attackedWith.push(bot.heldItem?.name ?? null);
        bot.emit("entityHurt", entity, bot.entity);
        attack(entity);
        if (cancel) {
          bot.heldItem = null;
          Object.assign(bot.entity, { metadata: [1] });
          const abort = setTimeout(() => controller.abort(), 30);
          t.after(() => clearTimeout(abort));
        }
      };

      const result = await createMinecraftCapabilities({ body: adapter }).engageEntity({
        delegationId: "main-hand-evidence", entityId: 42, maxSwings: 2, signal: controller.signal,
        ...(tool === undefined ? {} : { tool }),
      });

      assert.equal(result.status, cancel ? "cancelled" : "completed", result.summary);
      assert.equal(result.swings, 1);
      assert.equal(result.hitsConfirmed, 1);
      assert.deepEqual(attackedWith, [expectedItem]);
      assert.equal(methods(bot).filter((method) => method === "equip").length, tool === undefined ? 0 : 1);
      assert.equal(result.heldItem, expectedItem);
      const expectedEvidence = expectedItem === null ? "(bare-handed)" : "(with main-hand " + expectedItem + ")";
      if (cancel) {
        assert.ok(result.summary.includes("cancelled during swing cooldown"), result.summary);
        assert.ok(result.summary.endsWith(expectedEvidence + ". Observed hazard: player is burning"), result.summary);
      } else {
        assert.ok(result.summary.endsWith(expectedEvidence), result.summary);
      }
    });
  }
});

test("entity.engage reports available hand observations without inventing strike evidence", async (t) => {
  for (const { label, targetObserved, handReadable, expectedItem, expectedEvidence } of [
    { label: "post-strike readback", targetObserved: true, handReadable: true, expectedItem: "melon_slice", expectedEvidence: true },
    { label: "unread hand", targetObserved: true, handReadable: false, expectedItem: null, expectedEvidence: false },
    { label: "current hand without a strike", targetObserved: false, handReadable: true, expectedItem: "melon_slice", expectedEvidence: false },
  ]) {
    await t.test(label, async () => {
      const body = createCapabilityBody({
        entities: targetObserved
          ? [{ id: 42, type: "mob", name: "skeleton", position: { x: 2, y: 64, z: 0.5 } }]
          : [],
        heldItem: { name: "melon_slice", count: 1 },
      });
      const result = await createMinecraftCapabilities({
        body: {
          ...body,
          captureSnapshot() {
            const snapshot = body.captureSnapshot();
            return handReadable && (!targetObserved || body.calls.includes("hit:42"))
              ? snapshot
              : { ...snapshot, observations: snapshot.observations.filter(({ key }) => key !== "self.held_item") };
          },
        },
      }).engageEntity({ delegationId: "hand-readback", entityId: 42, maxSwings: 1 });

      assert.equal(result.swings, targetObserved ? 1 : 0, result.summary);
      assert.equal(result.heldItem, expectedItem);
      if (expectedEvidence) assert.match(result.summary, /\(with main-hand melon_slice\)$/);
      else assert.doesNotMatch(result.summary, /\((?:bare-handed|with main-hand )/);
    });
  }
});

test("melee swing recovery respects weapon speed and the 600ms minimum", () => {
  for (const [name, expectedMs] of [
    ["wooden_axe", 1_250], ["stone_axe", 1_250], ["iron_axe", 1_115],
    ["golden_axe", 1_000], ["diamond_axe", 1_000], ["netherite_axe", 1_000],
    ["wooden_hoe", 1_000], ["golden_hoe", 1_000], ["diamond_shovel", 1_000],
    ["trident", 910], ["iron_pickaxe", 835], ["stone_sword", 625],
    ["stone_hoe", 600], ["iron_hoe", 600], ["diamond_hoe", 600], ["netherite_hoe", 600],
    ["stick", 600], [null, 600], [undefined, 600],
  ] as const) {
    assert.equal(meleeSwingCooldownMsFor(name), expectedMs, String(name));
  }
});

test("entity.engage charges the active main-hand weapon between strike starts", async (t) => {
  for (const [label, initial, requested, postHit, remainingMs] of [
    ["held wooden axe", "wooden_axe", undefined, "wooden_axe", 1_050],
    ["observed sword supersedes requested axe", "stone_axe", "stone_axe", "iron_sword", 425],
    ["requested weapon when the hand readback is missing", "stick", "iron_axe", null, 915],
    ["initial weapon when the hand readback is missing", "stone_axe", undefined, null, 1_050],
    ["unarmed", null, undefined, null, 400],
  ] as const) {
    await t.test(label, async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
      const body = createCapabilityBody({
        entities: [{ id: 42, type: "mob", name: "skeleton", position: { x: 2, y: 64, z: 0.5 } }],
        heldItem: initial === null ? null : { name: initial, count: 1 },
        slots: requested === undefined ? [] : [{ slot: 36, name: requested, count: 1 }],
      });
      const strikeTimes: number[] = [];
      const engagement = createMinecraftCapabilities({
        body: {
          ...body,
          actions: {
            ...body.actions,
            hitEntity(request) {
              strikeTimes.push(Date.now());
              t.mock.timers.tick(200);
              body.state.heldItem = postHit === null ? null : { name: postHit, count: 1 };
              return body.actions.hitEntity(request);
            },
          },
        },
      }).engageEntity({
        delegationId: "charge", entityId: 42, maxSwings: 2,
        ...(requested === undefined ? {} : { tool: { item: requested } }),
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      t.mock.timers.tick(remainingMs - 1);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(strikeTimes, [1_000], "a second strike must wait for full recovery");
      t.mock.timers.tick(1);
      assert.equal((await engagement).swings, 2);
      assert.deepEqual(strikeTimes, [1_000, 1_200 + remainingMs]);
    });
  }
});

test("a requested tracking check distinguishes online absence from an unavailable transport", async (t) => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  t.after(() => adapter.shutdown());
  const capture = (checkEntityTrackedId?: number) =>
    adapter.captureSnapshot({ includeNotableBlocks: false, checkEntityTrackedId });
  assert.equal(Object.hasOwn(adapter.captureSnapshot(), "checkedEntityTracked"), false, "default offline snapshot");
  assert.equal(capture(42).checkedEntityTracked, null, "before spawn");
  const bot = await startActionAdapter(adapter, transport);
  for (const [label, entityId, entities, expected] of [
    ["valid target", 42, { 42: { isValid: true } }, true],
    ["entity ID zero", 0, { 0: { isValid: true } }, true],
    ["no validity flag", 42, { 42: {} }, true],
    ["invalid target", 42, { 42: { isValid: false } }, false],
    ["only another entity is tracked", 42, { 43: { isValid: true } }, false],
    ["unsupported table", 42, undefined, null],
    ["malformed table", 42, [], null],
  ] as const) {
    Object.assign(bot, { entities });
    assert.equal(capture(entityId).checkedEntityTracked, expected, label);
  }
  for (const id of [undefined, -1, 1.5]) {
    assert.equal(Object.hasOwn(capture(id), "checkedEntityTracked"), false, `no check for ${id}`);
  }
  bot.entities = {};
  bot.emit("end", "disconnected");
  assert.equal(capture(42).checkedEntityTracked, null, "disconnected with an empty table");
});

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

test("entity.engage defaults to eight swings within ten seconds", async (t) => {
  for (const [label, strikeEnds, expectedStarts, stopReason] of [
    ["swing budget", [1_000, 2_000, 3_000, 4_000, 5_000, 6_000, 7_000, 8_000],
      [0, 1_000, 2_000, 3_000, 4_000, 5_000, 6_000, 7_000], "max_swings_reached"],
    ["deadline", [9_999, 10_000], [0, 9_999], "timeout"],
  ] as const) {
    await t.test(label, async () => {
      let elapsed = 0;
      const starts: number[] = [];
      const body = createCapabilityBody({
        entities: [{ id: 42, type: "mob", name: "skeleton", position: { x: 2, y: 64, z: 0.5 } }],
      });
      const result = await createMinecraftCapabilities({
        now: () => elapsed,
        body: {
          ...body,
          actions: {
            ...body.actions,
            hitEntity(request) {
              starts.push(elapsed);
              elapsed = strikeEnds[starts.length - 1] ?? 15_000;
              return body.actions.hitEntity(request);
            },
          },
        },
      }).engageEntity({ delegationId: "default-budget", entityId: 42 });
      assert.deepEqual(starts, expectedStarts, result.summary);
      assert.equal(result.swings, expectedStarts.length);
      assert.equal(result.stopReason, stopReason);
    });
  }
});

test("entity.engage repositions only toward the observed occluded target within its approach budget", { concurrency: true }, async (t) => {
  const cases = [
    ["arrived with a clear strike", "ARRIVED", "clear", 1, "completed", null],
    ["partial travel with a clear strike", "PARTIAL", "clear", 1, "completed", null],
    ["selected ID changes identity before travel", "ARRIVED", "replaced", 0, "blocked", "target_mismatch"],
    ["target lost during travel", "PARTIAL", "lost", 1, "blocked", "target_lost"],
    ["health floor reached on arrival", "ARRIVED", "injured", 1, "blocked", "min_health_reached"],
    ["no path", "NO_PATH", "blocked", 1, "blocked", "occluded"],
    ["cancelled travel", "CANCELLED", "blocked", 1, "cancelled", "caller_cancelled"],
    ["still occluded after every arrival", "ARRIVED", "blocked", 6, "blocked", "occluded"],
    ["navigation unavailable", undefined, "blocked", 0, "blocked", "occluded"],
  ] as const;
  await Promise.all(cases.map(([label, navStatus, outcome, steps, status, reason]) =>
    t.test(label, async (t) => {
      const transport = createEngagementTransport();
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      for (const y of [64, 65]) bot.blocks.set(`1,${y},0`, block("glass", { x: 1, y, z: 0 }));
      const attack = bot.attack.bind(bot);
      bot.attack = (target) => {
        bot.emit("entityHurt", target, bot.entity);
        attack(target);
      };
      const signal = new AbortController().signal;
      const nav = stubNavigation(createCapabilityBody(), {
        status: navStatus,
        stopReason: navStatus === "CANCELLED" ? "caller_cancelled" : undefined,
        after() {
          assert.ok(nav.requests.length <= 6, "reposition budget exceeded");
          if (outcome === "clear") bot.entity.position = { x: 2.5, y: 64, z: 0.5 };
          if (outcome === "lost") delete bot.entities[42];
          if (outcome === "injured") bot.health = 6;
        },
      });
      const result = await createMinecraftCapabilities({
        body: {
          ...adapter,
          actions: {
            ...adapter.actions,
            async hitEntity(request) {
              const receipt = await adapter.actions.hitEntity(request);
              if (outcome === "replaced") bot.entities[42].name = "zombie";
              return receipt;
            },
          },
        },
        navigation: navStatus === undefined ? undefined : nav,
        now: () => 1_000,
      }).engageEntity({
        delegationId: "behind-glass", expectedName: "skeleton", entityId: 42, minHealth: 6, maxDurationMs: 2_000, signal,
      });
      assert.equal(result.status, status, result.summary);
      assert.equal(result.stopReason, reason, result.summary);
      assert.equal(result.swings, outcome === "clear" ? 1 : 0);
      assert.equal(result.targetRemoved, outcome === "clear");
      assert.equal(methods(bot).filter((method) => method === "attack").length, result.swings);
      assert.equal(nav.requests.length, steps);
      for (const [index, request] of nav.requests.entries()) {
        assert.deepEqual(request, {
          delegationId: `behind-glass:reposition-${index + 1}`,
          target: { kind: "cell", position: { x: 2, y: 64, z: 0 } },
          arrival: { kind: "near", radius: 1.5, metric: "3d" },
          allowedModes: ["walk", "step", "drop", "jump"],
          targetSource: { kind: "agent", ref: "behind-glass", revision: "1" },
          budget: { maxWallTimeMs: 2_000, maxSearchNodes: 1_200, maxSearchEdges: 6_400 },
          signal,
        });
        assert.equal(request.signal, signal);
      }
      if (navStatus === "NO_PATH") assert.match(result.diagnostics.join(" "), /no_path/i);
    })
  ));
});

test("entity.engage checks live tracking after a confirmed hit and during reacquisition", { concurrency: true }, async (t) => {
  const cases = [
    ["removed during cooldown", "live", 0, "completed", 0],
    ["removed during the final cooldown", "live", 0, "completed", 0, true],
    ["removed on the first reacquisition poll", "live", 1, "completed", 1],
    ["removed on the last reacquisition poll", "live", 3, "completed", 3],
    ["still tracked behind a wall", "live", null, "partial", 3],
    ["tracking unavailable", "unavailable", 0, "partial", 3],
    ["tracking field omitted", "omitted", 0, "partial", 3],
  ] as const;
  await Promise.all(cases.map(([label, tracking, removalPoll, status, expectedPolls, budgetEnds = false]) =>
    t.test(label, async (t) => {
      const transport = createEngagementTransport();
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      let now = 1_000;
      bot.attack = (entity) => {
        bot.emit("entityHurt", entity, bot.entity);
        // The hit receipt and post-hit snapshot settle before this cooldown update.
        setImmediate(() => {
          if (budgetEnds) now += 8_000;
          if (tracking === "unavailable") Object.assign(bot, { entities: undefined });
          else if (removalPoll === 0) delete bot.entities[entity.id];
          else entity.position = { x: 5.5, y: 64, z: 0.5 };
        });
      };
      let looking = false;
      let polls = 0;
      const result = await createMinecraftCapabilities({
        now: () => now,
        body: {
          ...adapter,
          actions: {
            ...adapter.actions,
            look(request) {
              looking = true;
              return adapter.actions.look(request);
            },
          },
          captureSnapshot(options) {
            if (looking) {
              polls += 1;
              if (polls === removalPoll) delete bot.entities[42];
            }
            const readOptions = tracking === "omitted" ? { ...options, checkEntityTrackedId: undefined } : options;
            return adapter.captureSnapshot(readOptions);
          },
        },
      }).engageEntity({ delegationId: "delayed-removal", entityId: 42, maxSwings: 2, maxDurationMs: 8_000 });

      assert.equal(result.status, status, result.summary);
      assert.equal(result.stopReason, status === "completed" ? null : "target_no_longer_observed");
      assert.equal(result.targetRemoved, status === "completed");
      assert.equal(result.hitsConfirmed, 1);
      assert.equal(result.swings, 1);
      const looks = result.actions.filter(({ actionType }) => actionType === "look");
      assert.equal(looks.length, expectedPolls === 0 ? 0 : 1);
      assert.equal(polls, expectedPolls);
      assert.equal(result.heldItem, null);
      if (status === "completed") assert.equal(result.summary, "entity 42 was no longer tracked after 1 confirmed hit(s) (bare-handed)");
    })
  ));
});

test("entity.engage uses the strike receipt when live tracking is unavailable", { concurrency: true }, async (t) => {
  const cases = [
    ["entity_gone after a confirmed hit", "confirmed", "before", "completed", null, 1],
    ["unknown follow-up swing observes removal", "confirmed", "during", "completed", null, 2],
    ["unknown follow-up sees an invalid entity with a visible position", "confirmed", "invalidate", "completed", null, 2],
    ["entity_gone after an unverified swing", "unverified", "before", "unknown", "target_no_longer_observed", 1],
    ["removal during the first unverified swing", "none", "during", "unknown", "target_no_longer_observed", 1],
    ["entity_gone before any swing", "none", "before", "blocked", "target_lost", 0],
  ] as const;
  await Promise.all(cases.map(([label, prior, removal, status, stopReason, swings]) =>
    t.test(label, async (t) => {
      const transport = createEngagementTransport();
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      let strike = 0;
      const removalStrike = prior === "none" ? 1 : 2;
      bot.attack = (entity) => {
        if (strike === removalStrike) {
          if (removal === "invalidate") entity.isValid = false;
          else delete bot.entities[entity.id];
        } else if (prior === "confirmed") {
          bot.emit("entityHurt", entity, bot.entity);
        }
      };
      const result = await createMinecraftCapabilities({
        body: {
          ...adapter,
          captureSnapshot(options) {
            return adapter.captureSnapshot({ ...options, checkEntityTrackedId: undefined });
          },
          actions: {
            ...adapter.actions,
            hitEntity(request) {
              strike += 1;
              if (removal === "before" && strike === removalStrike) delete bot.entities[request.entityId];
              return adapter.actions.hitEntity(request);
            },
          },
        },
      }).engageEntity({ delegationId: "strike-removal", entityId: 42, maxSwings: 2 });

      const lastStrike = result.actions.filter(({ actionType }) => actionType === "hit_entity").at(-1);
      assert.equal(lastStrike?.stopReason, removal === "before" ? "entity_gone" : "effect_unattributed");
      assert.equal(result.status, status, result.summary);
      assert.equal(result.stopReason, stopReason);
      assert.equal(result.targetRemoved, status === "completed");
      assert.equal(result.swings, swings);
      assert.equal(result.hitsConfirmed, prior === "confirmed" ? 1 : 0);
      if (status === "completed") {
        assert.equal(result.finalDistance, null);
        assert.equal(result.heldItem, null);
        assert.equal(result.actions.some(({ actionType }) => actionType === "look"), false);
        assert.equal(result.summary, "entity 42 was no longer tracked after 1 confirmed hit(s) (bare-handed)");
      }
    })
  ));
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
          const transport = createEngagementTransport();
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
    "reports partial (not unknown) when maxSwings is reached with unverified swings and target still present",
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

      assert.equal(result.status, "partial");
      assert.equal(result.stopReason, "max_swings_reached");
      assert.equal(result.targetRemoved, false);
      assert.equal(result.swings, 2);
      assert.equal(result.hitsConfirmed, 0);
      await adapter.shutdown();
    }
  );

  await t.test(
    "keeps unknown when target disappears after unverified swings without confirmed hit",
    async (t) => {
      const transport = createEngagementTransport();
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const attack = bot.attack.bind(bot);
      bot.attackHasNoEffect = true;
      bot.attack = (entity) => {
        entity.position = { x: 5.5, y: 64, z: 0.5 };
        attack(entity);
      };

      const result = await createMinecraftCapabilities({ body: adapter }).engageEntity({
        delegationId: "op-engage-unverified-lost",
        entityId: 42,
        maxSwings: 2,
      });
      assert.equal(result.status, "unknown", result.summary);
      assert.equal(result.stopReason, "target_no_longer_observed");
      assert.equal(result.targetRemoved, false);
      assert.equal(result.swings, 1);
      assert.equal(result.hitsConfirmed, 0);
    }
  );

  await t.test(
    "keeps unknown on min_health_reached during reacquisition after unverified swing when target is absent",
    async (t) => {
      const transport = createEngagementTransport();
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const attack = bot.attack.bind(bot);
      bot.attackHasNoEffect = true;
      bot.attack = (entity) => {
        entity.position = { x: 5.5, y: 64, z: 0.5 };
        bot.health = 4;
        attack(entity);
      };

      const result = await createMinecraftCapabilities({ body: adapter }).engageEntity({
        delegationId: "op-engage-minhealth-absent",
        entityId: 42,
        maxSwings: 2,
        minHealth: 6,
      });
      assert.equal(result.status, "unknown", result.summary);
      assert.equal(result.stopReason, "min_health_reached");
      assert.equal(result.targetRemoved, false);
      assert.equal(result.swings, 1);
      assert.equal(result.hitsConfirmed, 0);
    }
  );

  await t.test(
    "entity.engage base template reports effectsKnown=true when maxSwings ends with target still observed",
    async (t) => {
      for (const heldItem of ["melon_slice", null]) {
        await t.test(heldItem ?? "empty hand", async (t) => {
          const transport = createActionTransport({
            blocks: openAirCorridor(),
            items: heldItem === null ? [] : [{ name: heldItem, count: 1, slot: 36 }],
            entities: [
              {
                id: 42,
                type: "mob",
                name: "spider",
                position: { x: 2.0, y: 64, z: 0.5 },
                isValid: true,
              },
            ],
          });
          const adapter = createActionAdapter(transport);
          const bot = await startActionAdapter(adapter, transport);
          t.after(() => adapter.shutdown());
          bot.heldItem = bot.inventory.slots[36];
          bot.attackHasNoEffect = true;
          const capabilities = createMinecraftCapabilities({ body: adapter });
          const engageTemplate = createMinecraftBaseTemplates({
            actions: adapter.actions,
            capabilities: () => capabilities,
            environment: () => ({
              ...adapter.readEnvironmentIdentity(),
              worldGeneration: "gen-1",
            }),
          }).find((entry) => entry.bindingKey === "minecraft-mineflayer/base/engage_entity");
          assert.ok(engageTemplate);

          const outcome = await engageTemplate.invoke({
            operationId: "op-template-engage-partial",
            inputs: { entityId: 42, maxSwings: 1 },
            reservedEffects: [],
          });
          assert.equal(outcome.receipt.status, "partial");
          assert.equal(outcome.receipt.effectsKnown, true);
          const output = outcome.output as Record<string, unknown>;
          assert.equal(output.swings, 1);
          assert.equal(output.hitsConfirmed, 0);
          assert.equal(output.targetRemoved, false);
          if (heldItem === null) assert.equal(Object.hasOwn(output, "heldItem"), false);
          else assert.equal(output.heldItem, "melon_slice");
        });
      }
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
    assert.equal(result.heldItem, null);
    assert.doesNotMatch(result.summary, /bare-handed/);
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
    assert.equal(result.swings, 0);
    assert.equal(result.heldItem, null);
    assert.doesNotMatch(result.summary, /bare-handed/);
    assert.deepEqual(body.calls, []);
  });

  await t.test("player.status reports daylight phase and normalized tick/24000 across all phases without polluting default snapshots", async (t) => {
    const transport = createActionTransport({ blocks: openAirCorridor() });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    t.after(() => adapter.shutdown());
    const capabilities = createMinecraftCapabilities({ body: adapter });

    for (const [label, timeOfDay, expected] of [
      ["early night", 15_000, "(daylight=night, tick=15000/24000)"],
      ["late night exact tick", 22_345, "(daylight=night, tick=22345/24000)"],
      ["midday", 6_000, "(daylight=day, tick=6000/24000)"],
      ["near dusk", 9_650, "(daylight=day, tick=9650/24000)"],
      ["dusk", 12_400, "(daylight=dusk, tick=12400/24000)"],
      ["dawn", 23_400, "(daylight=dawn, tick=23400/24000)"],
      ["multi-day wrapped tick", 30_000, "(daylight=day, tick=6000/24000)"],
      ["isDay fallback without timeOfDay", undefined, "(daylight=night)"],
    ] as const) {
      (bot as unknown as Record<string, unknown>).time =
        timeOfDay === undefined
          ? { isDay: false }
          : {
              timeOfDay,
              isDay: ((timeOfDay % 24_000) + 24_000) % 24_000 < 12_000 || ((timeOfDay % 24_000) + 24_000) % 24_000 >= 23_000,
            };
      const defaultSnap = adapter.captureSnapshot({ includeNotableBlocks: false });
      assert.equal(
        defaultSnap.observations.some((obs) => obs.key === "environment.time_of_day_ticks"),
        false,
        `${label}: default snapshot must not include ticking time_of_day_ticks`
      );
      const status = capabilities.playerStatus();
      assert.equal(status.status, "completed", label);
      assert.ok(status.summary.includes(expected), `${label}: got "${status.summary}"`);
      assert.equal(
        /until/i.test(status.summary),
        false,
        `${label}: unexpected ETA countdown in "${status.summary}"`
      );
      if (timeOfDay === undefined) {
        assert.equal(/tick=/i.test(status.summary), false, `${label}: must not fabricate tick`);
      }
    }
  });
});
