import assert from "node:assert/strict";
import test from "node:test";

import {
  evaluateCellSealability,
  formatFluidSealHint,
  vanillaBlockMineDurabilityCost,
} from "../src/actions/targets.ts";
import {
  block,
  createActionAdapter,
  createActionTransport,
  methods,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

const TARGET = { x: 2, y: 63, z: 0 };

function mineTransport(options: Parameters<typeof createActionTransport>[0] = {}) {
  return createActionTransport({
    blocks: [block("stone", TARGET), block("stone", { x: 0, y: 63, z: 0 })],
    ...options,
  });
}

test("mine_cell rejects malformed and stale targets without invoking dig", async (t) => {
  const cases = [
    {
      label: "non-integer position",
      request: { position: { x: 1.5, y: 63, z: 0 } },
      reason: "invalid_input",
      blocks: [block("stone", TARGET)],
    },
    {
      label: "unloaded chunk",
      request: { position: { x: 40, y: 63, z: 40 } },
      reason: "target_not_loaded",
      blocks: [block("stone", TARGET)],
    },
    {
      label: "air target",
      request: { position: { x: 1, y: 63, z: 0 } },
      reason: "target_not_mineable",
      blocks: [block("air", { x: 1, y: 63, z: 0 })],
    },
    {
      label: "wrong expected block",
      request: { position: TARGET, expectedBlock: "dirt" },
      reason: "target_mismatch",
      blocks: [block("stone", TARGET)],
    },
    {
      label: "wrong expected state",
      request: { position: TARGET, expectedStateId: 99 },
      reason: "target_mismatch",
      blocks: [block("stone", TARGET, { stateId: 5 })],
    },
    {
      label: "unbreakable",
      request: { position: TARGET },
      reason: "unbreakable",
      blocks: [block("bedrock", TARGET, { diggable: false })],
    },
  ] as const;

  for (const item of cases) {
    await t.test(item.label, async () => {
      const transport = createActionTransport({ blocks: [...item.blocks] });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);

      const result = await adapter.actions.mineCell(item.request as never);
      assert.equal(result.status, "rejected");
      assert.equal(result.stopReason, item.reason);
      assert.equal(result.sdkOutcome, "not_invoked");
      assert.equal(methods(bot).includes("dig"), false);
      assert.equal(methods(bot).includes("equip"), false);
      await adapter.shutdown();
    });
  }
});

test("mine_cell rejects an unreachable target and never searches for another cell", async () => {
  const transport = mineTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  const canDig = bot.canDigBlock.bind(bot);
  bot.canDigBlock = (target: unknown) => {
    canDig(target);
    return false;
  };

  const result = await adapter.actions.mineCell({ position: TARGET });
  assert.equal(result.status, "rejected");
  assert.equal(result.stopReason, "out_of_reach");
  assert.equal(methods(bot).includes("dig"), false);
  assert.deepEqual(bot.getBlock(TARGET)?.name, "stone");
  await adapter.shutdown();
});

test("mine_cell digs only the exact requested cell and verifies the readback", async () => {
  const transport = mineTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  const untouched = { ...bot.getBlock({ x: 0, y: 63, z: 0 })! };

  const result = await adapter.actions.mineCell({ position: TARGET });

  assert.equal(result.status, "completed");
  assert.equal(result.stopReason, null);
  assert.equal(result.sdkOutcome, "returned");
  assert.equal(result.observedOutcome, "confirmed");
  assert.equal(result.effectsKnown, true);
  assert.equal(result.attribution, "exact_target_effect");
  assert.equal(bot.getBlock(TARGET)?.name, "air");
  assert.deepEqual(bot.getBlock({ x: 0, y: 63, z: 0 }), untouched);
  assert.deepEqual(
    result.expectedEffects.map((effect) => effect.kind),
    ["block.identity"]
  );
  assert.ok(result.observedEffects.some((effect) => effect.kind === "block.identity"));
  assert.ok(result.beforeCaptureId);
  assert.ok(result.afterCaptureId);
  assert.equal(result.resourceChanges.length, 0);
  assert.equal(methods(bot).includes("equip"), false);
  await adapter.shutdown();
});

test("mine_cell uses only an explicitly requested tool and never auto-selects one", async (t) => {
  await t.test("explicit tool is equipped exactly", async () => {
    const transport = mineTransport({
      items: [
        { name: "iron_pickaxe", count: 1, slot: 38 },
        { name: "diamond_pickaxe", count: 1, slot: 39 },
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);

    const result = await adapter.actions.mineCell({
      position: TARGET,
      tool: { item: "iron_pickaxe", inventorySlot: 38 },
    });

    assert.equal(result.status, "completed");
    assert.equal(bot.heldItem?.name, "iron_pickaxe");
    const equipCalls = bot.calls.filter((call) => call.method === "equip");
    assert.equal(equipCalls.length, 1);
    assert.equal((equipCalls[0].args[0] as { name: string }).name, "iron_pickaxe");
    await adapter.shutdown();
  });

  await t.test("missing explicit tool is rejected before digging", async () => {
    const transport = mineTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);

    const result = await adapter.actions.mineCell({
      position: TARGET,
      tool: { item: "iron_pickaxe" },
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "missing_item");
    assert.equal(methods(bot).includes("dig"), false);
    await adapter.shutdown();
  });

  await t.test("slot mismatch is rejected", async () => {
    const transport = mineTransport({
      items: [{ name: "stone", count: 4, slot: 38 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);

    const result = await adapter.actions.mineCell({
      position: TARGET,
      tool: { item: "iron_pickaxe", inventorySlot: 38 },
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "inventory_slot_mismatch");
    assert.equal(result.summary, "cannot use iron_pickaxe: inventory_slot_mismatch (no matching stacks in inventory)");
    assert.equal(methods(bot).includes("dig"), false);
    await adapter.shutdown();
  });

  await t.test("an equip that does not take effect prevents the dig", async () => {
    const transport = mineTransport({
      items: [{ name: "iron_pickaxe", count: 1, slot: 38 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.failEquip = true;

    const result = await adapter.actions.mineCell({
      position: TARGET,
      tool: { item: "iron_pickaxe", inventorySlot: 38 },
    });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "tool_equip_unconfirmed");
    assert.equal(methods(bot).includes("dig"), false);
    await adapter.shutdown();
  });
});

test("mine_cell reports matching tool slots and honors the caller's slot choice", async (t) => {
  const fresh = { name: "iron_pickaxe", count: 1, slot: 36, durabilityUsed: 0 };
  const worn = { ...fresh, slot: 39, durabilityUsed: 12 };
  const unlocated = { ...worn, slot: Number.NaN };
  const chooseSlot = " (matching stacks in slots: 36, 39). Pass one as inventorySlot";
  const required = "switching to iron_pickaxe requires an explicit inventorySlot";
  const cases = [
    {
      label: "no matching stack", picks: [], handSlot: 38, hint: " (no matching stacks in inventory)",
      omittedReason: "missing_item", omittedSummary: "the inventory does not contain iron_pickaxe", finalSlot: null,
    },
    {
      label: "one matching stack", picks: [fresh], handSlot: 38,
      hint: " (pass inventorySlot 36 or omit inventorySlot because only that slot matches)",
      omittedReason: null, finalSlot: 36,
    },
    {
      label: "distinct stacks with another item held", picks: [fresh, worn], handSlot: 38, hint: `${chooseSlot}.`,
      omittedReason: "inventory_slot_required",
      omittedSummary: `${required} (matching stacks in slots: 36, 39)`,
      finalSlot: 39,
    },
    {
      label: "distinct stacks with the worn pick held", picks: [fresh, worn], handSlot: 39,
      hint: `${chooseSlot} or omit inventorySlot to use the matching stack already held in the main hand.`,
      omittedReason: null, finalSlot: 39,
    },
    {
      label: "identical copies with another item held", picks: [fresh, { ...fresh, slot: 39 }], handSlot: 38,
      hint: `${chooseSlot}.`, omittedReason: null, finalSlot: 36,
    },
    {
      label: "matching stack with no readable slot", picks: [unlocated], handSlot: 38,
      hint: " (matching stacks have no readable inventory slots)", omittedReason: "inventory_slot_required",
      omittedSummary: `${required} (matching stacks have no readable inventory slots)`, finalSlot: null,
    },
    {
      label: "distinct stacks with only one readable slot", picks: [fresh, unlocated], handSlot: 38,
      hint: " (matching stacks in slots: 36). Pass one as inventorySlot.", omittedReason: "inventory_slot_required",
      omittedSummary: `${required} (matching stacks in slots: 36)`, finalSlot: 36,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const transport = mineTransport({
        items: [...row.picks, { name: "stone", count: 4, slot: 38 }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.quickBarSlot = row.handSlot - 36;
      bot.heldItem = bot.inventory.slots[row.handSlot] ?? null;

      const tool = { item: "iron_pickaxe" };
      for (const [inventorySlot, reason] of [[38, "inventory_slot_mismatch"], [37, "inventory_slot_empty"]] as const) {
        const result = await adapter.actions.mineCell({ position: TARGET, tool: { ...tool, inventorySlot } });
        assert.equal(result.status, "rejected", result.summary);
        assert.equal(result.stopReason, reason);
        assert.equal(result.summary, `cannot use iron_pickaxe: ${reason}${row.hint}`);
        assert.equal(result.sdkOutcome, "not_invoked");
      }
      if (row.omittedReason !== null) {
        const result = await adapter.actions.mineCell({ position: TARGET, tool });
        assert.equal(result.status, "rejected", result.summary);
        assert.equal(result.stopReason, row.omittedReason);
        assert.equal(result.summary, row.omittedSummary);
        assert.equal(result.sdkOutcome, "not_invoked");
      }
      assert.deepEqual(methods(bot).filter(method => ["equip", "setQuickBarSlot", "dig"].includes(method)), []);
      assert.equal(bot.getBlock(TARGET)?.name, "stone");

      if (row.finalSlot === null) return;
      const retry = await adapter.actions.mineCell({
        position: TARGET, tool: row.omittedReason === null ? tool : { ...tool, inventorySlot: row.finalSlot },
      });
      assert.equal(retry.status, "completed", retry.summary);
      assert.equal(bot.heldItem?.slot, row.finalSlot);
    });
  }
});

test("a returned dig that leaves the target unchanged is not completed", async () => {
  const transport = mineTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.digChangesBlock = false;

  const result = await adapter.actions.mineCell({ position: TARGET });
  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "target_unchanged");
  assert.equal(result.observedOutcome, "not_observed");
  assert.equal(result.sdkOutcome, "returned");
  assert.equal(result.effectsKnown, true);
  assert.equal(bot.getBlock(TARGET)?.name, "stone");
  await adapter.shutdown();
});

test("an interrupted mine_cell stops digging and reports the hand used", async (t) => {
  for (const row of [
    { stop: "timeout", held: "melon_slice", note: "(attempted with melon_slice)" },
    { stop: "aborted", held: null, note: "(attempted with empty hand)" },
  ] as const) {
    await t.test(`${row.stop} with ${row.held ?? "empty hand"}`, async (t) => {
      const transport = mineTransport({
        items: [
          { name: "diamond_pickaxe", count: 1, slot: 37 },
          ...(row.held === null ? [] : [{ name: row.held, count: 4, slot: 36 }]),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.heldItem = bot.items.find(({ slot }) => slot === 36) ?? null;
      bot.hangDig = true;
      const controller = new AbortController();
      if (row.stop === "aborted") {
        const dig = bot.dig.bind(bot);
        bot.dig = (target) => {
          const pending = dig(target);
          queueMicrotask(() => controller.abort());
          return pending;
        };
      }

      const result = await adapter.actions.mineCell({
        position: TARGET,
        ...(row.stop === "aborted" ? { signal: controller.signal } : { timeoutMs: 120 }),
      });
      assert.equal(result.status, "cancelled");
      assert.equal(result.stopReason, row.stop);
      assert.equal(methods(bot).includes("stopDigging"), true);
      assert.equal(methods(bot).filter((method) => method === "dig").length, 1);
      assert.equal(result.effectsKnown, true);
      assert.equal(bot.getBlock(TARGET)?.name, "stone");
      assert.deepEqual(methods(bot).filter((method) => ["equip", "unequip", "setQuickBarSlot"].includes(method)), []);
      assert.ok(result.summary.endsWith(row.note), result.summary);
    });
  }
});

test("a connection end during a dig is reported as unknown when the target cannot be re-read", async () => {
  const transport = mineTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.hangDig = true;
  const originalBlockAt = bot.blockAt.bind(bot);
  let worldUnavailable = false;
  bot.blockAt = (position: { x: number; y: number; z: number }) => {
    if (worldUnavailable) throw new Error("world unavailable");
    return originalBlockAt(position);
  };

  const pending = adapter.actions.mineCell({ position: TARGET });
  await new Promise((resolve) => setTimeout(resolve, 80));
  worldUnavailable = true;
  bot.emit("end", "server closed");
  const result = await pending;

  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "connection_lost");
  assert.equal(result.effectsKnown, false);
  assert.equal(result.attribution, "unknown");
  await adapter.shutdown();
});


test("mine_cell preserves evidence of interrupted tool preparation and never starts digging", async () => {
  const transport = mineTransport({
    items: [{ name: "iron_pickaxe", count: 1, slot: 38 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.afterEquip = () => bot.emit("end", "drop");

  const result = await adapter.actions.mineCell({
    position: TARGET,
    tool: { item: "iron_pickaxe", inventorySlot: 38 },
  });

  assert.equal(result.status, "cancelled");
  assert.equal(result.stopReason, "connection_lost");
  assert.equal(result.sdkOutcome, "unknown");
  assert.ok(methods(bot).includes("equip"));
  assert.equal(methods(bot).includes("dig"), false);
  assert.equal(bot.getBlock(TARGET)?.name, "stone");
  await adapter.shutdown();
});

test("mine_cell enforces 4.5-block reach to the target box and rejects occluded blocks behind solid walls", async (t) => {
  await t.test("rejects a block beyond 4.5 blocks from eye", async () => {
    const far = { x: 6, y: 65, z: 0 };
    const transport = createActionTransport({
      blocks: [block("stone", far)],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.mineCell({ position: far });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "out_of_reach");
    assert.equal(methods(bot).includes("dig"), false);
    await adapter.shutdown();
  });

  await t.test("rejects a block fully occluded by observed solid blocks", async () => {
    const behindWall = { x: 2, y: 64, z: 0 };
    const transport = createActionTransport({
      blocks: [
        block("stone", behindWall),
        block("stone", { x: 1, y: 64, z: 0 }),
        block("stone", { x: 1, y: 65, z: 0 }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.mineCell({ position: behindWall });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "target_occluded");
    assert.equal(methods(bot).includes("dig"), false);
    await adapter.shutdown();
  });

  await t.test("allows mining a partially visible block whose face center is grazed by an adjacent leaf", async () => {
    // Eye is at (0.5, 65.62, 0.5). Target trunk at (2, 66, 0) has a leaf at
    // (1, 66, 0) covering its west face, while its bottom face (y=66.02) and
    // front-lower corner are unobstructed.
    const trunk = { x: 2, y: 66, z: 0 };
    const transport = createActionTransport({
      blocks: [
        block("oak_log", trunk),
        block("oak_leaves", { x: 1, y: 66, z: 0 }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.mineCell({ position: trunk });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(methods(bot).includes("dig"), true);
    await adapter.shutdown();
  });
});

test("mine_cell rejects obsidian breaking that exceeds the 30s action timeout bound", async (t) => {
  for (const entry of [
    { name: "empty hand on obsidian", blockName: "obsidian", tool: undefined, expectRejected: true },
    { name: "stone_pickaxe on obsidian", blockName: "obsidian", tool: "stone_pickaxe", expectRejected: true },
    { name: "iron_pickaxe on crying_obsidian", blockName: "crying_obsidian", tool: "iron_pickaxe", expectRejected: true },
    { name: "diamond_pickaxe on obsidian", blockName: "obsidian", tool: "diamond_pickaxe", expectRejected: false },
    { name: "netherite_pickaxe on crying_obsidian", blockName: "crying_obsidian", tool: "netherite_pickaxe", expectRejected: false },
  ]) {
    await t.test(entry.name, async () => {
      const transport = createActionTransport({
        blocks: [block(entry.blockName, TARGET)],
        ...(entry.tool === undefined
          ? {}
          : { items: [{ name: entry.tool, count: 1, slot: 36 }] }),
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      const result = await adapter.actions.mineCell({
        position: TARGET,
        ...(entry.tool === undefined
          ? {}
          : { tool: { item: entry.tool, inventorySlot: 36 } }),
      });
      if (entry.expectRejected) {
        assert.equal(result.status, "rejected");
        assert.equal(result.stopReason, "dig_exceeds_timeout");
        assert.equal(methods(bot).includes("dig"), false);
      } else {
        assert.equal(result.status, "completed");
        assert.equal(methods(bot).includes("dig"), true);
      }
      await adapter.shutdown();
    });
  }
});

test("mine_cell reports exposed adjacent water or lava factually without auto-placing", async (t) => {
  for (const entry of [
    {
      name: "adjacent water reported with seal hint",
      neighbors: [block("water", { x: TARGET.x + 1, y: TARGET.y, z: TARGET.z })],
      expectExposed: true,
      expectMatch: /exposed adjacent water at \(3,63,0\).*cell \(2,63,0\) or replaceable water at \(3,63,0\).*block\.place/,
    },
    {
      name: "adjacent lava prioritized over water",
      neighbors: [
        block("water", { x: TARGET.x + 1, y: TARGET.y, z: TARGET.z }),
        block("lava", { x: TARGET.x, y: TARGET.y + 1, z: TARGET.z }),
      ],
      expectExposed: true,
      expectMatch: /exposed adjacent lava at \(2,64,0\), water at \(3,63,0\)/,
    },
    {
      name: "no adjacent fluid emits no fluid note",
      neighbors: [],
      expectExposed: false,
      expectMatch: /exposed adjacent/,
    },
  ]) {
    await t.test(entry.name, async () => {
      const transport = createActionTransport({
        blocks: [block("stone", TARGET), ...entry.neighbors],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      const result = await adapter.actions.mineCell({ position: TARGET });
      assert.equal(result.status, "completed", result.summary);
      assert.equal(methods(bot).includes("placeBlock"), false);
      if (entry.expectExposed) {
        assert.match(result.summary, entry.expectMatch);
      } else {
        assert.doesNotMatch(result.summary, entry.expectMatch);
      }
      await adapter.shutdown();
    });
  }

  await t.test("recessed cave fluid with no visible support face is not falsely advertised as placeable", async () => {
    const transport = createActionTransport({
      blocks: [
        block("stone", TARGET),
        block("stone", { x: 2, y: 62, z: 0 }),
        block("stone", { x: 2, y: 64, z: 0 }),
        block("stone", { x: 2, y: 63, z: 1 }),
        block("stone", { x: 2, y: 63, z: -1 }),
        block("water", { x: 3, y: 63, z: 0 }),
        block("water", { x: 3, y: 62, z: 0 }),
        block("stone", { x: 3, y: 64, z: 0 }),
        block("stone", { x: 4, y: 63, z: 0 }),
        block("stone", { x: 3, y: 63, z: 1 }),
        block("stone", { x: 3, y: 63, z: -1 }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.mineCell({ position: TARGET });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(methods(bot).includes("placeBlock"), false);
    assert.match(result.summary, /cell \(2,63,0\) can be sealed with block\.place/);
    assert.match(result.summary, /no visible support face/);
    assert.doesNotMatch(result.summary, /or replaceable water at \(3,63,0\) can be sealed/);
    await adapter.shutdown();
  });
});

test("mine_cell reports observed harvest-capable inventory tools on no-drop breaks without auto-equipping", async (t) => {
  for (const entry of [
    {
      name: "inventory has stone_pickaxe in hotbar and iron_pickaxe in main inventory",
      items: [
        { name: "iron_pickaxe", count: 1, slot: 12, type: 702 },
        { name: "stone_pickaxe", count: 1, slot: 36, type: 701 },
        { name: "dirt", count: 8, slot: 37, type: 10 },
      ],
      harvestTypes: new Set([701, 702]),
      expectHint:
        /no item drop.*harvest-capable tool\(s\) observed in inventory: stone_pickaxe slot 36, iron_pickaxe slot 12.*pass tool:/,
    },
    {
      name: "inventory has no harvest-capable tool",
      items: [{ name: "dirt", count: 8, slot: 37, type: 10 }],
      harvestTypes: new Set([701]),
      expectHint: null,
    },
  ]) {
    await t.test(entry.name, async () => {
      const stoneBlock = {
        ...block("stone", TARGET),
        canHarvest: (toolType: number | null) =>
          toolType !== null && entry.harvestTypes.has(toolType),
      };
      const transport = createActionTransport({
        blocks: [stoneBlock],
        items: entry.items,
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      const result = await adapter.actions.mineCell({ position: TARGET });
      assert.equal(result.status, "completed", result.summary);
      // Autonomy invariant: mine_cell never auto-switches or equips an omitted tool.
      assert.equal(methods(bot).includes("equip"), false);
      assert.match(result.summary, /no item drop/);
      if (entry.expectHint !== null) {
        assert.match(result.summary, entry.expectHint);
      } else {
        assert.doesNotMatch(result.summary, /harvest-capable tool/);
      }
      await adapter.shutdown();
    });
  }

  await t.test("prototype/method canHarvest reading this.harvestTools still emits no-drop warning", async () => {
    // Regression for INC-040: real prismarine-block Block.prototype.canHarvest
    // reads `this.harvestTools` and throws TypeError if called unbound.
    const stoneBlock = {
      ...block("stone", TARGET),
      harvestTools: { 821: true } as Record<number, boolean>,
      canHarvest(this: { harvestTools?: Record<number, boolean> }, toolType: number | null) {
        return toolType !== null && Boolean(this.harvestTools?.[toolType]);
      },
    };
    const transport = createActionTransport({
      blocks: [stoneBlock],
      items: [
        { name: "iron_shovel", count: 1, slot: 36, type: 830 },
        { name: "stone_pickaxe", count: 1, slot: 37, type: 821 },
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.heldItem = bot.inventory.slots[36];
    const result = await adapter.actions.mineCell({ position: TARGET });
    assert.equal(result.status, "completed", result.summary);
    assert.match(result.summary, /broke with iron_shovel; no item drop/);
    assert.match(result.summary, /stone_pickaxe slot 37/);
    const harvestEffect = result.observedEffects.find((e) => e.kind === "block.harvest");
    assert.ok(harvestEffect, "expected block.harvest observed effect");
    assert.equal((harvestEffect.observed as { canHarvest?: boolean }).canHarvest, false);
    assert.equal((harvestEffect.observed as { heldItem?: string }).heldItem, "iron_shovel");
    await adapter.shutdown();
  });
});

test("evaluateCellSealability, formatFluidSealHint, and executeRespawn handle overlap, reach, support, and post-drown air_supply reset", async (t) => {
  for (const tc of [
    {
      label: "body overlap on breach cell while fluid cell is clickable",
      bp: { x: 0, y: 64, z: 0 },
      fp: { x: 1, y: 64, z: 0 },
      fluid: "water",
      feet: { x: 0.5, y: 64, z: 0.5 },
      eye: { x: 0.5, y: 65.62, z: 0.5 },
      cell: (p: { x: number; y: number; z: number }) =>
        p.y === 63 ? ("solid" as const) : ("non_solid" as const),
      expectMatch: /replaceable water at \(1,64,0\) can be sealed.*cell \(0,64,0\) overlaps player body/,
    },
    {
      label: "body overlap on breach cell while fluid cell has no solid support",
      bp: { x: 0, y: 64, z: 0 },
      fp: { x: 1, y: 64, z: 0 },
      fluid: "water",
      feet: { x: 0.5, y: 64, z: 0.5 },
      eye: { x: 0.5, y: 65.62, z: 0.5 },
      cell: () => "non_solid" as const,
      expectMatch: /step clear of \(0,64,0\).*has no adjacent solid support/,
    },
    {
      label: "both cells beyond reach",
      bp: { x: 10, y: 64, z: 0 },
      fp: { x: 11, y: 64, z: 0 },
      fluid: "lava",
      feet: { x: 0.5, y: 64, z: 0.5 },
      eye: { x: 0.5, y: 65.62, z: 0.5 },
      cell: (p: { x: number; y: number; z: number }) =>
        p.y === 63 ? ("solid" as const) : ("non_solid" as const),
      expectMatch: /neither \(10,64,0\) \(is outside reach\) nor \(11,64,0\) \(is outside reach\)/,
    },
    {
      label: "bubble_column with body overlap on breach cell",
      bp: { x: 0, y: 64, z: 0 },
      fp: { x: 1, y: 64, z: 0 },
      fluid: "bubble_column",
      feet: { x: 0.5, y: 64, z: 0.5 },
      eye: { x: 0.5, y: 65.62, z: 0.5 },
      cell: () => "non_solid" as const,
      expectMatch: /step clear of \(0,64,0\) before sealing/,
    },
    {
      label: "null eye with solid support falls back to placeable",
      bp: { x: 1, y: 64, z: 0 },
      fp: { x: 2, y: 64, z: 0 },
      fluid: "water",
      feet: null,
      eye: null,
      cell: (p: { x: number; y: number; z: number }) =>
        p.y === 63 ? ("solid" as const) : ("non_solid" as const),
      expectMatch: /cell \(1,64,0\) or replaceable water at \(2,64,0\) can be sealed/,
    },
  ]) {
    await t.test(tc.label, () => {
      const hint = formatFluidSealHint(tc.bp, tc.fp, tc.fluid, tc.feet, tc.eye, tc.cell);
      assert.match(hint, tc.expectMatch);
      const check = evaluateCellSealability(tc.bp, tc.feet, tc.eye, tc.cell);
      assert.equal(typeof check.placeable, "boolean");
    });
  }

  await t.test("actions.respawn clears drowned entity.metadata[1] air_supply upon confirmed recovery", async () => {
    const transport = createActionTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const metadata: unknown[] = [0, -20];
    Object.assign(bot, {
      health: 0,
      isAlive: false,
      oxygenLevel: 0,
      respawn: () => {
        Object.assign(bot, { health: 20, isAlive: true });
      },
      entity: {
        ...bot.entity,
        metadata,
      },
    });
    const res = await adapter.actions.respawn!({});
    assert.equal(res.status, "completed", res.summary);
    assert.equal(metadata[1], 300);
    assert.equal((bot as unknown as { oxygenLevel?: number }).oxygenLevel, 20);
    await adapter.shutdown();
  });
});

test("mine_cell honors explicit empty-hand requests and reports the hand used", async (t) => {
  const cases: readonly {
    label: string;
    blockName: string;
    item?: string;
    slot?: number;
    fill?: number;
    method?: string;
    argument?: string | number;
    reason?: string;
    throws?: boolean;
    breakShears?: boolean;
    noHotbarSwitch?: boolean;
    openWindow?: boolean;
    unchanged?: boolean;
    sdkCalls?: readonly (readonly (string | number)[])[];
    note?: string;
  }[] = [
    { label: "first empty hotbar slot", blockName: "oak_leaves", item: "empty", method: "setQuickBarSlot", argument: 1 },
    { label: "explicit empty hotbar slot", blockName: "grass", item: "empty", slot: 40, method: "setQuickBarSlot", argument: 4 },
    { label: "transport without a hotbar switch uses unequip", blockName: "grass", item: "empty", noHotbarSwitch: true,
      method: "unequip", argument: "hand" },
    { label: "unconfirmed hotbar switch uses unequip", blockName: "grass", item: "empty", unchanged: true,
      sdkCalls: [["setQuickBarSlot", 1], ["unequip", "hand"]] },
    { label: "an unconfirmed request for another empty slot stops", blockName: "grass", item: "empty", slot: 40,
      unchanged: true, method: "setQuickBarSlot", argument: 4, reason: "tool_equip_unconfirmed" },
    { label: "full hotbar with space in main inventory", blockName: "grass", item: "empty", fill: 8, method: "unequip", argument: "hand" },
    { label: "main inventory slot", blockName: "oak_leaves", item: "empty", slot: 35, reason: "invalid_input" },
    { label: "off-hand slot", blockName: "oak_leaves", item: "empty", slot: 45, reason: "invalid_input" },
    { label: "occupied pinned slot", blockName: "grass", item: "empty", slot: 36, reason: "inventory_slot_not_empty" },
    { label: "leaves with implicit held shears", blockName: "oak_leaves" },
    { label: "grass with implicit held shears", blockName: "grass" },
    { label: "shears break during the dig", blockName: "oak_leaves", breakShears: true },
    { label: "sheared tall grass drops the shorter plant", blockName: "tall_grass",
      note: "shears harvest two grass items from tall_grass and suppress wheat seed drops" },
    { label: "all storage slots occupied", blockName: "grass", item: "empty", fill: 35, reason: "empty_hand_unavailable" },
    { label: "full storage leaves the container window open", blockName: "grass", item: "empty", fill: 35,
      openWindow: true, reason: "empty_hand_unavailable" },
    { label: "fallback throws", blockName: "oak_leaves", item: "empty", fill: 8, throws: true, method: "unequip", argument: "hand", reason: "sdk_error" },
  ];
  for (const scenario of cases) {
    await t.test(scenario.label, async (t) => {
      const transport = mineTransport({
        blocks: [block(scenario.blockName, TARGET)],
        items: [
          { name: "shears", count: 1, slot: 36 },
          ...Array.from({ length: scenario.fill ?? 0 }, (_, index) => ({
            name: "stone", count: 64, slot: index < 8 ? 37 + index : 9 + (index - 8),
          })),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.heldItem = bot.inventory.slots[36];
      const openWindow = scenario.openWindow ? { ...bot.inventory, id: 1, slots: [...bot.inventory.slots] } : null;
      bot.currentWindow = openWindow;
      bot.unequipThrows = scenario.throws ?? false;
      if (scenario.noHotbarSwitch) Reflect.set(bot, "setQuickBarSlot", undefined);
      if (scenario.unchanged) {
        bot.setQuickBarSlot = (slot) => { bot.calls.push({ method: "setQuickBarSlot", args: [slot] }); };
      }
      const handsAtDig: string[] = [];
      const dig = bot.dig.bind(bot);
      bot.dig = async (target) => {
        handsAtDig.push(bot.heldItem?.name ?? "empty");
        await dig(target);
        if (scenario.breakShears) bot.heldItem = null;
      };

      const result = await adapter.actions.mineCell({
        position: TARGET,
        ...(scenario.item === undefined ? {} : { tool: { item: scenario.item, inventorySlot: scenario.slot } }),
      });

      assert.deepEqual(
        bot.calls.filter(({ method }) => ["equip", "unequip", "setQuickBarSlot"].includes(method))
          .map(({ method, args }) => [method, ...args]),
        scenario.sdkCalls ?? (scenario.method === undefined ? [] : [[scenario.method, scenario.argument]]),
        result.summary
      );
      if (openWindow !== null) {
        assert.equal(result.sdkOutcome, "not_invoked");
        assert.equal(bot._client.writes.some(({ name }) => name === "close_window"), false);
        assert.equal(bot.currentWindow, openWindow);
      }
      if (scenario.unchanged && scenario.reason !== undefined) assert.equal(result.sdkOutcome, "returned");
      if (scenario.reason !== undefined) {
        assert.equal(result.status, scenario.throws ? "unknown" : scenario.unchanged ? "failed" : "rejected", result.summary);
        assert.equal(result.stopReason, scenario.reason);
        assert.deepEqual(handsAtDig, []);
        if (scenario.reason === "inventory_slot_not_empty") assert.match(result.summary, /36.*shears/);
        return;
      }
      assert.equal(result.status, "completed", result.summary);
      const held = scenario.item ?? "shears";
      assert.deepEqual(handsAtDig, [held]);
      assert.deepEqual(result.observedEffects.find(({ kind }) => kind === "block.harvest")?.observed,
        { heldItem: held });
      assert.match(result.summary, /^mine_cell removed /);
      if (held === "shears") {
        assert.ok(result.summary.includes(scenario.note ?? `shears harvest the ${scenario.blockName} block itself`), result.summary);
        assert.match(result.summary, /item: "empty"/);
      } else {
        assert.doesNotMatch(result.summary, /shears harvest/);
      }
    });
  }
});

test("mine_cell reports non-matching tool wear from readback or the vanilla rule", async (t) => {
  const cases = [
    { blockName: "acacia_log", item: "diamond_pickaxe", readback: "updated", measured: 1, wear: 1 },
    { blockName: "stripped_acacia_log", item: "diamond_pickaxe", readback: "unchanged", wear: 1, explicit: true },
    { blockName: "warped_stem", item: "diamond_pickaxe", readback: "unchanged", wear: 1 },
    { blockName: "warped_stem", item: "stone_sword", readback: "unchanged", wear: 2 },
    { blockName: "oak_log", item: "iron_sword", readback: "unchanged", wear: 2 },
    { blockName: "hay_block", item: "iron_sword", readback: "unchanged", wear: 2, toolClass: "hoe" },
    { blockName: "glass", item: "iron_sword", readback: "unchanged", wear: 2, toolClass: null },
    { blockName: "glass", item: "trident", readback: "unchanged", wear: 2, toolClass: null },
    { blockName: "cobweb", item: "iron_sword", readback: "harvestable" },
    { blockName: "bamboo", item: "iron_sword", readback: "harvestable" },
    { blockName: "stone", item: "stone_pickaxe", readback: "harvestable" },
    { blockName: "warped_hyphae", item: "stone_sword", readback: "broken", measured: 1, wear: 1 },
    { blockName: "acacia_log", item: "diamond_pickaxe", readback: "broken", preUsed: 98, wear: 1 },
    { blockName: "acacia_log", item: "diamond_pickaxe", readback: "empty hand, occupied slot", preUsed: 99, wear: 1 },
    { blockName: "dirt", item: "diamond_pickaxe", readback: "updated", measured: 1, wear: 1, toolClass: "shovel" },
    { blockName: "iron_ore", item: "wooden_pickaxe", readback: "without canHarvest" },
  ];
  for (const scenario of cases) {
    await t.test(`${scenario.item} on ${scenario.blockName} (${scenario.readback})`, async (t) => {
      const target = block(scenario.blockName, TARGET);
      const harvestableBlock = scenario.readback === "without canHarvest"
        ? target
        : { ...target, canHarvest: () => true };
      const transport = mineTransport({
        blocks: [harvestableBlock],
        items: [{
          name: scenario.item, count: 1, slot: 36,
          durabilityUsed: scenario.preUsed ?? (scenario.readback === "broken" ? 99 : 20), maxDurability: 100,
        }],
      });
      let now = 1_000;
      const adapter = createActionAdapter(transport, { now: () => now });
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.heldItem = bot.inventory.slots[36];
      bot.inventory.items = () => bot.inventory.slots.filter((item) => item !== null);
      const dig = bot.dig.bind(bot);
      bot.dig = async (target) => {
        assert.equal(bot.heldItem?.name, scenario.item);
        await dig(target);
        now += 180;
        if (scenario.readback === "updated" && bot.heldItem !== null) {
          bot.heldItem.durabilityUsed = 21;
        } else if (scenario.readback === "broken") {
          bot.inventory.slots[36] = null;
          bot.heldItem = null;
        } else if (scenario.readback === "empty hand, occupied slot") {
          bot.heldItem = null;
        }
      };

      const result = await adapter.actions.mineCell({
        position: TARGET,
        ...(scenario.explicit ? { tool: { item: scenario.item, inventorySlot: 36 } } : {}),
      });

      assert.equal(result.status, "completed", result.summary);
      assert.deepEqual(methods(bot).filter((method) => ["equip", "unequip", "setQuickBarSlot"].includes(method)), []);
      const harvest = result.observedEffects.find(({ kind }) => kind === "block.harvest")?.observed;
      if (scenario.wear === undefined) {
        assert.doesNotMatch(result.summary, /non-matching|bare-hand speed/);
        assert.ok(result.summary.slice(0, 80).includes(` with ${scenario.item}`), result.summary);
        assert.deepEqual(harvest, {
          heldItem: scenario.item,
          ...(scenario.readback === "harvestable" ? { canHarvest: true } : {}),
        });
        return;
      }
      const toolClass = scenario.toolClass === undefined ? "axe" : scenario.toolClass;
      const expectedWear = scenario.measured === undefined ? "costs" : "spent";
      assert.ok(result.summary.slice(0, 80).includes(`(non-matching ${scenario.item}, -${scenario.wear} dur)`), result.summary);
      assert.ok(result.summary.includes(
        `non-matching ${scenario.item} at bare-hand speed, ${expectedWear} ${scenario.wear} durability without speed benefit`
      ), result.summary);
      if (toolClass === null) {
        assert.doesNotMatch(result.summary, /effective tool class:/);
      } else {
        assert.ok(result.summary.includes(`effective tool class: ${toolClass}; no ${toolClass} observed in inventory`), result.summary);
      }
      assert.match(result.summary, /pass tool: \{ item: "empty" \} to avoid tool wear/);
      assert.deepEqual(harvest, {
        heldItem: scenario.item,
        canHarvest: true,
        ...(toolClass === null ? {} : { effectiveToolClass: toolClass }),
        toolClassMatched: false,
        nonMatchingToolWear: scenario.wear,
        ...(scenario.measured === undefined ? {} : { durabilitySpent: scenario.measured }),
        digDurationMs: 180,
      });
    });
  }
});


test("mine_cell reports effective tools observed in player storage without switching hands", async (t) => {
  const cases = [
    { blockName: "oak_log", held: "dirt", toolClass: "axe",
      tools: [{ name: "iron_axe", slot: 9 }, { name: "stone_axe", slot: 37 },
        { name: "diamond_axe", slot: 39 }, { name: "golden_axe", slot: 10 },
        { name: "netherite_axe", slot: 45 }, { name: "netherite_axe", slot: 4 }],
      observed: [{ name: "stone_axe", slot: 37 }, { name: "diamond_axe", slot: 39 }, { name: "iron_axe", slot: 9 }],
      note: /axe in inventory: stone_axe slot 37, diamond_axe slot 39, iron_axe slot 9 — pass tool: \{ item, inventorySlot \} or call item\.equip/ },
    { blockName: "oak_log", held: "empty", toolClass: "axe", tools: [{ name: "stone_axe", slot: 37 }],
      observed: [{ name: "stone_axe", slot: 37 }], note: /axe in inventory: stone_axe slot 37/ },
    { blockName: "oak_log", held: "empty", toolClass: "axe",
      tools: [{ name: "iron_axe", slot: 45 }, { name: "stone_axe", slot: 4 }],
      note: /no axe observed in inventory/ },
    { blockName: "oak_log", held: "shears", toolClass: "axe", note: /no axe observed in inventory/ },
    { blockName: "dirt", held: "empty", toolClass: "shovel", tools: [{ name: "stone_shovel", slot: 37 }],
      observed: [{ name: "stone_shovel", slot: 37 }], note: /shovel in inventory: stone_shovel slot 37/ },
    { blockName: "dirt", held: "empty" },
    { blockName: "acacia_log", held: "stone_axe" },
    { blockName: "stone", held: "iron_pickaxe" },
    { blockName: "oak_leaves", held: "shears" },
  ];
  for (const scenario of cases) {
    await t.test(`${scenario.held} on ${scenario.blockName} (${scenario.toolClass ?? "quiet"})`, async (t) => {
      const transport = mineTransport({
        blocks: [block(scenario.blockName, TARGET)],
        items: [
          ...(scenario.held === "empty" ? [] : [{ name: scenario.held, slot: 36, count: 1 }]),
          ...(scenario.tools ?? []).map((tool) => ({ ...tool, count: 1 })),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.heldItem = bot.inventory.slots[36];
      const items = bot.inventory.items.bind(bot.inventory);
      bot.inventory.items = () => items().flatMap((item) => item.slot === 37 ? [item, item] : [item]);

      const result = await adapter.actions.mineCell({ position: TARGET });

      assert.equal(result.status, "completed", result.summary);
      assert.deepEqual(methods(bot).filter((method) => ["equip", "unequip", "setQuickBarSlot"].includes(method)), []);
      const harvest = result.observedEffects.find(({ kind }) => kind === "block.harvest")?.observed;
      if (scenario.note === undefined) {
        assert.doesNotMatch(result.summary, /effective tool class:/);
        assert.deepEqual(harvest, { heldItem: scenario.held });
      } else {
        assert.match(result.summary, scenario.note);
        assert.ok(result.summary.includes(`effective tool class: ${scenario.toolClass}`), result.summary);
        assert.doesNotMatch(result.summary, /durability|non-matching/);
        assert.ok(harvest !== null && typeof harvest === "object" && "digDurationMs" in harvest);
        const { digDurationMs, ...toolEvidence } = harvest;
        assert.ok(typeof digDurationMs === "number" && digDurationMs >= 0);
        assert.deepEqual(toolEvidence, {
          heldItem: scenario.held,
          effectiveToolClass: scenario.toolClass,
          toolClassMatched: false,
          ...(scenario.observed === undefined ? {} : { observedEffectiveTools: scenario.observed }),
        });
      }
    });
  }
});


test("mine_cell treats prismarine-block falsy canHarvest returns as not harvestable", async (t) => {
  // Real prismarine-block `Block.prototype.canHarvest(type)` returns `true`,
  // `null` (empty hand), or `undefined` (type absent from `harvestTools`) —
  // never strict `false`. It also reads `this.harvestTools`, so it must be
  // called with the block as `this`.
  const cases = [
    {
      label: "empty hand canHarvest returns null",
      heldSlot: null,
      items: [{ name: "stone_pickaxe", count: 1, slot: 37, type: 821 }],
      canHarvest: false,
      hint: /harvest-capable tool\(s\) observed in inventory: stone_pickaxe slot 37/,
    },
    {
      label: "wrong held item canHarvest returns undefined",
      heldSlot: 36,
      items: [
        { name: "cobblestone", count: 4, slot: 36, type: 30 },
        { name: "stone_pickaxe", count: 1, slot: 37, type: 821 },
      ],
      canHarvest: false,
      hint: /harvest-capable tool\(s\) observed in inventory: stone_pickaxe slot 37/,
    },
    {
      label: "matching pickaxe canHarvest returns true",
      heldSlot: 36,
      items: [{ name: "stone_pickaxe", count: 1, slot: 36, type: 821 }],
      canHarvest: true,
      hint: null,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const stoneBlock = {
        ...block("stone", TARGET),
        harvestTools: { 821: true } as Record<number, boolean>,
        canHarvest(this: { harvestTools?: Record<number, boolean> }, toolType: number | null) {
          return !this.harvestTools || (toolType && this.harvestTools[toolType]);
        },
      };
      const transport = createActionTransport({
        blocks: [stoneBlock],
        items: [...row.items],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.heldItem = row.heldSlot === null ? null : bot.inventory.slots[row.heldSlot];

      const result = await adapter.actions.mineCell({ position: TARGET });

      assert.equal(result.status, "completed", result.summary);
      // Autonomy invariant: a non-harvestable held tool is reported, never swapped.
      assert.equal(methods(bot).includes("equip"), false);
      const harvest = result.observedEffects.find(({ kind }) => kind === "block.harvest")?.observed;
      assert.equal((harvest as { canHarvest?: boolean }).canHarvest, row.canHarvest);
      if (!row.canHarvest) {
        assert.match(result.summary, /\(broke with .*; no item drop\)/);
        assert.match(result.summary, /requires proper pickaxe\/tool tier to harvest/);
        assert.match(result.summary, row.hint!);
      } else {
        assert.doesNotMatch(result.summary, /no item drop/);
      }
    });
  }
});

test("the vanilla mining wear rule separates instant blocks and item classes", () => {
  const cases = [
    ["diamond_pickaxe", "grass", 0],
    ["stone_hoe", "minecraft:oak_sapling", 0],
    ["iron_sword", "brown_mushroom", 0],
    ["trident", "red_tulip", 0],
    ["wooden_axe", "warped_fungus", 0],
    ["stone_shovel", "slime_block", 0],
    ["minecraft:diamond_pickaxe", "minecraft:acacia_log", 1],
    ["trident", "stone", 2],
    ["shears", "tall_grass", 1],
    ["shears", "oak_leaves", 1],
    ["shears", "red_wool", 1],
    ["shears", "glow_lichen", 1],
    ["shears", "stone", 0],
    ["shield", "stone", 0],
  ] as const;
  for (const [item, target, expected] of cases) {
    assert.equal(vanillaBlockMineDurabilityCost(item, target), expected, `${item} on ${target}`);
  }
});

test("mine_cell waits for a short bounded landing settle only after mining underfoot support", async (t) => {
  const cases = [
    {
      label: "underfoot 1-block dig settles before overhead block.place",
      target: { x: 0, y: 63, z: 0 },
      mode: "land_1_block" as const,
      expectSettleEffect: true,
      expectOnGround: true,
      expectY: 63,
      expectAirborneNote: false,
      followUpOverheadPlace: true,
    },
    {
      label: "side block dig skips underfoot settle wait",
      target: { x: 2, y: 63, z: 0 },
      mode: "static" as const,
      expectSettleEffect: false,
      expectOnGround: null,
      expectY: 64,
      expectAirborneNote: false,
      followUpOverheadPlace: false,
    },
    {
      label: "underfoot deep pit exits at bounded cap with honest airborne state",
      target: { x: 0, y: 63, z: 0 },
      mode: "deep_pit" as const,
      expectSettleEffect: true,
      expectOnGround: false,
      expectY: 61.5,
      expectAirborneNote: true,
      followUpOverheadPlace: false,
    },
    {
      label: "AbortSignal cancels underfoot settle wait immediately",
      target: { x: 0, y: 63, z: 0 },
      mode: "abort_mid_fall" as const,
      expectSettleEffect: true,
      expectOnGround: false,
      expectY: 63.6,
      expectAirborneNote: true,
      followUpOverheadPlace: false,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const startPos = { x: 0.5, y: 64, z: 0.5 };
      const blocks = [
        block("stone", { x: 0, y: 63, z: 0 }),
        block("stone", { x: 0, y: 62, z: 0 }),
        block("stone", { x: 2, y: 63, z: 0 }),
        // Loaded air cell + side wall support for optional overhead placement at (0, 65, 0)
        block("air", { x: 0, y: 65, z: 0 }),
        block("stone", { x: 1, y: 65, z: 0 }),
      ];
      const transport = createActionTransport({
        position: startPos,
        onGround: true,
        blocks,
        items: [{ name: "cobblestone", count: 4, slot: 36 }],
      });
      const adapter = createActionAdapter(transport, { now: () => Date.now() });
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });

      const originalDig = bot.dig.bind(bot);
      const controller = new AbortController();
      let fallStep = 0;
      let digDone = false;
      bot.dig = async (targetBlock: unknown) => {
        await originalDig(targetBlock as never);
        digDone = true;
        if (row.mode !== "static") {
          bot.entity.onGround = false;
        }
      };

      let done = false;
      const pending = adapter.actions
        .mineCell({ position: row.target, signal: controller.signal })
        .finally(() => {
          done = true;
        });

      for (let tick = 0; tick < 80 && !done; tick += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (done) break;
        if (digDone) {
          fallStep += 1;
          if (row.mode === "land_1_block") {
            if (fallStep === 4) {
              bot.entity.position = { x: 0.5, y: 63.6, z: 0.5 };
              bot.entity.onGround = false;
            } else if (fallStep >= 7) {
              bot.entity.position = { x: 0.5, y: 63, z: 0.5 };
              bot.entity.onGround = true;
            }
          } else if (row.mode === "deep_pit") {
            bot.entity.position = { x: 0.5, y: Math.max(61.5, 64 - fallStep * 0.25), z: 0.5 };
            bot.entity.onGround = false;
          } else if (row.mode === "abort_mid_fall") {
            bot.entity.position = { x: 0.5, y: 63.6, z: 0.5 };
            bot.entity.onGround = false;
            if (fallStep === 4) controller.abort();
          }
        }
        t.mock.timers.tick(25);
      }

      assert.ok(done, `${row.label}: mineCell must finish within bounded ticks`);
      const result = await pending;
      assert.equal(result.status, "completed", result.summary);
      const settle = result.observedEffects.find(({ kind }) => kind === "self.position");
      if (!row.expectSettleEffect) {
        assert.equal(settle, undefined);
      } else {
        assert.ok(settle !== undefined, `${row.label}: expected self.position settle effect`);
        const obs = settle.observed as { position: { y: number }; onGround: boolean | null; settled: boolean };
        assert.equal(obs.onGround, row.expectOnGround);
        assert.equal(obs.position.y, row.expectY);
        assert.equal(obs.settled, row.expectOnGround === true);
      }
      if (row.expectAirborneNote) {
        assert.match(result.summary, /body still airborne at y=/);
      } else {
        assert.doesNotMatch(result.summary, /body still airborne/);
      }
      if (row.mode === "abort_mid_fall") {
        assert.ok(controller.signal.aborted);
        assert.match((result.diagnostics ?? []).join(" "), /aborted/i);
      }
      if (row.followUpOverheadPlace) {
        let placeDone = false;
        const placePending = adapter.actions
          .placeCell({
            position: { x: 0, y: 65, z: 0 },
            support: { x: 1, y: 65, z: 0 },
            face: "west",
            item: "cobblestone",
            inventorySlot: 36,
          })
          .finally(() => {
            placeDone = true;
          });
        for (let tick = 0; tick < 20 && !placeDone; tick += 1) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (placeDone) break;
          t.mock.timers.tick(25);
        }
        const placed = await placePending;
        assert.equal(placed.status, "completed", placed.summary);
        assert.notEqual(placed.stopReason, "body_in_target");
      }
    });
  }
});
