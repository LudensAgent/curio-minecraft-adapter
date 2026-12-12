import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
} from "./fixtures/action-owner.ts";
import { createCapabilityBody, stubNavigation } from "./fixtures/capability-body.ts";

test("walk_waypoints confirms jump release after a step-up pulse", async (t) => {
  const cases = [
    { label: "completion", status: "completed", reason: null },
    { label: "timeout", status: "cancelled", reason: "timeout", timeoutMs: 250 },
    { label: "abort", status: "cancelled", reason: "aborted" },
  ] as const;
  for (const scenario of cases) {
    await t.test(scenario.label, async (t) => {
      const timeoutMs = "timeoutMs" in scenario ? scenario.timeoutMs : 1_000;
      if (scenario.label === "timeout") {
        t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
      }
      const destination = { x: 0.5, y: 65, z: 2.5 };
      const transport = createActionTransport({
        position: { x: 0.5, y: 64, z: 1.5 },
        blocks: [
          block("stone", { x: 0, y: 63, z: 1 }),
          block("air", { x: 0, y: 64, z: 1 }),
          block("air", { x: 0, y: 65, z: 1 }),
          block("air", { x: 0, y: 66, z: 1 }),
          block("stone", { x: 0, y: 64, z: 2 }),
          block("air", { x: 0, y: 65, z: 2 }),
          block("air", { x: 0, y: 66, z: 2 }),
          block("stone", { x: 0, y: 64, z: 3 }),
          block("air", { x: 0, y: 65, z: 3 }),
          block("air", { x: 0, y: 66, z: 3 }),
        ],
      });
      const adapter = createActionAdapter(transport, { now: () => Date.now() });
      const bot = await startActionAdapter(adapter, transport);
      t.after(async () => { await adapter.shutdown(); });
      bot.autoMove = false;

      const abort = new AbortController();
      const setControl = bot.setControlState.bind(bot);
      bot.setControlState = (key, held) => {
        setControl(key, held);
        if (key !== "jump" || !held) return;
        if (scenario.label === "completion") {
          bot.setPosition(destination.x, destination.y, destination.z);
        } else if (scenario.label === "abort") {
          abort.abort();
        }
      };
      const releaseReadbacks = new Map<string, boolean | undefined>();
      const getControl = bot.getControlState.bind(bot);
      bot.getControlState = (key) => {
        const state = getControl(key);
        releaseReadbacks.set(key, state);
        return state;
      };

      const walk = adapter.actions.walkWaypoints({
        waypoints: [destination],
        allowStepUp: true,
        signal: abort.signal,
        timeoutMs,
      });
      if (scenario.label === "timeout") {
        await new Promise<void>((resolve) => setImmediate(resolve));
        t.mock.timers.tick(timeoutMs - 1);
        await new Promise<void>((resolve) => setImmediate(resolve));
        t.mock.timers.tick(1);
      }
      const result = await walk;

      assert.equal(result.status, scenario.status, result.summary);
      assert.equal(result.stopReason, scenario.reason, result.summary);
      assert.ok(bot.calls.some(({ method, args }) =>
        method === "setControlState" && args[0] === "jump" && args[1] === true
      ), "the step-up must engage jump");
      assert.equal(bot.controls.jump, false);
      assert.equal(bot.controls.forward, false);
      assert.equal(releaseReadbacks.get("jump"), false, "jump release must be verified by the owner");
    });
  }
});

const ORE = { x: 3, y: 64, z: 0 };
const DROP_POSITION = { x: 3.123, y: 64.123, z: 0.5 };

function dropEntity(id: number, position = { ...DROP_POSITION }) {
  return {
    id,
    name: "item",
    type: "other",
    position,
    isValid: true,
    getDroppedItem() {
      return { name: "raw_iron", count: 1 };
    },
  };
}

test("mine_cell reports post-dig evidence without moving or switching tools", async (t) => {
  const dropped = {
    entityId: 1482, item: "raw_iron", count: 1,
    position: { x: 3.12, y: 64.12, z: 0.5 }, distance: 2.63,
  };
  const remoteNote = " (mined from 3m away; no new item drops observed near the block; block.mine only removes the block and does not move to collect drops)";
  const observedNote = " (nearby drop observed: raw_iron x1 entityId=1482 at (3.12,64.12,0.5), 2.63m away; block.mine does not move to collect drops)";
  const cases = [
    {
      label: "newly spawned drop takes priority over a nearer existing stack",
      before: [dropEntity(10, { x: 2.5, y: 64, z: 0.5 })],
      spawned: [dropEntity(1482)],
      note: observedNote,
      drops: [dropped],
    },
    {
      label: "returns at most three valid drops ordered by distance from the player",
      spawned: [
        dropEntity(1, { x: 0.25, y: 64, z: 0.5 }),
        dropEntity(2, { x: 5, y: 64, z: 0.5 }),
        dropEntity(3, { x: 4, y: 64, z: 0.5 }),
        { ...dropEntity(4), id: 4.5 },
        dropEntity(5, { x: Number.NaN, y: 64, z: 0.5 }),
        { ...dropEntity(6), name: "zombie", getDroppedItem: () => ({ name: "raw_iron", count: 0 }) },
        { ...dropEntity(7, { x: 3.5, y: 64, z: 0.5 }), name: "item_stack" },
        dropEntity(1482),
      ],
      note: observedNote,
      drops: [
        dropped,
        { ...dropped, entityId: 7, position: { x: 3.5, y: 64, z: 0.5 }, distance: 3 },
        { ...dropped, entityId: 3, position: { x: 4, y: 64, z: 0.5 }, distance: 3.5 },
      ],
    },
    { label: "merged stack near target", before: [dropEntity(1482)], note: observedNote, drops: [dropped] },
    {
      label: "an existing stack already within pickup distance is ignored",
      feetX: 2.5, before: [dropEntity(1482)], note: "",
    },
    {
      label: "an existing remote stack outside the merge radius is ignored",
      before: [dropEntity(1482, { x: 1.5, y: 64, z: 0.5 })], note: remoteNote,
    },
    {
      label: "spawn packet arrives before readable item metadata",
      spawned: [{
        ...dropEntity(1482), name: "", type: "item",
        getDroppedItem() { throw new TypeError("item metadata has not arrived"); },
      }],
      note: " (nearby drop observed: item entityId=1482 at (3.12,64.12,0.5), 2.63m away; block.mine does not move to collect drops)",
      drops: [{ ...dropped, item: null, count: null }],
    },
    { label: "remote break before the spawn packet", note: remoteNote },
    { label: "remote fire removal has no reach note", blockName: "soul_fire", note: "" },
    { label: "close-range break without an observed drop", feetX: 1.5, note: "" },
    {
      label: "unharvestable ore suppresses drop evidence and the reach note",
      cannotHarvest: true, spawned: [dropEntity(1482)],
      headNote: " (broke with empty hand; no item drop)",
      note: " — requires proper pickaxe/tool tier to harvest",
    },
  ];
  for (const scenario of cases) {
    await t.test(scenario.label, async (t) => {
      const feet = { x: scenario.feetX ?? 0.5, y: 64, z: 0.5 };
      const blockName = scenario.blockName ?? "iron_ore";
      const targetBlock = {
        ...block(blockName, ORE),
        ...(scenario.cannotHarvest ? { canHarvest: () => false } : {}),
      };
      const transport = createActionTransport({
        position: feet,
        blocks: [targetBlock],
        entities: scenario.before ?? [],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(async () => { await adapter.shutdown(); });
      const dig = bot.dig.bind(bot);
      bot.dig = async (target) => {
        await dig(target);
        for (const entity of scenario.spawned ?? []) bot.entities[entity.id] = entity;
      };

      const result = await adapter.actions.mineCell({ position: ORE });

      assert.equal(result.status, "completed", result.summary);
      assert.equal(result.summary, `mine_cell removed ${blockName}${scenario.headNote ?? ""} at 3,64,0 (now air)${scenario.note}`);
      const evidence = result.observedEffects.filter(({ kind }) => kind === "block.nearby_drops");
      if (scenario.drops === undefined) {
        assert.deepEqual(evidence, []);
      } else {
        const [effect] = evidence;
        assert.equal(evidence.length, 1);
        assert.ok(effect);
        assert.equal(effect.target, "3,64,0");
        assert.equal(effect.source, "readback");
        assert.ok(Number.isFinite(effect.observedAt));
        assert.deepEqual(effect.observed, { drops: scenario.drops });
      }
      assert.deepEqual(bot.getPosition(), feet);
      assert.ok(bot.calls.every(({ method }) => method !== "setControlState" && method !== "equip"));
    });
  }
});

test("mine_cell exposes sword wear and no-drop evidence within the sequence summary limit", async (t) => {
  for (const scenario of [
    { label: "vanilla wear", wear: 2, measured: null },
    { label: "readback reports one durability", wear: 1, measured: 1 },
  ]) {
    await t.test(scenario.label, async (t) => {
      const target = { ...block("nether_bricks", ORE), canHarvest: () => false };
      const transport = createActionTransport({
        blocks: [target],
        items: [{ name: "iron_sword", count: 1, slot: 36, durabilityUsed: 20 }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const sword = bot.inventory.slots[36]!;
      bot.heldItem = sword;
      const dig = bot.dig.bind(bot);
      bot.dig = async (target) => {
        await dig(target);
        if (scenario.measured !== null) sword.durabilityUsed = 21;
      };

      const result = await adapter.actions.mineCell({ position: ORE });

      assert.equal(result.status, "completed", result.summary);
      assert.ok(result.summary.slice(0, 80).includes(`(broke with iron_sword; no item drop, -${scenario.wear} dur)`), result.summary);
      assert.match(result.summary, /\(now air\) — requires proper pickaxe\/tool tier to harvest/);
      assert.deepEqual(result.observedEffects.find(({ kind }) => kind === "block.harvest")?.observed, {
        heldItem: "iron_sword",
        canHarvest: false,
        nonMatchingToolWear: scenario.wear,
        ...(scenario.measured === null ? {} : { durabilitySpent: scenario.measured }),
      });
      assert.ok(bot.calls.every(({ method }) => !["equip", "unequip", "setQuickBarSlot"].includes(method)));
    });
  }
});

test("gather reports failed drop pickups when mining yielded no inventory gains", async (t) => {
  const cases = [
    { label: "completed mining request", count: 1, collectDrops: true, gain: false, status: "completed" },
    { label: "partial mining request", count: 2, collectDrops: true, gain: false, status: "partial" },
    { label: "drop collection disabled", count: 1, collectDrops: false, gain: false, status: "completed" },
    { label: "inventory gain despite failed approach", count: 1, collectDrops: true, gain: true, status: "completed" },
  ] as const;
  for (const scenario of cases) {
    await t.test(scenario.label, async () => {
      const body = createCapabilityBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        blockAt: (x, y, z) => x === 3 && y === 64 && z === 0 ? "iron_ore" : "air",
        entities: [1482, 1490].map((id) => ({
          id, position: { ...DROP_POSITION }, name: "item", type: "item",
          item: { name: "raw_iron", count: 1 },
        })),
      });
      const navigation = stubNavigation(body, {
        status: "BLOCKED",
        stopReason: "no_safe_path",
        after: () => { if (scenario.gain) body.addItem("raw_iron", 1, 36); },
      });
      const result = await createMinecraftCapabilities({ body, navigation }).gather({
        block: "iron_ore",
        maxRadius: 4,
        count: scenario.count,
        collectDrops: scenario.collectDrops,
        authorization: { edit: true },
      });

      assert.equal(result.status, scenario.status, result.summary);
      assert.deepEqual(result.minedCells, [ORE]);
      assert.deepEqual(result.collectedItems, scenario.gain ? { raw_iron: 1 } : {});
      assert.equal(navigation.requests.length, scenario.collectDrops ? 2 : 0);
      if (scenario.collectDrops && !scenario.gain) {
        assert.ok(result.summary.endsWith("; 2 nearby drop(s) not collected (no_safe_path)"), result.summary);
        assert.ok(result.diagnostics.includes("2 observed drop(s) could not be reached for pickup (no_safe_path)"));
      } else {
        assert.doesNotMatch(result.summary, /nearby drop\(s\) not collected/);
        assert.ok(result.diagnostics.every((entry) => !entry.includes("observed drop(s)")));
      }
    });
  }
});
