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

test("place_cell bridges from the center of a lone support while holding sneak", async (t) => {
  const support = { x: 0, y: 63, z: 0 };
  for (const [face, x, z, attachment] of [
    ["east", 1, 0, {}],
    ["west", -1, 0, { support, face: "west" }],
    ["south", 0, 1, { support }],
    ["north", 0, -1, { face: "north" }],
  ] as const) {
    await t.test(face, async (t) => {
      const position = { x, y: 63, z };
      const transport = placeTransport({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: [block("stone", support), block("air", position)],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.moveSpeed = 0.11;
      const place = bot.placeBlock.bind(bot);
      bot.placeBlock = async (reference, normal) => {
        const feet = bot.getPosition();
        const outward = x !== 0 ? (feet.x - 0.5) * x : (feet.z - 0.5) * z;
        assert.ok(outward >= 0.54 && outward <= 0.78, `unexpected stance ${JSON.stringify(feet)}`);
        assert.equal(feet.y, 64);
        assert.equal(bot.controls.sneak, true);
        assert.equal(bot.controls.forward, false);
        return place(reference, normal);
      };
      const result = await adapter.actions.placeCell({ position, item: "stone", sneak: true, ...attachment });
      assert.equal(result.status, "completed", `${result.stopReason}: ${result.summary}`);
      assert.equal(bot.getBlock(position)?.name, "stone");
      assert.equal(bot.items[0]?.count, 3);
      const presses = bot.calls.filter((call) => call.method === "setControlState" && call.args[1]);
      assert.deepEqual(presses.map((call) => call.args[0]), ["sneak", "forward"]);
      assert.equal(result.controlState?.releaseConfirmed, true);
      assert.equal(Object.values(bot.controls).some(Boolean), false);
    });
  }
});

test("place_cell only approaches a grounded, authorized and unobstructed ledge face", async (t) => {
  const support = { x: 0, y: 63, z: 0 };
  const position = { x: 1, y: 63, z: 0 };
  const wall = block("cobblestone", { x: 1, y: 64, z: 0 });
  for (const row of [
    { name: "sneak omitted", request: {} },
    { name: "sneak false", request: { sneak: false } },
    { name: "not grounded", request: { sneak: true }, airborne: true },
    { name: "control transport unavailable", request: { sneak: true }, missing: "setControlState" },
    { name: "aim unavailable", request: { sneak: true }, missing: "look" },
    { name: "wall between lip and face", request: { sneak: true }, wall: true },
    { name: "projected eye inside a wall", request: { sneak: true }, overhead: true },
    { name: "different explicit face", request: { sneak: true, support: wall.position, face: "down" }, wall: true },
  ] as const) {
    await t.test(row.name, async (t) => {
      const transport = placeTransport({
        position: { x: 0.5, y: 64, z: 0.5 },
        onGround: !row.airborne,
        blocks: [block("stone", support), block("air", position), ...(row.wall ? [wall] : []),
          ...(row.overhead ? [block("stone", { x: 1, y: 65, z: 0 })] : [])],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      if (row.missing) Object.defineProperty(bot, row.missing, { value: undefined });
      const result = await adapter.actions.placeCell({ position, item: "stone", ...row.request });
      assert.equal(result.stopReason, "support_face_not_visible", result.summary);
      assert.equal(result.status, "rejected");
      assert.equal(result.startedAt, null);
      assert.deepEqual(bot.getPosition(), { x: 0.5, y: 64, z: 0.5 });
      assert.equal(methods(bot).some(method => ["look", "setControlState", "placeBlock"].includes(method)), false);
      if (row.name === "wall between lip and face") assert.match(result.summary, /cobblestone at \(1,64,0\)/);
      if (row.overhead) assert.match(result.summary, /stone at \(1,65,0\)/);
    });
  }
});

test("place_cell stops a bounded ledge approach and releases the controls before returning", async (t) => {
  for (const row of [
    { name: "immobile", detail: /overhang=-0\.50/ },
    { name: "aborted during movement", abort: true },
    { name: "owner timeout during movement", timeoutMs: 180 },
    { name: "no longer grounded", airborne: true, detail: /grounded=false/ },
    { name: "vertical drop", moved: [0.8, 63.85, 0.5], detail: /63\.85/ },
    { name: "lateral drift", moved: [1.08, 64, 0.9], detail: /lateral=0\.40/ },
    { name: "excessive overhang", moved: [1.29, 64, 0.5], detail: /overhang=0\.29/ },
    { name: "lower after settling", moved: [1.08, 64, 0.5], settled: [1.08, 63.94, 0.5], detail: /63\.94/ },
    { name: "lost view while settling", moved: [1.08, 64, 0.5], settled: [0.98, 64, 0.5], detail: /overhang=-0\.02/ },
    { name: "new occlusion", moved: [1.08, 64, 0.5], wall: true, detail: /cobblestone at \(1,64,0\)/ },
    { name: "target changed at the lip", moved: [1.08, 64, 0.5], stale: "stale_target" },
    { name: "support changed at the lip", moved: [1.08, 64, 0.5], stale: "stale_support" },
  ] as const) {
    await t.test(row.name, async (t) => {
      const position = { x: 1, y: 63, z: 0 };
      const transport = placeTransport({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: [block("stone", { x: 0, y: 63, z: 0 }), block("air", position)],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const controller = new AbortController();
      bot.autoMove = false;
      bot.setQuickBarSlot(0);
      const control = bot.setControlState.bind(bot);
      bot.setControlState = (key, pressed) => {
        control(key, pressed);
        if (key !== "forward") return;
        const pose = pressed ? row.moved : row.settled;
        if (pose) bot.setPosition(pose[0], pose[1], pose[2]);
        if (pressed) {
          if (row.abort) controller.abort();
          if (row.airborne) bot.entity.onGround = false;
          if (row.wall) bot.setBlock(block("cobblestone", { x: 1, y: 64, z: 0 }));
        } else if (row.stale === "stale_target") {
          bot.setBlock(block("dirt", position));
        } else if (row.stale === "stale_support") {
          bot.setBlock(block("air", { x: 0, y: 63, z: 0 }));
        }
      };
      const result = await adapter.actions.placeCell({
        position, item: "stone", sneak: true, signal: controller.signal,
        timeoutMs: row.timeoutMs ?? 3_000,
      });
      assert.notEqual(result.startedAt, null, result.summary);
      const reason = row.stale ?? (row.abort ? "aborted" : row.timeoutMs ? "timeout" : "support_face_not_visible");
      assert.equal(result.stopReason, reason, result.summary);
      if (row.stale) assert.equal(result.sdkOutcome, "returned", "turning and moving already invoked the SDK");
      if (row.detail) assert.match(result.summary, row.detail);
      assert.equal(result.controlState?.releaseConfirmed, true);
      assert.equal(Object.values(bot.controls).some(Boolean), false);
      assert.equal(methods(bot).includes("placeBlock"), false);
      assert.equal(bot.getBlock(position)?.name, row.stale === "stale_target" ? "dirt" : "air");
      assert.equal(bot.items[0]?.count, 4);
    });
  }
});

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

test("place_cell only retries an explicit attachment when opted in and the alternate is safe", async (t) => {
  const floor = { ...TARGET, y: 63 };
  for (const row of [
    { label: "strict explicit attachment", alternate: "stone", reason: "support_not_loaded" },
    { label: "unloaded floor", alternate: "stone", optIn: true, reason: null },
    { label: "mismatched explicit face", alternate: "stone", optIn: true, mismatch: true, reason: "support_face_mismatch" },
    { label: "interactive crafting table", alternate: "crafting_table", optIn: true, reason: "support_not_loaded" },
    { label: "interactive chest", alternate: "chest", optIn: true, reason: "support_not_loaded" },
    { label: "interactive chest with sneak", alternate: "chest", optIn: true, sneak: true, reason: null },
  ]) {
    await t.test(row.label, async (t) => {
      const transport = placeTransport({ blocks: [block(row.alternate, SUPPORT), block("air", TARGET)] });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const result = await adapter.actions.placeCell({
        position: TARGET,
        support: floor,
        face: row.mismatch ? "down" : "up",
        item: "stone",
        ...(row.optIn === true ? { allowAlternateSupportFace: true } : {}),
        sneak: row.sneak,
      });
      assert.equal(result.stopReason, row.reason, result.summary);
      if (row.reason !== null) {
        assert.equal(result.sdkOutcome, "not_invoked");
        assert.equal(methods(bot).includes("placeBlock"), false);
        return;
      }
      assert.equal(result.status, "completed", result.summary);
      assert.deepEqual(result.expectedEffects.find((effect) => effect.kind === "block.placed")?.expected, {
        item: "stone", support: "0,64,0", face: "east", block: { not: "air" },
      });
      assert.partialDeepStrictEqual(result.observedEffects.find((effect) => effect.kind === "block.place_invocation"), {
        target: "1,64,0", source: "sdk", observed: { support: "0,64,0", face: "east" },
      });
      assert.match(result.diagnostics.join("\n"), /alternate support \(0,64,0\) face east/);
      assert.equal(bot.getBlock(TARGET)?.name, "stone");
      assert.equal(methods(bot).filter((method) => method === "placeBlock").length, 1);
    });
  }
});

test("place_cell reports only verified readbacks of both bed halves", async (t) => {
  const position = { x: 10, y: 64, z: 10 };
  const support = { x: 10, y: 63, z: 10 };
  const north = { x: 10, y: 64, z: 9 };
  const northFoot = { part: "foot", facing: "north" };
  const northHead = block("red_bed", north, { props: { part: "head", facing: "north" } });
  const cases: {
    label: string;
    props: (typeof northHead)["props"];
    partner: typeof northHead | null;
    partnerTarget?: string;
  }[] = [
    { label: "north-facing foot", props: northFoot, partner: northHead, partnerTarget: "10,64,9" },
    {
      label: "east-facing head",
      props: { part: "head", facing: "east" },
      partner: block("red_bed", { x: 9, y: 64, z: 10 }, { props: { part: "foot", facing: "east" } }),
      partnerTarget: "9,64,10",
    },
    {
      label: "south-facing foot",
      props: { part: "foot", facing: "south" },
      partner: block("red_bed", { x: 10, y: 64, z: 11 }, { props: { part: "head", facing: "south" } }),
      partnerTarget: "10,64,11",
    },
    {
      label: "west-facing foot with no partner facing reported",
      props: { part: "foot", facing: "west" },
      partner: block("red_bed", { x: 9, y: 64, z: 10 }, { props: { part: "head" } }),
      partnerTarget: "9,64,10",
    },
    { label: "missing primary part", props: { facing: "north" }, partner: northHead },
    { label: "missing primary facing", props: { part: "foot" }, partner: northHead },
    { label: "invalid primary facing", props: { part: "foot", facing: "up" }, partner: northHead },
    { label: "partner is unloaded", props: northFoot, partner: null },
    {
      label: "partner has a different name",
      props: northFoot,
      partner: block("white_bed", north, { props: northHead.props }),
    },
    {
      label: "partner has the same part",
      props: northFoot,
      partner: block("red_bed", north, { props: northFoot }),
    },
    {
      label: "partner has a different facing",
      props: northFoot,
      partner: block("red_bed", north, { props: { part: "head", facing: "south" } }),
    },
  ];
  for (const { label, props, partner, partnerTarget } of cases) {
    await t.test(label, async (t) => {
      const transport = placeTransport({
        position: { x: 11.5, y: 64, z: 10.5 },
        blocks: [block("stone", support), block("air", position)],
        items: [{ name: "red_bed", count: 2, slot: 36 }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const place = bot.placeBlock.bind(bot);
      bot.placeBlock = async (reference, face) => {
        await place(reference, face);
        bot.setBlock(block("red_bed", position, { props }));
        if (partner !== null) bot.setBlock(partner);
      };

      const result = await adapter.actions.placeCell({ position, item: "red_bed", support, face: "up" });
      assert.equal(result.status, "completed", result.summary);
      assert.equal(result.observedOutcome, "confirmed");
      const effects = result.observedEffects.filter((effect) => effect.kind === "block.identity");
      assert.deepEqual(effects.map(({ source, target, observed }) => ({ source, target, observed })), [
        { source: "readback", target: "10,64,10", observed: { name: "air", stateId: 1, properties: {} } },
        { source: "readback", target: "10,64,10", observed: { name: "red_bed", stateId: 1, properties: props } },
        ...(partnerTarget && partner ? [{
          source: "readback",
          target: partnerTarget,
          observed: { name: "red_bed", stateId: 1, properties: partner.props },
        }] : []),
      ]);
      assert.equal(
        result.evidenceRefs.includes(`readback:${result.actionId}:partner_after`),
        partnerTarget !== undefined
      );
    });
  }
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

test("place_cell replaces vanilla underwater plants but not kelp", async (t) => {
  for (const [blockName, expectedStatus, expectedReason] of [
    ["seagrass", "completed", null],
    ["tall_seagrass", "completed", null],
    ["kelp", "rejected", "target_not_replaceable"],
  ] as const) {
    await t.test(blockName, async () => {
      const transport = placeTransport({
        blocks: [
          block("stone", SUPPORT),
          block(blockName, TARGET, { boundingBox: "empty" }),
        ],
        items: [{ name: "cobblestone", count: 4, slot: 36 }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const result = await adapter.actions.placeCell({
        position: TARGET,
        item: "cobblestone",
        support: SUPPORT,
        face: "east",
      });
      assert.equal(result.status, expectedStatus, `${blockName}: ${result.summary}`);
      assert.notEqual(result.stopReason, "target_occupied", blockName);
      if (expectedReason !== null) {
        assert.equal(result.stopReason, expectedReason, `${blockName}: ${result.summary}`);
        assert.equal(methods(bot).includes("placeBlock"), false, blockName);
        assert.equal(bot.getBlock(TARGET)?.name, blockName, blockName);
      } else {
        assert.equal(methods(bot).includes("placeBlock"), true, blockName);
        assert.equal(bot.getBlock(TARGET)?.name, "cobblestone", blockName);
      }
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

function modelBackpackEquip(bot: Awaited<ReturnType<typeof startActionAdapter>>) {
  const equip = bot.equip.bind(bot);
  bot.equip = async (item, destination) => {
    const source = item.slot;
    await equip(item, destination);
    if (source !== 12 || destination !== "hand" || bot.heldItem?.slot !== source) return;
    // Mirror Mineflayer moving the selected stack into the main hand.
    const previous = bot.items.find((entry) => entry.slot === 36);
    if (previous) previous.slot = source;
    bot.inventory.slots[source] = previous ?? null;
    bot.heldItem.slot = 36;
    bot.inventory.slots[36] = bot.heldItem;
  };
}

const REPLACED_PICKAXE = "; main hand now holds cobblestone (replaced diamond_pickaxe)";
type PlacementHandCase = {
  label: string;
  count: number;
  slot?: number;
  withoutPickaxe?: boolean;
  stop?: string;
  note: string;
};

const placementHandCases: PlacementHandCase[] = [
  { label: "backpack stack", count: 4, note: REPLACED_PICKAXE },
  { label: "last backpack block", count: 1, note: "; main hand is now empty (replaced diamond_pickaxe)" },
  { label: "hotbar switch", count: 4, slot: 37, note: REPLACED_PICKAXE },
  { label: "already held", count: 4, slot: 36, withoutPickaxe: true, note: "" },
  { label: "initially empty", count: 4, withoutPickaxe: true, note: "" },
];

test("place_cell reports the main hand after placement preparation", async (t) => {
  const cases: PlacementHandCase[] = [
    ...placementHandCases,
    { label: "unconfirmed placement", count: 4, stop: "place_unconfirmed", note: REPLACED_PICKAXE },
    { label: "failed placement", count: 4, stop: "sdk_error", note: REPLACED_PICKAXE },
    { label: "stale target", count: 4, stop: "stale_target", note: REPLACED_PICKAXE },
    { label: "stale support", count: 4, stop: "stale_support", note: REPLACED_PICKAXE },
    { label: "unknown readback", count: 4, stop: "target_not_loaded", note: REPLACED_PICKAXE },
  ];
  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const slot = row.slot ?? 12;
      const stopReason = row.stop ?? null;
      const transport = placeTransport({
        items: [
          ...(row.withoutPickaxe ? [] : [{ name: "diamond_pickaxe", count: 1, slot: 36 }]),
          { name: "cobblestone", count: row.count, slot },
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.heldItem = bot.items.find(({ slot }) => slot === 36) ?? null;
      modelBackpackEquip(bot);
      bot.placeChangesBlock = stopReason !== "place_unconfirmed";
      bot.placeThrows = stopReason === "sdk_error";
      bot.afterEquip = () => {
        if (stopReason === "stale_target") bot.setBlock(block("stone", TARGET));
        if (stopReason === "stale_support") bot.setBlock(block("air", SUPPORT, { boundingBox: "empty" }));
      };
      const place = bot.placeBlock.bind(bot);
      bot.placeBlock = async (reference, face) => {
        await place(reference, face);
        if (stopReason === "target_not_loaded") bot.removeBlock(TARGET);
        if (bot.heldItem?.count === 0) bot.heldItem = null;
      };

      const result = await adapter.actions.placeCell({
        position: TARGET, item: "cobblestone", support: SUPPORT, face: "east", inventorySlot: slot,
      });

      assert.equal(result.stopReason, stopReason, result.summary);
      if (stopReason === null) assert.equal(result.status, "completed", result.summary);
      assert.equal(result.summary.match(/; main hand.*$/)?.[0] ?? "", row.note);
      assert.equal(bot.heldItem?.name ?? null, row.count === 1 ? null : "cobblestone");
      assert.equal(bot.calls.some(({ method, args }) =>
        method === "equip" && (args[0] as { name: string }).name === "diamond_pickaxe"
      ), false);
    });
  }
});

test("pillar_step reports the main hand after placement preparation", async (t) => {
  const cases: PlacementHandCase[] = [
    ...placementHandCases,
    { label: "short jump", count: 4, stop: "jump_clearance_not_reached", note: REPLACED_PICKAXE },
    { label: "unconfirmed placement", count: 4, stop: "place_unconfirmed", note: REPLACED_PICKAXE },
    { label: "failed placement", count: 4, stop: "sdk_error", note: REPLACED_PICKAXE },
    { label: "stale support", count: 4, stop: "stale_support", note: REPLACED_PICKAXE },
  ];
  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const slot = row.slot ?? 12;
      const stopReason = row.stop ?? null;
      const feet = { x: 0, y: 64, z: 0 };
      const support = { ...feet, y: 63 };
      const transport = createActionTransport({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: [
          block("stone", support),
          block("air", feet, { boundingBox: "empty" }),
          block("air", { ...feet, y: 66 }, { boundingBox: "empty" }),
        ],
        items: [
          ...(row.withoutPickaxe ? [] : [{ name: "diamond_pickaxe", count: 1, slot: 36 }]),
          { name: "cobblestone", count: row.count, slot },
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.heldItem = bot.items.find(({ slot }) => slot === 36) ?? null;
      modelBackpackEquip(bot);
      bot.placeChangesBlock = stopReason !== "place_unconfirmed";
      bot.placeThrows = stopReason === "sdk_error";
      bot.afterEquip = () => {
        if (stopReason === "stale_support") bot.removeBlock(support);
      };
      const setControlState = bot.setControlState.bind(bot);
      bot.setControlState = (control, pressed) => {
        setControlState(control, pressed);
        if (control === "jump") {
          bot.entity.onGround = !pressed;
          const landedY = bot.getBlock(feet)?.name === "cobblestone" ? 65 : 64;
          const jumpY = stopReason === "jump_clearance_not_reached" ? 64.8 : 65.15;
          bot.setPosition(0.5, pressed ? jumpY : landedY, 0.5);
        }
      };
      const place = bot.placeBlock.bind(bot);
      bot.placeBlock = async (reference, face) => {
        await place(reference, face);
        if (bot.heldItem?.count === 0) bot.heldItem = null;
      };

      assert.ok(adapter.actions.pillarStep);
      const result = await adapter.actions.pillarStep({ item: "cobblestone", inventorySlot: slot });

      assert.equal(result.stopReason, stopReason, result.summary);
      assert.equal(result.status, stopReason === null ? "completed" : "failed", result.summary);
      assert.equal(result.summary.match(/; main hand.*$/)?.[0] ?? "", row.note);
      assert.equal(bot.heldItem?.name ?? null, row.count === 1 ? null : "cobblestone");
      assert.equal(bot.calls.some(({ method, args }) =>
        method === "equip" && (args[0] as { name: string }).name === "diamond_pickaxe"
      ), false);
    });
  }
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

test("place_cell accepts wall-mounted block variants on side faces while rejecting mismatched blocks", async (t) => {
  const cases = [
    { label: "torch on side face becomes wall_torch", item: "torch", face: "east" as const, placed: "wall_torch", expected: "torch", status: "completed", stopReason: null },
    { label: "soul_torch on side face becomes soul_wall_torch", item: "soul_torch", face: "east" as const, placed: "soul_wall_torch", expected: "soul_torch", status: "completed", stopReason: null },
    { label: "redstone_torch on side face becomes redstone_wall_torch", item: "redstone_torch", face: "east" as const, placed: "redstone_wall_torch", expected: "redstone_torch", status: "completed", stopReason: null },
    { label: "oak_sign on side face becomes oak_wall_sign", item: "oak_sign", face: "east" as const, placed: "oak_wall_sign", expected: "oak_sign", status: "completed", stopReason: null },
    { label: "torch becoming redstone_wall_torch stays unexpected_block", item: "torch", face: "east" as const, placed: "redstone_wall_torch", expected: "torch", status: "unknown", stopReason: "unexpected_block" },
  ];
  for (const c of cases) {
    await t.test(c.label, async () => {
      const transport = placeTransport({
        items: [{ name: c.item, count: 4, slot: 36 }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      const place = bot.placeBlock.bind(bot);
      bot.placeBlock = async (reference, normal) => {
        await place(reference, normal);
        bot.setBlock(block(c.placed, TARGET));
      };

      const result = await adapter.actions.placeCell({
        position: TARGET,
        item: c.item,
        support: SUPPORT,
        face: c.face,
        inventorySlot: 36,
        expectedPlacedBlock: c.expected,
      });

      assert.equal(result.status, c.status);
      assert.equal(result.stopReason, c.stopReason);
      await adapter.shutdown();
    });
  }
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
    assert.match(blocked.summary, /pass sneak=true to ledge-bridge over your standing block edge/);
    assert.equal(methods(bot).includes("placeBlock"), false);

    // Auto-support omission also surfaces the ledge-bridge hint when the projected lip eye is clear.
    const autoBlocked = await adapter.actions.placeCell({
      position: { x: 1, y: 63, z: 0 },
      item: "stone",
    });
    assert.equal(autoBlocked.status, "rejected");
    assert.equal(autoBlocked.stopReason, "support_face_not_visible");
    assert.match(autoBlocked.summary, /pass sneak=true to ledge-bridge over your standing block edge/);

    // When a wall occupies the projected lip eye at (1,65,0), do NOT claim sneak=true can ledge-bridge.
    bot.setBlock(block("cobblestone", { x: 1, y: 65, z: 0 }));
    const wallBlocked = await adapter.actions.placeCell({
      position: { x: 1, y: 63, z: 0 },
      item: "stone",
      support: { x: 0, y: 63, z: 0 },
      face: "east",
    });
    assert.equal(wallBlocked.status, "rejected");
    assert.equal(wallBlocked.stopReason, "support_face_not_visible");
    assert.doesNotMatch(wallBlocked.summary, /pass sneak=true to ledge-bridge/);
    bot.setBlock(block("air", { x: 1, y: 65, z: 0 }, { boundingBox: "empty", diggable: false }));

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
    const position = { x: 1, y: 63, z: 0 };
    for (const sneak of [undefined, true]) {
      bot.setBlock(block("air", position));
      const placed = await adapter.actions.placeCell({ position, item: "stone", sneak });
      assert.equal(placed.status, "completed", placed.summary);
      const effect = placed.expectedEffects.find((e) => e.kind === "block.placed");
      assert.deepEqual(effect?.expected, { item: "stone", support: "2,63,0", face: "west", block: { not: "air" } });
      assert.deepEqual(bot.getPosition(), { x: 0.5, y: 64, z: 0.5 });
      assert.equal(bot.calls.some(call => call.method === "setControlState" && call.args[0] === "forward"), false);
    }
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

test("place_cell rejects fluid pour buckets with not_placeable and directs to item.use", async () => {
  for (const [item, fluid] of [
    ["water_bucket", "water"],
    ["lava_bucket", "lava"],
  ] as const) {
    const transport = placeTransport({
      items: [{ name: item, count: 1, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    try {
      const result = await adapter.actions.placeCell({
        position: TARGET,
        item,
        support: SUPPORT,
        face: "east",
      });
      assert.equal(result.status, "rejected", `${item}: ${result.summary}`);
      assert.equal(result.stopReason, "not_placeable", item);
      assert.match(result.summary, new RegExp(`${item} places ${fluid} via item\\.use`));
      assert.equal(methods(bot).includes("placeBlock"), false);
    } finally {
      await adapter.shutdown();
    }
  }
});
