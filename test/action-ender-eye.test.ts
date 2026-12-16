import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import { readContractDefinition, validateDataValue } from "@ludensagent/capabilities/validation/contracts";
import { createMinecraftBaseTemplates } from "../src/base/templates.ts";
import { isRecord } from "../src/base/input.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import {
  block, createActionAdapter, createActionTransport, methods, startActionAdapter, type FakeEntity,
} from "./fixtures/action-owner.ts";
import { readJson } from "./fixtures/base-assets.ts";

const fromMineflayer = createRequire(createRequire(import.meta.url).resolve("mineflayer"));
const Entity = fromMineflayer("prismarine-entity")("1.20.1") as new (id: number) =>
  FakeEntity & { metadata: unknown[] };
const registry = fromMineflayer("minecraft-data")("1.20.1") as {
  itemsByName: Record<string, { id: number }>;
};

const first = { x: 1, y: 66, z: 1 };
const far = { x: 50, y: 66, z: 1 };
const eye = (id: number, position = first): FakeEntity =>
  ({ id, name: "eye_of_ender", type: "other", isValid: true, position: { ...position } });

function drop(id: number, position: FakeEntity["position"], item?: string) {
  const entity = new Entity(id);
  Object.assign(entity, { name: "item", type: "other", isValid: true, position });
  if (item) entity.metadata[8] = { present: true, itemId: registry.itemsByName[item]!.id, itemCount: 1 };
  return entity;
}

async function within<T>(t: TestContext, pending: Promise<T>, maxMs: number) {
  let done = false;
  const result = pending.finally(() => { done = true; });
  for (let elapsed = 0; elapsed <= maxMs; elapsed += 10) {
    await nextTurn();
    if (done) return result;
    t.mock.timers.tick(10);
  }
  assert.fail(`action was still pending after ${maxMs} ms`);
}

test("item.use returns the observed flight of one newly spawned Eye of Ender", async (t) => {
  const contract = readContractDefinition(
    await readJson("assets/contracts/minecraft-java-1.20.1/use-item.output.contract.json"),
    { id: "ludens.minecraft.java.contract.item.use.output", version: "1" },
  );
  const cases = [
    {
      label: "eastward flight with a late drop metadata packet and no consumption",
      end: { x: 17, y: 66, z: 1 }, displacement: { dx: 16, dy: 0, dz: 0 },
      horizontal: 16, bearing: 90, cardinal: "E", trend: "level", outcome: "dropped",
      stop: "remove", consume: false, maxMs: 1_200,
    },
    {
      label: "invalidated descending eye with only old, distant, invalid or unrelated drops",
      end: { x: -2, y: 63, z: -2 }, displacement: { dx: -3, dy: -3, dz: -3 },
      horizontal: Math.sqrt(18), bearing: 315, cardinal: "NW", trend: "descending",
      outcome: "shattered_or_despawned", stop: "invalidate", consume: true, maxMs: 2_200,
    },
    {
      label: "rising eye with negligible horizontal travel still present at the flight cap",
      end: { x: 1, y: 68, z: 1.0625 }, displacement: { dx: 0, dy: 2, dz: 0.0625 },
      horizontal: 0.0625, bearing: null, cardinal: null, trend: "rising", outcome: "in_flight",
      stop: "window", consume: false, maxMs: 5_700,
    },
    {
      label: "request timeout shortens observation of a southbound flight",
      end: { x: 1, y: 66.5, z: 5 }, displacement: { dx: 0, dy: 0.5, dz: 4 },
      horizontal: 4, bearing: 180, cardinal: "S", trend: "level", outcome: "in_flight",
      stop: "timeout", consume: false, maxMs: 800,
    },
    {
      label: "abort while the eye is flying preserves the last readback and releases the action",
      end: { x: 1, y: 65.5, z: -3 }, displacement: { dx: 0, dy: -0.5, dz: -4 },
      horizontal: 4, bearing: 0, cardinal: "N", trend: "level", outcome: "in_flight",
      stop: "abort", consume: false, maxMs: 620,
    },
    {
      label: "abort after disappearance leaves the interrupted drop search unresolved",
      end: { x: 5, y: 66, z: -3 }, displacement: { dx: 4, dy: 0, dz: -4 },
      horizontal: Math.sqrt(32), bearing: 45, cardinal: "NE", trend: "level", outcome: "unknown",
      stop: "abort_drop", consume: false, maxMs: 760,
    },
    {
      label: "a late disappearance leaves only the remainder of the flight window to find a drop",
      end: { x: -1, y: 66, z: 3 }, displacement: { dx: -2, dy: 0, dz: 2 },
      horizontal: Math.sqrt(8), bearing: 225, cardinal: "SW", trend: "level", outcome: "shattered_or_despawned",
      stop: "late_removal", consume: false, maxMs: 5_700,
    },
  ] as const;

  for (const scene of cases) {
    await t.test(scene.label, async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
      const transport = createActionTransport({ items: [{ name: "ender_eye", count: 2, slot: 36 }] });
      const adapter = createActionAdapter(transport, { now: () => Date.now() });
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.setQuickBarSlot(0);
      bot.useItemConsumes = scene.consume;
      bot.entities[2] = eye(2);
      bot.entities[3] = drop(3, scene.end, "ender_eye");
      const controller = new AbortController();
      const activate = bot.activateItem.bind(bot);
      const dropPosition = { ...scene.end, x: scene.end.x + 0.25 };
      bot.activateItem = () => {
        activate();
        bot.entities[4] = eye(4, far);
        if (scene.stop === "remove") {
          setTimeout(() => { bot.entities[10] = eye(10, { ...first, x: NaN }); }, 220);
        }
        setTimeout(() => { bot.entities[10] = eye(10); }, 260);
        setTimeout(() => { Object.assign(bot.entities[10]!.position, scene.end); }, 420);
        if (scene.stop === "abort") setTimeout(() => controller.abort(), 600);
        if (scene.stop === "abort_drop") setTimeout(() => controller.abort(), 750);
        if (scene.stop === "late_removal") setTimeout(() => { delete bot.entities[10]; }, 5_600);
        if (scene.stop === "remove" || scene.stop === "invalidate" || scene.stop === "abort_drop") {
          setTimeout(() => {
            if (scene.stop === "invalidate") bot.entities[10]!.isValid = false;
            else delete bot.entities[10];
            bot.entities[11] = drop(11, scene.end, "ender_pearl");
            bot.entities[12] = drop(12, far, "ender_eye");
            bot.entities[13] = Object.assign(drop(13, scene.end, "ender_eye"), { isValid: false });
          }, 640);
          if (scene.stop === "remove") {
            const pendingDrop = drop(14, dropPosition);
            setTimeout(() => { bot.entities[14] = pendingDrop; }, 720);
            setTimeout(() => {
              pendingDrop.metadata[8] = { present: true, itemId: registry.itemsByName.ender_eye!.id, itemCount: 1 };
            }, 860);
          }
        }
      };
      const template = createMinecraftBaseTemplates({ actions: adapter.actions })
        .find(({ bindingKey }) => bindingKey === "minecraft-mineflayer/base/use_item");
      assert.ok(template);
      const { receipt, output } = await within(t, template.invoke({
        operationId: "test-eye", reservedEffects: [], signal: controller.signal,
        inputs: { item: "ender_eye", target: { kind: "self" }, timeoutMs: scene.stop === "timeout" ? 800 : 8_000 },
      }), scene.maxMs);

      assert.equal(receipt.status, "completed", receipt.summary);
      assert.equal(receipt.effectsKnown, true);
      assert.equal(receipt.observedOutcome, "confirmed");
      assert.equal(receipt.attribution, "exact_target_effect");
      const effects = receipt.observedEffects.filter(({ kind }) => kind === "entity.trajectory");
      assert.equal(effects.length, 1);
      const { target, observed, source, observedAt } = effects[0]!;
      assert.equal(target, "10");
      assert.equal(source, "readback");
      assert.ok(observedAt >= 1_420 && observedAt <= 1_000 + scene.maxMs);
      assert.ok(isRecord(observed));
      assert.equal(observed.entityId, 10);
      assert.deepEqual(observed.throwOrigin, { x: 0.5, y: 65.62, z: 0.5 });
      assert.deepEqual(observed.firstPosition, first);
      assert.deepEqual(observed.lastPosition, scene.end);
      assert.ok(typeof observed.sampleCount === "number" && observed.sampleCount >= 2);
      assert.deepEqual(observed.displacement, scene.displacement);
      assert.ok(typeof observed.horizontalDistance === "number" && Math.abs(observed.horizontalDistance - scene.horizontal) < 1e-10);
      assert.equal(observed.bearingDegrees, scene.bearing);
      assert.equal(observed.cardinal, scene.cardinal);
      assert.equal(observed.verticalTrend, scene.trend);
      assert.equal(observed.outcome, scene.outcome);
      assert.match(receipt.summary, /eye_of_ender.*entityId=10/);
      assert.match(receipt.summary, new RegExp(scene.trend));
      assert.match(receipt.summary, new RegExp(scene.outcome));
      if (scene.cardinal !== null) assert.match(receipt.summary, new RegExp(`${scene.bearing}(?:\\.0+)?° ${scene.cardinal}\\b`));
      if (scene.outcome === "dropped") {
        assert.equal(observed.dropEntityId, 14);
        assert.deepEqual(observed.dropPosition, dropPosition);
        assert.match(receipt.summary, /dropEntityId=14/);
        assert.match(receipt.summary, /17\.25/);
        assert.match(receipt.summary, /falls to terrain below/);
        assert.match(receipt.summary, /re-observe/);
      } else {
        assert.equal(Object.hasOwn(observed, "dropEntityId"), false);
        assert.equal(Object.hasOwn(observed, "dropPosition"), false);
      }
      if (scene.stop === "abort" || scene.stop === "abort_drop") assert.match(receipt.diagnostics.join(" "), /aborted/);
      if (scene.stop === "window") assert.ok(observedAt >= 6_500);
      if (scene.stop === "late_removal") assert.equal(observedAt, 6_700);
      if (scene.stop === "invalidate") assert.ok(observedAt >= 2_800, "allow 1 200 ms for a matching drop");
      assert.deepEqual(receipt.resourceChanges, scene.consume ? [{ item: "ender_eye", before: 2, after: 1, delta: -1 }] : []);
      validateDataValue(contract.output, output, "output");
      assert.ok(isRecord(output));
      assert.equal(output.summary, receipt.summary);
      assert.deepEqual(methods(bot).filter((method) => method !== "setQuickBarSlot" && method !== "blockAt"),
        ["activateItem", "deactivateItem"]);
    });
  }
});

interface EnderEyeDropScene {
  readonly label: string;
  readonly despawnMs: number;
  readonly drops: readonly {
    readonly id: number;
    readonly delayMs: number;
    readonly position: { readonly x: number; readonly y: number; readonly z: number };
  }[];
  readonly preexisting: readonly {
    readonly id: number;
    readonly position: { readonly x: number; readonly y: number; readonly z: number };
  }[];
  readonly outcome: "dropped" | "shattered_or_despawned";
  readonly dropEntityId?: number;
  readonly dropPosition?: { readonly x: number; readonly y: number; readonly z: number };
}

test("item.use detects a collectible drop from an Eye of Ender that despawns high above the ground", async (t) => {
  const eyeEnd = { x: 1, y: 72, z: 1 };
  const fallenDrop = { x: 1.25, y: 64, z: 1 };
  const scenes: readonly EnderEyeDropScene[] = [
    {
      label: "high despawn with a new ender_eye drop 600 ms later, eight blocks below",
      despawnMs: 600,
      drops: [{ id: 20, delayMs: 1_200, position: fallenDrop }],
      preexisting: [],
      outcome: "dropped",
      dropEntityId: 20,
      dropPosition: fallenDrop,
    },
    {
      label: "the closest new ender_eye drop wins when two land in the same column",
      despawnMs: 600,
      drops: [
        { id: 21, delayMs: 1_200, position: { x: 5, y: 64, z: 1 } },
        { id: 20, delayMs: 1_200, position: fallenDrop },
      ],
      preexisting: [],
      outcome: "dropped",
      dropEntityId: 20,
      dropPosition: fallenDrop,
    },
    {
      label: "a pre-existing ender_eye drop is not attributed to the new throw",
      despawnMs: 600,
      drops: [],
      preexisting: [{ id: 19, position: fallenDrop }],
      outcome: "shattered_or_despawned",
    },
    {
      label: "a new ender_eye drop nine blocks to the side is outside the column",
      despawnMs: 600,
      drops: [{ id: 20, delayMs: 1_200, position: { x: 10, y: 64, z: 1 } }],
      preexisting: [],
      outcome: "shattered_or_despawned",
    },
    {
      label: "a new ender_eye drop above the despawn point is outside the column",
      despawnMs: 600,
      drops: [{ id: 20, delayMs: 1_200, position: { x: 1, y: 76, z: 1 } }],
      preexisting: [],
      outcome: "shattered_or_despawned",
    },
    {
      label: "a new ender_eye drop more than twenty-four blocks below is outside the column",
      despawnMs: 600,
      drops: [{ id: 20, delayMs: 1_200, position: { x: 1, y: 40, z: 1 } }],
      preexisting: [],
      outcome: "shattered_or_despawned",
    },
    {
      label: "a true shatter without a new ender_eye drop resolves at the drop-window cap",
      despawnMs: 600,
      drops: [],
      preexisting: [],
      outcome: "shattered_or_despawned",
    },
  ];

  for (const scene of scenes) {
    await t.test(scene.label, async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
      const transport = createActionTransport({ items: [{ name: "ender_eye", count: 2, slot: 36 }] });
      const adapter = createActionAdapter(transport, { now: () => Date.now() });
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.setQuickBarSlot(0);
      for (const existing of scene.preexisting) {
        bot.entities[existing.id] = drop(existing.id, existing.position, "ender_eye");
      }
      const controller = new AbortController();
      const activate = bot.activateItem.bind(bot);
      bot.activateItem = () => {
        activate();
        bot.entities[10] = eye(10, eyeEnd);
        setTimeout(() => { delete bot.entities[10]; }, scene.despawnMs);
        for (const spec of scene.drops) {
          setTimeout(() => {
            bot.entities[spec.id] = drop(spec.id, spec.position, "ender_eye");
          }, spec.delayMs);
        }
      };
      const template = createMinecraftBaseTemplates({ actions: adapter.actions })
        .find(({ bindingKey }) => bindingKey === "minecraft-mineflayer/base/use_item");
      assert.ok(template);
      const { receipt, output } = await within(t, template.invoke({
        operationId: "test-eye-drop", reservedEffects: [], signal: controller.signal,
        inputs: { item: "ender_eye", target: { kind: "self" }, timeoutMs: 8_000 },
      }), 2_600);

      assert.equal(receipt.status, "completed", receipt.summary);
      assert.equal(receipt.effectsKnown, true);
      const effects = receipt.observedEffects.filter(({ kind }) => kind === "entity.trajectory");
      assert.equal(effects.length, 1);
      const observed = effects[0]!.observed;
      assert.ok(isRecord(observed));
      assert.equal(observed.entityId, 10);
      assert.deepEqual(observed.lastPosition, eyeEnd);
      assert.equal(observed.outcome, scene.outcome);
      assert.match(receipt.summary, new RegExp(`outcome=${scene.outcome}`));
      if (scene.outcome === "dropped") {
        assert.equal(observed.dropEntityId, scene.dropEntityId);
        assert.deepEqual(observed.dropPosition, scene.dropPosition);
        assert.match(receipt.summary, new RegExp(`dropEntityId=${scene.dropEntityId}`));
        assert.match(receipt.summary, /collectible via item\.pickup/);
      } else {
        assert.equal(Object.hasOwn(observed, "dropEntityId"), false);
        assert.equal(Object.hasOwn(observed, "dropPosition"), false);
      }
      assert.ok(isRecord(output));
      assert.equal(output.summary, receipt.summary);
    });
  }
});

test("item.use distinguishes no-op throws, consumption alone and other item uses", async (t) => {
  const position = { x: 1, y: 64, z: 0 };
  for (const scene of [
    { label: "Nether no-op", dimension: "the_nether", item: "ender_eye", consume: false, hint: true },
    { label: "End no-op ignores a distant projectile flying closer", dimension: "the_end", item: "ender_eye", consume: false, hint: true },
    { label: "consumption confirms a namespaced request without a matching flight", item: "minecraft:ender_eye", consume: true },
    { label: "another self-used item ignores a new nearby eye", item: "snowball", consume: true },
    { label: "block-targeted ender_eye ignores a new nearby eye", item: "ender_eye", block: true, consume: false },
  ]) {
    await t.test(scene.label, async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
      const transport = createActionTransport({
        dimension: scene.dimension,
        items: [{ name: scene.item.replace("minecraft:", ""), count: 2, slot: 36 }],
        blocks: [block("end_portal_frame", position, { props: { eye: false } })],
      });
      const adapter = createActionAdapter(transport, { now: () => Date.now() });
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.setQuickBarSlot(0);
      bot.entities[2] = eye(2);
      bot.useItemConsumes = scene.consume;
      const activate = bot.activateItem.bind(bot);
      bot.activateItem = () => {
        activate();
        if (scene.item === "snowball") bot.entities[5] = eye(5);
        if (scene.dimension === "the_end") {
          bot.entities[6] = eye(6, far);
          setTimeout(() => { bot.entities[6]!.position = { ...first }; }, 500);
        }
      };
      const activateBlock = bot.activateBlock.bind(bot);
      bot.activateBlock = async (target) => {
        await activateBlock(target);
        bot.getBlock(position)!.props.eye = true;
        bot.entities[5] = eye(5);
      };
      const result = await within(t, adapter.actions.useItem({
        item: scene.item, timeoutMs: 8_000,
        target: scene.block ? { kind: "block", position } : { kind: "self" },
      }), scene.block || scene.item === "snowball" ? 750 : 5_700);
      assert.equal(result.status, scene.hint ? "unknown" : "completed", result.summary);
      assert.equal(result.observedEffects.some(({ kind }) => kind === "entity.trajectory"), false);
      if (scene.hint) {
        assert.equal(result.stopReason, "effect_unconfirmed");
        assert.equal(result.observedOutcome, "not_observed");
        assert.deepEqual(result.resourceChanges, []);
        assert.match(result.summary, /ender_eye only locates strongholds in the Overworld/);
        assert.match(result.diagnostics.join(" "), /no ender_eye consumption or eye_of_ender spawn was observed/);
      } else {
        assert.doesNotMatch(result.summary, /Overworld|trajectory/);
        if (scene.consume) assert.equal(result.resourceChanges[0]?.delta, -1);
      }
    });
  }
});

test("a single flight sample measures displacement from the pre-throw position", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  const transport = createActionTransport({ items: [{ name: "ender_eye", count: 1, slot: 36 }] });
  const adapter = createActionAdapter(transport, { now: () => Date.now() });
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  bot.setQuickBarSlot(0);
  delete bot.entity.eyeHeight;
  bot.activateItem = () => {
    bot.entities[8] = eye(8, { x: -3.5, y: 65, z: 0.5 });
    bot.setPosition(8, 68, 8);
    setTimeout(() => { delete bot.entities[8]; }, 210);
  };
  const result = await within(t, adapter.actions.useItem({ item: "ender_eye", target: { kind: "self" } }), 2_200);
  const facts = result.observedEffects.find(({ kind }) => kind === "entity.trajectory")?.observed;
  assert.ok(isRecord(facts), result.summary);
  assert.equal(facts.sampleCount, 1);
  assert.deepEqual(facts.throwOrigin, { x: 0.5, y: 64, z: 0.5 });
  assert.deepEqual(facts.displacement, { dx: -4, dy: 1, dz: 0 });
  assert.equal(facts.horizontalDistance, 4);
  assert.equal(facts.bearingDegrees, 270);
  assert.equal(facts.cardinal, "W");
  assert.equal(facts.verticalTrend, "rising");
  assert.match(result.summary, /from \(0\.50,64\.00,0\.50\) to \(-3\.50,65\.00,0\.50\)/);
});

test("item.use_hold rejects ender_eye before any SDK use so the eye is thrown with item.use instead", async (t) => {
  const scenes = [
    { label: "bare ender_eye hold", item: "ender_eye", durationMs: 300 },
    { label: "namespaced ender_eye hold", item: "minecraft:ender_eye", durationMs: 150 },
  ] as const;

  for (const scene of scenes) {
    await t.test(scene.label, async () => {
      const transport = createActionTransport({ items: [{ name: "ender_eye", count: 2, slot: 36 }] });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      try {
        const result = await adapter.actions.useItemHold({
          item: scene.item,
          durationMs: scene.durationMs,
        });
        assert.equal(result.status, "rejected", result.summary);
        assert.equal(result.stopReason, "requires_brief_use");
        assert.equal(result.sdkOutcome, "not_invoked");
        assert.equal(methods(bot).includes("activateItem"), false);
        assert.deepEqual(result.resourceChanges, []);
        assert.match(result.summary, /item\.use/);
      } finally {
        await adapter.shutdown();
      }
    });
  }

  await t.test("item.hold capability seam", async () => {
    const transport = createActionTransport({ items: [{ name: "ender_eye", count: 2, slot: 36 }] });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    try {
      const capabilities = createMinecraftCapabilities({ body: adapter });
      const result = await capabilities.holdItem({ item: "ender_eye", durationMs: 300 });
      assert.equal(result.status, "rejected", result.summary);
      assert.equal(result.stopReason, "requires_brief_use");
      assert.equal(methods(bot).includes("activateItem"), false);
      assert.match(result.summary, /item\.use/);
    } finally {
      await adapter.shutdown();
    }
  });
});

test("item.use ender_eye handles low-TPS 4.7s flights, tracks falling drops to rest, reports landing medium, and front-loads bearing/outcome/dropEntityId", async (t) => {
  const cases = [
    {
      label: "low-TPS 4.7s flight + falling drop settles onto grass_block and front-loads key facts",
      despawnMs: 4_700,
      fallPath: [
        { delayMs: 4_750, pos: { x: 1, y: 72, z: -11 } },
        { delayMs: 4_850, pos: { x: 1, y: 68, z: -11 } },
        { delayMs: 4_950, pos: { x: 1, y: 64, z: -11 } },
      ],
      blocks: [block("grass_block", { x: 1, y: 63, z: -11 })],
      expectedY: 64,
      expectSummary: /landed at \(1\.00,64\.00,-11\.00\) on grass_block/,
    },
    {
      label: "drop landing in water reports landed in water with swim/boat hint",
      despawnMs: 500,
      fallPath: [
        { delayMs: 550, pos: { x: 1, y: 66, z: -11 } },
        { delayMs: 650, pos: { x: 1, y: 62.88, z: -11 } },
      ],
      blocks: [block("water", { x: 1, y: 62, z: -11 }, { boundingBox: "empty" })],
      expectedY: 62.88,
      expectSummary: /landed in water at \(1\.00,62\.88,-11\.00\).*move\.swim/i,
    },
    {
      label: "drop resting just above water surface (y=63.0 over water y=62) reports landed in water",
      despawnMs: 500,
      fallPath: [
        { delayMs: 550, pos: { x: 1, y: 63, z: -11 } },
      ],
      blocks: [block("water", { x: 1, y: 62, z: -11 }, { boundingBox: "empty" })],
      expectedY: 63,
      expectSummary: /landed in water at \(1\.00,63\.00,-11\.00\).*move\.swim/i,
    },
    {
      label: "drop landing in lava reports lava hazard",
      despawnMs: 500,
      fallPath: [
        { delayMs: 550, pos: { x: 1, y: 62.5, z: -11 } },
      ],
      blocks: [block("lava", { x: 1, y: 62, z: -11 }, { boundingBox: "empty" })],
      expectedY: 62.5,
      expectSummary: /landed in lava at \(1\.00,62\.50,-11\.00\).*lava hazard/i,
    },
    {
      label: "underground drop embedded inside solid diorite reports embedded in solid diorite",
      despawnMs: 500,
      fallPath: [
        { delayMs: 550, pos: { x: 1, y: 55, z: -11 } },
      ],
      blocks: [block("diorite", { x: 1, y: 55, z: -11 })],
      expectedY: 55,
      expectSummary: /embedded in solid diorite at \(1\.00,55\.00,-11\.00\)/i,
    },
  ] as const;

  for (const tc of cases) {
    await t.test(tc.label, async (sub) => {
      sub.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
      const transport = createActionTransport({
        items: [{ name: "ender_eye", count: 2, slot: 36 }],
        blocks: tc.blocks,
      });
      const adapter = createActionAdapter(transport, { now: () => Date.now() });
      const bot = await startActionAdapter(adapter, transport);
      sub.after(() => adapter.shutdown());
      bot.setQuickBarSlot(0);
      const activate = bot.activateItem.bind(bot);
      bot.activateItem = () => {
        activate();
        bot.entities[10] = eye(10, { x: 1, y: 66, z: 1 });
        setTimeout(() => { Object.assign(bot.entities[10]!.position, { x: 1, y: 72, z: -11 }); }, 350);
        setTimeout(() => { delete bot.entities[10]; }, tc.despawnMs);
        const firstStep = tc.fallPath[0]!;
        const dropEnt = drop(20, { ...firstStep.pos }, "ender_eye");
        setTimeout(() => { bot.entities[20] = dropEnt; }, firstStep.delayMs);
        for (const step of tc.fallPath.slice(1)) {
          setTimeout(() => { Object.assign(dropEnt.position, step.pos); }, step.delayMs);
        }
      };

      const result = await within(
        sub,
        adapter.actions.useItem({ item: "ender_eye", target: { kind: "self" }, timeoutMs: 8_000 }),
        tc.despawnMs + 2_000
      );
      assert.equal(result.status, "completed", result.summary);
      const traj = result.observedEffects.find(({ kind }) => kind === "entity.trajectory")?.observed;
      assert.ok(isRecord(traj), result.summary);
      assert.equal(traj.outcome, "dropped", result.summary);
      assert.equal(traj.dropEntityId, 20, result.summary);
      assert.equal((traj.dropPosition as { y: number }).y, tc.expectedY, result.summary);
      assert.match(result.summary, tc.expectSummary, result.summary);
      // Key 3D flight and landing facts must fit within 200 chars so skill__sequence never clips dy or landing medium.
      const head200 = result.summary.slice(0, 200);
      assert.match(head200, /bearing=0° N, horiz=12\.00, dy=6\.00 \(rising\), outcome=dropped \(dropEntityId=20 /, head200);
      assert.match(head200, tc.expectSummary.source.includes("water") ? /landed in water at/ : tc.expectSummary.source.includes("lava") ? /landed in lava at/ : tc.expectSummary.source.includes("diorite") ? /embedded in solid diorite at/ : /landed at .* on grass_block/, head200);
      assert.match(result.summary, /signals stronghold starter chunk XZ at fixed y=0.*not portal room or true Y/i, result.summary);
    });
  }
});

test("item.use ender_eye reports caller timeoutMs truncation only when short timeoutMs ends flight early", async (t) => {
  const cases = [
    {
      label: "short caller timeoutMs=3000 appends truncation note on in_flight",
      timeoutMs: 3_000,
      abortAtMs: null as number | null,
      maxMs: 3_500,
      expectHint: true,
    },
    {
      label: "negative: caller abort with timeoutMs=8000 omits short timeout note",
      timeoutMs: 8_000,
      abortAtMs: 600,
      maxMs: 1_000,
      expectHint: false,
    },
    {
      label: "negative: full flight cap with timeoutMs=8000 omits short timeout note",
      timeoutMs: 8_000,
      abortAtMs: null as number | null,
      maxMs: 6_000,
      expectHint: false,
    },
  ] as const;

  for (const tc of cases) {
    await t.test(tc.label, async (sub) => {
      sub.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
      const transport = createActionTransport({ items: [{ name: "ender_eye", count: 2, slot: 36 }] });
      const adapter = createActionAdapter(transport, { now: () => Date.now() });
      const bot = await startActionAdapter(adapter, transport);
      sub.after(() => adapter.shutdown());
      bot.setQuickBarSlot(0);
      const controller = new AbortController();
      const activate = bot.activateItem.bind(bot);
      bot.activateItem = () => {
        activate();
        bot.entities[10] = eye(10, { x: 1, y: 66, z: 1 });
        setTimeout(() => { Object.assign(bot.entities[10]!.position, { x: 1, y: 74, z: -11 }); }, 350);
        if (tc.abortAtMs !== null) {
          setTimeout(() => controller.abort(), tc.abortAtMs);
        }
      };

      const result = await within(
        sub,
        adapter.actions.useItem({
          item: "ender_eye",
          target: { kind: "self" },
          timeoutMs: tc.timeoutMs,
          signal: controller.signal,
        }),
        tc.maxMs
      );
      assert.equal(result.status, "completed", result.summary);
      if (tc.expectHint) {
        assert.match(result.summary, /caller timeoutMs=3000.*omit timeoutMs or pass >=6500/i, result.summary);
      } else {
        assert.doesNotMatch(result.summary, /caller timeoutMs=/i, result.summary);
      }
    });
  }
});
