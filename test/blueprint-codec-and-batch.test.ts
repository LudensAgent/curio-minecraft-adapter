import assert from "node:assert/strict";
import test from "node:test";

import {
  MINECRAFT_BLUEPRINT_CODEC,
  type SpatialBlueprintCell,
} from "../src/blueprint-codec.ts";
import { MINECRAFT_BLUEPRINT_DESIGN_SPEC } from "../src/blueprint-design.ts";
import { applyBuildBatch, placeBlock } from "../src/capabilities/editing.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { createCapabilityTemplates } from "../src/base/capability-templates.ts";
import type {
  MinecraftBuildBatchRequest,
  MinecraftCapabilityBody,
  MinecraftCapabilityDependencies,
} from "../src/capabilities/types.ts";
import type { MinecraftActionResult } from "../src/actions/types.ts";
import type { MinecraftObservationSnapshot } from "../src/perception/snapshot.ts";
import { block, createActionAdapter, createActionTransport, startActionAdapter } from "./fixtures/action-owner.ts";

function fakeSnapshot(id: string): MinecraftObservationSnapshot {
  return {
    captureId: id,
    capturedAt: 1_000,
    worldIdentity: "world-1",
    dimension: "overworld",
    sourceEpoch: 1,
    environmentRevision: "rev-1",
    observations: [],
    diagnostics: [],
  } as unknown as MinecraftObservationSnapshot;
}

function fakeReceipt(
  actionId: string,
  actionType: MinecraftActionResult["actionType"],
  status: MinecraftActionResult["status"],
  stopReason: string | null = null,
  summary = ""
): MinecraftActionResult {
  return {
    actionId,
    actionType,
    status,
    stopReason,
    summary,
    sdkOutcome: status === "rejected" ? "not_invoked" : "returned",
    observedOutcome: status === "completed" ? "confirmed" : "not_observed",
    attribution: status === "completed" ? "exact_target_effect" : "not_observed",
    effectsKnown: status !== "unknown",
    acceptedAt: 1_000,
    startedAt: 1_000,
    completedAt: 1_010,
    beforeCaptureId: "b",
    afterCaptureId: status === "unknown" ? null : "a",
    resourceChanges: [],
    observedEffects: [],
    diagnostics: [],
  } as unknown as MinecraftActionResult;
}

test("MINECRAFT_BLUEPRINT_CODEC round-trips a 16x16x8 (2,048-cell) building with properties compactly", () => {
  assert.equal(MINECRAFT_BLUEPRINT_DESIGN_SPEC.codec, MINECRAFT_BLUEPRINT_CODEC);
  assert.equal(MINECRAFT_BLUEPRINT_CODEC.formatId, "minecraft.palette-rle.v1");
  assert.equal(MINECRAFT_BLUEPRINT_CODEC.fileExtension, "mcschem.json");

  const cells: SpatialBlueprintCell[] = [];
  for (let y = 64; y < 72; y += 1) {
    for (let z = 100; z < 116; z += 1) {
      for (let x = -16; x < 0; x += 1) {
        const edge = x === -16 || x === -1 || z === 100 || z === 115;
        if (y === 64) {
          cells.push({ x, y, z, expect: "stone_bricks" });
        } else if (edge) {
          if (x === -8 && z === 100 && y === 65) {
            cells.push({
              x,
              y,
              z,
              expect: "oak_door",
              properties: { facing: "north", half: "lower", open: false },
            });
          } else if (x === -8 && z === 100 && y === 66) {
            cells.push({
              x,
              y,
              z,
              expect: "oak_door",
              properties: { facing: "north", half: "upper", open: false },
            });
          } else {
            cells.push({ x, y, z, expect: "oak_planks" });
          }
        } else {
          cells.push({ x, y, z, expect: "empty" });
        }
      }
    }
  }
  assert.equal(cells.length, 2048);

  const encoded = MINECRAFT_BLUEPRINT_CODEC.encode({
    blueprintId: "barn_16x16",
    title: "16x16x8 Barn",
    bounds: {
      min: { x: -16, y: 64, z: 100 },
      max: { x: -1, y: 71, z: 115 },
    },
    cells,
  });

  // 2,048 cells compress via Palette + Y-layer RLE to under 4 KB!
  assert.ok(
    encoded.byteLength < 4_096,
    `expected compact minecraft.palette-rle.v1 < 4KB, got ${encoded.byteLength} bytes`
  );

  const decoded = MINECRAFT_BLUEPRINT_CODEC.decode(encoded);
  assert.equal(decoded.blueprintId, "barn_16x16");
  assert.equal(decoded.cells.length, 2048);

  const lowerDoor = decoded.cells.find((c) => c.x === -8 && c.y === 65 && c.z === 100);
  assert.deepEqual(lowerDoor, {
    x: -8,
    y: 65,
    z: 100,
    expect: "oak_door",
    properties: { facing: "north", half: "lower", open: false },
  });
  const interior = decoded.cells.find((c) => c.x === -5 && c.y === 66 && c.z === 105);
  assert.equal(interior?.expect, "empty");
});

test("applyBuildBatch validates and executes explicit mine/place/use_item steps without unauthorized actions", async (t) => {
  const world = new Map<string, string>([
    ["0,64,0", "tall_grass"],
    ["1,64,0", "cobblestone"], // already satisfied for place cobblestone
    ["2,64,0", "air"],
    ["3,64,0", "dirt"],
    ["4,64,0", "dirt"],
  ]);
  const calls: string[] = [];
  let seq = 0;

  const body: MinecraftCapabilityBody = {
    actions: {
      look: async () => assert.fail("unexpected look"),
      pressKeys: async () => assert.fail("unexpected pressKeys"),
      interact: async () => assert.fail("unexpected interact"),
      useItemHold: async () => assert.fail("unexpected useItemHold"),
      hitEntity: async () => assert.fail("unexpected hitEntity"),
      equip: async () => assert.fail("unexpected equip"),
      dismount: async () => assert.fail("unexpected dismount"),
      mineCell: async (req) => {
        seq += 1;
        const k = `${req.position.x},${req.position.y},${req.position.z}`;
        calls.push(`mine:${k}`);
        world.set(k, "air");
        return fakeReceipt(`a${seq}`, "mine_cell", "completed");
      },
      placeCell: async (req) => {
        seq += 1;
        const k = `${req.position.x},${req.position.y},${req.position.z}`;
        calls.push(`place:${k}:${req.item}`);
        world.set(k, req.item);
        return fakeReceipt(`a${seq}`, "place_cell", "completed");
      },
      useItem: async (req) => {
        seq += 1;
        if (req.target.kind !== "block") {
          return fakeReceipt(`a${seq}`, "use_item", "rejected", "invalid_target");
        }
        const k = `${req.target.position.x},${req.target.position.y},${req.target.position.z}`;
        calls.push(`use:${k}:${req.item}`);
        if (k === "4,64,0") {
          return fakeReceipt(`a${seq}`, "use_item", "failed", "out_of_reach", "target out of reach");
        }
        world.set(k, "farmland");
        return fakeReceipt(`a${seq}`, "use_item", "completed");
      },
    },
    captureSnapshot: () => fakeSnapshot(`cap-${seq}`),
    readEnvironmentIdentity: () => ({
      worldIdentity: "world-1",
      dimension: "overworld",
      sourceEpoch: 1,
      environmentRevision: "rev-1",
      ownerId: "owner-1",
    }),
    readBlocks: (positions) => ({
      onlineState: "online" as const,
      capturedAt: 1_000,
      sourceEpoch: 1,
      environmentRevision: "rev-1",
      worldIdentity: "world-1",
      dimension: "overworld",
      facts: positions.map((pos) => ({
        position: pos,
        status: "observed" as const,
        block: world.get(`${pos.x},${pos.y},${pos.z}`) ?? "air",
        stateId: 0,
        properties: {},
        origin: "local_sensor" as const,
        method: "bot.blockAt" as const,
        observedAt: 1_000,
      })),
    }),
  };

  const deps: MinecraftCapabilityDependencies = {
    body,
    now: () => 1_000,
  };

  // 1. Happy batch with idempotent skip on step 1 (already cobblestone).
  const ok = await applyBuildBatch(deps, {
    steps: [
      { kind: "mine", position: { x: 0, y: 64, z: 0 }, expectedBlock: "tall_grass" },
      { kind: "place", position: { x: 1, y: 64, z: 0 }, item: "cobblestone" },
      { kind: "place", position: { x: 2, y: 64, z: 0 }, item: "dirt" },
      { kind: "use_item", position: { x: 3, y: 64, z: 0 }, item: "wooden_hoe" },
    ],
  });
  assert.equal(ok.status, "completed");
  assert.equal(ok.completedCount, 4);
  assert.equal(ok.failedIndex, null);
  assert.equal(ok.stepOutcomes[1]?.alreadySatisfied, true);
  assert.deepEqual(calls, [
    "mine:0,64,0",
    "place:2,64,0:dirt",
    "use:3,64,0:wooden_hoe",
  ]);

  // 2. Stops immediately on blocker (out_of_reach at step 1) and never executes step 2.
  calls.length = 0;
  const partial = await applyBuildBatch(deps, {
    steps: [
      { kind: "place", position: { x: 0, y: 64, z: 0 }, item: "dirt" },
      { kind: "use_item", position: { x: 4, y: 64, z: 0 }, item: "wooden_hoe" },
      { kind: "place", position: { x: 5, y: 64, z: 0 }, item: "cobblestone" },
    ],
  });
  assert.equal(partial.status, "partial");
  assert.equal(partial.completedCount, 1);
  assert.equal(partial.failedIndex, 1);
  assert.equal(partial.stopReason, "out_of_reach");
  assert.deepEqual(calls, ["place:0,64,0:dirt", "use:4,64,0:wooden_hoe"]);

  // 3. Respects cancellation cleanly before dispatching any action.
  calls.length = 0;
  const abort = new AbortController();
  abort.abort();
  const cancelled = await applyBuildBatch(deps, {
    steps: [{ kind: "place", position: { x: 5, y: 64, z: 0 }, item: "cobblestone" }],
    signal: abort.signal,
  });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.completedCount, 0);
  assert.deepEqual(calls, []);

  const position = { x: 6, y: 64, z: 0 };
  const mine = { kind: "mine", position } as const;
  const firstMine = { kind: "mine", position: { x: 4, y: 64, z: 0 } } as const;
  const invalidSteps = [
    { label: "mine with top-level item", step: { ...mine, item: "stone_pickaxe" } },
    { label: "mine with top-level inventorySlot", step: { ...mine, inventorySlot: 44 } },
    { label: "mine with both top-level fields", step: { ...mine, item: "stone_pickaxe", inventorySlot: 44 } },
    { label: "place with tool", step: { kind: "place", position, item: "dirt", tool: { item: "stone_pickaxe" } } },
    { label: "use_item with tool", step: { kind: "use_item", position, item: "wooden_hoe", tool: { item: "stone_pickaxe" } } },
  ] as const;

  for (const { label, step } of invalidSteps) {
    await t.test(label, async () => {
      calls.length = 0;
      world.set("4,64,0", "dirt");
      world.set("6,64,0", "stone");
      const result = await applyBuildBatch(deps, { steps: [firstMine, step] });
      assert.deepEqual(calls, []);
      assert.deepEqual(result.actions, []);
      assert.equal(result.status, "rejected");
      assert.equal(result.stopReason, "invalid_input");
      const expected = step.kind === "mine"
        ? 'steps[1] (kind="mine") does not accept top-level item/inventorySlot; pass tool: { item, inventorySlot? } instead'
        : `steps[1] (kind="${step.kind}") does not accept tool; pass top-level item and optional inventorySlot instead`;
      assert.equal(result.summary, expected);
    });
  }

  const tool = { item: "stone_pickaxe", inventorySlot: 44 };
  const harvestCases = [
    { label: "explicit tool is forwarded", tool, noDrop: false, stopReason: null },
    { label: "no-drop mine completes", tool: undefined, noDrop: true, stopReason: null },
    { label: "no-drop evidence survives a blocker", tool: undefined, noDrop: true, stopReason: "out_of_reach" },
    { label: "no-drop evidence survives cancellation", tool: undefined, noDrop: true, stopReason: "aborted" },
    { label: "no-drop evidence survives timeout", tool: undefined, noDrop: true, stopReason: "timeout" },
  ] as const;

  for (const scenario of harvestCases) {
    await t.test(scenario.label, async () => {
      const controller = new AbortController();
      let now = 1_000;
      world.set("6,64,0", "stone");
      const mineCalls: unknown[] = [];
      const result = await applyBuildBatch({
        now: () => now,
        body: {
          ...body,
          actions: {
            ...body.actions,
            mineCell: async (request) => {
              mineCalls.push(request.tool);
              world.set("6,64,0", "air");
              if (scenario.stopReason === "aborted") controller.abort();
              if (scenario.stopReason === "timeout") now += 500;
              return {
                ...fakeReceipt("a-mine", "mine_cell", "completed"),
                observedEffects: [{
                  kind: "block.harvest",
                  target: "6,64,0",
                  observed: scenario.noDrop
                    ? { canHarvest: false, heldItem: "torch" }
                    : { canHarvest: true, heldItem: "stone_pickaxe" },
                  source: "readback",
                  observedAt: 1_010,
                }],
              };
            },
          },
        },
      }, {
        steps: [
          { ...mine, ...(scenario.tool === undefined ? {} : { tool: scenario.tool }) },
          ...(scenario.stopReason === null ? [] : [{ ...firstMine, kind: "use_item" as const, item: "wooden_hoe" }]),
        ],
        signal: controller.signal,
        maxDurationMs: 500,
      });

      assert.deepEqual(mineCalls, [scenario.tool]);
      assert.equal(result.status, scenario.stopReason === null ? "completed" : "partial");
      assert.equal(result.stopReason, scenario.stopReason);
      assert.equal(result.completedCount, 1);
      assert.equal(result.stepOutcomes[0]?.status, "completed");
      const diagnostic = "step[0] (mine@6,64,0) removed block without harvest drops (held=torch)";
      const summaryNote = " (no-drop harvest: 1 mine step(s) could not harvest with held torch; pass tool: { item } on mine steps)";
      assert.equal(result.diagnostics.includes(diagnostic), scenario.noDrop);
      assert.equal(result.summary.endsWith(summaryNote), scenario.noDrop);
      if (!scenario.noDrop) {
        assert.deepEqual(result.diagnostics, []);
        assert.equal(result.summary, "build.apply_batch completed all 1/1 steps");
      }
    });
  }
});

test("applyBuildBatch reports non-matching-tool mines factually without equipping", async (t) => {
  const positionA = { x: 6, y: 64, z: 0 };
  const positionB = { x: 7, y: 64, z: 0 };
  const cellKey = (pos: { x: number; y: number; z: number }) => `${pos.x},${pos.y},${pos.z}`;

  const buildDeps = (
    observeds: Readonly<Record<string, Record<string, unknown>>>
  ): MinecraftCapabilityDependencies => {
    const world = new Map<string, string>([
      [cellKey(positionA), "spruce_log"],
      [cellKey(positionB), "stone"],
    ]);
    let seq = 0;
    const body: MinecraftCapabilityBody = {
      actions: {
        look: async () => assert.fail("unexpected look"),
        pressKeys: async () => assert.fail("unexpected pressKeys"),
        interact: async () => assert.fail("unexpected interact"),
        useItemHold: async () => assert.fail("unexpected useItemHold"),
        hitEntity: async () => assert.fail("unexpected hitEntity"),
        equip: async () => assert.fail("unexpected equip"),
        dismount: async () => assert.fail("unexpected dismount"),
        mineCell: async (req) => {
          seq += 1;
          const k = cellKey(req.position);
          world.set(k, "air");
          const observed = observeds[k];
          return {
            ...fakeReceipt(`m${seq}`, "mine_cell", "completed"),
            observedEffects: observed === undefined
              ? []
              : [{ kind: "block.harvest", target: k, observed, source: "readback", observedAt: 1_010 }],
          };
        },
        placeCell: async () => assert.fail("unexpected placeCell"),
        useItem: async () => assert.fail("unexpected useItem"),
      },
      captureSnapshot: () => fakeSnapshot(`cap-${seq}`),
      readEnvironmentIdentity: () => ({
        worldIdentity: "world-1",
        dimension: "overworld",
        sourceEpoch: 1,
        environmentRevision: "rev-1",
        ownerId: "owner-1",
      }),
      readBlocks: (positions) => ({
        onlineState: "online" as const,
        capturedAt: 1_000,
        sourceEpoch: 1,
        environmentRevision: "rev-1",
        worldIdentity: "world-1",
        dimension: "overworld",
        facts: positions.map((pos) => ({
          position: pos,
          status: "observed" as const,
          block: world.get(cellKey(pos)) ?? "air",
          stateId: 0,
          properties: {},
          origin: "local_sensor" as const,
          method: "bot.blockAt" as const,
          observedAt: 1_000,
        })),
      }),
    };
    return { body, now: () => 1_000 };
  };

  const mineA = { kind: "mine" as const, position: positionA };
  const mineB = { kind: "mine" as const, position: positionB };
  const slowObserved = {
    canHarvest: true,
    toolClassMatched: false,
    effectiveToolClass: "axe",
    heldItem: "cobblestone",
    observedEffectiveTools: [{ name: "iron_axe", slot: 38 }],
  };

  const scenarios: ReadonlyArray<{
    readonly label: string;
    readonly observeds: Readonly<Record<string, Record<string, unknown>>>;
    readonly steps: MinecraftBuildBatchRequest["steps"];
    readonly diagnostics: readonly string[];
    readonly includes: readonly string[];
    readonly excludes: readonly string[];
    readonly exactSummary: string | null;
  }> = [
    {
      label: "slow mine with an axe available surfaces a factual note",
      observeds: { [cellKey(positionA)]: slowObserved },
      steps: [mineA],
      diagnostics: [
        "step[0] (mine@6,64,0) mined with non-matching held cobblestone (effective tool class: axe)",
      ],
      includes: [
        "non-matching tool mine: 1 mine step(s) mined with held cobblestone at bare-hand speed",
        "effective tool class: axe",
        "iron_axe slot 38",
        "pass tool: { item, inventorySlot? } on mine steps",
      ],
      excludes: ["no-drop harvest"],
      exactSummary: null,
    },
    {
      label: "matching tool mine stays quiet",
      observeds: {
        [cellKey(positionB)]: { canHarvest: true, toolClassMatched: true, heldItem: "iron_pickaxe" },
      },
      steps: [mineB],
      diagnostics: [],
      includes: [],
      excludes: ["non-matching tool mine", "no-drop harvest"],
      exactSummary: "build.apply_batch completed all 1/1 steps",
    },
    {
      label: "mixed batch surfaces both no-drop and slow-mine facts",
      observeds: {
        [cellKey(positionA)]: { canHarvest: false, heldItem: "cobblestone" },
        [cellKey(positionB)]: slowObserved,
      },
      steps: [mineA, mineB],
      diagnostics: [
        "step[0] (mine@6,64,0) removed block without harvest drops (held=cobblestone)",
        "step[1] (mine@7,64,0) mined with non-matching held cobblestone (effective tool class: axe)",
      ],
      includes: [
        "no-drop harvest: 1 mine step(s) could not harvest with held cobblestone; pass tool: { item } on mine steps",
        "non-matching tool mine: 1 mine step(s) mined with held cobblestone at bare-hand speed",
      ],
      excludes: [],
      exactSummary: null,
    },
    {
      label: "wear-only non-matching sword mine without effectiveToolClass omits class clause and hints empty hand",
      observeds: {
        [cellKey(positionA)]: {
          canHarvest: true,
          toolClassMatched: false,
          heldItem: "stone_sword",
          nonMatchingToolWear: 2,
        },
      },
      steps: [mineA],
      diagnostics: [
        "step[0] (mine@6,64,0) mined with non-matching held stone_sword",
      ],
      includes: [
        "non-matching tool mine: 1 mine step(s) mined with held stone_sword at bare-hand speed",
        'pass tool: { item: "empty" } to avoid tool wear',
      ],
      excludes: ["effective tool class", "no-drop harvest"],
      exactSummary: null,
    },
  ];

  for (const scenario of scenarios) {
    await t.test(scenario.label, async () => {
      const result = await applyBuildBatch(buildDeps(scenario.observeds), {
        steps: scenario.steps,
      });
      assert.equal(result.status, "completed", result.summary);
      assert.equal(result.completedCount, scenario.steps.length);
      assert.deepEqual(result.diagnostics, [...scenario.diagnostics]);
      for (const fragment of scenario.includes) {
        assert.ok(result.summary.includes(fragment), `expected "${fragment}" in: ${result.summary}`);
      }
      for (const fragment of scenario.excludes) {
        assert.equal(result.summary.includes(fragment), false, `unexpected "${fragment}" in: ${result.summary}`);
      }
      if (scenario.exactSummary !== null) {
        assert.equal(result.summary, scenario.exactSummary);
      }
    });
  }
});

test("placeBlock verifies the placed block and measures consumption of the supplied item", async (t) => {
  const position = { x: 2, y: 64, z: 0 };
  for (const [item, placed, substrate] of [
    ["wheat_seeds", "wheat", "farmland"],
    ["beetroot_seeds", "beetroots", "farmland"],
    ["melon_seeds", "melon_stem", "farmland"],
    ["pumpkin_seeds", "pumpkin_stem", "farmland"],
    ["torchflower_seeds", "torchflower_crop", "farmland"],
    ["pitcher_pod", "pitcher_crop", "farmland"],
    ["carrot", "carrots", "farmland"],
    ["potato", "potatoes", "farmland"],
    ["sweet_berries", "sweet_berry_bush", "grass_block"],
    ["cocoa_beans", "cocoa", "jungle_log"],
    ["nether_wart", "nether_wart", "soul_sand"],
    ["redstone", "redstone_wire", "stone"],
    ["string", "tripwire", "stone"],
    ["dirt", "dirt", "stone"],
  ]) {
    await t.test(`${item} places ${placed}`, async (t) => {
      const side = substrate === "jungle_log";
      const support = side ? { ...position, x: 3 } : { ...position, y: 63 };
      const transport = createActionTransport({
        items: [{ name: item, count: 2, slot: 36 }],
        blocks: [block("air", position), block(substrate, support)],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.placeBlock = async (reference, face) => {
        bot.setBlock(block(placed, {
          x: reference.position.x + face.x,
          y: reference.position.y + face.y,
          z: reference.position.z + face.z,
        }));
        assert.equal(bot.heldItem?.name, item);
        bot.heldItem!.count -= 1;
      };
      const result = await placeBlock({ body: adapter }, {
        position, item, support, face: side ? "west" : "up", authorization: { edit: true },
      });
      assert.equal(result.status, "completed", result.summary);
      assert.equal(result.placedBlock, placed);
      assert.equal(result.item, item);
      assert.equal(result.consumed, 1);
    });
  }
});

test("block.gather can target only mature crops", async (t) => {
  const first = { x: 1, y: 64, z: 0 };
  const second = { x: 2, y: 64, z: 0 };
  const cases = [
    { name: "wheat", ages: [6, 7], mined: [second] },
    { name: "wheat", ages: [0, 3], mined: [], immature: 2 },
    { name: "wheat", ages: [undefined, 7], mined: [second] },
    { name: "carrots", ages: [6, "7"], mined: [second] },
    { name: "potatoes", ages: [7, 1], mined: [first] },
    { name: "beetroots", ages: [2, 3], mined: [second] },
    { name: "nether_wart", ages: [2, 3], mined: [second] },
    { name: "sweet_berry_bush", ages: [2, 3], mined: [second] },
    { name: "cocoa", ages: [1, 2], mined: [second] },
    { name: "pitcher_crop", ages: [3, 4], mined: [second], agentModified: true },
    { name: "torchflower_crop", ages: [0, 1], mined: [] },
    { name: "torchflower", ages: [], mined: [first], agentModified: true },
    { name: "oak_log", ages: [], mined: [first] },
    { name: "wheat", ages: [0, 6], mined: [first], matureOnly: false },
  ];
  for (const scenario of cases) {
    await t.test(`${scenario.name} (${scenario.ages.join(", ")})`, async (t) => {
      const transport = createActionTransport({
        blocks: [
          ...[0, 1, 2].flatMap((x) => [65, 66].map((y) => block("air", { x, y, z: 0 }))),
          ...[first, second].map((position, index) => {
            const age = scenario.ages[index];
            return block(scenario.name, position, {
              boundingBox: "empty",
              props: age === undefined ? {} : { age },
            });
          }),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const result = await createMinecraftCapabilities({
        body: adapter,
        spatial: scenario.agentModified
          ? { isCellAgentModified: () => true, ingestSnapshot: async () => ({ ok: true }) }
          : undefined,
      }).gather({
        block: scenario.name,
        matureOnly: scenario.matureOnly ?? true,
        collectDrops: false,
        maxRadius: 3,
        authorization: { edit: true },
      });
      assert.equal(result.status, scenario.mined.length ? "completed" : "blocked", result.summary);
      assert.deepEqual(result.minedCells, scenario.mined);
      for (const position of [first, second]) {
        assert.equal(bot.getBlock(position)?.name, scenario.mined.some((target) => target === position) ? "air" : scenario.name);
      }
      if (scenario.immature !== undefined) {
        assert.equal(result.stopReason, "no_observed_target");
        assert.equal(
          result.summary,
          "no mature wheat within 3 blocks (2 immature wheat block(s) observed within radius, ages: 3/7 x1, 0/7 x1, skipped by matureOnly=true; immature wheat (age < 7) drops only wheat_seeds and 0 wheat when broken; natural random-tick growth averages several minutes per age stage and only advances while the chunk stays within 128 blocks of the player in the same dimension)"
        );
        assert.doesNotMatch(result.summary, /direct line of sight|clear occlusion|max age/);
      }
      if (scenario.name === "wheat" && scenario.matureOnly === false) {
        assert.match(
          result.summary,
          /1 of 1 mined wheat was immature \(age < 7\); immature wheat \(age < 7\) drops only wheat_seeds and 0 wheat when broken/
        );
        assert.ok(result.diagnostics.some((d) => /1 of 1 mined wheat was immature/.test(d)));
      } else if (scenario.name === "wheat" && scenario.mined.length > 0) {
        assert.doesNotMatch(result.summary, /was immature|were immature/);
      }
    });
  }
});

test("block.gather matureOnly reports exact immature crop age distribution instead of max-age-only summary", async (t) => {
  const cases = [
    {
      label: "mixed wheat field with 1 near-ripe stalk and 6 young stalks",
      blockName: "wheat",
      ages: [6, 5, 1, 1, 1, 0, 0],
      requestCount: 16,
      expectedStatus: "blocked" as const,
      expectedMined: 0,
      expectedPattern: /7 immature wheat block\(s\) observed within radius, ages: 6\/7 x1, 5\/7 x1, 1\/7 x3, 0\/7 x2, skipped by matureOnly=true/,
    },
    {
      label: "partial harvest reports remaining immature distribution",
      blockName: "wheat",
      ages: [7, 6, 1, 1, 0],
      requestCount: 8,
      expectedStatus: "partial" as const,
      expectedMined: 1,
      expectedPattern: /4 immature wheat block\(s\) observed within radius, ages: 6\/7 x1, 1\/7 x2, 0\/7 x1 were skipped by matureOnly=true/,
    },
    {
      label: "nether_wart uses max age 3 in distribution",
      blockName: "nether_wart",
      ages: [2, 1, 1, 0],
      requestCount: 8,
      expectedStatus: "blocked" as const,
      expectedMined: 0,
      expectedPattern: /4 immature nether_wart block\(s\) observed within radius, ages: 2\/3 x1, 1\/3 x2, 0\/3 x1, skipped by matureOnly=true/,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const cropBlocks = row.ages.map((age, index) =>
        block(row.blockName, { x: 1 + (index % 3), y: 64, z: Math.floor(index / 3) }, {
          boundingBox: "empty",
          props: { age },
        })
      );
      const airBlocks = [0, 1, 2, 3].flatMap((x) =>
        [0, 1, 2].flatMap((z) => [65, 66].map((y) => block("air", { x, y, z })))
      );
      const transport = createActionTransport({ blocks: [...airBlocks, ...cropBlocks] });
      const adapter = createActionAdapter(transport);
      await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const result = await createMinecraftCapabilities({ body: adapter }).gather({
        block: row.blockName,
        count: row.requestCount,
        matureOnly: true,
        collectDrops: false,
        maxRadius: 4,
        authorization: { edit: true },
      });
      assert.equal(result.status, row.expectedStatus, `${row.label}: ${result.summary}`);
      assert.equal(result.minedCells.length, row.expectedMined, `${row.label}: ${result.summary}`);
      assert.match(result.summary, row.expectedPattern, `${row.label}: ${result.summary}`);
      assert.match(
        result.summary,
        /natural random-tick growth averages several minutes per age stage and only advances while the chunk stays within 128 blocks of the player in the same dimension/,
        `${row.label}: ${result.summary}`
      );
      assert.doesNotMatch(result.summary, /max age/, `${row.label}: ${result.summary}`);
    });
  }
});

test("block.gather matureOnly filters berry-bearing cave_vines and cave_vines_plant without overriding matureOnly=false", async (t) => {
  const first = { x: 1, y: 65, z: 0 };
  const second = { x: 2, y: 65, z: 0 };
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly name: "cave_vines" | "cave_vines_plant";
    readonly berries: readonly (boolean | string | undefined)[];
    readonly matureOnly: boolean;
    readonly mined: readonly { x: number; y: number; z: number }[];
    readonly expectSkippedHint?: RegExp;
  }> = [
    {
      label: "cave_vines matureOnly=true mines only berries=true",
      name: "cave_vines",
      berries: [false, true],
      matureOnly: true,
      mined: [second],
    },
    {
      label: "cave_vines_plant matureOnly=true handles string boolean props",
      name: "cave_vines_plant",
      berries: ["false", "true"],
      matureOnly: true,
      mined: [second],
    },
    {
      label: "cave_vines matureOnly=true skips all barren vines with explicit count",
      name: "cave_vines",
      berries: [false, false],
      matureOnly: true,
      mined: [],
      expectSkippedHint: /2 cave_vines block\(s\) without berries observed within radius were skipped by matureOnly=true/,
    },
    {
      label: "cave_vines matureOnly=false preserves default harvesting of barren vine",
      name: "cave_vines",
      berries: [false, true],
      matureOnly: false,
      mined: [first],
    },
  ];

  for (const scenario of cases) {
    await t.test(scenario.label, async (t) => {
      const transport = createActionTransport({
        blocks: [
          ...[0, 1, 2].flatMap((x) => [64, 65, 66].map((y) => block(y === 64 ? "stone" : "air", { x, y, z: 0 }))),
          ...[first, second].map((position, index) => {
            const berries = scenario.berries[index];
            return block(scenario.name, position, {
              boundingBox: "empty",
              props: berries === undefined ? {} : { berries },
            });
          }),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const result = await createMinecraftCapabilities({ body: adapter }).gather({
        block: scenario.name,
        matureOnly: scenario.matureOnly,
        collectDrops: false,
        maxRadius: 3,
        authorization: { edit: true },
      });
      assert.equal(result.status, scenario.mined.length > 0 ? "completed" : "blocked", result.summary);
      assert.deepEqual(result.minedCells, scenario.mined);
      for (const position of [first, second]) {
        assert.equal(
          bot.getBlock(position)?.name,
          scenario.mined.some((target) => target === position) ? "air" : scenario.name
        );
      }
      if (scenario.expectSkippedHint !== undefined) {
        assert.equal(result.stopReason, "no_observed_target");
        assert.match(result.summary, scenario.expectSkippedHint);
      }
    });
  }
});

test("block.gather reports only observed vacant cultivation supports", async (t) => {
  const position = { x: 1, y: 64, z: 0 };
  const support = { x: 1, y: 63, z: 0 };
  for (const [crop, substrate, after, vacated] of [
    ["wheat", "farmland", "air", true],
    ["nether_wart", "soul_sand", "cave_air", true],
    ["wheat", "dirt", "air", false],
    ["wheat", "stone", "air", false],
    ["wheat", "farmland", "water", false],
    ["wheat", undefined, "air", false],
  ] as const) {
    await t.test(`${crop} over ${substrate ?? "unreadable support"}, leaving ${after}`, async (t) => {
      const transport = createActionTransport({
        blocks: [
          block("air", { x: 0, y: 65, z: 0 }),
          block("air", { x: 1, y: 65, z: 0 }),
          block(crop, position, { boundingBox: "empty" }),
          ...(substrate === undefined ? [] : [block(substrate, support)]),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.digResultBlock = after;
      const result = await createMinecraftCapabilities({ body: adapter }).gather({
        block: crop,
        collectDrops: false,
        maxRadius: 2,
        authorization: { edit: true },
      });
      assert.equal(result.status, "completed", result.summary);
      assert.deepEqual(result.vacatedSupportCells, vacated ? [support] : []);
      if (vacated) assert.match(result.summary, /; vacated support: \(1,63,0\)$/);
    });
  }
});

test("block.gather reads a large crop patch in bounded groups and abbreviates its support summary", async (t) => {
  const axis = [-3, -2, -1, 0, 1, 2, 3];
  const positions = axis.flatMap((x) => axis.map((z) => ({ x, y: 64, z })));
  const mature = [
    { x: 1, y: 64, z: -1 }, { x: 1, y: 64, z: 0 }, { x: 1, y: 64, z: 1 },
    { x: 0, y: 64, z: -1 }, { x: 0, y: 64, z: 1 },
    { x: -1, y: 64, z: -1 }, { x: -1, y: 64, z: 0 },
  ];
  const seedlings = positions.filter(({ x, z }) => !mature.some((cell) => cell.x === x && cell.z === z));
  const transport = createActionTransport({
    blocks: [
      ...positions.flatMap((position) => [65, 66].map((y) => block("air", { ...position, y }))),
      ...seedlings.map((position, index) => block("wheat", position, {
        boundingBox: "empty", props: { age: index % 7 },
      })),
      ...mature.flatMap((position) => [
        block("wheat", position, { boundingBox: "empty", props: { age: 7 } }),
        block("farmland", { ...position, y: 63 }),
      ]),
    ],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  const result = await createMinecraftCapabilities({ body: adapter }).gather({
    block: "wheat", matureOnly: true, count: 8, collectDrops: false, maxRadius: 5,
    authorization: { edit: true },
  });
  assert.equal(result.status, "partial", result.summary);
  assert.equal(result.minedCount, 7, [result.summary, ...result.diagnostics].join("\n"));
  assert.deepEqual(new Set(result.minedCells), new Set(mature));
  assert.deepEqual(result.vacatedSupportCells, result.minedCells.map((cell) => ({ ...cell, y: 63 })));
  assert.match(result.summary, /42 immature wheat block/);
  assert.match(result.summary, /; vacated support: (?:\(-?\d+,63,-?\d+\), ){5}\(-?\d+,63,-?\d+\) \(\+1 more\)$/);
  assert.ok(seedlings.every((position) => bot.getBlock(position)?.name === "wheat"));
});

test("block.gather support coordinates can feed a single use_item step through either entry point", async (t) => {
  const supports = [{ x: 64, y: 64, z: -229 }, { x: 65, y: 64, z: -229 }];
  const crops = supports.map(({ x, z }) => ({ x, y: 65, z }));
  const seedling = { x: 63, y: 65, z: -229 };
  for (const [entry, matureOnly] of [["capability", undefined], ["Base template", true]] as const) {
    await t.test(entry, async (t) => {
      const transport = createActionTransport({
        position: { x: 63.5, y: 65, z: -228.5 },
        blocks: [
          ...[63, 64, 65].flatMap((x) => [66, 67].map((y) => block("air", { x, y, z: -229 }))),
          ...crops.map((position) => block("wheat", position, { boundingBox: "empty", props: { age: 7 } })),
          ...supports.map((position) => block("farmland", position)),
          ...(matureOnly ? [block("wheat", seedling, { boundingBox: "empty", props: { age: 0 } })] : []),
        ],
        items: [{ name: "wheat_seeds", slot: 37, count: 2 }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const sowed: typeof supports = [];
      bot.activateBlock = async ({ name, position }) => {
        assert.equal(name, "farmland");
        assert.equal(bot.heldItem?.name, "wheat_seeds");
        sowed.push(position);
        bot.setBlock(block("wheat", { ...position, y: position.y + 1 }, {
          boundingBox: "empty", props: { age: 0 },
        }));
        bot.heldItem!.count -= 1;
      };
      const capabilities = createMinecraftCapabilities({ body: adapter });
      const templates = createCapabilityTemplates({
        capabilities: () => capabilities,
        environment: () => {
          const environment = adapter.readEnvironmentIdentity();
          return { ...environment, worldGeneration: "test-generation", ownerId: environment.ownerId! };
        },
      });
      const gather = templates.find(({ bindingKey }) => bindingKey === "minecraft-mineflayer/base/gather")!;
      const build = templates.find(({ bindingKey }) => bindingKey === "minecraft-mineflayer/base/build_apply_batch")!;
      const gathered = await gather.invoke({
        operationId: "harvest",
        inputs: { block: "wheat", count: 2, matureOnly, collectDrops: false, maxRadius: 3 },
        reservedEffects: [{ effectKey: "block:edit", amount: 2 }],
      });
      assert.equal(gathered.receipt.status, "completed", gathered.receipt.summary);
      const output = gathered.output as Record<string, unknown>;
      assert.deepEqual(output.vacatedSupportCells, supports);
      if (matureOnly) assert.equal(bot.getBlock(seedling)?.props.age, 0);
      assert.deepEqual(sowed, []);
      assert.equal(bot.items.find(({ name }) => name === "wheat_seeds")?.count, 2);

      const inputs = { steps: [{
        kind: "use_item", item: "wheat_seeds", positions: output.vacatedSupportCells,
      }] };
      assert.equal(build.validateInputs?.(inputs).ok, true);
      const effects = build.declareEffects?.(inputs);
      assert.deepEqual(effects, [{ effectKey: "block:edit", amount: 2 }]);
      if (entry === "capability") {
        const built = await capabilities.applyBuildBatch(inputs as MinecraftBuildBatchRequest);
        assert.equal(built.status, "completed", built.summary);
        assert.equal(built.requestedSteps, 2);
        assert.equal(built.completedCount, 2);
      } else {
        const built = await build.invoke({ operationId: "sow", inputs, reservedEffects: effects! });
        assert.equal(built.receipt.status, "completed", built.receipt.summary);
        const output = built.output as Record<string, unknown>;
        assert.equal(output.requestedSteps, 2);
        assert.equal(output.completedCount, 2);
      }
      assert.deepEqual(sowed, supports);
      assert.deepEqual(crops.map((position) => bot.getBlock(position)?.props.age), [0, 0]);
    });
  }
});

test("build.apply_batch bounds and validates expanded targets before dispatch", async (t) => {
  const position = { x: 64, y: 64, z: -229 };
  const second = { x: 65, y: 64, z: -229 };
  const fortyEight = Array.from({ length: 48 }, (_, index) => ({ ...position, x: 64 + index }));
  const mine = { kind: "mine", position };
  const build = createCapabilityTemplates({}).find(
    ({ bindingKey }) => bindingKey === "minecraft-mineflayer/base/build_apply_batch"
  )!;
  assert.deepEqual(build.declareEffects?.({ steps: [{ kind: "mine", positions: fortyEight }] }), [
    { effectKey: "block:edit", amount: 48 },
  ]);
  const adapter = createActionAdapter(createActionTransport());
  const deps = { body: { ...adapter, captureSnapshot: () => assert.fail("invalid batch was dispatched") } };
  const cases = [
    ["non-object step", [null]],
    ["both forms", [{ ...mine, positions: [second] }]],
    ["neither form", [{ kind: "mine" }]],
    ["empty positions", [{ kind: "mine", positions: [] }]],
    ["oversized positions", [{ kind: "mine", positions: [...fortyEight, second] }]],
    ["fractional coordinate", [{ kind: "mine", positions: [{ ...position, y: 1.5 }] }]],
    ["too many expanded steps", [mine, { kind: "mine", positions: fortyEight }]],
    ["specific support on a multi-cell place", [{
      kind: "place", item: "stone", positions: [position, second], support: { ...position, y: 63 },
    }]],
  ] as const;
  for (const [label, steps] of cases) {
    await t.test(label, async () => {
      const inputs = { steps };
      assert.equal(build.validateInputs?.(inputs).ok, false);
      assert.deepEqual(build.declareEffects?.(inputs), []);
      const result = await applyBuildBatch(deps, inputs as unknown as MinecraftBuildBatchRequest);
      assert.equal(result.status, "rejected", result.summary);
      assert.equal(result.stopReason, "invalid_input", result.summary);
      assert.deepEqual(result.stepOutcomes, []);
    });
  }
});

test("multi-cell place resolves an attachment for each target in caller order", async (t) => {
  const positions = [{ x: 2, y: 64, z: 1 }, { x: 1, y: 64, z: 0 }];
  for (const face of ["up", undefined] as const) {
    await t.test(face ?? "automatic face", async (t) => {
      const transport = createActionTransport({
        blocks: positions.flatMap((position) => [
          block("air", position), block("stone", { ...position, y: 63 }),
        ]),
        items: [{ name: "oak_planks", slot: 36, count: 2 }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const result = await applyBuildBatch({ body: adapter }, {
        steps: [{ kind: "place", item: "oak_planks", positions, face }],
      });
      assert.equal(result.status, "completed", result.summary);
      assert.deepEqual(result.stepOutcomes.map((step) => step.position), positions);
      assert.deepEqual(positions.map((position) => bot.getBlock(position)?.name), ["oak_planks", "oak_planks"]);
    });
  }
});

test("build.apply_batch tills and plants the delegated plots and replays from either crop coordinate", async (t) => {
  const soil = { x: 2, y: 63, z: 0 };
  const wheat = { ...soil, y: 64 };
  const otherSoil = { ...soil, z: 1 };
  const carrots = { ...otherSoil, y: 64 };
  const transport = createActionTransport({
    blocks: [block("dirt", soil), block("air", wheat), block("farmland", otherSoil), block("air", carrots)],
    items: [
      { name: "wooden_hoe", slot: 36, count: 1, durabilityUsed: 0 },
      { name: "wheat_seeds", slot: 37, count: 1 },
      { name: "carrot", slot: 38, count: 1 },
    ],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  bot.activateBlock = async (clicked) => {
    const held = bot.heldItem;
    assert.ok(held);
    if (held.name === "wooden_hoe" && clicked.name === "dirt") {
      bot.setBlock(block("farmland", clicked.position));
      held.durabilityUsed = 1;
    } else if (held.name === "wheat_seeds" && clicked.name === "farmland") {
      bot.setBlock(block("wheat", { ...clicked.position, y: clicked.position.y + 1 }, { boundingBox: "empty" }));
      held.count -= 1;
    }
  };
  bot.placeBlock = async (support, face) => {
    assert.equal(bot.heldItem?.name, "carrot");
    assert.equal(support.name, "farmland");
    bot.setBlock(block("carrots", {
      x: support.position.x + face.x, y: support.position.y + face.y, z: support.position.z + face.z,
    }, { boundingBox: "empty" }));
    bot.heldItem!.count -= 1;
  };
  const till = { kind: "use_item", item: "wooden_hoe", position: soil } as const;
  const sow = { kind: "use_item", item: "wheat_seeds", position: wheat } as const;
  const place = { kind: "place", item: "carrot", position: carrots, support: otherSoil, face: "up" } as const;
  const planted = await applyBuildBatch({ body: adapter }, { steps: [till, sow, place] });
  assert.equal(planted.status, "completed", planted.summary);
  assert.equal(planted.completedCount, 3);
  assert.deepEqual(planted.stepOutcomes.map((s) => [s.alreadySatisfied, s.observedBlock]), [
    [false, "farmland"], [false, "wheat"], [false, "carrots"],
  ]);

  for (const [label, steps] of [
    ["same three steps", [till, sow, place]],
    ["farmland target with namespaced items", [
      { ...till, item: "minecraft:wooden_hoe" },
      { ...sow, item: "minecraft:wheat_seeds", position: soil },
      { ...place, item: "minecraft:carrot" },
    ]],
  ] as const) {
    await t.test(label, async () => {
      const replay = await applyBuildBatch({ body: adapter }, { steps });
      assert.equal(replay.status, "completed", replay.summary);
      assert.equal(replay.completedCount, 3);
      assert.deepEqual(replay.stepOutcomes.map((s) => [s.alreadySatisfied, s.observedBlock]), [
        [true, "farmland"], [true, "wheat"], [true, "carrots"],
      ]);
      assert.deepEqual(replay.actions, []);
    });
  }

  for (const [label, step, reason] of [
    ["hoe requires dirt", { ...till, expectedBlock: "dirt" }, "target_mismatch"],
    ["hoe directly targets guarded farmland", { ...till, expectedBlock: "farmland" }, "not_tillable"],
    ["crop cell requires air", { ...sow, expectedBlock: "air" }, "target_mismatch"],
    ["guarded soil already has wheat above", { ...sow, position: soil, expectedBlock: "farmland" }, "blocked_above"],
    ["soil has a different crop", { ...sow, position: otherSoil }, "blocked_above"],
    ["place explicitly expects another block", { ...place, expectedPlacedBlock: "potatoes" }, "target_not_replaceable"],
  ] as const) {
    await t.test(label, async () => {
      const guarded = await applyBuildBatch({ body: adapter }, { steps: [step] });
      assert.equal(guarded.completedCount, 0);
      assert.equal(guarded.stopReason, reason);
      assert.equal(guarded.stepOutcomes[0]?.alreadySatisfied, false);
    });
  }
});

test("build.apply_batch verifies the mapped or explicitly selected placed block", async (t) => {
  const position = { x: 2, y: 64, z: 0 };
  for (const scenario of [
    { label: "wrong crop read back", item: "carrot", observed: "potatoes", reason: "unexpected_block" },
    { label: "explicit identity overrides crop default", item: "carrot", observed: "potatoes", expected: "potatoes" },
    { label: "explicit identity equal to item is enforced", item: "carrot", observed: "carrots", expected: "carrot", reason: "unexpected_block" },
    { label: "unmapped torch can still attach to a wall", item: "torch", observed: "wall_torch" },
  ]) {
    await t.test(scenario.label, async (t) => {
      const wall = scenario.item === "torch";
      const support = wall ? { ...position, x: 3 } : { ...position, y: 63 };
      const transport = createActionTransport({
        blocks: [block("air", position), block(wall ? "stone" : "farmland", support)],
        items: [{ name: scenario.item, slot: 36, count: 1 }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.placeBlock = async () => {
        bot.setBlock(block(scenario.observed, position));
        bot.items[0].count -= 1;
      };
      const result = await applyBuildBatch({ body: adapter }, { steps: [{
        kind: "place", position, item: scenario.item, support, face: wall ? "west" : "up",
        expectedPlacedBlock: scenario.expected,
      }] });
      assert.equal(result.stopReason, scenario.reason ?? null, result.summary);
      assert.equal(result.status, scenario.reason ? "unknown" : "completed");
      assert.equal(result.completedCount, scenario.reason ? 0 : 1);
    });
  }
});

test("build.apply_batch refreshes the soil and crop of every planted plot within the snapshot limit", async (t) => {
  const plots = [-2, 0, 2].flatMap((x) => [-1, 1].map((z) => ({ x, y: 64, z })));
  const transport = createActionTransport({
    blocks: plots.flatMap((p) => [block("air", p), block("farmland", { ...p, y: 63 })]),
    items: [{ name: "wheat_seeds", count: 6, slot: 36 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  bot.activateBlock = async (clicked) => {
    if (clicked.name === "farmland") {
      bot.setBlock(block("wheat", { ...clicked.position, y: 64 }, { boundingBox: "empty" }));
      bot.items[0].count -= 1;
    }
  };
  const snapshots: MinecraftObservationSnapshot[] = [];
  const result = await applyBuildBatch({
    body: adapter,
    spatial: {
      async ingestSnapshot(snapshot) {
        snapshots.push(snapshot);
        return { ok: true };
      },
    },
  }, {
    steps: plots.map((position) => ({ kind: "use_item", item: "wheat_seeds", position, expectedBlock: "air" })),
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.completedCount, 6);
  const facts = snapshots.flatMap((snapshot) => snapshot.observations);
  for (const { x, z } of plots) {
    for (const [y, name] of [[63, "farmland"], [64, "wheat"]] as const) {
      const key = `world.sample_block.${x},${y},${z}`;
      assert.partialDeepStrictEqual(facts.find((fact) => fact.key === key), {
        status: "observed", value: { value: { name } },
      }, key);
    }
  }
});

test("build.apply_batch derives lone support/face via shared helper and keeps explicit contract reach/descriptions", async () => {
  const calls: Array<{ kind: string; support?: unknown; face?: string }> = [];
  const deps = {
    body: {
      readEnvironmentIdentity: () => ({
        worldIdentity: "world:test",
        worldGeneration: "gen-1",
        ownerId: "owner-1",
        dimension: "overworld",
        sourceEpoch: "epoch-1",
        environmentRevision: "rev-1",
      }),
      captureSnapshot: () => ({ captureId: "cap_b1", observations: [] }) as never,
      readBlocks: (positions: readonly { x: number; y: number; z: number }[]) => ({
        facts: positions.map((p) => ({
          status: "observed" as const,
          position: p,
          block: p.x === 4 ? "stone" : "air",
        })),
      }),
      actions: {
        placeCell: async (req: { support?: unknown; face?: string }) => {
          calls.push({ kind: "place", support: req.support, face: req.face });
          return {
            actionId: "a1",
            status: "completed",
            stopReason: null,
            summary: "placed",
            observedOutcome: "confirmed",
            effectsKnown: true,
          } as never;
        },
        mineCell: async () =>
          ({
            actionId: "a2",
            status: "rejected",
            stopReason: "out_of_reach",
            summary: "block (4,65,0) is beyond 3.5 blocks",
            observedOutcome: "not_observed",
            effectsKnown: true,
          }) as never,
      },
    },
  } as never;

  const result = await applyBuildBatch(deps, {
    steps: [
      { kind: "place", position: { x: 1, y: 64, z: 0 }, item: "torch", face: "up" },
      { kind: "place", position: { x: 2, y: 64, z: 0 }, item: "dirt", support: { x: 2, y: 63, z: 0 } },
      { kind: "mine", position: { x: 4, y: 65, z: 0 } },
    ],
  });
  assert.equal(result.status, "partial");
  assert.equal(result.completedCount, 2);
  assert.equal(result.failedIndex, 2);
  assert.equal(result.stopReason, "out_of_reach");
  assert.deepEqual(calls, [
    { kind: "place", support: { x: 1, y: 63, z: 0 }, face: "up" },
    { kind: "place", support: { x: 2, y: 63, z: 0 }, face: "up" },
  ]);
});

test("build.apply_batch uses visible live attachments only for face-invariant items", async (t) => {
  const position = { x: 1, y: 64, z: 0 };
  const floor = { x: 1, y: 63, z: 0 };
  const side = { x: 0, y: 64, z: 0 };
  const occluder = { x: 2, y: 64, z: 0 };
  for (const row of [
    { item: "acacia_planks", floorBlock: "stone", earlier: occluder, completes: true },
    { item: "cobblestone", floorBlock: "air", earlier: side, completes: true },
    ...["oak_stairs", "oak_log", "oak_door", "furnace", "torch", "deepslate", "white_glazed_terracotta",
      "waxed_cut_copper_slab", "oak_fence_gate"].map((item) => ({
      item, floorBlock: "stone", earlier: null, completes: false,
    })),
  ]) {
    await t.test(row.item, async (t) => {
      const transport = createActionTransport({
        position: { x: 3.5, y: 64, z: 0.5 },
        items: [{ name: row.item, count: 4, slot: 36 }],
        blocks: [
          block("air", position),
          block(row.floorBlock, floor),
          block(row.earlier === side ? "air" : "stone", side),
          block(row.earlier === null ? "stone" : "air", occluder),
          ...(row.earlier === null ? [] : [block("stone", { ...row.earlier, y: 63 })]),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      if (row.item === "acacia_planks") {
        const place = bot.placeBlock.bind(bot);
        bot.placeBlock = async (reference, face) => {
          await place(reference, face);
          // The fixture otherwise maps every plank item to oak planks.
          bot.setBlock(block("acacia_planks", {
            x: reference.position.x + face.x,
            y: reference.position.y + face.y,
            z: reference.position.z + face.z,
          }));
        };
      }
      const result = await applyBuildBatch({ body: adapter }, {
        steps: [
          ...(row.earlier === null ? [] : [{
            kind: "place" as const,
            position: row.earlier,
            item: row.item,
            support: { ...row.earlier, y: 63 },
            face: "up" as const,
          }]),
          { kind: "place", position, item: row.item, support: floor, face: "up" },
        ],
      });
      const placements = bot.calls.filter((call) => call.method === "placeBlock");
      if (row.completes) {
        assert.equal(result.status, "completed", result.summary);
        assert.equal(placements.length, 2);
        assert.partialDeepStrictEqual(placements[1]?.args[0], { position: side });
        assert.partialDeepStrictEqual(placements[1]?.args[1], { x: 1, y: 0, z: 0 });
        assert.equal(result.completedCount, 2);
        assert.equal(bot.getBlock(position)?.name, row.item);
      } else {
        assert.equal(result.stopReason, "support_face_not_visible", result.summary);
        assert.match(result.summary, /visible clickable supports.*support=\(0,64,0\) face="east"/);
        assert.equal(placements.length, 0);
      }
    });
  }
});

test("build.apply_batch continues independent edits after a precheck rejection", async (t) => {
  const far = { x: 8, y: 64, z: 0 };
  const hidden = { x: 3, y: 64, z: 0 };
  const bodyCell = { x: 0, y: 64, z: 0 };
  const placeCell = { x: 1, y: 64, z: 0 };
  const mineCell = { x: 0, y: 64, z: 2 };
  const soil = { x: -2, y: 63, z: 0 };
  const place = { kind: "place", position: placeCell, item: "cobblestone", face: "up" } as const;
  for (const [reason, first, completeIndependent] of [
    ["out_of_reach", { kind: "mine", position: far }, true],
    ["target_occluded", { kind: "mine", position: hidden }, true],
    ["body_in_target", { ...place, position: bodyCell }, true],
    ["out_of_reach", { kind: "mine", position: far }, false],
  ] as const) {
    await t.test(completeIndependent ? reason : "no independent steps complete", async (t) => {
      const transport = createActionTransport({
        position: { x: 0.5, y: 64, z: 0.5 },
        items: [{ name: "cobblestone", count: 4, slot: 36 }, { name: "wooden_hoe", count: 1, slot: 37 }],
        blocks: [
          block("stone", far), block("stone", hidden),
          block("stone", { x: 2, y: 64, z: 0 }), block("stone", { x: 2, y: 65, z: 0 }),
          block("air", bodyCell), block("stone", { ...bodyCell, y: 63 }),
          block("air", placeCell), block("stone", { ...placeCell, y: 63 }),
          block("stone", mineCell), block("dirt", soil),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const tilled: unknown[] = [];
      bot.activateBlock = async (clicked) => {
        tilled.push(clicked.position);
        assert.equal(bot.heldItem?.name, "wooden_hoe");
        bot.setBlock(block("farmland", clicked.position));
        bot.heldItem!.durabilityUsed = 1;
      };
      const dependent = first.kind === "mine" ? [{ ...place, position: first.position }] : [];
      const result = await applyBuildBatch({ body: adapter }, {
        steps: [
          first,
          ...dependent,
          ...(completeIndependent ? [place, { kind: "mine", position: mineCell } as const,
            { kind: "use_item", position: soil, item: "wooden_hoe" } as const] : []),
        ],
      });
      assert.equal(result.status, completeIndependent ? "partial" : "rejected", result.summary);
      assert.equal(result.completedCount, completeIndependent ? 3 : 0);
      assert.equal(result.failedIndex, 0);
      assert.equal(result.stopReason, reason);
      assert.equal(result.stepOutcomes.length, result.requestedSteps);
      assert.deepEqual(result.stepOutcomes.map((step) => [step.status, step.stopReason]), [
        ["rejected", reason],
        ...dependent.map(() => ["rejected", "prior_step_at_position_failed"]),
        ...(completeIndependent ? [["completed", null], ["completed", null], ["completed", null]] : []),
      ]);
      assert.equal(result.actions.length, completeIndependent ? 4 : 1);
      assert.equal(bot.getBlock(placeCell)?.name, completeIndependent ? "cobblestone" : "air");
      assert.equal(bot.getBlock(mineCell)?.name, completeIndependent ? "air" : "stone");
      assert.deepEqual(tilled, completeIndependent ? [soil] : []);
      if (completeIndependent) {
        assert.match(result.summary, /completed 3\/[45] steps; first failure at step\[0\]/);
      } else {
        assert.equal(result.summary, "build.apply_batch completed 0/2 steps; stopped at step[0] (mine@8,64,0): block (8,64,0) is beyond 4.5 blocks");
      }
      if (dependent.length > 0) {
        assert.ok(result.diagnostics.some((line) => line.includes("prior_step_at_position_failed")));
        assert.equal(bot.getBlock(first.position)?.name, "stone");
      }
    });
  }
});

test("build.apply_batch stops at SDK, inventory, guarded target and cancellation failures", async (t) => {
  const firstCell = { x: 1, y: 64, z: 0 };
  const laterCell = { x: 0, y: 64, z: 2 };
  const far = { x: 8, y: 64, z: 0 };
  const place = { kind: "place", position: firstCell, item: "cobblestone", face: "up" } as const;
  for (const [label, step, stopReason] of [
    ["SDK throws after an earlier geometry rejection", place, "sdk_error"],
    ["missing item", { ...place, item: "glass" }, "missing_item"],
    ["item_not_found receipt", { ...place, item: "glass" }, "item_not_found"],
    ["expected block mismatch", { kind: "mine", position: far, expectedBlock: "dirt" }, "target_mismatch"],
    ["out of reach with guarded mine", { kind: "mine", position: far, expectedBlock: "stone" }, "out_of_reach"],
    ["aborted during placement", place, "aborted"],
  ] as const) {
    await t.test(label, async (t) => {
      const transport = createActionTransport({
        items: [{ name: "cobblestone", count: 4, slot: 36 }],
        blocks: [
          block("air", firstCell), block("stone", { ...firstCell, y: 63 }),
          block("air", laterCell), block("stone", { ...laterCell, y: 63 }), block("stone", far),
        ],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      const controller = new AbortController();
      bot.placeThrows = stopReason === "sdk_error";
      if (stopReason === "aborted") {
        bot.placeBlock = async () => { controller.abort(); };
      }
      const body = stopReason === "item_not_found" ? {
        ...adapter,
        actions: {
          ...adapter.actions,
          placeCell: async () => fakeReceipt("a-missing", "place_cell", "rejected", stopReason),
        },
      } : adapter;
      const prefix = stopReason === "sdk_error" ? [{ kind: "mine", position: far } as const] : [];
      const result = await applyBuildBatch({ body }, {
        signal: controller.signal,
        steps: [...prefix, step, { ...place, position: laterCell }],
      });
      assert.equal(result.stopReason, stopReason, result.summary);
      assert.equal(result.failedIndex, prefix.length);
      assert.equal(result.completedCount, 0);
      assert.equal(result.stepOutcomes.length, prefix.length + 1);
      assert.equal(result.actions.length, prefix.length + 1);
      assert.equal(bot.getBlock(laterCell)?.name, "air");
      if (stopReason === "aborted") assert.equal(result.status, "cancelled");
    });
  }
});

test("build.apply_batch settles returned effect_unconfirmed use_item as terminal blocked/partial while preserving genuine unknown", async (t) => {
  const cases = [
    {
      label: "real executeUseItem shape (effectsKnown=false, returned, not_observed) at step 0 settles to blocked with observed block",
      steps: [{ kind: "use_item" as const, position: { x: 1, y: 64, z: 0 }, item: "wooden_hoe" }],
      useItemReceipt: {
        actionId: "a-unconf-real",
        status: "unknown",
        sdkOutcome: "returned",
        observedOutcome: "not_observed",
        effectsKnown: false,
        stopReason: "effect_unconfirmed",
        summary: "use_item wooden_hoe returned without an observed effect on 1,64,0",
      },
      blocks: { "1,64,0": "stone", "1,65,0": "air" } as Record<string, string>,
      expectedStatus: "blocked",
      expectedStopReason: "effect_unconfirmed",
      expectedSummaryMatch: /observed at 1,64,0: stone, above: air/,
    },
    {
      label: "settled effect_unconfirmed after completed step maps to partial",
      steps: [
        { kind: "place" as const, position: { x: 1, y: 64, z: 0 }, item: "dirt", support: { x: 1, y: 63, z: 0 }, face: "up" as const },
        { kind: "use_item" as const, position: { x: 1, y: 64, z: 0 }, item: "wheat_seeds" },
      ],
      useItemReceipt: {
        actionId: "a-unconf2",
        status: "unknown",
        sdkOutcome: "returned",
        observedOutcome: "not_observed",
        effectsKnown: false,
        stopReason: "effect_unconfirmed",
        summary: "use_item wheat_seeds returned without an observed effect on 1,64,0",
      },
      blocks: { "1,64,0": "dirt", "1,65,0": "air" } as Record<string, string>,
      expectedStatus: "partial",
      expectedStopReason: "effect_unconfirmed",
      expectedSummaryMatch: /observed at 1,64,0: dirt, above: air/,
    },
    {
      label: "unreadable readback_unknown stays unknown",
      steps: [{ kind: "use_item" as const, position: { x: 1, y: 64, z: 0 }, item: "apple" }],
      useItemReceipt: {
        actionId: "a-unknown",
        status: "unknown",
        sdkOutcome: "unknown",
        observedOutcome: "unknown",
        effectsKnown: false,
        stopReason: "readback_unknown",
        summary: "use_item apple readback unavailable",
      },
      blocks: {} as Record<string, string>,
      expectedStatus: "unknown",
      expectedStopReason: "readback_unknown",
      expectedSummaryMatch: /readback unavailable/,
    },
  ] as const;

  for (const item of cases) {
    await t.test(item.label, async () => {
      const deps = {
        body: {
          readEnvironmentIdentity: () => ({
            worldIdentity: "world:test",
            worldGeneration: "gen-1",
            ownerId: "owner-1",
            dimension: "overworld",
            sourceEpoch: "epoch-1",
            environmentRevision: "rev-1",
          }),
          captureSnapshot: () => ({ captureId: "cap_u1", observations: [] }) as never,
          readBlocks: (positions: readonly { x: number; y: number; z: number }[]) => ({
            facts: positions.map((p) => ({
              status: "observed" as const,
              position: p,
              block: item.blocks[`${p.x},${p.y},${p.z}`] ?? "air",
            })),
          }),
          actions: {
            placeCell: async () =>
              ({
                actionId: "a-place",
                status: "completed",
                sdkOutcome: "returned",
                observedOutcome: "confirmed",
                effectsKnown: true,
                stopReason: null,
                summary: "placed",
              }) as never,
            useItem: async () => item.useItemReceipt as never,
          },
        },
      } as never;

      const result = await applyBuildBatch(deps, { steps: [...item.steps] });
      assert.equal(result.status, item.expectedStatus, item.label);
      assert.equal(result.stopReason, item.expectedStopReason, item.label);
      assert.match(result.summary, item.expectedSummaryMatch, item.label);
    });
  }
});

test("build_apply_batch template rejects mismatched item/tool fields instead of silently stripping them", async (t) => {
  const template = createCapabilityTemplates({}).find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/build_apply_batch"
  );
  const validateInputs = template?.validateInputs;
  assert.ok(validateInputs, "expected build_apply_batch capability template validateInputs");

  const cases = [
    {
      label: "rejects top-level item on mine step",
      step: { kind: "mine", position: { x: 1, y: 64, z: 0 }, item: "iron_pickaxe" },
      expectValid: false,
      expectedMessage: /kind="mine" does not accept top-level item\/inventorySlot; pass tool: \{ item, inventorySlot\? \} instead/,
    },
    {
      label: "rejects top-level inventorySlot on mine step",
      step: { kind: "mine", position: { x: 1, y: 64, z: 0 }, inventorySlot: 29 },
      expectValid: false,
      expectedMessage: /kind="mine" does not accept top-level item\/inventorySlot; pass tool: \{ item, inventorySlot\? \} instead/,
    },
    {
      label: "rejects both top-level item and inventorySlot on mine step",
      step: { kind: "mine", position: { x: 1, y: 64, z: 0 }, item: "iron_pickaxe", inventorySlot: 29 },
      expectValid: false,
      expectedMessage: /kind="mine" does not accept top-level item\/inventorySlot; pass tool: \{ item, inventorySlot\? \} instead/,
    },
    {
      label: "rejects tool on place step",
      step: { kind: "place", position: { x: 1, y: 64, z: 0 }, item: "cobblestone", tool: { item: "iron_pickaxe" } },
      expectValid: false,
      expectedMessage: /kind="place" does not accept tool; pass top-level item\/inventorySlot instead/,
    },
    {
      label: "rejects tool on use_item step",
      step: { kind: "use_item", position: { x: 1, y: 64, z: 0 }, item: "wooden_hoe", tool: { item: "wooden_hoe" } },
      expectValid: false,
      expectedMessage: /kind="use_item" does not accept tool; pass top-level item\/inventorySlot instead/,
    },
    {
      label: "accepts nested tool on mine step",
      step: { kind: "mine", position: { x: 1, y: 64, z: 0 }, tool: { item: "iron_pickaxe", inventorySlot: 29 } },
      expectValid: true,
      expectedMessage: null,
    },
    {
      label: "accepts bare-hand mine step with neither item nor tool",
      step: { kind: "mine", position: { x: 1, y: 64, z: 0 } },
      expectValid: true,
      expectedMessage: null,
    },
  ] as const;

  for (const item of cases) {
    await t.test(item.label, () => {
      const validation = validateInputs({ steps: [item.step] });
      assert.equal(validation.ok, item.expectValid, item.label);
      if (!item.expectValid) {
        assert.equal(validation.ok, false);
        assert.equal(validation.field, "inputs.steps[0]", item.label);
        assert.match(validation.message, item.expectedMessage!, item.label);
      }
    });
  }
});

test("MINECRAFT_BLUEPRINT_DESIGN_SPEC declares placement geometry failure reasons without target_occluded", () => {
  const reasons = MINECRAFT_BLUEPRINT_DESIGN_SPEC.placementGeometryFailureReasons;
  assert.deepEqual(reasons, [
    "support_face_not_visible",
    "support_face_mismatch",
    "body_in_target",
    "target_overlaps_body",
    "support_not_solid",
    "support_missing",
    "target_occupied",
    "target_not_replaceable",
    "invalid_substrate",
  ]);
  assert.equal(reasons.includes("target_occluded"), false);
});

test("build.apply_batch opt-in reposition executes multi-vantage batches strictly within caller bounds and autonomy invariants", async (t) => {
  const makeSnapshotWithPose = (
    id: string,
    feet: { readonly x: number; readonly y: number; readonly z: number },
    hostile?: { readonly entityId: string; readonly name: string; readonly distance: number; readonly position: { readonly x: number; readonly y: number; readonly z: number } }
  ): MinecraftObservationSnapshot => ({
    captureId: id,
    capturedAt: 1_000,
    worldIdentity: "world-1",
    dimension: "overworld",
    sourceEpoch: 1,
    environmentRevision: "rev-1",
    observations: [
      {
        observationId: `${id}:pos`,
        key: "self.position",
        subject: { kind: "self" },
        property: { namespace: "minecraft", name: "self.position" },
        status: "observed",
        value: { type: "json", schemaId: "minecraft.vec3.v1", value: feet },
      },
      {
        observationId: `${id}:eye`,
        key: "self.eye_position",
        subject: { kind: "self" },
        property: { namespace: "minecraft", name: "self.eye_position" },
        status: "observed",
        value: { type: "json", schemaId: "minecraft.vec3.v1", value: { x: feet.x, y: feet.y + 1.62, z: feet.z } },
      },
      {
        observationId: `${id}:onground`,
        key: "self.on_ground",
        subject: { kind: "self" },
        property: { namespace: "minecraft", name: "self.on_ground" },
        status: "observed",
        value: { type: "boolean", value: true },
      },
      ...(hostile === undefined
        ? []
        : [
            {
              observationId: `${id}:e:type`,
              key: `entity.${hostile.entityId}.type`,
              subject: { kind: "entity", entityId: hostile.entityId },
              property: { namespace: "minecraft", name: "entity.type" },
              status: "observed",
              value: { type: "string", value: "hostile" },
            },
            {
              observationId: `${id}:e:name`,
              key: `entity.${hostile.entityId}.name`,
              subject: { kind: "entity", entityId: hostile.entityId },
              property: { namespace: "minecraft", name: "entity.name" },
              status: "observed",
              value: { type: "string", value: hostile.name },
            },
            {
              observationId: `${id}:e:dist`,
              key: `entity.${hostile.entityId}.distance`,
              subject: { kind: "entity", entityId: hostile.entityId },
              property: { namespace: "minecraft", name: "entity.distance" },
              status: "observed",
              value: { type: "number", value: hostile.distance },
            },
            {
              observationId: `${id}:e:pos`,
              key: `entity.${hostile.entityId}.position`,
              subject: { kind: "entity", entityId: hostile.entityId },
              property: { namespace: "minecraft", name: "entity.position" },
              status: "observed",
              value: { type: "json", schemaId: "minecraft.vec3.v1", value: hostile.position },
            },
          ]),
    ],
    diagnostics: [],
  }) as unknown as MinecraftObservationSnapshot;

  const makeMockWorld = (options?: {
    readonly floorBlock?: string;
    readonly startFeet?: { readonly x: number; readonly y: number; readonly z: number };
    readonly failFirstPlaceReason?: string;
    readonly hostileOnCapture?: number;
    readonly travelStatus?: "ARRIVED" | "BLOCKED" | "CANCELLED";
    readonly travelStopReason?: string;
    readonly includeNavigation?: boolean;
  }) => {
    const floorBlock = options?.floorBlock ?? "stone";
    let actorFeet = options?.startFeet ?? { x: 0.5, y: 64, z: 0.5 };
    const worldBlocks = new Map<string, string>();
    const setBlock = (x: number, y: number, z: number, name: string) => {
      worldBlocks.set(`${x},${y},${z}`, name);
    };
    for (let x = -4; x <= 22; x += 1) {
      for (let z = -4; z <= 4; z += 1) {
        setBlock(x, 63, z, floorBlock);
        setBlock(x, 64, z, "air");
        setBlock(x, 65, z, "air");
      }
    }
    let captures = 0;
    let firstPlaceFailed = false;
    const travelRequests: Array<Parameters<NonNullable<MinecraftCapabilityDependencies["navigation"]>["travelTo"]>[0]> = [];
    const placedCells: Array<{ readonly x: number; readonly y: number; readonly z: number; readonly item: string }> = [];
    const minedCells: Array<{ readonly x: number; readonly y: number; readonly z: number }> = [];
    let combatCalls = 0;

    const body: MinecraftCapabilityBody = {
      readEnvironmentIdentity: () => ({
        worldIdentity: "world-1",
        dimension: "overworld",
        sourceEpoch: 1,
        environmentRevision: "rev-1",
      }),
      readHealth: () => ({ state: "ready" }),
      captureSnapshot: () => {
        captures += 1;
        const hostile =
          options?.hostileOnCapture !== undefined && captures >= options.hostileOnCapture
            ? { entityId: "e-creeper", name: "creeper", distance: 3.2, position: { x: actorFeet.x + 3, y: actorFeet.y, z: actorFeet.z } }
            : undefined;
        return makeSnapshotWithPose(`cap-${captures}`, actorFeet, hostile);
      },
      readBlocks: (positions) => ({
        facts: positions.map((position) => ({
          position,
          status: "observed" as const,
          block: worldBlocks.get(`${position.x},${position.y},${position.z}`) ?? "air",
          properties: null,
        })),
      }),
      actions: {
        placeCell: async (req) => {
          const eye = { x: actorFeet.x, y: actorFeet.y + 1.62, z: actorFeet.z };
          const dx = Math.max(req.position.x - eye.x, 0, eye.x - (req.position.x + 1));
          const dy = Math.max(req.position.y - eye.y, 0, eye.y - (req.position.y + 1));
          const dz = Math.max(req.position.z - eye.z, 0, eye.z - (req.position.z + 1));
          const surfaceDist = Math.hypot(dx, dy, dz);
          if (surfaceDist > 4.5) {
            return { ...fakeReceipt("a-oor", "place_block", "rejected", "out_of_reach", "target out of reach"), sdkOutcome: "not_invoked" } as MinecraftActionResult;
          }
          if (options?.failFirstPlaceReason !== undefined && !firstPlaceFailed) {
            firstPlaceFailed = true;
            return {
              ...fakeReceipt("a-geom", "place_block", "rejected", options.failFirstPlaceReason, options.failFirstPlaceReason),
              sdkOutcome: "not_invoked",
            } as MinecraftActionResult;
          }
          setBlock(req.position.x, req.position.y, req.position.z, req.expectedPlacedBlock ?? req.item);
          placedCells.push({ ...req.position, item: req.item });
          return fakeReceipt(`a-place-${placedCells.length}`, "place_block", "completed", null, "placed");
        },
        mineCell: async (req) => {
          setBlock(req.position.x, req.position.y, req.position.z, "air");
          minedCells.push({ ...req.position });
          return fakeReceipt(`a-mine-${minedCells.length}`, "mine_block", "completed", null, "mined");
        },
        useItem: async () => fakeReceipt("a-use", "use_item", "completed", null, "used"),
        hitEntity: async () => {
          combatCalls += 1;
          return fakeReceipt("a-hit", "hit_entity", "completed", null, "hit");
        },
      } as unknown as MinecraftCapabilityBody["actions"],
    } as unknown as MinecraftCapabilityBody;

    const navigation: MinecraftCapabilityDependencies["navigation"] =
      options?.includeNavigation === false
        ? undefined
        : {
            travelTo: async (req) => {
              travelRequests.push(req);
              const status = options?.travelStatus ?? "ARRIVED";
              if (status === "ARRIVED") {
                actorFeet = {
                  x: Math.floor(req.target.position.x) + 0.5,
                  y: Math.floor(req.target.position.y),
                  z: Math.floor(req.target.position.z) + 0.5,
                };
              }
              return {
                status,
                stopReason: options?.travelStopReason ?? (status === "ARRIVED" ? "" : "blocked"),
                delegationId: req.delegationId,
                taskKind: "travel",
                originalTarget: req.target,
                arrival: req.arrival ?? { kind: "exact" },
                targetSource: null,
                allowedModes: ["walk"],
                scope: null,
                start: actorFeet,
                lastPosition: actorFeet,
                lastMeasure: null,
                progress: { distanceMoved: 3, bestDistanceToTarget: 0, replans: 0, steps: 3 },
                budget: { wallTimeMs: 50, distanceMoved: 3, replans: 0 },
                trace: [actorFeet],
                segments: [],
                actions: [fakeReceipt(`a-nav-${travelRequests.length}`, "walk_waypoints", status === "ARRIVED" ? "completed" : "failed", null, "walked")],
                evidence: { observedPath: true },
                continuation: null,
                displacementUnknown: false,
                diagnostics: [],
                summary: status === "ARRIVED" ? "arrived" : (options?.travelStopReason ?? "blocked"),
              } as unknown as Awaited<ReturnType<NonNullable<MinecraftCapabilityDependencies["navigation"]>["travelTo"]>>;
            },
          };

    return { deps: { body, ...(navigation === undefined ? {} : { navigation }) } as MinecraftCapabilityDependencies, setBlock, travelRequests, placedCells, minedCells, getCombatCalls: () => combatCalls };
  };

  await t.test("executes 10-cell row spanning >9 blocks via caller vantage + local stance with zero editAuthorization", async () => {
    const world = makeMockWorld();
    const positions = Array.from({ length: 10 }, (_, idx) => ({ x: 1 + idx, y: 64, z: 2 }));
    const result = await applyBuildBatch(world.deps, {
      steps: [{ kind: "place", item: "cobblestone", positions }],
      reposition: { maxMoves: 4, vantages: [{ x: 6, y: 64, z: 0 }], maxMoveDistance: 12 },
    });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(result.completedCount, 10);
    assert.ok((result.movesUsed ?? 0) >= 1 && (result.movesUsed ?? 0) <= 4);
    assert.deepEqual(
      world.placedCells.map(({ x, y, z, item }) => [x, y, z, item]),
      positions.map(({ x, y, z }) => [x, y, z, "cobblestone"])
    );
    assert.deepEqual(world.travelRequests[0]?.target.position, { x: 6, y: 64, z: 0 }, "prefers caller-supplied vantage first");
    assert.ok(
      world.travelRequests.every((req) => req.editAuthorization === undefined),
      "reposition never authorizes terrain editing during navigation"
    );
    assert.equal(world.getCombatCalls(), 0);
  });

  await t.test("reactively repositions once on support_face_not_visible and completes on retry", async () => {
    const world = makeMockWorld({ failFirstPlaceReason: "support_face_not_visible" });
    const result = await applyBuildBatch(world.deps, {
      steps: [{ kind: "place", item: "oak_planks", position: { x: 2, y: 64, z: 0 } }],
      reposition: { maxMoves: 2 },
    });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(result.completedCount, 1);
    assert.equal(result.movesUsed, 1);
    assert.equal(world.travelRequests.length, 1);
    assert.equal(world.travelRequests[0]?.editAuthorization, undefined);
  });

  await t.test("never selects a vantage directly on top of a block scheduled for mining", async () => {
    const world = makeMockWorld({ startFeet: { x: 0.5, y: 64, z: 0.5 } });
    // Target to mine is (8,63,0) with only (8,64,0) directly on top and (7,64,0) beside it safe.
    for (let x = 5; x <= 11; x += 1) {
      for (let z = -3; z <= 3; z += 1) {
        world.setBlock(x, 63, z, "lava");
      }
    }
    world.setBlock(8, 63, 0, "stone");
    world.setBlock(7, 63, 0, "stone");
    const result = await applyBuildBatch(world.deps, {
      steps: [{ kind: "mine", position: { x: 8, y: 63, z: 0 } }],
      reposition: { maxMoves: 2, vantages: [{ x: 8, y: 64, z: 0 }], maxMoveDistance: 12 },
    });
    assert.equal(result.status, "completed", result.summary);
    assert.deepEqual(world.travelRequests[0]?.target.position, { x: 7, y: 64, z: 0 }, "skips standing atop mined target even when listed in vantages");
  });

  await t.test("enforces bounded stops: move budget, missing nav, unsafe terrain, hostile approach, and cancellation", async () => {
    const controller = new AbortController();
    const cases = [
      {
        label: "move_budget_exhausted stops partially after maxMoves=1",
        setup: () => makeMockWorld(),
        request: {
          steps: [
            { kind: "place" as const, item: "cobblestone", positions: [{ x: 1, y: 64, z: 2 }, { x: 7, y: 64, z: 2 }, { x: 18, y: 64, z: 2 }] },
          ],
          reposition: { maxMoves: 1, maxMoveDistance: 12 },
        },
        expectedStatus: "partial",
        expectedStopReason: "move_budget_exhausted",
        expectedCompleted: 2,
        expectedMoves: 1,
      },
      {
        label: "navigation_unavailable blocks cleanly when move is needed without navigation seam",
        setup: () => makeMockWorld({ includeNavigation: false }),
        request: {
          steps: [{ kind: "place" as const, item: "cobblestone", position: { x: 8, y: 64, z: 2 } }],
          reposition: { maxMoves: 2 },
        },
        expectedStatus: "blocked",
        expectedStopReason: "navigation_unavailable",
        expectedCompleted: 0,
        expectedMoves: 0,
      },
      {
        label: "unreachable_vantage rejects unsafe lava surroundings",
        setup: () => makeMockWorld({ floorBlock: "lava" }),
        request: {
          steps: [{ kind: "place" as const, item: "cobblestone", position: { x: 8, y: 64, z: 2 } }],
          reposition: { maxMoves: 2 },
        },
        expectedStatus: "blocked",
        expectedStopReason: "unreachable_vantage",
        expectedCompleted: 0,
        expectedMoves: 0,
      },
      {
        label: "stopOnHostileDistance aborts immediately on approaching hostile without combat",
        setup: () => makeMockWorld({ hostileOnCapture: 2 }),
        request: {
          steps: [{ kind: "place" as const, item: "cobblestone", positions: [{ x: 2, y: 64, z: 0 }, { x: 3, y: 64, z: 0 }] }],
          stopOnHostileDistance: 8,
        },
        expectedStatus: "partial",
        expectedStopReason: "observed_hostile",
        expectedCompleted: 1,
        expectedMoves: undefined,
      },
      {
        label: "hostile stop propagated from reposition navigation aborts cleanly",
        setup: () => makeMockWorld({ travelStatus: "BLOCKED", travelStopReason: "observed_hostile" }),
        request: {
          steps: [{ kind: "place" as const, item: "cobblestone", position: { x: 8, y: 64, z: 2 } }],
          reposition: { maxMoves: 2 },
          stopOnHostileDistance: 8,
        },
        expectedStatus: "blocked",
        expectedStopReason: "observed_hostile",
        expectedCompleted: 0,
        expectedMoves: 1,
      },
      {
        label: "cancellation during reposition returns cancelled/aborted",
        setup: () => makeMockWorld({ travelStatus: "CANCELLED", travelStopReason: "aborted" }),
        request: {
          steps: [{ kind: "place" as const, item: "cobblestone", position: { x: 8, y: 64, z: 2 } }],
          reposition: { maxMoves: 2 },
          signal: controller.signal,
        },
        expectedStatus: "cancelled",
        expectedStopReason: "aborted",
        expectedCompleted: 0,
        expectedMoves: 1,
        expectedFailedStepStatus: "cancelled",
      },
      {
        label: "cancellation during reposition after completed step returns partial with cancelled stepOutcome",
        setup: () => makeMockWorld({ travelStatus: "CANCELLED", travelStopReason: "aborted" }),
        request: {
          steps: [
            { kind: "place" as const, item: "cobblestone", positions: [{ x: 1, y: 64, z: 2 }, { x: 8, y: 64, z: 2 }] },
          ],
          reposition: { maxMoves: 2 },
          signal: controller.signal,
        },
        expectedStatus: "partial",
        expectedStopReason: "aborted",
        expectedCompleted: 1,
        expectedMoves: 1,
        expectedFailedStepStatus: "cancelled",
      },
    ] as const;

    for (const row of cases) {
      const world = row.setup();
      const result = await applyBuildBatch(world.deps, row.request as MinecraftBuildBatchRequest);
      assert.equal(result.status, row.expectedStatus, `${row.label}: ${result.summary}`);
      assert.equal(result.stopReason, row.expectedStopReason, `${row.label}: ${result.summary}`);
      assert.equal(result.completedCount, row.expectedCompleted, row.label);
      assert.equal(result.movesUsed, row.expectedMoves, row.label);
      if ("expectedFailedStepStatus" in row) {
        const failedStep = result.stepOutcomes.find((s) => s.index === result.failedIndex);
        assert.equal(failedStep?.status, row.expectedFailedStepStatus, row.label);
      }
      assert.equal(world.getCombatCalls(), 0, `${row.label}: never engages combat`);
    }
  });

  await t.test("negative autonomy: stationary batch without reposition never calls navigation even when steps are out of reach", async () => {
    const world = makeMockWorld();
    const result = await applyBuildBatch(world.deps, {
      steps: [{ kind: "place", item: "cobblestone", position: { x: 10, y: 64, z: 2 } }],
    });
    assert.equal(result.status, "rejected", result.summary);
    assert.equal(result.stopReason, "out_of_reach");
    assert.equal(result.movesUsed, undefined);
    assert.equal(world.travelRequests.length, 0, "must never walk when reposition is omitted");
  });
});
