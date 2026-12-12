import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { createMinecraftSpatialMemory } from "../src/spatial/index.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";
import {
  actionResult,
  ADAPTER_WORLD_IDENTITY,
  blockObservation,
  createSpatialHarness,
  GENERATION,
  snapshotOf,
  WORLD_ID,
} from "./fixtures/spatial-fixtures.ts";

test("block.gather refuses protected structure/utility blocks without digging", async () => {
  let digCalls = 0;
  const body = createCapabilityBody({
    dimension: "overworld",
    position: { x: 0.5, y: 64, z: 0.5 },
    worldIdentity: ADAPTER_WORLD_IDENTITY,
    actions: {
      async digBlock() {
        digCalls += 1;
        assert.fail("block.gather must never dig protected structure/utility blocks");
      },
    },
  });
  const capability = createMinecraftCapabilities({
    body,
    worldGeneration: GENERATION,
  });

  const protectedBlocks = [
    "acacia_planks",
    "oak_door",
    "acacia_fence",
    "glass_pane",
    "chest",
    "obsidian",
    "farmland",
  ] as const;

  for (const block of protectedBlocks) {
    const res = await capability.gather({
      block,
      count: 4,
      authorization: { edit: true, maxActions: 16 },
    });
    assert.equal(res.status, "blocked", block);
    assert.equal(res.stopReason, "protected_block", block);
    assert.equal(res.minedCount, 0, block);
    assert.match(res.summary, /protected structure\/utility block/, block);
  }
  assert.equal(digCalls, 0);
});

test("block.gather uses exact placed-blocks ledger: protects self-placed walls across reopen, never blocks regrown trees after dig_cell, revokes on replacement, and allows crops", async (t) => {
  const harness = await createSpatialHarness();
  t.after(harness.dispose);
  await harness.memory.initialize();

  const houseWall = { x: 2, y: 65, z: 0 };
  const naturalCobble = { x: 2, y: 65, z: 1 };
  const regrownTree = { x: 2, y: 65, z: -1 };
  const blownUpWall = { x: 3, y: 65, z: 0 };
  const wheatCell = { x: 1, y: 65, z: 0 };
  const observedAt = 1_700_000_000_000;

  // 1. Agent places houseWall, blownUpWall, and plants wheatCell
  for (const [id, pos, name] of [
    ["place-house-wall", houseWall, "cobblestone"],
    ["place-blown-wall", blownUpWall, "cobblestone"],
    ["plant-wheat", wheatCell, "wheat"],
  ] as const) {
    await harness.memory.ingestActionResult(
      actionResult({
        actionId: id,
        actionType: "place_cell",
        target: { position: pos },
        observedEffects: [
          {
            kind: "block.identity",
            target: `${pos.x},${pos.y},${pos.z}`,
            observed: { name },
            source: "readback",
            observedAt,
          },
        ],
      })
    );
  }

  // 2. Agent previously MINED a tree at regrownTree (mine_cell must NOT mark as self-placed!)
  await harness.memory.ingestActionResult(
    actionResult({
      actionId: "dig-old-tree",
      actionType: "mine_cell",
      target: { position: regrownTree },
      observedEffects: [
        {
          kind: "block.identity",
          target: `${regrownTree.x},${regrownTree.y},${regrownTree.z}`,
          observed: { name: "air" },
          source: "readback",
          observedAt,
        },
      ],
    })
  );

  // 3. Subsequent vision scan:
  //    - houseWall is still cobblestone -> stays protected
  //    - blownUpWall became air (e.g. creeper explosion) -> automatically revoked!
  //    - regrownTree now has a new oak_log -> NOT self-placed!
  await harness.memory.ingestSnapshot(
    snapshotOf(
      [
        blockObservation(houseWall, "cobblestone", { observedAt: observedAt + 500 }),
        blockObservation(naturalCobble, "cobblestone", { observedAt: observedAt + 500 }),
        blockObservation(blownUpWall, "air", { observedAt: observedAt + 500 }),
        blockObservation(regrownTree, "oak_log", { observedAt: observedAt + 500 }),
        blockObservation(wheatCell, "wheat", { observedAt: observedAt + 500 }),
      ],
      { dimension: "overworld", capturedAt: observedAt + 500 }
    )
  );

  assert.equal(harness.memory.isCellAgentPlaced("overworld", houseWall, "cobblestone"), true);
  assert.equal(harness.memory.isCellAgentPlaced("overworld", houseWall, "dirt"), false);
  assert.equal(harness.memory.isCellAgentPlaced("overworld", naturalCobble, "cobblestone"), false);
  assert.equal(harness.memory.isCellAgentPlaced("overworld", blownUpWall), false);
  assert.equal(harness.memory.isCellAgentPlaced("overworld", regrownTree, "oak_log"), false);

  // 4. Cold close & reopen verifies placed-blocks.json durability across restarts
  await harness.memory.close();
  const reopened = createMinecraftSpatialMemory({
    databasePath: harness.databasePath,
    world: {
      worldId: WORLD_ID,
      adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
      generation: GENERATION,
    },
    sourceEpoch: 2,
    gameVersion: "1.20.1",
  });
  try {
    await reopened.initialize();
    assert.equal(reopened.isCellAgentPlaced("overworld", houseWall, "cobblestone"), true);
    assert.equal(reopened.isCellAgentPlaced("overworld", blownUpWall), false);

    // Case A: Only self-placed cobblestone visible -> blocked with self_built_blocks_skipped + stone hint
    const onlyHouseBody = createCapabilityBody({
      dimension: "overworld",
      position: { x: 0.5, y: 64, z: 0.5 },
      worldIdentity: ADAPTER_WORLD_IDENTITY,
      inventory: [{ slot: 36, name: "stone_pickaxe", count: 1 }],
      heldSlot: 36,
    });
    onlyHouseBody.setBlock(houseWall, "cobblestone");
    const onlyHouseCap = createMinecraftCapabilities({
      body: onlyHouseBody,
      spatial: reopened,
      worldGeneration: GENERATION,
    });
    const blockedRes = await onlyHouseCap.gather({
      block: "cobblestone",
      count: 2,
      maxRadius: 4,
      collectDrops: false,
      tool: { item: "stone_pickaxe", inventorySlot: 36 },
      authorization: { edit: true, maxActions: 16 },
    });
    assert.equal(blockedRes.status, "blocked");
    assert.equal(blockedRes.stopReason, "self_built_blocks_skipped");
    assert.equal(blockedRes.minedCount, 0);
    assert.deepEqual(blockedRes.minedCells, []);
    assert.match(blockedRes.summary, /self-placed cobblestone/);
    assert.match(blockedRes.summary, /natural rock is "stone"/);

    // Case B: Mixed self-placed + natural cobblestone -> mines ONLY natural cell
    const mixedBody = createCapabilityBody({
      dimension: "overworld",
      position: { x: 0.5, y: 64, z: 0.5 },
      worldIdentity: ADAPTER_WORLD_IDENTITY,
      inventory: [{ slot: 36, name: "stone_pickaxe", count: 1 }],
      heldSlot: 36,
    });
    mixedBody.setBlock(houseWall, "cobblestone");
    mixedBody.setBlock(naturalCobble, "cobblestone");
    const mixedCap = createMinecraftCapabilities({
      body: mixedBody,
      spatial: reopened,
      worldGeneration: GENERATION,
    });
    const partialRes = await mixedCap.gather({
      block: "cobblestone",
      count: 2,
      maxRadius: 4,
      collectDrops: false,
      tool: { item: "stone_pickaxe", inventorySlot: 36 },
      authorization: { edit: true, maxActions: 16 },
    });
    assert.equal(partialRes.status, "partial");
    assert.equal(partialRes.stopReason, "self_built_blocks_skipped");
    assert.equal(partialRes.minedCount, 1);
    assert.deepEqual(partialRes.minedCells, [naturalCobble]);

    // Case C: Regrown tree at previously dug cell is gathered normally (zero .modified false positive!)
    const treeBody = createCapabilityBody({
      dimension: "overworld",
      position: { x: 0.5, y: 64, z: 0.5 },
      worldIdentity: ADAPTER_WORLD_IDENTITY,
      inventory: [{ slot: 36, name: "iron_axe", count: 1 }],
      heldSlot: 36,
    });
    treeBody.setBlock(regrownTree, "oak_log");
    const treeCap = createMinecraftCapabilities({
      body: treeBody,
      spatial: reopened,
      worldGeneration: GENERATION,
    });
    const treeRes = await treeCap.gather({
      block: "oak_log",
      count: 1,
      maxRadius: 4,
      collectDrops: false,
      tool: { item: "iron_axe", inventorySlot: 36 },
      authorization: { edit: true, maxActions: 8 },
    });
    assert.equal(treeRes.status, "completed", treeRes.summary);
    assert.equal(treeRes.minedCount, 1);
    assert.deepEqual(treeRes.minedCells, [regrownTree]);

    // Case D: Harvestable crop (wheat) on agent-placed cell is still harvested normally
    const cropBody = createCapabilityBody({
      dimension: "overworld",
      position: { x: 0.5, y: 64, z: 0.5 },
      worldIdentity: ADAPTER_WORLD_IDENTITY,
    });
    cropBody.setBlock(wheatCell, "wheat");
    const cropCap = createMinecraftCapabilities({
      body: cropBody,
      spatial: reopened,
      worldGeneration: GENERATION,
    });
    const cropRes = await cropCap.gather({
      block: "wheat",
      count: 1,
      maxRadius: 4,
      collectDrops: false,
      tool: { item: "empty" },
      authorization: { edit: true, maxActions: 8 },
    });
    assert.equal(cropRes.status, "completed", cropRes.summary);
    assert.equal(cropRes.minedCount, 1);
    assert.deepEqual(cropRes.minedCells, [wheatCell]);
  } finally {
    await reopened.close();
  }
});

test("block.gather checks expected ore drop partial-stack headroom before emitting 0-empty-slots note", async () => {
  const oreCell = { x: 2, y: 65, z: 0 };
  const cases = [
    { label: "partial raw_iron stack absorbs drop at 0 empty", slot10: { name: "raw_iron", count: 1 }, expectNote: false },
    { label: "full raw_iron stack cannot absorb drop at 0 empty", slot10: { name: "raw_iron", count: 64 }, expectNote: true },
    { label: "no raw_iron stack needs 1 empty slot", slot10: { name: "cobblestone", count: 64 }, expectNote: true },
  ] as const;

  for (const { label, slot10, expectNote } of cases) {
    const slots = Array.from({ length: 36 }, (_, idx) => {
      const slot = idx + 9;
      if (slot === 36) return { slot, name: "stone_pickaxe", count: 1 };
      if (slot === 10) return { slot, ...slot10 };
      return { slot, name: "cobblestone", count: 64 };
    });
    const body = createCapabilityBody({
      dimension: "overworld",
      position: { x: 0.5, y: 64, z: 0.5 },
      worldIdentity: ADAPTER_WORLD_IDENTITY,
      slots,
      heldSlot: 36,
    });
    body.setBlock(oreCell, "iron_ore");
    const cap = createMinecraftCapabilities({ body, worldGeneration: GENERATION });
    const res = await cap.gather({
      block: "iron_ore",
      count: 1,
      maxRadius: 4,
      collectDrops: false,
      tool: { item: "stone_pickaxe", inventorySlot: 36 },
      authorization: { edit: true, maxActions: 8 },
    });
    assert.equal(res.status, "completed", `${label}: ${res.summary}`);
    assert.equal(res.minedCount, 1, label);
    assert.equal(
      /0 empty slots/.test(res.summary),
      expectNote,
      `${label}: unexpected summary "${res.summary}"`
    );
  }
});

test("block.gather uses 4.2m mining surface reach for overhead blocks without unnecessary travel", async () => {
  const cases = [
    {
      label: "overhead y+5 canopy block within 4.2m surface reach (surface 3.38m, center 3.88m)",
      target: { x: 0, y: 71, z: 0 },
      expectedStatus: "completed" as const,
      expectedMined: 1,
      expectedTravelCalls: 0,
    },
    {
      label: "overhead y+6 canopy block beyond 4.2m surface reach (surface 4.38m)",
      target: { x: 0, y: 72, z: 0 },
      expectedStatus: "blocked" as const,
      expectedMined: 0,
      expectedTravelCalls: 1,
    },
  ] as const;

  for (const tc of cases) {
    let travelCalls = 0;
    let arrivalRadius: number | undefined;
    const body = createCapabilityBody({
      dimension: "overworld",
      position: { x: 0.5, y: 66, z: 0.5 },
      worldIdentity: ADAPTER_WORLD_IDENTITY,
    });
    body.setBlock(tc.target, "red_mushroom_block");
    const bodyWithFinder = {
      ...body,
      findObservedBlocks({ block }: { block: string }) {
        return block === "red_mushroom_block" && body.state.blocks.get(`${tc.target.x},${tc.target.y},${tc.target.z}`) === "red_mushroom_block"
          ? [tc.target]
          : [];
      },
    };
    const cap = createMinecraftCapabilities({
      body: bodyWithFinder,
      worldGeneration: GENERATION,
      navigation: {
        async travelTo(req) {
          travelCalls += 1;
          arrivalRadius = req.arrival?.radius;
          return {
            status: "BLOCKED",
            stopReason: "unreachable",
            summary: "cannot climb to overhead canopy",
            stepsTaken: 0,
            distanceMoved: 0,
            replans: 0,
          };
        },
      } as never,
    });

    const res = await cap.gather({
      block: "red_mushroom_block",
      count: 1,
      maxRadius: 8,
      collectDrops: false,
      tool: { item: "empty" },
      authorization: { edit: true, maxActions: 8 },
    });

    assert.equal(res.status, tc.expectedStatus, `${tc.label}: ${res.summary}`);
    assert.equal(res.minedCount, tc.expectedMined, tc.label);
    assert.equal(travelCalls, tc.expectedTravelCalls, tc.label);
    if (tc.expectedTravelCalls > 0) {
      assert.equal(arrivalRadius, 4.0, `${tc.label}: arrival radius should align with 4.2m surface reach`);
    }
  }
});
