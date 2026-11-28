import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { createMinecraftAdapterModule } from "../src/module.ts";
import { readSpatialVisionCell, type MinecraftSpatialMemory } from "../src/spatial/memory.ts";
import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
  type ActionFakeBot,
} from "./fixtures/action-owner.ts";
import { MODULE_IMPLEMENTATIONS, moduleHostInput } from "./fixtures/module-catalog.ts";
import { blockStateObservation } from "./fixtures/navigation-fixtures.ts";
import { snapshotOf } from "./fixtures/spatial-fixtures.ts";

const lower = { x: 0, y: 65, z: -1 };
const upper = { x: 0, y: 66, z: -1 };
const door = (position: typeof lower, half: "upper" | "lower", open: boolean) =>
  block("oak_door", position, {
    props: { facing: "south", hinge: "left", half, open, powered: false },
  });

function toggleDoor(bot: ActionFakeBot, onlyLower = false) {
  const activate = bot.activateBlock.bind(bot);
  bot.activateBlock = async (target) => {
    const open = bot.getBlock(lower)?.props.open !== true;
    if (!onlyLower) {
      await activate(target);
      bot.setBlock(door(upper, "upper", open));
    }
    bot.setBlock(door(lower, "lower", open));
  };
}

test("interact reports the resulting state and both changed door halves", async (t) => {
  for (const [label, clicked, onlyLower] of [
    ["lower half", lower, false],
    ["upper half", upper, false],
    ["only the lower half changes", upper, true],
  ] as const) {
    await t.test(label, async (t) => {
      const transport = createActionTransport({
        position: { x: 0.5, y: 65, z: 0.5 },
        blocks: [door(lower, "lower", false), door(upper, "upper", false)],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      toggleDoor(bot, onlyLower);

      for (const [open, suffix] of [[true, "open"], [false, "closed"]] as const) {
        const result = await adapter.actions.interact({
          target: { kind: "block", position: clicked },
          item: null,
        });
        assert.equal(result.status, "completed", result.summary);
        const expectedSuffix = onlyLower ? `to oak_door(${suffix})` : `(open=${!open}->${open})`;
        assert.ok(result.summary.endsWith(expectedSuffix), result.summary);
        for (const [half, target] of [["lower", "0,65,-1"], ["upper", "0,66,-1"]] as const) {
          if (onlyLower && half === "upper") continue;
          const readback = result.observedEffects
            .filter((effect) => effect.kind === "block.identity" && effect.target === target)
            .at(-1);
          assert.deepEqual(readback?.observed, {
            name: "oak_door",
            stateId: 1,
            properties: { facing: "south", hinge: "left", half, open, powered: false },
          }, half);
        }
      }
    });
  }
});

const target = { x: 1, y: 64, z: 0 };
const support = { x: 1, y: 63, z: 0 };
const authorization = { edit: true } as const;

async function startEditing(t: import("node:test").TestContext, options: Parameters<typeof createActionTransport>[0]) {
  const transport = createActionTransport(options);
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  bot.heldItem = bot.items.find((item) => item.slot === 36) ?? null;
  return { adapter, capabilities: createMinecraftCapabilities({ body: adapter }), bot };
}

test("editing holds sneak during interactive support placement and releases it", async (t) => {
  for (const [kind, name, item, sneak, implicit] of [
    ["block", "crafting_table", "cobblestone", undefined, false],
    ["block", "crafting_table", "cobblestone", false, false],
    ["torch", "furnace", "torch", undefined, true],
    ["torch", "furnace", "torch", false, true],
    ["batch", "chest", "cobblestone", undefined, false],
    ["batch", "furnace", "cobblestone", undefined, true],
    ["batch", "crafting_table", "cobblestone", false, false],
  ] as const) {
    await t.test(`${kind} on ${name}, sneak=${sneak}, implicit=${implicit}`, async (t) => {
      const { capabilities, bot } = await startEditing(t, {
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: [block("air", target), block(name, support)],
        items: [{ name: item, count: 2, slot: 36 }],
      });
      const place = bot.placeBlock.bind(bot);
      const heldSneak: boolean[] = [];
      bot.placeBlock = async (...args) => {
        heldSneak.push(bot.controls.sneak);
        if (bot.controls.sneak) await place(...args);
      };
      const placement = { position: target, support, face: "up", item, sneak } as const;
      const torchRequest = { position: target, authorization, sneak };
      const result = kind === "block"
        ? await capabilities.placeBlock({ ...placement, authorization })
        : kind === "torch"
          ? await capabilities.placeTorch(torchRequest)
          : await capabilities.applyBuildBatch({
              steps: [implicit ? { kind: "place", position: target, item } : { kind: "place", ...placement }],
            });
      if (sneak === false) {
        assert.notEqual(result.status, "completed", result.summary);
        assert.equal(bot.getBlock(target)?.name, "air");
      } else {
        assert.equal(result.status, "completed", result.summary);
        assert.equal(bot.getBlock(target)?.name, item);
      }
      assert.deepEqual(heldSneak, [sneak !== false]);
      assert.equal(bot.controls.sneak, false);
    });
  }
});

test("placement accepts solid partial supports and rejects non-colliding supports", async (t) => {
  for (const [name, props, solid] of [
    ["oak_slab", { type: "bottom" }, true],
    ["stone_slab", { type: "top" }, true],
    ["stone_slab", { type: "double" }, true],
    ["oak_stairs", { half: "bottom", facing: "north", shape: "straight" }, true],
    ["farmland", { moisture: 7 }, true],
    ["dirt_path", {}, true],
    ["soul_sand", {}, true],
    ["chest", {}, true],
    ["air", {}, false],
    ["water", {}, false],
    ["lava", {}, false],
    ["short_grass", {}, false],
    ["tall_grass", {}, false],
    ["torch", {}, false],
    ["wheat", {}, false],
  ] as const) {
    await t.test(`${name} ${JSON.stringify(props)}`, async (t) => {
      const { capabilities, bot } = await startEditing(t, {
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: [block("air", target), block(name, support, { props, boundingBox: solid ? "block" : "empty" })],
        items: [{ name: "cobblestone", count: 2, slot: 36 }],
      });
      const result = await capabilities.placeBlock({
        position: target, support, face: "up", item: "cobblestone", authorization,
      });
      if (solid) assert.equal(result.status, "completed", result.summary);
      else assert.equal(result.stopReason, "support_missing", result.summary);
      assert.equal(bot.calls.filter(({ method }) => method === "placeBlock").length, solid ? 1 : 0);
    });
  }
});

test("editing aligns seed placement from farmland to observed air above it", async (t) => {
  const above = { x: 1, y: 65, z: 0 };
  for (const [kind, ground, upperBlock, attachment, face, placed, satisfied] of [
    ["block", "farmland", "air", support, "up", true, false],
    ["block", "farmland", "air", target, "up", true, false],
    ["batch", "farmland", "air", undefined, undefined, true, false],
    ["batch", "farmland", "air", support, undefined, true, false],
    ["batch", "farmland", "air", target, "up", true, false],
    ["batch", "farmland", "air", undefined, "north", false, false],
    ["batch", "farmland", "wheat", undefined, "north", false, false],
    ["batch", "farmland", "wheat", undefined, undefined, false, true],
    ["block", "dirt", "air", support, "up", false, false],
    ["batch", "dirt", "air", undefined, undefined, false, false],
    ["block", "farmland", "stone", support, "up", false, false],
    ["batch", "farmland", "stone", undefined, undefined, false, false],
  ] as const) {
    await t.test(`${kind} ${ground} with ${upperBlock} above, support y=${attachment?.y}, face=${face}`, async (t) => {
      const { capabilities, bot } = await startEditing(t, {
        blocks: [block(ground, target), block("stone", support), block(upperBlock, above)],
        items: [{ name: "wheat_seeds", count: 2, slot: 36 }],
      });
      const place = bot.placeBlock.bind(bot);
      bot.placeBlock = async (reference, face) => {
        assert.equal(reference.name, "farmland");
        assert.deepEqual(reference.position, target);
        assert.deepEqual({ ...face }, { x: 0, y: 1, z: 0 });
        await place(reference, face);
        bot.setBlock(block("wheat", above, { boundingBox: "empty" }));
      };
      const result = kind === "block"
        ? await capabilities.placeBlock({
            position: target, support: attachment ?? support, face, item: "wheat_seeds", authorization,
          })
        : await capabilities.applyBuildBatch({
            steps: [{ kind: "place", position: target, support: attachment, face, item: "wheat_seeds" }],
          });
      if (placed || satisfied) {
        assert.equal(result.status, "completed", result.summary);
        assert.equal(bot.getBlock(above)?.name, "wheat");
        assert.equal("placedBlock" in result ? result.placedBlock : result.stepOutcomes[0].observedBlock, "wheat");
        if ("stepOutcomes" in result) assert.equal(result.stepOutcomes[0].alreadySatisfied, satisfied);
        if (placed) assert.match(result.diagnostics.join(" "), /aligned crop placement from farmland \(1,64,0\) to air cell above \(1,65,0\)/);
      } else {
        assert.equal(result.stopReason, kind === "block" ? "target_occupied" : "target_not_replaceable", result.summary);
        assert.equal(bot.getBlock(above)?.name, upperBlock);
        assert.doesNotMatch(result.diagnostics.join(" "), /aligned crop placement/);
      }
      assert.equal(bot.getBlock(target)?.name, ground);
      assert.equal(bot.calls.filter(({ method }) => method === "placeBlock").length, Number(placed));
    });
  }
});

test("editing can clear adjacent body overlap within the current cell and action budget", async (t) => {
  const feetCell = { x: 0, y: 64, z: 0 };
  const footFloor = { x: 0, y: 63, z: 0 };
  for (const [kind, x, placeAt, floor, head, onGround, maxActions, expected] of [
    ["block", 0.78, target, "stone", "air", true, 2, null],
    ["batch", 0.78, target, "stone", "air", true, undefined, null],
    ["block", 0.78, target, "stone", "air", true, 1, "body_in_target"],
    ["batch", 0.78, target, "stone", "air", false, undefined, "body_in_target"],
    ["batch", 0.78, target, "air", "air", true, undefined, "body_in_target"],
    ["batch", 0.78, target, "stone", "stone", true, undefined, "body_in_target"],
    ["block", 0.78, feetCell, "stone", "air", true, 2, "target_overlaps_body"],
    ["batch", 0.78, feetCell, "stone", "air", true, undefined, "body_in_target"],
    ["batch", 0.96, target, "stone", "air", true, undefined, "body_in_target"],
  ] as const) {
    await t.test(`${kind} x=${x}, target=${placeAt.x}, ${floor}/${head}, grounded=${onGround}, maxActions=${maxActions}`, async (t) => {
      const { capabilities, bot } = await startEditing(t, {
        position: { x, y: 64, z: 0.5 },
        onGround,
        blocks: [
          block("air", feetCell),
          block(floor, footFloor),
          block(head, { ...feetCell, y: 65 }),
          block("air", target),
          block("air", { ...target, y: 65 }),
          block("stone", support),
        ],
        items: [{ name: "cobblestone", count: 2, slot: 36 }],
      });
      const placement = {
        position: placeAt,
        support: placeAt === feetCell ? footFloor : support,
        face: "up",
        item: "cobblestone",
      } as const;
      const result = kind === "block"
        ? await capabilities.placeBlock({ ...placement, authorization: { ...authorization, maxActions } })
        : await capabilities.applyBuildBatch({ steps: [{ kind: "place", ...placement }] });
      assert.equal(result.stopReason, expected, result.summary);
      if (expected === null) {
        assert.equal(result.status, "completed", result.summary);
        assert.equal(bot.getBlock(target)?.name, "cobblestone");
        assert.ok(Math.abs(bot.getPosition().x - 0.5) <= 0.15, JSON.stringify(bot.getPosition()));
        assert.deepEqual(result.actions.map(({ actionType }) => actionType), ["walk_waypoints", "place_cell"]);
      } else {
        assert.equal(bot.getPosition().x, x);
        assert.equal(bot.getBlock(placeAt)?.name, "air");
        assert.ok(result.actions.every(({ actionType }) => actionType !== "walk_waypoints"));
      }
    });
  }
});

test("build batches preserve caller order unless a placement needs support or clear sight", async (t) => {
  const middle = { x: 2, y: 64, z: 0 };
  const far = { x: 3, y: 64, z: 0 };
  const above = { x: 1, y: 65, z: 0 };
  const independent = { x: 0, y: 64, z: 2 };
  const place = (position: typeof target, support: typeof target) =>
    ({ kind: "place", position, support, face: "up", item: "cobblestone" }) as const;
  for (const [label, steps, executionOrder, readOrder] of [
    ["near-to-far row",
      [place(target, support), place(middle, { ...middle, y: 63 }), place(far, { ...far, y: 63 })],
      [far, middle, target], [0, 1, 2]],
    ["top before bottom",
      [place(above, target), place(target, support)],
      [target, above], [0, 1]],
    ["independent placements on perpendicular axes",
      [place(target, support), place(independent, { ...independent, y: 63 })],
      [target, independent], [0, 1]],
  ] as const) {
    await t.test(label, async (t) => {
      const { capabilities, bot } = await startEditing(t, {
        blocks: [target, middle, far, independent].flatMap((cell) => [
          block("air", cell), block("stone", { ...cell, y: 63 }),
        ]).concat(block("air", above)),
        items: [{ name: "cobblestone", count: 4, slot: 36 }],
      });
      const actualOrder: typeof target[] = [];
      const dispatch = bot.placeBlock.bind(bot);
      bot.placeBlock = async (reference, face) => {
        actualOrder.push({ ...reference.position, y: reference.position.y + face.y });
        await dispatch(reference, face);
      };
      const result = await capabilities.applyBuildBatch({ steps });
      assert.equal(result.status, "completed", result.summary);
      assert.equal(result.completedCount, steps.length);
      assert.deepEqual(actualOrder, executionOrder);
      assert.deepEqual(result.stepOutcomes.map(({ index }) => index), readOrder);
      assert.deepEqual(result.stepOutcomes.map(({ position }) => position), steps.map(({ position }) => position));
    });
  }
});

test("build batches preserve mine and use_item barriers", async (t) => {
  const barrier = { x: 0, y: 64, z: 2 };
  for (const kind of ["mine", "use_item"] as const) {
    await t.test(kind, async (t) => {
      const placements = [target, { x: 2, y: 64, z: 0 }, { x: -1, y: 64, z: 0 }, { x: -3, y: 64, z: 0 }];
      const { capabilities, bot } = await startEditing(t, {
        blocks: [
          block(kind === "mine" ? "stone" : "oak_door", barrier, { props: { open: false } }),
          ...placements.flatMap((cell) => [block("air", cell), block("stone", { ...cell, y: 63 })]),
        ],
        items: [{ name: "cobblestone", count: 8, slot: 36 }],
      });
      const steps = placements.map((position) => ({
        kind: "place", position, support: { ...position, y: 63 }, face: "up", item: "cobblestone",
      }) as const);
      const edit = kind === "mine"
        ? { kind, position: barrier }
        : { kind, position: barrier, item: "cobblestone", expectedBlock: "oak_door" };
      const result = await capabilities.applyBuildBatch({ steps: [...steps.slice(0, 2), edit, ...steps.slice(2)] });
      assert.equal(result.status, "completed", result.summary);
      const events = bot.calls.flatMap(({ method, args }) => {
        if (method === "dig" || method === "activateBlock") return [method];
        if (method !== "placeBlock") return [];
        const [ref] = args as Parameters<typeof bot.placeBlock>;
        return [String(ref.position.x)];
      });
      assert.deepEqual(events, ["2", "1", kind === "mine" ? "dig" : "activateBlock", "-3", "-1"]);
      assert.deepEqual(result.stepOutcomes.map(({ index }) => index), [0, 1, 2, 3, 4]);
    });
  }
});

test("a pinned step separates unpinned runs and the next run uses the new eye position", async (t) => {
  const far = { x: 2, y: 64, z: 0 };
  const pinned = { x: 0, y: 64, z: -2 };
  const next = { x: 0, y: 64, z: 1 };
  const last = { x: 0, y: 64, z: 2 };
  const cells = [target, far, pinned, next, last];
  const { capabilities, bot } = await startEditing(t, {
    blocks: cells.flatMap((cell) => [block("air", cell), block("stone", { ...cell, y: 63 })]),
    items: [{ name: "cobblestone", count: 6, slot: 36 }],
  });
  const dispatch = bot.placeBlock.bind(bot);
  const placed: typeof target[] = [];
  bot.placeBlock = async (reference, face) => {
    await dispatch(reference, face);
    placed.push({ ...reference.position, y: reference.position.y + face.y });
    if (reference.position.z === pinned.z) bot.setPosition(0.5, 64, 3.5);
  };
  const result = await capabilities.applyBuildBatch({
    steps: cells.map((position) => ({
      kind: "place", position, face: "up", item: "cobblestone",
      ...(position === pinned ? { inventorySlot: 36 } : {}),
    })),
  });
  assert.equal(result.status, "completed", result.summary);
  assert.deepEqual(placed, [far, target, pinned, next, last]);
});

test("build batch failures retain caller indices after reordering", async (t) => {
  const distant = { x: 5, y: 64, z: 0 };
  const { capabilities, bot } = await startEditing(t, {
    position: { x: 0.5, y: 63.7, z: 0.5 },
    blocks: [target, distant].flatMap((position) => [
      block("air", position), block("stone", { ...position, y: 63 }),
    ]),
    items: [{ name: "cobblestone", count: 4, slot: 36 }],
  });
  const result = await capabilities.applyBuildBatch({
    steps: [target, distant].map((position) => ({ kind: "place", position, face: "up", item: "cobblestone" })),
  });
  assert.equal(result.status, "partial", result.summary);
  assert.equal(result.failedIndex, 1);
  assert.equal(result.stopReason, "out_of_reach");
  assert.deepEqual(result.stepOutcomes.map(({ index, status }) => [index, status]), [[0, "completed"], [1, "rejected"]]);
  assert.deepEqual(result.actions.map(({ status }) => status), ["rejected", "completed"]);
  assert.equal(bot.getBlock(target)?.name, "cobblestone");
  assert.equal(bot.getBlock(distant)?.name, "air");
});

test("an unsupported place run reports failures in caller order without placing anything", async (t) => {
  const far = { x: 3, y: 64, z: 0 };
  const { capabilities, bot } = await startEditing(t, {
    blocks: [target, far].flatMap((position) => [
      block("air", position), block("air", { ...position, y: 63 }),
    ]),
    items: [{ name: "cobblestone", count: 4, slot: 36 }],
  });
  const result = await capabilities.applyBuildBatch({
    steps: [target, far].map((position) => ({ kind: "place", position, face: "up", item: "cobblestone" })),
  });
  assert.equal(result.status, "rejected", result.summary);
  assert.equal(result.failedIndex, 0);
  assert.equal(result.stopReason, "support_not_solid");
  assert.deepEqual(result.stepOutcomes.map(({ stopReason }) => stopReason), ["support_not_solid", "support_not_solid"]);
  assert.equal(bot.calls.some(({ method }) => method === "placeBlock"), false);
});

test("cancelling in-cell clearance preserves completed placements and releases controls", async (t) => {
  const earlier = { x: 0, y: 64, z: 2 };
  for (const [kind, completedBefore, abortAfterWalk] of [
    ["block", 0, false],
    ["batch", 0, false],
    ["batch", 1, false],
    ["batch", 1, true],
  ] as const) {
    await t.test(`${kind}, completed before clearance=${completedBefore}, abort after walk=${abortAfterWalk}`, async (t) => {
      const feetCell = { x: 0, y: 64, z: 0 };
      const { adapter, capabilities, bot } = await startEditing(t, {
        position: { x: 0.78, y: 64, z: 0.5 },
        blocks: [
          block("air", feetCell),
          block("stone", { ...feetCell, y: 63 }),
          block("air", { ...feetCell, y: 65 }),
          block("air", target),
          block("air", { ...target, y: 65 }),
          block("stone", support),
          block("air", earlier),
          block("stone", { ...earlier, y: 63 }),
        ],
        items: [{ name: "cobblestone", count: 2, slot: 36 }],
      });
      const controller = new AbortController();
      const setControl = bot.setControlState.bind(bot);
      bot.setControlState = (key, state) => {
        setControl(key, state);
        if (!abortAfterWalk && key === "forward" && state) controller.abort();
      };
      const editing = abortAfterWalk ? createMinecraftCapabilities({
        body: {
          ...adapter,
          actions: {
            ...adapter.actions,
            walkWaypoints: async (request) => {
              const receipt = await adapter.actions.walkWaypoints(request);
              assert.equal(receipt.status, "completed", receipt.summary);
              controller.abort();
              return receipt;
            },
          },
        },
      }) : capabilities;
      const placement = { position: target, support, face: "up", item: "cobblestone" } as const;
      const prefix = completedBefore === 0 ? [] : [{
        kind: "place", ...placement, position: earlier, support: { ...earlier, y: 63 },
      } as const];
      const result = kind === "block"
        ? await editing.placeBlock({ ...placement, authorization, signal: controller.signal })
        : await editing.applyBuildBatch({
            steps: [...prefix, { kind: "place", ...placement }], signal: controller.signal,
          });
      assert.equal(result.status, completedBefore > 0 ? "partial" : "cancelled", result.summary);
      assert.equal(result.stopReason, "aborted");
      if ("completedCount" in result) {
        assert.equal(result.completedCount, completedBefore);
        assert.equal(result.failedIndex, completedBefore);
      }
      assert.deepEqual(result.actions.map(({ actionType }) => actionType),
        completedBefore > 0 ? ["place_cell", "walk_waypoints"] : ["walk_waypoints"]);
      assert.equal(bot.getBlock(target)?.name, "air");
      assert.equal(bot.getBlock(earlier)?.name, completedBefore > 0 ? "cobblestone" : "air");
      assert.equal(bot.controls.forward, false);
    });
  }
});

test("interacting with the upper door half lets the Host immediately travel through it", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-batch4-host-"));
  const start = { x: 0.5, y: 65, z: 0.5 };
  const blocks = [-2, -1, 0, 1, 2].flatMap((x) =>
    [-4, -3, -2, -1, 0, 1, 2].flatMap((z) =>
      [62, 63, 64, 65, 66, 67, 68, 69].map((y) => {
        if (x === 0 && z === -1 && y === lower.y) return door(lower, "lower", false);
        if (x === 0 && z === -1 && y === upper.y) return door(upper, "upper", false);
        return block(y <= 64 || (x !== 0 && y <= 67) ? "stone" : "air", { x, y, z });
      })
    )
  );
  const transport = createActionTransport({ position: start, blocks });
  const module = createMinecraftAdapterModule({ createBot: transport.createBot, spatialCheckpointIntervalMs: 0 });
  const host = await module.createHost({ ...await moduleHostInput(directory, transport), clock: Date.now });
  t.after(async () => {
    await host.shutdown();
    await rm(directory, { recursive: true, force: true });
  });
  const lease = host.openLease({ portId: "port", scopeId: "scope" });
  const initialized = lease.gameAdapterPort.initialize?.();
  const bot = transport.bots[0];
  assert.ok(bot);
  toggleDoor(bot);
  bot.moveSpeed = 0.2;
  bot.emit("spawn");
  await initialized;

  const spatial = host.spatialFacts as MinecraftSpatialMemory;
  const identity = spatial.readDiagnostics();
  const observedAt = Date.now() - 1;
  const seeded = await spatial.ingestSnapshot(snapshotOf(
    blocks.map(({ position, name, props }) => blockStateObservation(position, name,
      Object.fromEntries(Object.entries(props).map(([key, value]) => [key, String(value)])),
      { observedAt })),
    { worldIdentity: identity.adapterWorldIdentity, sourceEpoch: identity.sourceEpoch, capturedAt: observedAt }
  ));
  assert.ok(seeded.ok, JSON.stringify(seeded));
  const openState = () => {
    const evidence = readSpatialVisionCell(spatial, "overworld", lower);
    return evidence.observed ? evidence.state.properties.open : undefined;
  };
  assert.equal(openState(), "false");

  const interactId = MODULE_IMPLEMENTATIONS.find(({ identity }) =>
    identity.bindingKey === "minecraft-mineflayer/base/interact")?.identity;
  const travelId = MODULE_IMPLEMENTATIONS.find(({ identity }) =>
    identity.bindingKey === "minecraft-mineflayer/base/travel_to")?.identity;
  assert.ok(interactId && travelId);
  const interact = await lease.skillAdapterPort.getBaseImplementation(interactId);
  const travel = await lease.skillAdapterPort.getBaseImplementation(travelId);
  assert.ok(interact && travel);

  const interaction = await interact.invoke({
    operationId: "open-upper-half",
    implementation: interactId,
    inputs: { target: { kind: "block", position: upper }, emptyHand: true },
    reservedEffects: [],
  });
  assert.equal(interaction.status, "completed");
  assert.equal(openState(), "true");
  const movement = await travel.invoke({
    operationId: "travel-through-door",
    implementation: travelId,
    inputs: { target: { kind: "cell", position: { x: 0, y: 65, z: -2 } }, arrival: { kind: "exact" }, allowedModes: ["walk"] },
    reservedEffects: [],
  });
  assert.equal(movement.status, "completed", JSON.stringify(movement));
  assert.equal(Math.floor(bot.getPosition().z), -2);
});
