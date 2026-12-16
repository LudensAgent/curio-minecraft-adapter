import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import {
  formatBlockLabelWithState,
  hasStateLabelAnnotation,
  isBlockVisuallyObserved,
} from "../src/perception/blocks.ts";
import { createBlockEnclosureCheck } from "../src/perception/snapshot.ts";
import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
  type FakeBlock,
} from "./fixtures/action-owner.ts";

test("inspect_box uses loaded block states when checking sight through partial blocks", async (t) => {
  const cases: Array<{ name: string; props?: FakeBlock["props"]; status: "observed" | "occluded" }> = [
    { name: "oak_door", props: { open: true }, status: "observed" },
    { name: "oak_door", props: { open: "true" }, status: "observed" },
    { name: "oak_door", props: { open: false }, status: "occluded" },
    { name: "oak_door", status: "occluded" },
    { name: "oak_trapdoor", props: { open: "true" }, status: "observed" },
    { name: "oak_trapdoor", props: { open: "false" }, status: "occluded" },
    { name: "stone_slab", props: { type: "bottom" }, status: "observed" },
    { name: "stone_slab", props: { type: "top" }, status: "observed" },
    { name: "stone_slab", props: { type: "double" }, status: "occluded" },
    { name: "stone_slab", status: "occluded" },
    { name: "oak_stairs", status: "observed" },
    { name: "chest", status: "observed" },
    { name: "trapped_chest", status: "observed" },
    { name: "ender_chest", status: "observed" },
    { name: "red_bed", status: "observed" },
    { name: "enchanting_table", status: "observed" },
    { name: "lectern", status: "observed" },
    { name: "anvil", status: "observed" },
    { name: "chipped_anvil", status: "observed" },
    { name: "damaged_anvil", status: "observed" },
    { name: "hopper", status: "observed" },
    { name: "brewing_stand", status: "observed" },
    { name: "cauldron", status: "observed" },
    { name: "water_cauldron", status: "observed" },
    { name: "lava_cauldron", status: "observed" },
    { name: "powder_snow_cauldron", status: "observed" },
    { name: "end_portal_frame", status: "observed" },
    { name: "nether_portal", status: "observed" },
    { name: "end_portal", status: "observed" },
    { name: "cave_vines", status: "observed" },
    { name: "cave_vines_plant", status: "observed" },
    { name: "bell", status: "observed" },
    { name: "daylight_detector", status: "observed" },
    { name: "composter", status: "observed" },
    { name: "grindstone", status: "observed" },
    { name: "stonecutter", status: "observed" },
    { name: "dirt_path", status: "occluded" },
    { name: "soul_sand", status: "occluded" },
    { name: "mud", status: "occluded" },
  ];
  const barrier = { x: 1, y: 65, z: 0 };
  const target = { x: 2, y: 65, z: 0 };
  const unloaded = { x: 2, y: 66, z: 0 };
  const transport = createActionTransport({
    blocks: [
      block("air", { x: 0, y: 65, z: 0 }),
      block("diamond_ore", target),
      block("air", { x: 3, y: 65, z: 0 }),
      block("air", { x: 0, y: 64, z: 0 }),
      block("farmland", { x: 0, y: 63, z: 0 }, { props: { moisture: 7 } }),
      block("diamond_ore", { x: 0, y: 62, z: 0 }),
      block("air", { x: 0, y: 61, z: 0 }),
    ],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  const capabilities = createMinecraftCapabilities({ body: adapter });

  const outcomes = cases.map(({ name, props }) => {
    bot.setBlock(block(name, barrier, { props }));
    const result = capabilities.inspectBox({ min: target, max: unloaded });
    return {
      name,
      props,
      status: result.cells[0]?.status,
      block: result.cells[0]?.block,
      unloadedStatus: result.cells[1]?.status,
    };
  });
  assert.deepEqual(outcomes, cases.map(({ name, props, status }) => ({
    name,
    props,
    status,
    block: status === "observed" ? "diamond_ore" : undefined,
    unloadedStatus: "not_loaded",
  })));

  bot.removeBlock(barrier);
  assert.deepEqual(capabilities.inspectBox({ min: target, max: target }).cells, [
    { position: target, status: "occluded" },
  ]);
  const buried = { x: 0, y: 62, z: 0 };
  assert.deepEqual(capabilities.inspectBox({ min: buried, max: buried }).cells, [
    { position: buried, status: "occluded" },
  ]);
});

test("inspect_box and self.status_summary label only known door, gate, slab, and stair states", async (t) => {
  const cases: Array<{ name: string; props: FakeBlock["props"]; label: string }> = [
    { name: "oak_door", props: { open: true }, label: "oak_door(open)" },
    { name: "oak_door", props: { open: "false" }, label: "oak_door(closed)" },
    { name: "oak_trapdoor", props: { open: "true" }, label: "oak_trapdoor(open)" },
    { name: "oak_trapdoor", props: { open: false }, label: "oak_trapdoor(closed)" },
    { name: "oak_fence_gate", props: { open: true }, label: "oak_fence_gate(open)" },
    { name: "oak_fence_gate", props: { open: false }, label: "oak_fence_gate(closed)" },
    { name: "oak_door", props: { open: 1 }, label: "oak_door" },
    { name: "oak_fence_gate", props: {}, label: "oak_fence_gate" },
    { name: "stone_slab", props: { type: "bottom" }, label: "stone_slab(bottom)" },
    { name: "stone_slab", props: { type: "top" }, label: "stone_slab(top)" },
    { name: "stone_slab", props: { type: "double" }, label: "stone_slab(double)" },
    { name: "stone_slab", props: { type: "single" }, label: "stone_slab" },
    { name: "oak_stairs", props: { half: "top" }, label: "oak_stairs(top)" },
    { name: "oak_stairs", props: { half: "bottom" }, label: "oak_stairs(bottom)" },
    { name: "oak_stairs", props: {}, label: "oak_stairs" },
    { name: "composter", props: { level: 0 }, label: "composter(level=0/8)" },
    { name: "composter", props: { level: 8 }, label: "composter(level=8/8,ready)" },
    { name: "composter", props: {}, label: "composter" },
    { name: "oak_sapling", props: { stage: 0 }, label: "oak_sapling(stage=0)" },
    { name: "oak_sapling", props: { stage: 1 }, label: "oak_sapling(stage=1)" },
    { name: "oak_sapling", props: {}, label: "oak_sapling" },
  ];
  const feet = { x: 0, y: 64, z: 0 };
  const transport = createActionTransport({ blocks: [block("air", { x: 0, y: 65, z: 0 })] });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  const capabilities = createMinecraftCapabilities({ body: adapter });

  for (const { name, props, label } of cases) {
    bot.setBlock(block(name, feet, { props }));
    const result = capabilities.inspectBox({ min: feet, max: feet, includeProperties: false });
    assert.equal(result.cells[0]?.block, name);
    assert.ok(result.summary.endsWith(`[${label}x1@(0,64,0)]`), result.summary);
    const snapshot = adapter.captureSnapshot({ includeNotableBlocks: false });
    const value = snapshot.observations.find(({ key }) => key === "self.status_summary")?.value;
    assert.ok(value?.type === "string");
    assert.ok(value.value.split(", ").includes(`feet_block=${label}`), value.value);
  }
});

test("self.status_summary distinguishes a passable adjacent foot cell, a step, and a wall", async (t) => {
  const cases = [
    {
      feet: ["oak_door", { open: true, half: "lower" }],
      head: ["oak_door", { open: "true", half: "upper" }],
      floor: "water",
      adjacent: "E(1,64,0):open_passage(oak_door(open)), E(1,63,0):water",
    },
    {
      feet: ["oak_door", { open: false, half: "lower" }],
      head: ["oak_door", { open: "false", half: "upper" }],
      adjacent: "E(1,64,0):wall(oak_door(closed))",
    },
    {
      feet: ["oak_door", { open: true, half: "lower" }],
      head: ["oak_door", { half: "upper" }],
      adjacent: "E(1,64,0):open_passage(oak_door(open)), E(1,65,0):low_ceiling(oak_door)",
    },
    {
      feet: ["oak_fence_gate", { open: "true" }],
      head: ["air"],
      floor: "stone",
      adjacent: "E(1,64,0):open_passage(oak_fence_gate(open))",
    },
    {
      feet: ["oak_fence_gate", { open: true }],
      head: ["stone"],
      adjacent: "E(1,64,0):open_passage(oak_fence_gate(open)), E(1,65,0):low_ceiling(stone)",
    },
    { feet: ["red_carpet"], head: ["air"], adjacent: undefined },
    { feet: ["oak_pressure_plate"], head: ["air"], adjacent: undefined },
    {
      feet: ["stone_slab", { type: "bottom" }],
      head: ["air"],
      adjacent: "E(1,64,0):step_up(stone_slab(bottom))",
    },
    {
      feet: ["stone_slab", { type: "bottom" }],
      head: ["stone"],
      adjacent: "E(1,64,0):wall(stone_slab(bottom))",
    },
    {
      feet: ["nether_portal", { axis: "z" }],
      head: ["obsidian"],
      floor: "nether_portal",
      adjacent: "E(1,64,0):portal(nether_portal,floor_y=63), E(1,65,0):portal_frame_top(obsidian)",
    },
    {
      feet: ["nether_portal", { axis: "z" }],
      head: ["nether_portal", { axis: "z" }],
      floor: "obsidian",
      adjacent: "E(1,64,0):portal(nether_portal)",
    },
  ] as const;
  const feet = { x: 1, y: 64, z: 0 };
  const head = { x: 1, y: 65, z: 0 };
  const floor = { x: 1, y: 63, z: 0 };
  const transport = createActionTransport({
    blocks: [
      block("air", { x: 1, y: 66, z: 0 }),
      block("blue_carpet", { x: 0, y: 64, z: 1 }),
      block("air", { x: 0, y: 65, z: 1 }),
    ],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  for (const row of cases) {
    const [feetName, feetProps] = row.feet;
    const [headName, headProps] = row.head;
    bot.setBlock(block(feetName, feet, { props: feetProps }));
    bot.setBlock(block(headName, head, { props: headProps }));
    bot.setBlock(block("floor" in row ? row.floor : "stone", floor));
    const snapshot = adapter.captureSnapshot({ includeNotableBlocks: false });
    const value = snapshot.observations.find(({ key }) => key === "self.status_summary")?.value;
    assert.ok(value?.type === "string");
    assert.equal(value.value.match(/adjacent=\[([^\]]*)\]/)?.[1], row.adjacent, value.value);
  }
});

test("self.status_summary checks block and fluid visibility against the loaded states", async (t) => {
  const cases: Array<{
    target: string;
    barrier: string;
    props: FakeBlock["props"];
    eyeDoor?: FakeBlock["props"];
    label: string | undefined;
  }> = [
    { target: "iron_ore", barrier: "oak_door", props: { open: true }, label: "iron_ore@(2,65,0)" },
    { target: "iron_ore", barrier: "oak_door", props: { open: false }, label: undefined },
    { target: "water", barrier: "stone_slab", props: { type: "bottom" }, label: "water(source)@(2,65,0)" },
    { target: "water", barrier: "stone_slab", props: { type: "double" }, label: undefined },
    {
      target: "water", barrier: "air", props: {}, eyeDoor: { open: true },
      label: "water(source)@(2,65,0)",
    },
    { target: "water", barrier: "air", props: {}, eyeDoor: { open: false }, label: undefined },
  ];
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());

  for (const { target, barrier, props, eyeDoor, label } of cases) {
    bot.setBlock(block(eyeDoor === undefined ? "air" : "oak_trapdoor", { x: 0, y: 65, z: 0 }, { props: eyeDoor }));
    bot.setBlock(block(barrier, { x: 1, y: 65, z: 0 }, { props }));
    bot.setBlock(block(target, { x: 2, y: 65, z: 0 }, { props: { level: 0 } }));
    const value = adapter.captureSnapshot().observations.find(({ key }) => key === "self.status_summary")?.value;
    assert.ok(value?.type === "string");
    if (label === undefined) {
      const nearbyBlocks = value.value.match(/nearby_blocks=\[([^\]]*)\]/)?.[1];
      assert.ok(!nearbyBlocks?.includes("@(2,65,0)"), value.value);
    } else {
      assert.ok(value.value.includes(label), value.value);
    }
  }
});

test("name-only visibility preserves the existing occlusion behavior", () => {
  const eye = { x: 0.5, y: 65.62, z: 0.5 };
  const target = { x: 2, y: 65, z: 0 };
  for (const barrier of ["oak_door", "stone_slab", "chest"]) {
    const readName = (x: number, y: number, z: number) =>
      y === 65 && z === 0 ? (x === 1 ? barrier : "air") : null;
    assert.equal(isBlockVisuallyObserved(readName, eye, target), false, barrier);
  }
});

test("cave_vines and cave_vines_plant expose berries state and surface berry-bearing vines past closer barren vines", async (t) => {
  const labelCases: ReadonlyArray<readonly [string, Readonly<Record<string, unknown>> | undefined, string]> = [
    ["cave_vines", { berries: true }, "cave_vines(berries)"],
    ["cave_vines", { berries: false }, "cave_vines(no_berries)"],
    ["cave_vines", { berries: "true" }, "cave_vines(berries)"],
    ["cave_vines", { berries: "false" }, "cave_vines(no_berries)"],
    ["cave_vines", {}, "cave_vines"],
    ["cave_vines_plant", { berries: true }, "cave_vines_plant(berries)"],
    ["cave_vines_plant", { berries: false }, "cave_vines_plant(no_berries)"],
    ["cave_vines_plant", undefined, "cave_vines_plant"],
  ];
  for (const [name, props, expected] of labelCases) {
    assert.equal(hasStateLabelAnnotation(name), true, name);
    assert.equal(formatBlockLabelWithState(name, props), expected, `${name} ${JSON.stringify(props)}`);
  }

  for (const vineName of ["cave_vines", "cave_vines_plant"] as const) {
    await t.test(`snapshot surfaces ${vineName}(berries) even behind closer ${vineName}(no_berries)`, async (t) => {
      const transport = createActionTransport({
        blocks: [
          block("air", { x: 0, y: 65, z: 0 }),
          block("air", { x: 1, y: 65, z: 0 }),
          block(vineName, { x: 2, y: 65, z: 0 }, { boundingBox: "empty", props: { berries: false } }),
          block("air", { x: 3, y: 65, z: 0 }),
          block(vineName, { x: 4, y: 65, z: 0 }, { boundingBox: "empty", props: { berries: true } }),
        ],
      });
      const adapter = createActionAdapter(transport);
      await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());

      const value = adapter.captureSnapshot().observations.find(({ key }) => key === "self.status_summary")?.value;
      assert.ok(value?.type === "string");
      assert.ok(value.value.includes(`${vineName}(no_berries)@(2,65,0)`), value.value);
      assert.ok(value.value.includes(`${vineName}(berries)@(4,65,0)`), value.value);
    });
  }
});

test("end_portal_frame exposes eye=true/false state in formatBlockLabelWithState and hasStateLabelAnnotation", () => {
  assert.equal(hasStateLabelAnnotation("end_portal_frame"), true);
  const cases: ReadonlyArray<readonly [Readonly<Record<string, unknown>> | undefined, string]> = [
    [{ eye: true, facing: "north" }, "end_portal_frame(eye=true)"],
    [{ eye: false, facing: "south" }, "end_portal_frame(eye=false)"],
    [{ eye: "true" }, "end_portal_frame(eye=true)"],
    [{ eye: "false" }, "end_portal_frame(eye=false)"],
    [{ facing: "east" }, "end_portal_frame"],
    [undefined, "end_portal_frame"],
  ];
  for (const [props, expected] of cases) {
    assert.equal(formatBlockLabelWithState("end_portal_frame", props), expected, JSON.stringify(props));
  }
});

test("partial-height flowing lava reveals cliffside springs from open angles while preserving strict zero-x-ray", async (t) => {
  // Cliffside spring at (-40, 83, 82) surrounded on 5 faces by solid cliff and
  // opening south into (-40, 83, 83) lava(flowing, level=2) -> falls (-40, 82, 83) level=8.
  const springPos = { x: -40, y: 83, z: 82 };
  const cliffBlocks: FakeBlock[] = [
    // Fill open air around the viewing area
    ...Array.from({ length: 15 }, (_, ix) =>
      Array.from({ length: 8 }, (_, iy) =>
        Array.from({ length: 10 }, (_, iz) =>
          block("air", { x: -50 + ix, y: 80 + iy, z: 79 + iz })
        )
      )
    ).flat(2),
    // Solid cliff behind and beside the spring
    block("stone", { x: -41, y: 84, z: 82 }),
    block("stone", { x: -40, y: 84, z: 82 }),
    block("stone", { x: -41, y: 83, z: 82 }),
    block("stone", { x: -40, y: 83, z: 81 }),
    block("stone", { x: -39, y: 83, z: 82 }),
    block("stone", { x: -40, y: 82, z: 82 }),
    block("stone", { x: -41, y: 82, z: 82 }),
    block("dirt", { x: -39, y: 83, z: 83 }),
    block("grass_block", { x: -39, y: 84, z: 83 }),
    block("grass_block", { x: -38, y: 84, z: 84 }),
    // Spring source + outflow + falling column
    block("lava", springPos, { boundingBox: "empty", props: { level: 0 } }),
    block("lava", { x: -40, y: 83, z: 83 }, { boundingBox: "empty", props: { level: 2 } }),
    block("lava", { x: -40, y: 82, z: 83 }, { boundingBox: "empty", props: { level: 8 } }),
    // Buried diamond_ore under shallow flowing lava(level=6) (MUST stay occluded!)
    block("lava", { x: -42, y: 83, z: 85 }, { boundingBox: "empty", props: { level: 6 } }),
    block("diamond_ore", { x: -42, y: 82, z: 85 }),
    block("stone", { x: -43, y: 82, z: 85 }),
    block("stone", { x: -41, y: 82, z: 85 }),
    block("stone", { x: -42, y: 82, z: 84 }),
    block("stone", { x: -42, y: 82, z: 86 }),
    block("stone", { x: -42, y: 81, z: 85 }),
    // Diamond_ore directly behind falling lava(level=8) waterfall (MUST stay occluded!)
    block("diamond_ore", { x: -40, y: 82, z: 82 }), // note: overrides stone at (-40,82,82) behind L8
    block("stone", { x: -40, y: 82, z: 81 }),
    block("stone", { x: -39, y: 82, z: 82 }),
    block("stone", { x: -40, y: 81, z: 82 }),
    // Diamond_ore directly beneath a lava(level=0) source pool (MUST stay occluded!)
    block("lava", { x: -44, y: 83, z: 85 }, { boundingBox: "empty", props: { level: 0 } }),
    block("diamond_ore", { x: -44, y: 82, z: 85 }),
    block("stone", { x: -45, y: 82, z: 85 }),
    block("stone", { x: -43, y: 82, z: 85 }),
    block("stone", { x: -44, y: 82, z: 84 }),
    block("stone", { x: -44, y: 82, z: 86 }),
    block("stone", { x: -44, y: 81, z: 85 }),
    // Recessed diamond_ore behind lava(level=2) that is capped by lava at y+1 (MUST stay occluded!)
    block("stone", { x: -47, y: 84, z: 82 }),
    block("stone", { x: -48, y: 83, z: 82 }),
    block("stone", { x: -46, y: 83, z: 82 }),
    block("stone", { x: -47, y: 83, z: 81 }),
    block("stone", { x: -47, y: 82, z: 82 }),
    block("diamond_ore", { x: -47, y: 83, z: 82 }),
    block("lava", { x: -47, y: 83, z: 83 }, { boundingBox: "empty", props: { level: 2 } }),
    block("lava", { x: -47, y: 84, z: 83 }, { boundingBox: "empty", props: { level: 8 } }),
    // Recessed diamond_ore behind unknown-level lava (MUST stay occluded!)
    block("stone", { x: -45, y: 84, z: 82 }),
    block("stone", { x: -46, y: 83, z: 82 }),
    block("stone", { x: -44, y: 83, z: 82 }),
    block("stone", { x: -45, y: 83, z: 81 }),
    block("stone", { x: -45, y: 82, z: 82 }),
    block("diamond_ore", { x: -45, y: 83, z: 82 }),
    block("lava", { x: -45, y: 83, z: 83 }, { boundingBox: "empty", props: {} }),
  ];

  const cases: ReadonlyArray<{
    readonly label: string;
    readonly feet: { readonly x: number; readonly y: number; readonly z: number };
    readonly min: { readonly x: number; readonly y: number; readonly z: number };
    readonly max: { readonly x: number; readonly y: number; readonly z: number };
    readonly expectedTargetStatus: "observed" | "occluded";
    readonly expectedBlock?: string;
    readonly expectedLevel?: number;
    readonly summaryMatch?: RegExp;
    readonly summaryForbid?: RegExp;
  }> = [
    {
      label: "open south vantage sees cliffside lava(source) through upper air strip above lava(level=2)",
      feet: { x: -39.5, y: 83, z: 85.5 },
      min: springPos,
      max: springPos,
      expectedTargetStatus: "observed",
      expectedBlock: "lava",
      expectedLevel: 0,
      summaryMatch: /lava\(source\)x1@\(-40,83,82\)/,
    },
    {
      label: "grass ledge vantage sees cliffside lava(source) over lava(level=2)",
      feet: { x: -38.5, y: 85, z: 84.5 },
      min: springPos,
      max: springPos,
      expectedTargetStatus: "observed",
      expectedBlock: "lava",
      expectedLevel: 0,
    },
    {
      label: "west pillar vantage stays occluded by solid cliff stone and reports foreground stone blocker",
      feet: { x: -49.5, y: 84, z: 81.5 },
      min: { x: -41, y: 83, z: 82 },
      max: { x: -39, y: 83, z: 84 },
      expectedTargetStatus: "occluded",
      summaryMatch: /occluded_cells=.*\(-40,83,82\).*blocked_by=\[[^\]]*stone@\(-41,83,82\).*from_eye=\(-49\.5,85\.6,81\.5\)/,
      summaryForbid: /lava\(source\)/,
    },
    {
      label: "negative: diamond_ore under shallow flowing lava(level=6) stays strictly occluded (zero x-ray)",
      feet: { x: -41.5, y: 84, z: 85.5 },
      min: { x: -42, y: 82, z: 85 },
      max: { x: -42, y: 82, z: 85 },
      expectedTargetStatus: "occluded",
      summaryMatch: /blocked_by=\[lava\(flowing,level=6\)@\(-42,83,85\)/,
      summaryForbid: /diamond_ore/,
    },
    {
      label: "negative: diamond_ore under lava(source) pool stays strictly occluded (zero x-ray)",
      feet: { x: -43.5, y: 84, z: 85.5 },
      min: { x: -44, y: 82, z: 85 },
      max: { x: -44, y: 82, z: 85 },
      expectedTargetStatus: "occluded",
      summaryMatch: /blocked_by=\[lava\(source\)@\(-44,83,85\)/,
      summaryForbid: /diamond_ore/,
    },
    {
      label: "negative: diamond_ore behind falling lava(level=8) waterfall stays strictly occluded (zero x-ray)",
      feet: { x: -39.5, y: 81, z: 85.5 },
      min: { x: -40, y: 82, z: 82 },
      max: { x: -40, y: 82, z: 82 },
      expectedTargetStatus: "occluded",
      summaryMatch: /blocked_by=\[lava\(falling,level=8\)@\(-40,82,83\)/,
      summaryForbid: /diamond_ore/,
    },
    {
      label: "negative: low eye angle looking straight through lava(level=2) body stays occluded",
      feet: { x: -39.5, y: 81.7, z: 85.5 }, // eye y = 83.32, well below 83.67
      min: springPos,
      max: springPos,
      expectedTargetStatus: "occluded",
      summaryMatch: /blocked_by=\[lava\(flowing,level=2\)@\(-40,83,83\)/,
      summaryForbid: /lava\(source\)/,
    },
    {
      label: "negative: flowing lava(level=2) capped by lava at y+1 stays full-cube opaque (zero x-ray)",
      feet: { x: -46.5, y: 82.25, z: 85.5 }, // eye y = 83.87: horizontal through upper strip of (-47,83,83)
      min: { x: -47, y: 83, z: 82 },
      max: { x: -47, y: 83, z: 82 },
      expectedTargetStatus: "occluded",
      summaryMatch: /blocked_by=\[lava\(flowing,level=2\)@\(-47,83,83\)/,
      summaryForbid: /diamond_ore/,
    },
    {
      label: "negative: lava with unknown level stays full-cube opaque (zero x-ray)",
      feet: { x: -44.5, y: 83, z: 85.5 },
      min: { x: -45, y: 83, z: 82 },
      max: { x: -45, y: 83, z: 82 },
      expectedTargetStatus: "occluded",
      summaryMatch: /blocked_by=\[lava@\(-45,83,83\)/,
      summaryForbid: /diamond_ore/,
    },
  ];

  const transport = createActionTransport({ blocks: cliffBlocks });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  const capabilities = createMinecraftCapabilities({ body: adapter });

  for (const row of cases) {
    bot.setPosition(row.feet.x, row.feet.y, row.feet.z);
    const result = capabilities.inspectBox({ min: row.min, max: row.max, includeProperties: true });
    const targetCell = result.cells.find(
      (c) =>
        c.position.x === (row.min.x === row.max.x ? row.min.x : springPos.x) &&
        c.position.y === (row.min.y === row.max.y ? row.min.y : springPos.y) &&
        c.position.z === (row.min.z === row.max.z ? row.min.z : springPos.z)
    );
    assert.equal(targetCell?.status, row.expectedTargetStatus, `${row.label}: ${result.summary}`);
    if (row.expectedBlock !== undefined) {
      assert.equal(targetCell?.block, row.expectedBlock, row.label);
    }
    if (row.expectedLevel !== undefined) {
      assert.equal(targetCell?.properties?.level, row.expectedLevel, row.label);
    }
    if (row.summaryMatch !== undefined) {
      assert.match(result.summary, row.summaryMatch, `${row.label}: ${result.summary}`);
    }
    if (row.summaryForbid !== undefined) {
      assert.doesNotMatch(result.summary, row.summaryForbid, `${row.label}: ${result.summary}`);
    }
  }

  // Enclosure check agrees: recessed spring next to lava(level=2) is NOT enclosed,
  // while diamond_ore buried beneath lava(level=6) IS enclosed.
  const byKey = new Map<string, FakeBlock>();
  for (const item of cliffBlocks) {
    byKey.set(`${item.position.x},${item.position.y},${item.position.z}`, item);
  }
  const isEnclosed = createBlockEnclosureCheck(
    (x, y, z) => byKey.get(`${x},${y},${z}`)?.name ?? null,
    { x: -40.5, y: 84.62, z: 85.5 },
    (x, y, z) => byKey.get(`${x},${y},${z}`)?.props ?? null
  );
  assert.equal(isEnclosed(springPos), false, "cliffside spring beside lava(level=2) must not be marked enclosed");
  assert.equal(
    isEnclosed({ x: -42, y: 82, z: 85 }),
    true,
    "block capped directly beneath shallow lava(level=6) must stay enclosed"
  );
  assert.equal(
    isEnclosed({ x: -47, y: 83, z: 82 }),
    true,
    "block beside lava(level=2) capped by lava at y+1 must stay enclosed"
  );
  assert.equal(
    isEnclosed({ x: -45, y: 83, z: 82 }),
    true,
    "block beside unknown-level lava must stay enclosed"
  );
});

test("inspectBox large occluded box omits per-cell list while summarizing top foreground blockers", async (t) => {
  const blocks: FakeBlock[] = [
    block("air", { x: 0, y: 65, z: 0 }),
    block("air", { x: 0, y: 64, z: 0 }),
    ...Array.from({ length: 3 }, (_, iy) =>
      Array.from({ length: 3 }, (_, iz) => [
        block("stone", { x: 1, y: 64 + iy, z: -1 + iz }),
        block("diamond_ore", { x: 2, y: 64 + iy, z: -1 + iz }),
      ])
    ).flat(2),
  ];
  const transport = createActionTransport({ blocks });
  const adapter = createActionAdapter(transport);
  await startActionAdapter(adapter, transport);
  t.after(() => adapter.shutdown());
  const capabilities = createMinecraftCapabilities({ body: adapter });

  const result = capabilities.inspectBox({
    min: { x: 2, y: 64, z: -1 },
    max: { x: 2, y: 66, z: 1 },
  });
  assert.equal(result.counts.observed, 0);
  assert.equal(result.counts.occluded, 9);
  assert.doesNotMatch(result.summary, /occluded_cells=/, "large occluded box should omit cell list");
  assert.doesNotMatch(result.summary, /diamond_ore/, "must never leak occluded blocks");
  assert.match(result.summary, /blocked_by=\[stone@\(1,6[456],-?[01]\)x\d+.*from_eye=\(/, result.summary);
});
