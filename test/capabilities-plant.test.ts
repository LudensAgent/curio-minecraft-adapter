import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import type { MinecraftPlantRequest } from "../src/index.ts";
import type { MinecraftBlockPosition } from "../src/perception/snapshot.ts";
import { block, createActionAdapter, createActionTransport, startActionAdapter } from "./fixtures/action-owner.ts";
import { createCapabilityBody, stubNavigation } from "./fixtures/capability-body.ts";

const authorization = { edit: true } as const;
const soil = { x: 2, y: 63, z: 0 };
const above = { x: 2, y: 64, z: 0 };

test("the action owner plants each farmland crop on its bare support and reads the actual crop cell", async (t) => {
  for (const [item, expected] of [
    ["wheat_seeds", "wheat"], ["carrot", "carrots"], ["potato", "potatoes"],
    ["beetroot_seeds", "beetroots"], ["melon_seeds", "melon_stem"], ["pumpkin_seeds", "pumpkin_stem"],
    ["pitcher_pod", "pitcher_crop"], ["torchflower_seeds", "torchflower_crop"],
  ]) {
    await t.test(item, async (t) => {
      const transport = createActionTransport({
        position: { x: 0.5, y: 64, z: 0.5 },
        items: [{ name: item, count: 3, slot: 36 }],
        blocks: [block("farmland", soil), block("air", above)],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.activateBlock = async (reference) => {
        assert.deepEqual(reference.position, soil);
        assert.equal(bot.heldItem?.name, item);
        bot.setBlock(block(expected, above, { boundingBox: "empty" }));
        bot.heldItem!.count -= 1;
        bot.inventory.slots[36] = bot.heldItem;
      };
      const caps = createMinecraftCapabilities({ body: adapter });
      const result = await caps.plant({ item, positions: [item === "carrot" ? above : soil], authorization });
      assert.equal(result.status, "completed", result.summary);
      assert.deepEqual([result.plantedCells, result.usedSupportCells, result.plantedCount, result.consumedCount],
        [[above], [soil], 1, 1]);
      assert.deepEqual(result.actions.map(action => action.actionType), ["use_item"]);
    });
  }
});

test("missing requested seeds stop before scanning or walking even with another crop in hand", async () => {
  const body = createCapabilityBody({ slots: [{ slot: 36, name: "carrot", count: 12 }] });
  const navigation = stubNavigation(body);
  const caps = createMinecraftCapabilities({
    body: { ...body, readBlocks() { assert.fail("read terrain without the requested seeds"); } },
    navigation,
  });
  const result = await caps.plant({ item: "minecraft:wheat_seeds", count: 3, authorization });
  assert.deepEqual([result.status, result.stopReason, result.item, result.requestedCount],
    ["blocked", "missing_item", "wheat_seeds", 3]);
  assert.deepEqual([result.plantedCount, result.consumedCount, result.actions, navigation.requests], [0, 0, [], []]);
});

test("non-farmland plantables attach to the selected substrate and face through the action owner", async (t) => {
  for (const [item, substrate, expected, neighbour] of [
    ["nether_wart", "soul_sand", "nether_wart"],
    ["oak_sapling", "dirt", "oak_sapling"], ["birch_sapling", "podzol", "birch_sapling"],
    ["jungle_sapling", "grass_block", "jungle_sapling"], ["acacia_sapling", "mycelium", "acacia_sapling"],
    ["dark_oak_sapling", "rooted_dirt", "dark_oak_sapling"], ["spruce_sapling", "coarse_dirt", "spruce_sapling"],
    ["cherry_sapling", "mud", "cherry_sapling"], ["azalea", "farmland", "azalea"],
    ["flowering_azalea", "moss_block", "flowering_azalea"],
    ["mangrove_propagule", "clay", "mangrove_propagule"], ["mangrove_propagule", "dirt", "mangrove_propagule"],
    ["sweet_berries", "muddy_mangrove_roots", "sweet_berry_bush"],
    ["bamboo", "gravel", "bamboo_sapling"], ["bamboo", "sand", "bamboo"],
    ["sugar_cane", "sand", "sugar_cane", "water"], ["sugar_cane", "mud", "sugar_cane", "frosted_ice"],
    ["cactus", "red_sand", "cactus"],
    ["cocoa_beans", "jungle_log", "cocoa"], ["cocoa_beans", "stripped_jungle_wood", "cocoa"],
    ["crimson_fungus", "warped_nylium", "crimson_fungus"], ["warped_fungus", "soul_soil", "warped_fungus"],
    ["brown_mushroom", "mycelium", "brown_mushroom"], ["red_mushroom", "podzol", "red_mushroom"],
    ["red_mushroom", "stone", "red_mushroom"], ["brown_mushroom", "barrel", "brown_mushroom"],
  ]) {
    await t.test(`${item} on ${substrate}`, async (t) => {
      const cocoa = item === "cocoa_beans";
      const target = cocoa ? { x: 1, y: 63, z: 0 } : above;
      const transport = createActionTransport({
        items: [{ name: item, count: 2, slot: 36 }],
        blocks: [
          ...[[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) =>
            block("air", { x: above.x + dx, y: above.y, z: above.z + dz })),
          block(substrate, soil, substrate === "barrel" ? { props: { facing: "north", open: false } } : {}), block("air", target),
          ...(neighbour ? [block(neighbour, { ...soil, x: 3 })] : []),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const sdkPlace = bot.placeBlock.bind(bot);
      bot.placeBlock = async (reference, face) => {
        assert.deepEqual(reference.position, soil);
        assert.deepEqual([face.x, face.y, face.z], cocoa ? [-1, 0, 0] : [0, 1, 0]);
        await sdkPlace(reference, face);
        // Simulate the server's item-to-block conversion and inventory slot update.
        bot.setBlock(block(expected, target));
        bot.inventory.slots[36] = bot.heldItem;
      };
      const result = await createMinecraftCapabilities({ body: adapter }).plant({
        item, positions: [substrate === "stripped_jungle_wood" ? target : soil], authorization,
      });
      assert.equal(result.status, "completed", result.summary);
      assert.deepEqual([result.plantedCells, result.usedSupportCells, result.consumedCount], [[target], [soil], 1]);
      assert.deepEqual(result.actions.map(action => action.actionType), ["place_cell"]);
      if (substrate === "barrel") assert.ok(bot.calls.some(call =>
        call.method === "setControlState" && call.args[0] === "sneak" && call.args[1] === true));
    });
  }
});

const plot = (x: number, z = 0, y = 63) => ({ x, y, z });

test("a mixed coordinate list prefers reachable cells, follows a moved stack and flushes verified plants", async () => {
  const body = createCapabilityBody({ slots: [{ slot: 10, name: "oak_sapling", count: 4 }] });
  [plot(9), soil, plot(3)].forEach(p => body.setBlock(p, "dirt"));
  body.setBlock(plot(3, 0, 64), "oak_sapling");
  const slots: (number | undefined)[] = [];
  const travel = stubNavigation(body, { moveTo: { x: 7.5, y: 64, z: 0.5 }, after() {
    assert.deepEqual(body.calls, ["place:2,64,0"]);
  } });
  const samples: (readonly MinecraftBlockPosition[])[] = [];
  const ingested: string[] = [];
  const caps = createMinecraftCapabilities({
    body: { ...body, actions: { ...body.actions, async placeCell(request) {
      slots.push(request.inventorySlot);
      const receipt = await body.actions.placeCell(request);
      if (slots.length === 1) {
        body.addItem("carrot", 2, 10);
        body.addItem("oak_sapling", 3, 37);
        body.state.heldItem = { name: "oak_sapling", count: 3 };
      }
      return receipt;
    } }, captureSnapshot(options) {
      if (options?.sampleCells) samples.push(options.sampleCells);
      return body.captureSnapshot(options);
    } },
    navigation: travel, spatial: { async ingestSnapshot(snapshot) { ingested.push(snapshot.captureId); return { ok: true }; } },
  });
  const result = await caps.plant({
    item: "oak_sapling", count: 2, positions: [plot(9), plot(3), above, soil],
    inventorySlot: 10, stopOnHostileDistance: 8, authorization,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.deepEqual(result.plantedCells, [above, plot(9, 0, 64)]);
  assert.deepEqual(result.usedSupportCells, [soil, plot(9)]);
  assert.deepEqual([result.requestedCount, result.plantedCount, result.consumedCount], [2, 2, 2]);
  assert.match(result.diagnostics.join(" "), /already planted/i);
  assert.deepEqual(slots, [10, undefined]);
  assert.deepEqual(travel.requests.map(({ target, arrival, stopOnHostileDistance }) => [target, arrival, stopOnHostileDistance]),
    [[{ kind: "cell", position: plot(9) }, { kind: "near", radius: 3.5, metric: "3d" }, 8]]);
  assert.deepEqual(samples, [[above, plot(9, 0, 64)]]);
  assert.deepEqual(ingested, [result.afterCaptureId]);
});

test("standalone scan uses bounded reads, direct sight and horizontal spacing against trees and this batch", async () => {
  const body = createCapabilityBody({ slots: [{ slot: 36, name: "oak_sapling", count: 8 }] });
  [plot(-2), plot(1, 2), plot(3, 2), plot(5, 2), plot(0, -5)].forEach(p => body.setBlock(p, "dirt"));
  body.setBlock(plot(-4, 0, 65), "oak_log");
  for (let x = -4; x <= 4; x++) for (let y = 62; y <= 69; y++) body.setBlock(plot(x, -2, y), "stone");
  const sizes: number[] = [];
  const travel = stubNavigation(body, { moveTo: { x: 4.5, y: 64, z: 2.5 } });
  const caps = createMinecraftCapabilities({ body: { ...body, readBlocks(positions) {
    sizes.push(positions.length);
    return body.readBlocks(positions);
  } }, navigation: travel });
  const result = await caps.plant({ item: "oak_sapling", count: 6, maxRadius: 6, minSpacing: 4, authorization });
  assert.equal(result.status, "partial", result.summary);
  assert.deepEqual(result.usedSupportCells, [plot(1, 2), plot(5, 2)]);
  assert.equal(result.consumedCount, 2);
  assert.equal(travel.requests.length, 1);
  assert.equal(Math.max(...sizes), 32);
  assert.ok(sizes.every(n => n >= 1));
});

test("insufficient inventory plants all available items and preserves the original request", async () => {
  const body = createCapabilityBody({ slots: [{ slot: 36, name: "nether_wart", count: 2 }] });
  [soil, plot(1), plot(3)].forEach(p => body.setBlock(p, "soul_sand"));
  const result = await createMinecraftCapabilities({ body }).plant({
    item: "nether_wart", positions: [soil, plot(1), plot(3)], authorization,
  });
  assert.deepEqual([result.status, result.stopReason, result.requestedCount], ["partial", "insufficient_items", 3]);
  assert.deepEqual([result.plantedCount, result.consumedCount, result.usedSupportCells], [2, 2, [soil, plot(1)]]);
});

test("admission rejects invalid or unauthorized requests before inspecting terrain", async (t) => {
  const body = createCapabilityBody();
  const caps = createMinecraftCapabilities({ body: { ...body, readBlocks() { assert.fail("unexpected terrain read"); } } });
  for (const [reason, changes] of [
    ["unsupported_plantable", { item: "stone" }], ["unsupported_plantable", { item: "constructor" }],
    ["edit_authorization_required", { authorization: { edit: false } }],
    ["invalid_input", { count: 0 }], ["invalid_input", { count: 2, positions: [soil] }],
    ["invalid_input", { positions: [] }], ["invalid_input", { positions: [plot(0.5)] }],
    ["invalid_input", { positions: Array(17).fill(soil) }], ["invalid_input", { maxRadius: 17 }],
    ["invalid_input", { minSpacing: -1 }], ["invalid_input", { inventorySlot: 46 }],
    ["invalid_input", { authorization: { edit: true, maxActions: 65 } }],
    ["invalid_input", { stopOnHostileDistance: 1 }], ["aborted", { signal: AbortSignal.abort() }],
  ] as const) {
    await t.test(`${reason} ${JSON.stringify(changes)}`, async () => {
      const result = await caps.plant(Object.assign({ item: "wheat_seeds", authorization }, changes) as MinecraftPlantRequest);
      assert.deepEqual([result.status, result.stopReason], [reason === "aborted" ? "cancelled" : "rejected", reason]);
      assert.deepEqual(result.actions, []);
    });
  }
});

test("invalid substrates and unobserved clearance leave the world and inventory intact", async (t) => {
  for (const [item, substrate, extra, name] of [
    ["carrot", "dirt"], ["nether_wart", "soul_soil"], ["oak_sapling", "clay"],
    ["mangrove_propagule", "stone"], ["crimson_fungus", "netherrack"],
    ["sugar_cane", "sand", plot(3, 1), "water"],
    ["sugar_cane", "sand", plot(3, 0, 64), "water"],
    ["sugar_cane", "farmland", plot(3), "water"],
    ["cactus", "sand", plot(2, 1, 64), "stone"],
    ["cactus", "sand", plot(1, 0, 64), null],
    ["cocoa_beans", "oak_log"], ["brown_mushroom", "glass"], ["red_mushroom", "oak_slab"],
    ["red_mushroom", "unknown_mod_block"],
    ["oak_sapling", "dirt", above, "grass"], ["bamboo", "gravel", above, null],
  ] as const) {
    await t.test(`${item} on ${substrate}, ${JSON.stringify(extra)}=${name}`, async () => {
      const body = createCapabilityBody({ slots: [{ slot: 36, name: item, count: 1 }] });
      body.setBlock(soil, substrate);
      if (extra && name !== undefined) body.setBlock(extra, name);
      const result = await createMinecraftCapabilities({ body }).plant({ item, positions: [soil], authorization });
      assert.deepEqual([result.status, result.actions, result.plantedCells, result.consumedCount], ["blocked", [], [], 0]);
    });
  }
});

test("only explicit mushroom sites may use opaque blocks", async () => {
  const body = createCapabilityBody({ slots: [{ slot: 36, name: "red_mushroom", count: 3 }] });
  body.setBlock(soil, "podzol");
  const result = await createMinecraftCapabilities({ body }).plant({ item: "red_mushroom", count: 2, maxRadius: 2, authorization });
  assert.equal(result.status, "partial");
  assert.deepEqual(result.usedSupportCells, [soil]);
});

test("spacing includes the existing growth stages of each selected family", async (t) => {
  for (const [item, substrate, growing] of [
    ["mangrove_propagule", "clay", "mangrove_propagule"], ["oak_sapling", "dirt", "stripped_oak_log"],
    ["azalea", "dirt", "flowering_azalea"], ["flowering_azalea", "dirt", "oak_log"],
    ["warped_fungus", "soul_soil", "warped_stem"], ["crimson_fungus", "dirt", "stripped_crimson_stem"],
    ["red_mushroom", "podzol", "red_mushroom_block"], ["bamboo", "sand", "bamboo_sapling"],
    ["melon_seeds", "farmland", "attached_melon_stem"], ["pumpkin_seeds", "farmland", "pumpkin"],
    ["pitcher_pod", "farmland", "pitcher_plant"], ["torchflower_seeds", "farmland", "torchflower"],
    ["wheat_seeds", "farmland", "wheat"],
  ]) {
    await t.test(`${item} near ${growing}`, async () => {
      const body = createCapabilityBody({ slots: [{ slot: 36, name: item, count: 1 }] });
      body.setBlock(soil, substrate);
      body.setBlock(plot(4, 2, 65), growing);
      const result = await createMinecraftCapabilities({ body }).plant({
        item, positions: [above], minSpacing: 4, maxRadius: 4, authorization,
      });
      assert.deepEqual([result.stopReason, result.plantedCells, body.calls], ["min_spacing", [], []]);
    });
  }
});

test("preconditions stop before a distant site is approached", async (t) => {
  for (const [name, expected] of [
    ["unreadable inventory", "inventory_unreadable"], ["unreadable pose", "position_unreadable"],
    ["wrong slot", "inventory_slot_mismatch"], ["ambiguous pinned hand", "ambiguous_stack_identity"],
    ["imminent hostile", "observed_hostile"],
  ]) {
    await t.test(name, async () => {
      const body = createCapabilityBody({
        slots: [{ slot: 10, name: "oak_sapling", count: 2 }, { slot: 36, name: "oak_sapling", count: 2 }],
        heldItem: name === "ambiguous pinned hand" ? { name: "oak_sapling", count: 2 } : null,
        inventoryUnknownAt: name === "unreadable inventory" ? 1 : undefined,
        positionUnknown: name === "unreadable pose",
        entities: name === "imminent hostile" ? [{ id: 7, name: "zombie", type: "hostile", position: plot(2, 0, 64) }] : [],
      });
      const navigation = stubNavigation(body);
      const result = await createMinecraftCapabilities({ body, navigation }).plant({
        item: "oak_sapling", positions: [plot(9)], authorization, stopOnHostileDistance: 8,
        inventorySlot: name === "wrong slot" ? 38 : name === "ambiguous pinned hand" ? 10 : undefined,
      });
      assert.deepEqual([result.status, result.stopReason, navigation.requests.length, body.calls], ["blocked", expected, 0, []]);
    });
  }
});

test("spatial failures retain confirmed planting and its inventory delta", async (t) => {
  for (const failure of ["rejected", "exception"]) {
    await t.test(failure, async () => {
      const body = createCapabilityBody({ slots: [{ slot: 36, name: "oak_sapling", count: 1 }] });
      body.setBlock(soil, "dirt");
      const result = await createMinecraftCapabilities({
        body, spatial: { async ingestSnapshot() {
          if (failure === "exception") throw new Error("spatial offline");
          return { ok: false };
        } },
      }).plant({ item: "oak_sapling", positions: [soil], authorization });
      assert.deepEqual([result.status, result.plantedCells, result.consumedCount], ["completed", [above], 1]);
      assert.match(result.diagnostics.join(" "), /spatial/i);
    });
  }
});

test("colliding flora never places into the body at its initial or arrived stance", async (t) => {
  for (const [item, ground] of [["cactus", "sand"], ["bamboo", "gravel"], ["cocoa_beans", "jungle_wood"]]) {
    await t.test(item, async () => {
      const body = createCapabilityBody({ slots: [{ slot: 36, name: item, count: 1 }], position: { x: 1.85, y: 64, z: 0.5 } });
      body.setBlock(item === "cocoa_beans" ? plot(3, 0, 64) : soil, ground);
      const result = await createMinecraftCapabilities({ body }).plant({ item, positions: [above], authorization });
      assert.deepEqual([result.status, result.plantedCount, result.actions], ["blocked", 0, []]);
    });
  }
  const body = createCapabilityBody({ slots: [{ slot: 36, name: "bamboo", count: 1 }] });
  body.setBlock(plot(9), "sand");
  const nav = stubNavigation(body, { moveTo: { x: 9.5, y: 64, z: 0.5 } });
  const result = await createMinecraftCapabilities({ body, navigation: nav }).plant({ item: "bamboo", positions: [plot(9)], authorization });
  assert.deepEqual([result.stopReason, body.calls], ["body_in_target", []]);
});

test("explicit positions deduplicate aliases and recognize an already planted crop on replay", async () => {
  const body = createCapabilityBody({ slots: [{ slot: 36, name: "oak_sapling", count: 8 }] });
  [soil, plot(3)].forEach(p => body.setBlock(p, "dirt"));
  const caps = createMinecraftCapabilities({ body });
  const result = await caps.plant({ item: "oak_sapling", positions: [soil, above, plot(3)], count: 2, authorization });
  assert.deepEqual(result.usedSupportCells, [soil, plot(3)]);
  const replay = await caps.plant({ item: "oak_sapling", positions: [above, plot(3)], authorization });
  assert.deepEqual([replay.status, replay.actions, replay.plantedCells, replay.consumedCount], ["completed", [], [], 0]);
  assert.match(replay.diagnostics.join(" "), /already planted/i);
});

test("arrival, cancellation and scope are checked again after walking to a distant support", async (t) => {
  for (const [label, expectedStatus, expectedReason] of [
    ["no navigation", "blocked", "out_of_reach"], ["unreachable", "blocked", "no_path"],
    ["still distant", "blocked", "out_of_reach"], ["aborted en route", "cancelled", "aborted"],
    ["navigation cancelled", "cancelled", "aborted"], ["navigation hostile", "blocked", "observed_hostile"],
    ["hostile at arrival", "blocked", "observed_hostile"], ["scope changed", "unknown", "scope_changed"],
    ["position lost", "unknown", "position_unreadable"], ["soil changed", "blocked", "invalid_substrate"],
    ["inventory lost", "blocked", "insufficient_items"],
  ]) {
    await t.test(label, async () => {
      const controller = new AbortController();
      const body = createCapabilityBody({
        slots: [{ slot: 36, name: "oak_sapling", count: 1 }],
        positionUnknownAt: label === "position lost" ? 2 : undefined,
        entities: [{ id: 7, name: "zombie", type: "hostile", position: { x: 25, y: 64, z: 0 } }],
      });
      body.setBlock(plot(9), "dirt");
      const nav = stubNavigation(body, {
        moveTo: label === "still distant" ? null : { x: 7.5, y: 64, z: 0.5 },
        status: label === "unreachable" ? "NO_PATH" : label === "navigation cancelled" ? "CANCELLED" : "ARRIVED",
        stopReason: label === "navigation hostile" ? "observed_hostile" : undefined,
        after() {
          if (label === "scope changed") body.setDimension("the_nether", 4);
          if (label === "aborted en route") controller.abort();
          if (label === "soil changed") body.setBlock(plot(9), "stone");
          if (label === "inventory lost") body.addItem("carrot", 1, 36);
          if (label === "hostile at arrival") body.setEntityPosition(7, { x: 8, y: 64, z: 0.5 });
        },
      });
      const result = await createMinecraftCapabilities({ body, navigation: label === "no navigation" ? undefined : nav })
        .plant({ item: "oak_sapling", positions: [plot(9)], signal: controller.signal, stopOnHostileDistance: 8, authorization });
      assert.deepEqual([result.status, result.stopReason, result.plantedCount], [expectedStatus, expectedReason, 0], result.summary);
      assert.deepEqual(body.calls, []);
      assert.equal(result.consumedCount, label === "inventory lost" ? 1 : 0);
    });
  }
});

test("an undispatched action cannot claim a crop that appeared during preparation", async () => {
  const body = createCapabilityBody({ slots: [{ slot: 36, name: "wheat_seeds", count: 1 }], use: () => "partial" });
  body.setBlock(soil, "farmland");
  const caps = createMinecraftCapabilities({ body: { ...body, actions: { ...body.actions, async useItem(request) {
    const prepared = await body.actions.useItem(request);
    body.setBlock(above, "wheat");
    return { ...prepared, status: "rejected", sdkOutcome: "not_invoked", stopReason: "target_changed" };
  } } } });
  const result = await caps.plant({ item: "wheat_seeds", positions: [soil], authorization });
  assert.deepEqual([result.status, result.stopReason, result.plantedCells, result.usedSupportCells, result.consumedCount],
    ["rejected", "target_changed", [], [], 0]);
});

test("planting distinguishes resource consumption, a confirmed block, and an unreadable outcome", async (t) => {
  for (const [label, status, reason, planted, consumed] of [
    ["only consumed", "partial", "planting_unconfirmed", 0, 1],
    ["unloaded after planting", "unknown", "planting_unconfirmed", 0, 1],
    ["inventory lost after planting", "unknown", "planting_unconfirmed", 1, 0],
    ["scope changed", "unknown", "scope_changed", 0, 0],
    ["receipt unknown", "unknown", "effect_unknown", 0, 0],
    ["receipt partial", "partial", "effect_unconfirmed", 0, 0],
    ["receipt cancelled", "cancelled", "aborted", 0, 0],
    ["cancelled after planting", "partial", "aborted", 1, 1],
    ["action budget", "partial", "action_budget", 1, 1],
    ["hostile closes", "partial", "observed_hostile", 1, 1],
    ["transport throws", "unknown", "internal_error", 0, 0],
  ] as const) {
    await t.test(label, async () => {
      const controller = new AbortController();
      const body = createCapabilityBody({
        slots: [{ slot: 36, name: "wheat_seeds", count: 3 }],
        inventoryUnknownAt: label === "inventory lost after planting" ? 2 : undefined,
        captureThrowsAfter: label === "transport throws" ? 1 : undefined,
        entities: [{ id: 9, name: "zombie", type: "hostile", position: { x: 18, y: 64, z: 0.5 } }],
        use() {
          if (label === "receipt unknown") return "unknown";
          if (label === "receipt cancelled") return "cancelled";
          if (label === "receipt partial") return "partial";
          if (label !== "only consumed") body.setBlock(above, label === "unloaded after planting" ? null : "wheat");
          if (label === "scope changed") body.setDimension("new-world", 5);
          if (label === "cancelled after planting") controller.abort();
          if (label === "hostile closes") body.setEntityPosition(9, { x: 3, y: 64, z: 0.5 });
          return "completed";
        },
      });
      [soil, plot(3)].forEach(p => body.setBlock(p, "farmland"));
      const result = await createMinecraftCapabilities({ body }).plant({
        item: "wheat_seeds", positions: [soil, plot(3)], authorization: { edit: true, maxActions: 1 },
        stopOnHostileDistance: 8, signal: controller.signal,
      });
      assert.deepEqual([result.status, result.stopReason, result.plantedCount, result.consumedCount], [status, reason, planted, consumed], result.summary);
      assert.equal(body.calls.length, 1);
    });
  }
});
