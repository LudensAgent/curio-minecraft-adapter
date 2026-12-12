import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import type { MinecraftBlockPosition } from "../src/perception/snapshot.ts";
import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
  type FakeItem,
} from "./fixtures/action-owner.ts";

const positions = [-1, 0, 1].map((z) => ({ x: 1, y: 64, z }));
const otherTarget = { x: -1, y: 64, z: 0 };

function place(position: MinecraftBlockPosition, item: string, inventorySlot?: number) {
  return { kind: "place", position, item, inventorySlot, face: "up" } as const;
}

async function startBatch(t: TestContext, items: FakeItem[]) {
  const transport = createActionTransport({
    items: [
      ...Array.from({ length: 9 }, (_, i) => ({ name: "dirt", count: 8, slot: 36 + i })),
      ...items,
    ],
    blocks: [...positions, otherTarget].flatMap((position) => [
      block("air", position),
      block("stone", { ...position, y: 63 }),
    ]),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  const slots = bot.inventory.slots;
  bot.inventory.items = () => slots.filter((item) => item !== null);
  bot.quickBarSlot = 2;
  bot.heldItem = slots[38];

  // Model the SDK's number-key swap against the same slots that observations read.
  bot.clickWindow = async (source, button, mode) => {
    assert.equal(mode, 2);
    const destination = 36 + button;
    const from = slots[source];
    const to = slots[destination];
    slots[destination] = from && { ...from, slot: destination };
    slots[source] = to && { ...to, slot: source };
  };
  const updateHeldItem = () => {
    bot.heldItem = slots[36 + bot.quickBarSlot];
  };
  Object.assign(bot, { updateHeldItem });
  bot.equip = async (item, destination) => {
    assert.equal(destination, "hand");
    assert.ok(item.slot >= 36 && item.slot <= 44);
    bot.setQuickBarSlot(item.slot - 36);
    updateHeldItem();
  };
  const placeBlock = bot.placeBlock.bind(bot);
  bot.placeBlock = async (...args) => {
    await placeBlock(...args);
    if (bot.heldItem?.count === 0) {
      slots[bot.heldItem.slot] = null;
      bot.heldItem = null;
    }
  };
  return { capabilities: createMinecraftCapabilities({ body: adapter }), bot };
}

test("build.apply_batch places three blocks from the stack pinned to main inventory slot 27", async (t) => {
  const { capabilities, bot } = await startBatch(t, [{ name: "obsidian", count: 7, slot: 27 }]);
  const result = await capabilities.applyBuildBatch({
    steps: positions.map((position) => place(position, "obsidian", 27)),
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.completedCount, 3);
  assert.deepEqual(result.stepOutcomes.map((step) => step.observedBlock), ["obsidian", "obsidian", "obsidian"]);
  assert.deepEqual(bot.inventory.slots[38], { name: "obsidian", count: 4, slot: 38 });
  assert.deepEqual(bot.inventory.slots[27], { name: "dirt", count: 8, slot: 27 });
});

test("build.apply_batch stops when the pinned stack runs out even if a spare is available", async (t) => {
  for (const { label, count, spareSlot, finalSpareSlot } of [
    { label: "a tracked stack runs out on the second placement", count: 2, spareSlot: 12, finalSpareSlot: 12 },
    { label: "a single block swaps a same-name spare back into the original slot", count: 1, spareSlot: 38, finalSpareSlot: 27 },
  ]) {
    await t.test(label, async (t) => {
      const { capabilities, bot } = await startBatch(t, [
        { name: "obsidian", count, slot: 27 },
        { name: "obsidian", count: 20, slot: spareSlot },
      ]);
      const result = await capabilities.applyBuildBatch({
        steps: positions.map((position) => place(position, "obsidian", 27)),
      });
      assert.equal(result.status, "partial", result.summary);
      assert.equal(result.completedCount, count);
      assert.equal(result.failedIndex, count);
      assert.equal(result.stopReason, "inventory_slot_empty");
      assert.equal(bot.getBlock(positions[count])?.name, "air");
      assert.deepEqual(bot.inventory.slots[finalSpareSlot], { name: "obsidian", count: 20, slot: finalSpareSlot });
    });
  }
});

test("build.apply_batch keeps different source stacks distinct when they use the same hotbar slot", async (t) => {
  for (const secondItem of ["obsidian", "cobblestone"]) {
    await t.test(`slot 12 holds ${secondItem}`, async (t) => {
      const { capabilities, bot } = await startBatch(t, [
        { name: "cobblestone", count: 7, slot: 9 },
        { name: secondItem, count: 4, slot: 12 },
        { name: "cobblestone", count: 20, slot: 38 },
      ]);
      const result = await capabilities.applyBuildBatch({
        steps: [
          place(positions[0], "cobblestone", 9),
          place(positions[1], secondItem, 12),
          place(positions[2], "cobblestone", 9),
        ],
      });
      assert.equal(result.status, "partial", result.summary);
      assert.equal(result.completedCount, 2);
      assert.equal(result.failedIndex, 2);
      assert.equal(result.stopReason, "inventory_slot_mismatch");
      assert.deepEqual(positions.map((p) => bot.getBlock(p)?.name), ["cobblestone", secondItem, "air"]);
      assert.deepEqual(bot.inventory.slots[9], { name: "cobblestone", count: 20, slot: 9 });
      assert.deepEqual(bot.inventory.slots[12], { name: "cobblestone", count: 6, slot: 12 });
      assert.deepEqual(bot.inventory.slots[38], { name: secondItem, count: 3, slot: 38 });
    });
  }
});

test("build.apply_batch follows a stack equipped by use_item across use and place steps", async (t) => {
  const { capabilities, bot } = await startBatch(t, [{ name: "obsidian", count: 7, slot: 27 }]);
  const doors = positions.slice(0, 2);
  doors.forEach((position) => bot.setBlock(block("oak_door", position, { props: { open: false } })));
  const result = await capabilities.applyBuildBatch({
    steps: [
      ...doors.map((position) => ({
        kind: "use_item" as const, position, item: "obsidian", inventorySlot: 27, expectedBlock: "oak_door",
      })),
      place(positions[2], "obsidian", 27),
    ],
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.completedCount, 3);
  assert.deepEqual(doors.map((p) => bot.getBlock(p)?.props.open), [true, true]);
  assert.equal(bot.getBlock(positions[2])?.name, "obsidian");
  assert.deepEqual(bot.inventory.slots[38], { name: "obsidian", count: 6, slot: 38 });
});

test("selecting another hotbar slot preserves a relocation within its own batch", async (t) => {
  const { capabilities, bot } = await startBatch(t, [
    { name: "obsidian", count: 7, slot: 27 },
    { name: "cobblestone", count: 4, slot: 39 },
  ]);
  const result = await capabilities.applyBuildBatch({
    steps: [
      place(positions[0], "obsidian", 27),
      place(positions[1], "cobblestone", 39),
      place(positions[2], "obsidian", 27),
    ],
  });
  assert.equal(result.status, "completed", result.summary);
  assert.deepEqual(bot.inventory.slots[38], { name: "obsidian", count: 5, slot: 38 });
  assert.deepEqual(bot.inventory.slots[39], { name: "cobblestone", count: 3, slot: 39 });

  const next = await capabilities.applyBuildBatch({
    steps: [place(otherTarget, "obsidian", 27)],
  });
  assert.equal(next.stopReason, "inventory_slot_mismatch", next.summary);
  assert.equal(bot.getBlock(otherTarget)?.name, "air");
});

test("build.apply_batch refuses an indistinguishable main-inventory pin before spending the held copy", async (t) => {
  const { capabilities, bot } = await startBatch(t, [
    { name: "obsidian", count: 7, slot: 27 },
    { name: "obsidian", count: 7, slot: 38 },
  ]);
  const result = await capabilities.applyBuildBatch({
    steps: [place(positions[0], "obsidian", 27)],
  });
  assert.equal(result.status, "blocked", result.summary);
  assert.equal(result.stopReason, "ambiguous_stack_identity");
  assert.equal(result.actions.length, 0);
  assert.equal(bot.getBlock(positions[0])?.name, "air");
  assert.equal(bot.inventory.slots[27]?.count, 7);
  assert.equal(bot.inventory.slots[38]?.count, 7);
});

test("an unpinned step cannot revive a displaced pin by refilling the tracked hotbar slot", async (t) => {
  const { capabilities, bot } = await startBatch(t, [
    { name: "obsidian", count: 7, slot: 27 },
    { name: "cobblestone", count: 1, slot: 12 },
    { name: "obsidian", count: 20, slot: 9 },
  ]);
  const result = await capabilities.applyBuildBatch({
    steps: [
      place(positions[0], "obsidian", 27),
      place(positions[1], "cobblestone"),
      place(positions[2], "obsidian"),
      place(otherTarget, "obsidian", 27),
    ],
  });
  assert.equal(result.status, "partial", result.summary);
  assert.equal(result.failedIndex, 3);
  assert.equal(result.stopReason, "inventory_slot_mismatch");
  assert.equal(bot.getBlock(otherTarget)?.name, "air");
  assert.equal(bot.inventory.slots[38]?.count, 19);
  assert.equal(bot.inventory.slots[12]?.count, 6);
});

test("a hotbar-pinned stack displaced by another swap into the same hotbar slot stops without consuming the replacement", async (t) => {
  const { capabilities, bot } = await startBatch(t, [
    { name: "obsidian", count: 4, slot: 38 },
    { name: "obsidian", count: 10, slot: 9 },
  ]);
  const result = await capabilities.applyBuildBatch({
    steps: [
      place(positions[0], "obsidian", 38),
      place(positions[1], "obsidian", 9),
      place(otherTarget, "obsidian", 38),
    ],
  });
  assert.equal(result.status, "partial", result.summary);
  assert.equal(result.failedIndex, 2);
  assert.equal(result.stopReason, "inventory_slot_mismatch");
  assert.equal(bot.getBlock(otherTarget)?.name, "air");
  assert.equal(bot.inventory.slots[38]?.count, 9);
  assert.equal(bot.inventory.slots[9]?.count, 3);
});

test("build.apply_batch front-loads intra-batch self-occlusion within the 300-char tool summary window", async (t) => {
  const rowCells = [1, 2, 3].map((x) => ({ x, y: 64, z: 0 }));
  const sideCell = { x: 0, y: 64, z: 2 };
  const makeWorld = (preOccluded: boolean) =>
    createActionTransport({
      items: [{ name: "cobblestone", count: 16, slot: 38 }],
      blocks: [
        block("stone", { ...sideCell, y: 63 }),
        block("air", sideCell),
        ...rowCells.flatMap((pos) => [
          block("stone", { ...pos, y: 63 }),
          block(preOccluded && pos.x === 1 ? "cobblestone" : "air", pos),
        ]),
      ],
    });

  // Case 1: near-to-far (x=1 then x=2) self-occludes (2,63,0) top face from eye at (0,65.62,0)
  for (const [label, explicitSupport] of [
    ["explicit support", true],
    ["auto support", false],
  ] as const) {
    const transport = makeWorld(false);
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    t.after(() => adapter.shutdown());
    bot.quickBarSlot = 2;
    bot.heldItem = bot.inventory.slots[38];
    const capabilities = createMinecraftCapabilities({ body: adapter });

    const steps = rowCells.slice(0, 2).map((position) => ({
      kind: "place" as const,
      position,
      item: "cobblestone",
      inventorySlot: 38,
      ...(explicitSupport ? { support: { ...position, y: 63 }, face: "up" as const } : {}),
    }));
    const result = await capabilities.applyBuildBatch({ steps });
    assert.equal(result.status, "partial", `${label}: ${result.summary}`);
    assert.equal(result.completedCount, 1, label);
    assert.equal(result.stopReason, "support_face_not_visible", label);
    const expectedNote =
      "self-occluded by (1,64,0) placed earlier in this batch (order placements farthest-to-nearest)";
    const noteIndex = result.summary.indexOf(expectedNote);
    assert.ok(noteIndex >= 0, `${label}: missing self-occlusion note in ${result.summary}`);
    assert.ok(
      noteIndex + expectedNote.length <= 240,
      `${label}: self-occlusion note ends at char ${noteIndex + expectedNote.length}, risking 300-char summary truncation: ${result.summary}`
    );
    if (explicitSupport) {
      // Must not repeat the already-reported blocked (2,63,0) up face inside solidSupportsHint.
      assert.doesNotMatch(result.summary, /support=\(2,63,0\) face="up"/, result.summary);
    }
  }

  // Case 1b: explicit support fails with no other adjacent solid supports -> compact "no other visible supports" suffix
  {
    const transport = makeWorld(true);
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    t.after(() => adapter.shutdown());
    bot.quickBarSlot = 2;
    bot.heldItem = bot.inventory.slots[38];
    const capabilities = createMinecraftCapabilities({ body: adapter });

    // (3,64,0) has only (3,63,0) underneath; (1,64,0) occludes its up face from (0.5,65.62,0.5)
    const result = await capabilities.applyBuildBatch({
      steps: [
        {
          kind: "place",
          position: { x: 3, y: 64, z: 0 },
          item: "cobblestone",
          support: { x: 3, y: 63, z: 0 },
          face: "up",
        },
      ],
    });
    assert.equal(result.stopReason, "support_face_not_visible", result.summary);
    assert.match(result.summary, /no other visible supports around \(3,64,0\)/, result.summary);
    assert.doesNotMatch(result.summary, /support=\(3,63,0\) face="up"/, result.summary);
  }

  // Case 2: unrelated earlier placement in batch + pre-existing occluder at (1,64,0) -> no false self-occlusion claim
  {
    const transport = makeWorld(true);
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    t.after(() => adapter.shutdown());
    bot.quickBarSlot = 2;
    bot.heldItem = bot.inventory.slots[38];
    const capabilities = createMinecraftCapabilities({ body: adapter });

    const result = await capabilities.applyBuildBatch({
      steps: [
        {
          kind: "place",
          position: sideCell,
          item: "cobblestone",
          support: { ...sideCell, y: 63 },
          face: "up",
        },
        {
          kind: "place",
          position: { x: 2, y: 64, z: 0 },
          item: "cobblestone",
          support: { x: 2, y: 63, z: 0 },
          face: "up",
        },
      ],
    });
    assert.equal(result.completedCount, 1, result.summary);
    assert.equal(result.stopReason, "support_face_not_visible", result.summary);
    assert.doesNotMatch(result.summary, /placed earlier in this batch/, result.summary);
  }

  // Case 3: farthest-to-nearest (x=2 then x=1) completes cleanly without occlusion
  {
    const transport = makeWorld(false);
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    t.after(() => adapter.shutdown());
    bot.quickBarSlot = 2;
    bot.heldItem = bot.inventory.slots[38];
    const capabilities = createMinecraftCapabilities({ body: adapter });

    const result = await capabilities.applyBuildBatch({
      steps: [
        { kind: "place", position: { x: 2, y: 64, z: 0 }, item: "cobblestone", support: { x: 2, y: 63, z: 0 }, face: "up" },
        { kind: "place", position: { x: 1, y: 64, z: 0 }, item: "cobblestone", support: { x: 1, y: 63, z: 0 }, face: "up" },
      ],
    });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(result.completedCount, 2);
  }
});

test("build.apply_batch tracks alternating mine tool and pinned place swaps without false displacement", async (t) => {
  for (const { label, toolSlot } of [
    { label: "unpinned tool in main inventory swaps with hotbar-pinned place stack", toolSlot: undefined },
    { label: "pinned tool in main inventory alternates with hotbar-pinned place stack", toolSlot: 20 },
  ]) {
    await t.test(label, async (t) => {
      const { capabilities, bot } = await startBatch(t, [
        { name: "oak_planks", count: 8, slot: 38 },
        { name: "stone_shovel", count: 1, slot: 20 },
      ]);
      const targets = positions.slice(0, 2);
      targets.forEach((pos) => bot.setBlock(block("grass_block", pos)));
      const result = await capabilities.applyBuildBatch({
        steps: targets.flatMap((position) => [
          {
            kind: "mine" as const,
            position,
            tool: toolSlot === undefined ? { item: "stone_shovel" } : { item: "stone_shovel", inventorySlot: toolSlot },
          },
          place(position, "oak_planks", 38),
        ]),
      });
      assert.equal(result.status, "completed", result.summary);
      assert.equal(result.completedCount, 4);
      assert.deepEqual(targets.map((p) => bot.getBlock(p)?.name), ["oak_planks", "oak_planks"]);
      assert.equal(bot.inventory.slots[38]?.name, "oak_planks");
      assert.equal(bot.inventory.slots[38]?.count, 6);
      assert.equal(bot.inventory.slots[20]?.name, "stone_shovel");
    });
  }
});
