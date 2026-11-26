import assert from "node:assert/strict";
import test from "node:test";

import { applyBuildBatch } from "../src/capabilities/editing.ts";

import {
  block,
  createActionAdapter,
  createActionTransport,
  methods,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

const SUPPORT = { x: 0, y: 64, z: 0 };
const TARGET = { x: 1, y: 64, z: 0 };

function placeTransport(
  options: Parameters<typeof createActionTransport>[0] = {}
) {
  const base = createActionTransport({
    position: { x: 2.5, y: 64, z: 0.5 },
    blocks: [
      block("stone", SUPPORT),
      block("air", TARGET, { boundingBox: "empty", diggable: false }),
    ],
    items: [{ name: "stone", count: 4, slot: 36 }],
    ...options,
  });
  return base;
}

test("place_cell rejects an inexact support face and malformed inputs", async (t) => {
  const cases = [
    {
      label: "face does not touch target",
      request: {
        position: { x: 2, y: 64, z: 0 },
        item: "stone",
        support: SUPPORT,
        face: "east",
      },
      reason: "support_face_mismatch",
    },
    {
      label: "inverted face on adjacent support",
      request: { position: TARGET, item: "stone", support: SUPPORT, face: "west" },
      reason: "support_face_mismatch",
    },
    {
      label: "fractional target",
      request: {
        position: { x: 1.5, y: 64, z: 0 },
        item: "stone",
        support: SUPPORT,
        face: "east",
      },
      reason: "invalid_input",
    },
    {
      label: "bad face",
      request: { position: TARGET, item: "stone", support: SUPPORT, face: "sideways" },
      reason: "invalid_input",
    },
    {
      label: "empty item",
      request: { position: TARGET, item: "", support: SUPPORT, face: "east" },
      reason: "invalid_input",
    },
  ] as const;

  for (const item of cases) {
    await t.test(item.label, async () => {
      const transport = placeTransport();
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      const result = await adapter.actions.placeCell(item.request as never);
      assert.equal(result.status, "rejected");
      assert.equal(result.stopReason, item.reason);
      if (item.reason === "support_face_mismatch") {
        assert.match(result.summary, /omit both support and face to auto-attach to any visible adjacent solid face/);
        assert.match(result.summary, /omit face and supply an adjacent support alone to derive the face/);
      }
      assert.equal(methods(bot).includes("placeBlock"), false);
      await adapter.shutdown();
    });
  }
});

test("place_cell fails closed on occupied, unsupported, unreachable or overlapping targets", async (t) => {
  const cases = [
    {
      label: "target loaded but occupied",
      blocks: [block("stone", SUPPORT), block("dirt", TARGET)],
      reason: "target_not_replaceable",
    },
    {
      label: "target not loaded",
      blocks: [block("stone", SUPPORT)],
      reason: "target_not_loaded",
    },
    {
      label: "support not loaded",
      blocks: [block("air", TARGET, { boundingBox: "empty", diggable: false })],
      reason: "support_not_loaded",
    },
    {
      label: "support not solid",
      blocks: [
        block("air", SUPPORT, { boundingBox: "empty", diggable: false }),
        block("air", TARGET, { boundingBox: "empty", diggable: false }),
      ],
      reason: "support_not_solid",
    },
  ] as const;

  for (const item of cases) {
    await t.test(item.label, async () => {
      const transport = placeTransport({ blocks: [...item.blocks] });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      const result = await adapter.actions.placeCell({
        position: TARGET,
        item: "stone",
        support: SUPPORT,
        face: "east",
      });
      assert.equal(result.status, "rejected");
      assert.equal(result.stopReason, item.reason);
      assert.equal(methods(bot).includes("placeBlock"), false);
      await adapter.shutdown();
    });
  }

  await t.test("body overlaps the target", async () => {
    const transport = placeTransport({
      position: { x: 1.5, y: 64, z: 0.5 },
      blocks: [
        block("stone", SUPPORT),
        block("air", TARGET, { boundingBox: "empty", diggable: false }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.placeCell({
      position: TARGET,
      item: "stone",
      support: SUPPORT,
      face: "east",
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "body_in_target");
    await adapter.shutdown();
  });

  await t.test("out of reach", async () => {
    const transport = placeTransport({
      position: { x: 8.5, y: 64, z: 8.5 },
      blocks: [
        block("stone", SUPPORT),
        block("air", TARGET, { boundingBox: "empty", diggable: false }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.placeCell({
      position: TARGET,
      item: "stone",
      support: SUPPORT,
      face: "east",
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "out_of_reach");
    await adapter.shutdown();
  });
});

test("occupied crop placements report only observed replaceable cells above the exact target", async (t) => {
  const position = { x: -149, y: 64, z: -29 };
  const above = { x: -149, y: 65, z: -29 };
  const support = { x: -149, y: 63, z: -29 };
  for (const [entry, label, item, targetBlock, aboveBlock, expectedAbove] of [
    ["single", "seed on farmland", "wheat_seeds", "farmland", "air", "air"],
    ["batch", "batch on farmland", "stone", "farmland", "air", "air"],
    ["batch", "seed on dirt", "melon_seeds", "dirt", "air", "air"],
    ["single", "crop on dirt", "carrot", "dirt", "grass", "grass"],
    ["single", "unloaded above", "wheat_seeds", "farmland", null, null],
    ["single", "occupied above", "wheat_seeds", "farmland", "stone", null],
    ["single", "ordinary placement", "stone", "dirt", "air", null],
  ] as const) {
    await t.test(label, async () => {
      const transport = placeTransport({
        position: { x: -147.5, y: 64, z: -28.5 },
        items: [{ name: item, count: 4, slot: 36 }],
        blocks: [block("stone", support), block(targetBlock, position),
          ...(aboveBlock === null ? [] : [block(aboveBlock, above)])],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      const request = { position, item, support, face: "up" as const };
      const result = entry === "batch"
        ? await applyBuildBatch({ body: adapter }, { steps: [{ kind: "place", ...request }] })
        : await adapter.actions.placeCell(request);
      assert.equal(result.stopReason, "target_not_replaceable", result.summary);
      assert.ok(result.summary.includes(`target (-149,64,-29) is occupied by non-replaceable ${targetBlock}`), result.summary);
      if (expectedAbove === null) assert.doesNotMatch(result.summary, /cell above/);
      else assert.ok(result.summary.includes(`cell above (-149,65,-29) is ${expectedAbove}`), result.summary);
      assert.equal(methods(bot).includes("placeBlock"), false);
      assert.equal(bot.getBlock(above)?.name ?? null, aboveBlock);
      await adapter.shutdown();
    });
  }
});

test("place_cell requires the exact item and never chooses an alternative", async (t) => {
  await t.test("missing item", async () => {
    const transport = placeTransport({
      items: [{ name: "dirt", count: 4, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.placeCell({
      position: TARGET,
      item: "stone",
      support: SUPPORT,
      face: "east",
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "missing_item");
    assert.equal(methods(bot).includes("placeBlock"), false);
    await adapter.shutdown();
  });

  await t.test("slot mismatch", async () => {
    const transport = placeTransport({
      items: [{ name: "dirt", count: 4, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.placeCell({
      position: TARGET,
      item: "stone",
      support: SUPPORT,
      face: "east",
      inventorySlot: 36,
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "inventory_slot_mismatch");
    await adapter.shutdown();
  });

  await t.test("same-name stacks with distinct identities require a slot", async () => {
    const transport = placeTransport({
      items: [
        { name: "stone", count: 4, slot: 36 },
        { name: "stone", count: 4, slot: 37, metadata: 1 },
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.placeCell({
      position: TARGET,
      item: "stone",
      support: SUPPORT,
      face: "east",
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "inventory_slot_required");
    await adapter.shutdown();
  });
});

test("place_cell uses only the exact support face and verifies the target and inventory", async () => {
  const transport = placeTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  const result = await adapter.actions.placeCell({
    position: TARGET,
    item: "stone",
    support: SUPPORT,
    face: "east",
    inventorySlot: 36,
    expectedPlacedBlock: "stone",
  });

  assert.equal(result.status, "completed");
  assert.equal(result.stopReason, null);
  assert.equal(result.observedOutcome, "confirmed");
  assert.equal(result.effectsKnown, true);
  assert.equal(result.attribution, "exact_target_effect");
  assert.equal(bot.getBlock(TARGET)?.name, "stone");
  assert.equal(bot.heldItem?.name, "stone");
  assert.deepEqual(result.resourceChanges, [
    { item: "stone", before: 4, after: 3, delta: -1 },
  ]);
  const placeCalls = bot.calls.filter((call) => call.method === "placeBlock");
  assert.equal(placeCalls.length, 1);
  assert.deepEqual(
    (placeCalls[0].args[0] as { position: unknown }).position,
    SUPPORT
  );
  assert.deepEqual({ ...(placeCalls[0].args[1] as { x: number; y: number; z: number }) }, { x: 1, y: 0, z: 0 });
  await adapter.shutdown();
});

test("place_cell does not complete on a returned call without an observed placement", async () => {
  const transport = placeTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.placeChangesBlock = false;

  const result = await adapter.actions.placeCell({
    position: TARGET,
    item: "stone",
    support: SUPPORT,
    face: "east",
    inventorySlot: 36,
  });

  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "place_unconfirmed");
  assert.equal(result.sdkOutcome, "returned");
  assert.equal(result.observedOutcome, "not_observed");
  assert.equal(result.effectsKnown, true);
  await adapter.shutdown();
});

test("place_cell marks interactive blocks in visible support hints", async () => {
  const unsupported = { x: 1, y: 65, z: 0 };
  const transport = placeTransport({
    blocks: [
      block("furnace", SUPPORT),
      block("stone", { x: 1, y: 63, z: 0 }),
      block("air", TARGET, { boundingBox: "empty" }),
      block("air", unsupported, { boundingBox: "empty" }),
    ],
  });
  const adapter = createActionAdapter(transport);
  await startActionAdapter(adapter, transport);
  const result = await adapter.actions.placeCell({
    position: TARGET,
    item: "stone",
    support: unsupported,
    face: "down",
  });

  assert.equal(result.status, "rejected", result.summary);
  assert.equal(result.stopReason, "support_not_solid");
  assert.match(result.summary, /visible clickable supports/);
  assert.match(result.summary, /support=\(0,64,0\) face="east" \(furnace; requires sneak=true\)/);
  assert.match(result.summary, /support=\(1,63,0\) face="up"(?:,|$)/);
  await adapter.shutdown();
});

test("place_cell diagnoses failed interactive placement and respects explicit sneak control", async (t) => {
  const cases = [
    { supportName: "furnace", sneak: undefined, throws: true, stopReason: "sdk_error" },
    { supportName: "crafting_table", sneak: undefined, throws: false, stopReason: "place_unconfirmed" },
    { supportName: "furnace", sneak: true, throws: true, stopReason: "sdk_error" },
  ] as const;
  for (const { supportName, sneak, throws, stopReason } of cases) {
    await t.test(`${supportName} with ${sneak ? "explicit sneak" : "sneak omitted"}`, async () => {
      const transport = placeTransport({
        blocks: [block(supportName, SUPPORT), block("air", TARGET, { boundingBox: "empty" })],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      bot.placeThrows = throws;
      bot.placeChangesBlock = false;
      const result = await adapter.actions.placeCell({
        position: TARGET,
        item: "stone",
        support: SUPPORT,
        face: "east",
        ...(sneak === true ? { sneak } : {}),
      });

      assert.equal(result.stopReason, stopReason, result.summary);
      assert.deepEqual(
        bot.calls
          .filter((call) => call.method === "setControlState" && call.args[0] === "sneak")
          .map((call) => call.args[1]),
        sneak === true ? [true, false] : []
      );
      if (sneak === true) {
        assert.doesNotMatch(result.summary, /is interactive|pass sneak: true/);
      } else {
        assert.ok(result.summary.includes(`support (0,64,0) is interactive (${supportName})`), result.summary);
        assert.match(result.summary, /pass sneak: true/);
      }
      await adapter.shutdown();
    });
  }
});

test("place_cell reports a different placed block without calling it success", async () => {
  const transport = placeTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  const result = await adapter.actions.placeCell({
    position: TARGET,
    item: "stone",
    support: SUPPORT,
    face: "east",
    inventorySlot: 36,
    expectedPlacedBlock: "cobblestone",
  });

  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "unexpected_block");
  assert.equal(result.observedOutcome, "confirmed");
  assert.equal(bot.getBlock(TARGET)?.name, "stone");
  await adapter.shutdown();
});

test("a cancelled placement reports the observed target and does not retry", async () => {
  const transport = placeTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.hangPlace = true;
  const controller = new AbortController();

  const pending = adapter.actions.placeCell({
    position: TARGET,
    item: "stone",
    support: SUPPORT,
    face: "east",
    inventorySlot: 36,
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 80));
  controller.abort();
  const result = await pending;

  assert.equal(result.status, "cancelled");
  assert.equal(result.stopReason, "aborted");
  assert.equal(result.effectsKnown, true);
  assert.equal(bot.calls.filter((call) => call.method === "placeBlock").length, 1);
  await adapter.shutdown();
});


test("place_cell waits briefly for the server inventory update before reporting consumption", async () => {
  const transport = placeTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.placeInventoryDelayMs = 150;

  const result = await adapter.actions.placeCell({
    position: TARGET,
    item: "stone",
    support: SUPPORT,
    face: "east",
    inventorySlot: 36,
  });

  assert.equal(result.status, "completed");
  assert.deepEqual(result.resourceChanges, [
    { item: "stone", before: 4, after: 3, delta: -1 },
  ]);
  await adapter.shutdown();
});

test("place_cell enforces vanilla visible-face physics: rejects hidden underside/backfaces and occluded faces, and auto-selects visible faces", async (t) => {
  await t.test("rejects placing on the bottom face of the block you are standing on", async () => {
    const transport = placeTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks: [
        block("stone", { x: 0, y: 63, z: 0 }),
        block("air", { x: 0, y: 62, z: 0 }, { boundingBox: "empty", diggable: false }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const explicit = await adapter.actions.placeCell({
      position: { x: 0, y: 62, z: 0 },
      item: "stone",
      support: { x: 0, y: 63, z: 0 },
      face: "down",
    });
    assert.equal(explicit.status, "rejected");
    assert.equal(explicit.stopReason, "support_face_not_visible");
    assert.match(explicit.summary, /bottom face is at y=63\.00 below eye y=65\.62/);
    assert.equal(methods(bot).includes("placeBlock"), false);

    const auto = await adapter.actions.placeCell({
      position: { x: 0, y: 62, z: 0 },
      item: "stone",
    });
    assert.equal(auto.status, "rejected");
    assert.equal(auto.stopReason, "support_face_not_visible");
    assert.match(auto.summary, /bottom face is at y=63\.00 below eye y=65\.62/);
    assert.equal(methods(bot).includes("placeBlock"), false);

    // Also verify upward face above eye level reports exact y elevation fact (not misleading sneak advice).
    const highTransport = placeTransport({
      position: { x: 0.5, y: 64, z: 2.5 },
      blocks: [
        block("stone", { x: 0, y: 65, z: 0 }),
        block("air", { x: 0, y: 66, z: 0 }, { boundingBox: "empty", diggable: false }),
      ],
    });
    const highAdapter = createActionAdapter(highTransport);
    await startActionAdapter(highAdapter, highTransport);
    const highUp = await highAdapter.actions.placeCell({
      position: { x: 0, y: 66, z: 0 },
      item: "stone",
      support: { x: 0, y: 65, z: 0 },
      face: "up",
    });
    assert.equal(highUp.status, "rejected");
    assert.equal(highUp.stopReason, "support_face_not_visible");
    assert.match(highUp.summary, /top face is at y=66\.00 above eye y=65\.62/);
    assert.doesNotMatch(highUp.summary, /move or sneak/i);
    await highAdapter.shutdown();
    await adapter.shutdown();
  });

  await t.test("rejects side face of standing block from block center, allows when sneaking past edge", async () => {
    const transport = placeTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks: [
        block("stone", { x: 0, y: 63, z: 0 }),
        block("air", { x: 1, y: 63, z: 0 }, { boundingBox: "empty", diggable: false }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const blocked = await adapter.actions.placeCell({
      position: { x: 1, y: 63, z: 0 },
      item: "stone",
      support: { x: 0, y: 63, z: 0 },
      face: "east",
    });
    assert.equal(blocked.status, "rejected");
    assert.equal(blocked.stopReason, "support_face_not_visible");
    assert.equal(methods(bot).includes("placeBlock"), false);

    // Leaning/sneaking past x=1.0 exposes the east face of (0,63,0) naturally.
    bot.entity.position = { x: 1.15, y: 64, z: 0.5 };
    const allowed = await adapter.actions.placeCell({
      position: { x: 1, y: 63, z: 0 },
      item: "stone",
      support: { x: 0, y: 63, z: 0 },
      face: "east",
    });
    assert.equal(allowed.status, "completed", allowed.summary);
    await adapter.shutdown();
  });

  await t.test("rejects placing through an occluding solid wall", async () => {
    const transport = placeTransport({
      position: { x: 3.5, y: 64, z: 0.5 },
      blocks: [
        block("stone", { x: 0, y: 65, z: 0 }),
        block("air", { x: 1, y: 65, z: 0 }, { boundingBox: "empty", diggable: false }),
        // Solid wall completely separating eye (3.5, 65.62, 0.5) from east face of (0,65,0)
        block("cobblestone", { x: 2, y: 64, z: 0 }),
        block("cobblestone", { x: 2, y: 65, z: 0 }),
        block("cobblestone", { x: 2, y: 66, z: 0 }),
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.placeCell({
      position: { x: 1, y: 65, z: 0 },
      item: "stone",
      support: { x: 0, y: 65, z: 0 },
      face: "east",
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "support_face_not_visible");
    assert.match(result.summary, /blocked from view by cobblestone/);
    assert.equal(methods(bot).includes("placeBlock"), false);
    await adapter.shutdown();
  });

  await t.test("auto-support skips hidden standing-block face and attaches to a visible far-wall face across a 1-block gap", async () => {
    const transport = placeTransport({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks: [
        block("stone", { x: 0, y: 63, z: 0 }), // standing block: east face is hidden from x=0.5
        block("air", { x: 1, y: 63, z: 0 }, { boundingBox: "empty", diggable: false }),
        block("stone", { x: 2, y: 63, z: 0 }), // far wall: west face IS visible from x=0.5!
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const placed = await adapter.actions.placeCell({
      position: { x: 1, y: 63, z: 0 },
      item: "stone",
    });
    assert.equal(placed.status, "completed", placed.summary);
    const effect = placed.expectedEffects.find((e) => e.kind === "block.placed");
    assert.deepEqual(
      (effect?.expected as { support: string; face: string } | undefined),
      { item: "stone", support: "2,63,0", face: "west", block: { not: "air" } }
    );
    await adapter.shutdown();
  });

  await t.test("allows non-colliding items in the player's cell while rejecting solid blocks, and derives lone support/face", async () => {
    const overlapCases = [
      { label: "torch in player's own cell", item: "torch", expectedStatus: "completed" as const },
      { label: "oak_button in player's own cell", item: "oak_button", expectedStatus: "completed" as const },
      { label: "wheat_seeds in player's own cell", item: "wheat_seeds", expectedStatus: "completed" as const },
      { label: "solid dirt in player's own cell", item: "dirt", expectedStatus: "rejected" as const },
    ];
    for (const c of overlapCases) {
      const transport = placeTransport({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: [
          block("stone", { x: 0, y: 63, z: 0 }),
          block("stone", { x: 0, y: 65, z: 1 }),
          block("air", { x: 0, y: 65, z: 0 }, { boundingBox: "empty", diggable: false }),
        ],
        items: [{ name: c.item, count: 4, slot: 36 }],
      });
      const adapter = createActionAdapter(transport);
      await startActionAdapter(adapter, transport);
      const res = await adapter.actions.placeCell({
        position: { x: 0, y: 65, z: 0 },
        item: c.item,
        support: { x: 0, y: 65, z: 1 },
        face: "north",
      });
      assert.equal(res.status, c.expectedStatus, `${c.label}: ${res.summary}`);
      if (c.expectedStatus === "rejected") {
        assert.equal(res.stopReason, "body_in_target", c.label);
      }
      await adapter.shutdown();
    }

    // Lone face or lone adjacent support derives its unique orthogonal partner;
    // non-adjacent lone support rejects with support_face_mismatch.
    const transport = placeTransport({
      position: { x: 2.5, y: 64, z: 0.5 },
      blocks: [
        block("stone", { x: 0, y: 64, z: 0 }),
        block("air", { x: 1, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
      ],
    });
    const adapter = createActionAdapter(transport);
    await startActionAdapter(adapter, transport);
    const badSupport = await adapter.actions.placeCell({
      position: { x: 1, y: 64, z: 0 },
      item: "stone",
      support: { x: 0, y: 62, z: 0 },
    });
    assert.equal(badSupport.status, "rejected");
    assert.equal(badSupport.stopReason, "support_face_mismatch");

    const loneFace = await adapter.actions.placeCell({
      position: { x: 1, y: 64, z: 0 },
      item: "stone",
      face: "east",
    });
    assert.equal(loneFace.status, "completed", loneFace.summary);
    await adapter.shutdown();
  });
});
