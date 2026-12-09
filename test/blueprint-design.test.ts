import assert from "node:assert/strict";
import test from "node:test";

import {
  compileBlueprintCultivationRules,
  parseSpatialBlueprintRecord,
  summarizeBlueprintCultivation,
} from "@ludensagent/core/extensions";

import type { SpatialBlueprintCell, SpatialCellCoord } from "../src/blueprint-codec.ts";
import { MINECRAFT_BLUEPRINT_DESIGN_SPEC } from "../src/blueprint-design.ts";
import { minecraftAdapterModule } from "../src/module.ts";

const validateDesign = MINECRAFT_BLUEPRINT_DESIGN_SPEC.validateDesign!;
const expectedPlantableItems = [
  "wheat_seeds", "carrot", "potato", "beetroot_seeds", "nether_wart",
  "pitcher_pod", "torchflower_seeds", "melon_seeds", "pumpkin_seeds",
];

test("the Minecraft blueprint domain declares Java 1.20.1 cultivation rules", () => {
  const { cultivationRules } = MINECRAFT_BLUEPRINT_DESIGN_SPEC;
  assert.ok(cultivationRules);
  assert.equal(minecraftAdapterModule.blueprintDesign?.cultivationRules, cultivationRules);
  const compiled = compileBlueprintCultivationRules(cultivationRules);
  assert.ok(compiled);
  assert.deepEqual(compiled.substrateLabels, new Set(["farmland", "soul_sand"]));
  assert.deepEqual([...compiled.crops.values()], [
    { crop: "wheat", property: "age", matureValue: 7, plantWith: "wheat_seeds" },
    { crop: "carrots", property: "age", matureValue: 7, plantWith: "carrot" },
    { crop: "potatoes", property: "age", matureValue: 7, plantWith: "potato" },
    { crop: "beetroots", property: "age", matureValue: 3, plantWith: "beetroot_seeds" },
    { crop: "nether_wart", property: "age", matureValue: 3, plantWith: "nether_wart" },
    { crop: "pitcher_crop", property: "age", matureValue: 4, plantWith: "pitcher_pod" },
    { crop: "torchflower", plantWith: "torchflower_seeds" },
    { crop: "melon_stem", property: "age", matureValue: 7, plantWith: "melon_seeds" },
    { crop: "pumpkin_stem", property: "age", matureValue: 7, plantWith: "pumpkin_seeds" },
    { crop: "attached_melon_stem" },
    { crop: "attached_pumpkin_stem" },
  ]);
  assert.deepEqual(compiled.plantableItems, expectedPlantableItems);
  assert.ok(Object.isFrozen(compiled.plantableItems));
  assert.ok(Object.isFrozen(cultivationRules));
  assert.ok(Object.isFrozen(cultivationRules.substrateLabels));
  assert.ok(Object.isFrozen(cultivationRules.crops));
  assert.ok(cultivationRules.crops.every(Object.isFrozen));
});

function terrainIssues(input: Parameters<typeof validateDesign>[0]) {
  return validateDesign(input).filter(({ code }) => code === "unfilled_terrain_pit" || code === "adjacent_perimeter_pit");
}

function survey(cell: SpatialCellCoord, actual: string | null, status = "observed") {
  return { ...cell, status, actual, empty: actual === "air" };
}

test("completed farmland lists planting items while an observed cell is bare", () => {
  const west = { x: 0, y: 64, z: 0 };
  const east = { x: 1, y: 64, z: 0 };
  const plot = parseSpatialBlueprintRecord({
    blueprintId: "farm", revision: 1, title: "Farm", status: "completed", updatedAt: 1,
    cells: [west, east].map((cell) => ({ ...cell, expect: "farmland" })),
  });
  const cultivationRules = compileBlueprintCultivationRules(MINECRAFT_BLUEPRINT_DESIGN_SPEC.cultivationRules);
  const observed = [survey(west, "farmland"), survey(east, "farmland"), survey({ ...west, y: 65 }, "wheat")];
  for (const [eastBlock, bareCount, items] of [
    ["air", 1, expectedPlantableItems],
    ["carrots", 0, []],
  ] as const) {
    const aboveEast = survey({ ...east, y: 65 }, eastBlock);
    const summary = summarizeBlueprintCultivation(plot, [...observed, aboveEast], { cultivationRules });
    assert.equal(summary.bareCount, bareCount, eastBlock);
    assert.deepEqual(summary.plantableItems, items, eastBlock);
  }
});

function farmPhase(phaseId: string, cells: readonly SpatialCellCoord[], dependsOn?: readonly string[]) {
  return { phaseId, title: phaseId, cells: cells.map(({ x, y, z }) => ({ x, y, z })), dependsOn };
}

test("minecraftAdapterModule exposes MINECRAFT_BLUEPRINT_DESIGN_SPEC with factual prompt", () => {
  assert.ok(minecraftAdapterModule.blueprintDesign !== undefined);
  assert.equal(minecraftAdapterModule.blueprintDesign?.domainId, "minecraft.voxel-3d");
  assert.equal(minecraftAdapterModule.blueprintDesign?.representation, "voxel-3d");
  const { designPrompt } = MINECRAFT_BLUEPRINT_DESIGN_SPEC;
  assert.equal(minecraftAdapterModule.blueprintDesign.designPrompt, designPrompt);
  const rules = [
    ["irrigation", [/Chebyshev horizontal distance <= 4/, /9x9/, /water_bucket/, /lava_bucket/]],
    ["farm surface layer", [/Math\.floor\(feet\.y\) - 1.*64/, /observed solid surface layer.*water.*farmland.*air layer at y = 65/]],
    ["recessed irrigation and crop phases", [
      /moisture=0.*without crops.*random ticks.*dirt/,
      /flat ground.*excavate.*y-1.*all four horizontal sides/,
      /hoe.*in place.*never clear.*"empty"/,
      /dependsOn.*tilling phase.*water phase/,
      /dependsOn.*planting phase.*tilling phase/,
      /never combine.*water.*farmland.*farmland.*crops.*same phase/i,
    ]],
    ["site preparation", [/heightmap/i, /\*_leaves/, /fern/, /p1_clear_level/, /expect: "empty"/, /foundation gaps/]],
    ["terrain pits", [/depressions/i, /backfill.*observed solid ground/i, /walking space/i, /sill/i, /threshold/i]],
    ["natural equivalence and subgrade", [
      /grass_block.*coarse_dirt.*podzol.*mycelium.*rooted_dirt.*placeWith: "dirt"/,
      /stone.*andesite.*diorite.*granite.*tuff.*placeWith: "cobblestone"/,
      /deepslate.*placeWith: "cobbled_deepslate"/,
      /"role": "subgrade".*regions\[\].*cells\[\]/,
      /farmland.*dirt_path.*distinct functional blocks/,
    ]],
    ["existing frames and access", [
      /Access Infrastructure & Existing-Frame Inclusion/,
      /existing.*frame.*portal.*step.*siteBounds.*matched.*explosion patrol/i,
      /perimeter ground.*1 block.*cardinal.*2 blocks.*y\+2/i,
    ]],
    ["perimeter drops", [/perimeter apron/i, /siteBounds/, /adjacent pit coordinates/i, /route\.warnings/]],
    ["structural materials", [/stone_bricks/, /\*_log.*properties.*axis/, /\*_wood.*axis/, /glass_pane/, /\*_fence/]],
    ["door states", [/1x2/, /\*_door.*facing/, /\*_door.*half.*"lower".*"upper"/, /\*_door.*hinge.*\bopen\b/]],
    ["roof states", [/\*_stairs.*properties.*facing.*half.*shape/, /\*_slab.*properties.*type.*"double"/]],
    ["directional blocks", [/\*_trapdoor.*facing/, /\*_fence_gate.*facing/, /wall_torch.*facing/, /ladder.*facing/]],
    ["interior clearance", [/0\.6.*1\.8/, />= 3 blocks/, /\*_bed.*2 horizontal/, /wall_torch/, /lantern/]],
    ["standing reach", [/eye\.y = feet\.y \+ 1\.62/, /3\.5-4\.2/, /eye\.y > support\.y \+ 1/, /y\+2.*side face/]],
    ["sightlines", [/overhang.*lower wall/, /support_face_not_visible/, /near floor.*far/i]],
    ["phase access", [/lower walls.*upper walls.*roof.*interior/, /suggestedVantage.*outside/, /layers >= 2 blocks/i, /elevated.*suggestedVantage/, /phase\.note/]],
    ["temporary pillar cleanup", [
      /temporary pillars.*final cleanup phase.*dependsOn.*upper wall.*roof/i,
      /expect: "empty".*1-block exterior perimeter collar.*siteBounds.*ground \+ 1.*roof height/i,
      /expect: "empty".*interior clearance/i,
      /blueprint__plan.*leftover pillar blocks.*misplaced.*dismantl.*before completion/i,
      /blueprint__plan.*preserves placed interior fixtures.*expect: "empty".*clearance cells/i,
    ]],
  ] as const;
  for (const [topic, patterns] of rules) {
    for (const pattern of patterns) assert.match(designPrompt, pattern, `${topic} requires ${pattern}`);
  }
  const transformations = [
    { from: ["dirt", "grass_block", "dirt_path"], to: "farmland", placeWhenEmpty: "dirt" },
    { from: ["dirt", "grass_block", "coarse_dirt", "podzol", "mycelium", "rooted_dirt"], to: "dirt_path", placeWhenEmpty: "dirt" },
  ];
  assert.deepEqual(MINECRAFT_BLUEPRINT_DESIGN_SPEC.inPlaceTransformations, transformations);
  assert.ok("inPlaceTransformations" in minecraftAdapterModule.blueprintDesign);
  assert.deepEqual(minecraftAdapterModule.blueprintDesign.inPlaceTransformations, transformations);
  const { nonSupportingLabels } = MINECRAFT_BLUEPRINT_DESIGN_SPEC;
  assert.ok(nonSupportingLabels);
  assert.ok("nonSupportingLabels" in minecraftAdapterModule.blueprintDesign);
  assert.deepEqual(minecraftAdapterModule.blueprintDesign.nonSupportingLabels, nonSupportingLabels);
  for (const label of [
    "empty", "air", "cave_air", "void_air", "grass", "tall_grass", "fern", "large_fern", "dead_bush", "vine",
    "dandelion", "poppy", "blue_orchid", "allium", "azure_bluet", "oxeye_daisy", "cornflower", "lily_of_the_valley",
    "sunflower", "lilac", "rose_bush", "peony", "snow", "oak_leaves", "spruce_leaves", "birch_leaves", "jungle_leaves",
    "acacia_leaves", "dark_oak_leaves", "mangrove_leaves", "cherry_leaves", "azalea_leaves", "flowering_azalea_leaves",
    "torch", "wall_torch", "water", "lava", "wheat", "carrots", "potatoes", "beetroots", "melon_stem", "pumpkin_stem",
  ]) assert.ok(nonSupportingLabels.includes(label), `missing ground-cover label ${label}`);
  for (const label of ["grass_block", "dirt", "stone", "snow_block", "oak_log"]) {
    assert.ok(!nonSupportingLabels.includes(label), `solid ground classified as cover: ${label}`);
  }
});

test("the Minecraft blueprint domain exposes only water and lava as fluid labels", () => {
  const spec = minecraftAdapterModule.blueprintDesign;
  assert.ok(spec && "fluidLabels" in spec, "missing Minecraft fluid labels");
  const { fluidLabels } = spec;
  assert.ok(Object.isFrozen(spec));
  assert.deepEqual(fluidLabels, ["water", "lava"]);
  assert.ok(Object.isFrozen(fluidLabels));
  for (const label of ["air", "wheat", "carrots", "stone", "dirt"]) {
    assert.equal(fluidLabels.includes(label), false, label);
  }
});

test("minecraft blueprint material equivalence uses canonical natural drops and reserves broader matches for subgrade", () => {
  const { equivalentMaterialGroups, subgradeMaterialGroup, inPlaceTransformations } = MINECRAFT_BLUEPRINT_DESIGN_SPEC;
  assert.ok(equivalentMaterialGroups, "missing material equivalence groups");
  assert.ok(subgradeMaterialGroup, "missing subgrade group");
  assert.equal(minecraftAdapterModule.blueprintDesign?.subgradeMaterialGroup, subgradeMaterialGroup);
  const groups = [
    { members: ["dirt", "grass_block", "coarse_dirt", "podzol", "mycelium", "rooted_dirt"], placeWith: "dirt" },
    { members: ["cobblestone", "stone", "andesite", "diorite", "granite", "tuff"], placeWith: "cobblestone" },
    { members: ["cobbled_deepslate", "deepslate"], placeWith: "cobbled_deepslate" },
  ];
  assert.deepEqual(equivalentMaterialGroups, groups);
  assert.deepEqual(subgradeMaterialGroup, {
    members: [...groups.flatMap(({ members }) => members), "netherrack", "blackstone", "basalt", "smooth_basalt",
      "sandstone", "red_sandstone", "end_stone"],
    placeWith: "dirt",
  });
  for (const block of ["sand", "red_sand", "gravel", ...(inPlaceTransformations ?? []).map(({ to }) => to)]) {
    assert.equal(subgradeMaterialGroup.members.includes(block), false, `${block} must remain distinct`);
  }
});

test("minecraftAdapterModule exposes the clearance labels for placed fixtures", () => {
  const { toleratedEmptyLabels } = MINECRAFT_BLUEPRINT_DESIGN_SPEC;
  assert.ok(toleratedEmptyLabels, "missing clearance labels");
  assert.ok(minecraftAdapterModule.blueprintDesign);
  assert.ok("toleratedEmptyLabels" in minecraftAdapterModule.blueprintDesign);
  assert.equal(minecraftAdapterModule.blueprintDesign.toleratedEmptyLabels, toleratedEmptyLabels);
  assert.ok(Object.isFrozen(toleratedEmptyLabels));

  const labels = new Set(toleratedEmptyLabels);
  assert.equal(labels.size, toleratedEmptyLabels.length, "duplicate clearance labels");
  for (const label of labels) {
    assert.match(label, /^[a-z][a-z0-9_]*$/, "clearance labels must be lowercase block IDs");
    assert.ok(!label.includes("empty"), `reserved clearance label: ${label}`);
  }
  const cases = [
    [true, [
      "chest", "trapped_chest", "barrel", "ender_chest", "white_shulker_box", "white_bed", "red_bed",
      "furnace", "blast_furnace", "smoker", "campfire", "crafting_table", "stonecutter", "smithing_table",
      "anvil", "enchanting_table", "brewing_stand", "lectern", "torch", "wall_torch", "lantern", "pink_candle",
      "white_carpet", "oak_sign", "oak_hanging_sign", "warped_wall_hanging_sign", "white_banner", "white_wall_banner",
      "ladder", "flower_pot", "potted_oak_sapling", "armor_stand", "cake", "turtle_egg", "dragon_egg",
      "piglin_wall_head", "oak_pressure_plate", "polished_blackstone_button", "lever",
      "wheat", "carrots", "potatoes", "beetroots", "melon_stem", "pumpkin_stem", "attached_melon_stem",
    ]],
    [false, [
      "empty", "air", "cave_air", "void_air", "water", "lava", "grass", "tall_grass", "oak_leaves",
      "dandelion", "snow", "dirt", "grass_block", "cobblestone", "stone", "oak_planks", "oak_log", "oak_stairs",
      "oak_slab", "oak_fence", "oak_door", "scaffolding", "white_wool",
    ]],
  ] as const;
  for (const [expected, examples] of cases) {
    for (const label of examples) assert.equal(labels.has(label), expected, label);
  }
});

test("the access prompt connects the lower approach and reserves clearance measured from each tread", () => {
  const { designPrompt } = MINECRAFT_BLUEPRINT_DESIGN_SPEC;
  assert.match(designPrompt, /lower perimeter ground.*siteBounds.*\|Δy\| <= 1/i);
  assert.match(designPrompt, /backfill.*approach-side pits.*>= 2 blocks.*higher ledge/i);
  assert.match(designPrompt, /tread.*expect: "empty".*y\+1 and y\+2.*y\+3.*full.block.*Δy=\+1/i);
  assert.match(designPrompt, /blueprint__plan.*pillar.*rubble.*misplaced.*clearing/i);
});

test("a raised portal needs a continuous approach with one-block steps and jump headroom", () => {
  const portal = { x: 102, y: 70, z: -264 };
  const siteBounds = { min: { x: 101, y: 66, z: -267 }, max: { x: 104, y: 73, z: -264 } };
  const frame = Array.from({ length: 4 }, (_, i) => [
    { x: 101 + i, y: 69, z: -264, expect: "obsidian" },
    { x: 101 + i, y: 73, z: -264, expect: "obsidian" },
  ]).flat().concat([70, 71, 72].flatMap((y) => [101, 104].map((x) => ({ x, y, z: -264, expect: "obsidian" }))));
  const portalBlocks = [102, 103].map((x) => ({ ...portal, x, expect: "nether_portal" }));
  const ground = [101, 102, 103, 104].flatMap((x) => [-267, -266, -265, -264]
    .filter((z) => z !== -266 || x === 102)
    .map((z) => survey({ x, y: 66, z }, "dirt")));
  const steps = [
    { x: 102, y: 67, z: -266, expect: "cobblestone" },
    { x: 102, y: 68, z: -265, expect: "cobblestone" },
  ];
  const ceiling = { x: 102, y: 69, z: -267, expect: "cobblestone" };
  const cases: readonly {
    title: string;
    approach: readonly SpatialBlueprintCell[];
    observations?: ReturnType<typeof survey>[];
    opening?: readonly SpatialBlueprintCell[];
    expected?: RegExp;
  }[] = [
    { title: "sheer jump from the pit", approach: [], expected: /\|Δy\| <= 1/ },
    { title: "planned low ceiling", approach: [...steps, ceiling], expected: /jump headroom.*y\+2/ },
    { title: "observed low ceiling", approach: steps, observations: [survey(ceiling, "cobblestone")], expected: /jump headroom.*y\+2/ },
    { title: "stepped cobblestone approach", approach: steps },
    { title: "unlit frame with an inaccessible opening", approach: [], opening: [], expected: /\|Δy\| <= 1/ },
    { title: "unlit frame with a stepped approach", approach: steps, opening: [] },
    { title: "planned clearance overrides an observed ceiling", approach: [...steps, { ...ceiling, expect: "empty" }],
      observations: [survey(ceiling, "cobblestone")] },
    { title: "stale observations cannot prove a blocked jump", approach: steps, observations: [survey(ceiling, "cobblestone", "stale")] },
    { title: "a stair under the lower stance needs no full-block jump", approach: [...steps, ceiling, { x: 102, y: 66, z: -267, expect: "stone_stairs" }] },
    ...["white_carpet", "ladder", "oak_wall_hanging_sign", "oak_fence_gate", "water", "chest", "oak_trapdoor"].map((expect) => ({
      title: `${expect} in the jump path`,
      approach: [...steps, { ...ceiling, expect }],
      expected: ["water", "chest", "oak_trapdoor"].includes(expect) ? /jump headroom.*y\+2/ : undefined,
    })),
    { title: "an open trapdoor clears the jump path", approach: [...steps, { ...ceiling, expect: "oak_trapdoor", properties: { open: true } }] },
  ];
  for (const { title, approach, observations = [], opening = portalBlocks, expected } of cases) {
    const errors = validateDesign({ title, siteBounds, cells: [...frame, ...opening, ...approach],
      observedCells: [...ground, ...observations] }).filter(({ severity }) => severity === "error");
    if (expected) {
      assert.deepEqual(errors.map(({ code, cell }) => [code, cell]), [["unreachable_access_threshold", portal]], title);
      assert.match(errors[0].message, /\(102,70,-264\).*entry ground y=66/, title);
      assert.match(errors[0].message, expected, title);
    } else {
      assert.deepEqual(errors, [], title);
    }
  }
});

test("a rear ledge reaches the doorway but cannot hide a broken lower portal approach", () => {
  const siteBounds = { min: { x: 0, y: 65, z: 0 }, max: { x: 4, y: 73, z: 5 } };
  const portal = { x: 2, y: 70, z: 4 };
  const thresholds = [
    { ...portal, y: 69, expect: "obsidian" }, { ...portal, expect: "nether_portal" },
    { x: 3, y: 69, z: 5, expect: "oak_planks" }, { x: 3, y: 70, z: 5, expect: "oak_door", properties: { facing: "west" } },
  ];
  const observedCells = [
    survey({ x: 0, y: 66, z: 0 }, "stone"),
    survey({ x: 2, y: 65, z: 0 }, "dirt"), survey({ x: 2, y: 65, z: 1 }, "dirt"),
    survey({ x: 2, y: 69, z: 5 }, "stone"),
  ];
  const lower = { x: 2, y: 66, z: 1, expect: "cobblestone" };
  const middle = { x: 2, y: 67, z: 2, expect: "cobblestone" };
  const upper = { x: 2, y: 68, z: 3, expect: "cobblestone" };
  for (const [title, approach, reason] of [
    ["ramp ends two blocks above the apron", [middle, upper], /\|Δy\| <= 1/],
    ["middle tread is missing", [lower, upper], /\|Δy\| <= 1/],
    ["rubble blocks the jump from the apron", [lower, middle, upper, { x: 2, y: 68, z: 0, expect: "stone" }], /jump headroom.*y\+2/],
    ["continuous ramp from the apron", [lower, middle, upper], undefined],
    ["rear access with no planned lower footing", [], undefined],
    ["a solid outside the site does not declare a lower landing", [{ ...lower, x: -1 }], undefined],
    ["water below the sill is not a landing", [{ ...lower, expect: "water" }], undefined],
  ] as const) {
    const errors = validateDesign({ title, cells: [...thresholds, ...approach], siteBounds, observedCells })
      .filter(({ code }) => code === "unreachable_access_threshold");
    assert.deepEqual(errors.map(({ severity, cell }) => [severity, cell]), reason ? [["error", portal]] : [], title);
    if (reason) {
      assert.match(errors[0].message, /Portal opening.*entry ground y=65, 66\./, title);
      assert.match(errors[0].message, reason, title);
    }
  }
});

test("crop clearance beside a raised gate does not declare a portal approach tread", () => {
  const siteBounds = { min: { x: 0, y: 65, z: 0 }, max: { x: 6, y: 73, z: 6 } };
  const plot = { x: 2, y: 65, z: 2 };
  const portal = { x: 4, y: 70, z: 5 };
  const observedCells = [
    survey({ x: 0, y: 65, z: 2 }, "dirt"), survey({ x: 2, y: 65, z: 3 }, "water"),
    survey({ x: 3, y: 66, z: 2 }, "stone"), survey({ x: 4, y: 69, z: 6 }, "stone"),
    survey({ ...portal, y: 69 }, "obsidian"), survey(portal, "nether_portal"),
  ];
  for (const [material, expected] of [
    ["farmland", []],
    ["soul_sand", []],
    ["cobblestone", [
      ["incomplete_step_clearance", { ...plot, y: 67 }], ["incomplete_step_clearance", { ...plot, y: 68 }],
      ["unreachable_access_threshold", portal],
    ]],
  ] as const) {
    const cells = [
      { ...plot, expect: material }, { ...plot, y: 66, expect: "empty" },
      { x: 3, y: 67, z: 2, expect: "oak_fence_gate", properties: { open: true } },
    ];
    const errors = validateDesign({ title: material, cells, siteBounds, observedCells }).filter(({ severity }) => severity === "error");
    assert.deepEqual(errors.map(({ code, cell }) => [code, cell]), expected, material);
  }
});

test("a natural portal approach can start one block above the lowest entry ground", () => {
  const siteBounds = { min: { x: 0, y: 65, z: 0 }, max: { x: 8, y: 72, z: 7 } };
  const portal = { x: 4, y: 70, z: 3 };
  const observedCells = [
    survey({ x: 0, y: 65, z: 6 }, "dirt"),
    survey({ x: 4, y: 67, z: 1 }, "stone"), survey({ x: 4, y: 68, z: 2 }, "stone"),
    survey({ ...portal, y: 69 }, "obsidian"), survey(portal, "nether_portal"),
  ];
  for (const [title, apron, expected] of [
    ["only the intermediate ledge connects", [], [portal]],
    ["the upper edge of the low band connects", [survey({ x: 4, y: 66, z: 0 }, "dirt")], []],
  ] as const) {
    const errors = validateDesign({ title, siteBounds, cells: [], observedCells: [...observedCells, ...apron] });
    assert.deepEqual(errors.map(({ code, cell }) => [code, cell]), expected.map((cell) => ["unreachable_access_threshold", cell]), title);
  }
});

test("a cliff descending to the portal cannot mask a disconnected lower entry", () => {
  const siteBounds = { min: { x: 0, y: 65, z: 0 }, max: { x: 8, y: 74, z: 8 } };
  const portal = { x: 4, y: 70, z: 4 };
  const observedCells = [
    survey({ x: 0, y: 65, z: 4 }, "dirt"), survey({ x: 4, y: 71, z: 1 }, "stone"),
    survey({ x: 4, y: 70, z: 2 }, "stone"), survey({ x: 4, y: 69, z: 3 }, "stone"),
    survey({ ...portal, y: 69 }, "obsidian"), survey(portal, "nether_portal"),
  ];
  for (const [title, approach, blocked] of [
    ["the cliff entry stands two blocks above the opening", [], true],
    ["an entry stands one block below the opening", [survey({ x: 3, y: 68, z: 1 }, "stone")], false],
    ["an entry stands one block above the opening", [survey({ x: 3, y: 70, z: 1 }, "stone")], false],
    ["the lower ground connects by its own steps", [
      survey({ x: 1, y: 66, z: 4 }, "stone"), survey({ x: 2, y: 67, z: 4 }, "stone"), survey({ x: 3, y: 68, z: 4 }, "stone"),
    ], false],
  ] as const) {
    const issues = validateDesign({ title, cells: [], siteBounds, observedCells: [...observedCells, ...approach] });
    assert.deepEqual(issues.map(({ code, severity, cell }) => [code, severity, cell]),
      blocked ? [["unreachable_access_threshold", "error", portal]] : [], title);
    if (blocked) assert.match(issues[0].message, /entry ground y=65\..*\|Δy\| <= 1/, title);
  }
});

test("partial tread declarations reserve standing clearance and full-block jump headroom", () => {
  const foot = { x: 2, y: 66, z: -264 };
  const upper = { x: 2, y: 67, z: -265 };
  const ankle = { ...foot, y: 67, expect: "empty" };
  const head = { ...foot, y: 68 };
  const jump = { ...foot, y: 69 };
  const upperHead = { ...upper, y: 69 };
  const body = [{ ...head, expect: "empty" }, { ...upperHead, expect: "empty" }];
  const siteBounds = { min: { x: 0, y: 65, z: -267 }, max: { x: 4, y: 72, z: -262 } };
  const observedCells = [survey(foot, "cobblestone"), survey(head, "air"), survey(jump, "cobblestone")];
  for (const [title, tread, clearance, expected] of [
    ["one empty cell above each tread", "cobblestone", [], [head, jump, upperHead]],
    ["declared standing room under surveyed rubble", "cobblestone", body, [jump]],
    ["a planned solid in the jump cell", "cobblestone", [...body, { ...jump, expect: "stone" }], [jump]],
    ["the rubble is reserved for clearing", "cobblestone", [...body, { ...jump, expect: "empty" }], []],
    ["explicitly walk-passable head and jump cells", "cobblestone", [
      { ...head, expect: "wall_torch" }, { ...jump, expect: "air" }, { ...upperHead, expect: "empty" },
    ], []],
    ["stair needs standing room only", "stone_stairs", body, []],
    ["slab needs standing room only", "stone_slab", body, []],
  ] as const) {
    const cells = [{ ...foot, expect: tread }, ankle, { ...upper, expect: "cobblestone" },
      { ...upper, y: 68, expect: "empty" }, ...clearance];
    const errors = validateDesign({ title, siteBounds, cells, observedCells }).filter(({ code }) => code === "incomplete_step_clearance");
    assert.deepEqual(errors.map(({ severity, cell }) => [severity, cell]), expected.map((cell) => ["error", cell]), title);
    for (const error of errors) {
      assert.match(error.message, /"empty".*y\+1/, title);
      assert.match(error.message, error.cell?.z === jump.z && error.cell.y === jump.y ? /y\+3.*jump/i : /y\+2.*body/i, title);
    }
  }
});

test("step clearance applies to planned cardinal treads within the declared height", () => {
  const foot = { x: 0, y: 66, z: 0, expect: "cobblestone" };
  const ankle = { ...foot, y: 67, expect: "empty" };
  const upper = { ...foot, x: 1, y: 67 };
  const bounds = { min: { x: 0, y: 65, z: 0 }, max: { x: 2, y: 68, z: 1 } };
  for (const [title, cells, observedCells, siteBounds, missingY] of [
    ["plan alone defines the climb", [foot, ankle, upper], [], undefined, [68, 69]],
    ["only the standing head cell fits inside the site", [foot, ankle, upper], [], bounds, [68]],
    ["upper landing at the height limit", [foot, upper, { ...upper, y: 68, expect: "empty" }], [], bounds, []],
    ["a surveyed step adjoins the tread", [foot, ankle], [survey(upper, "stone")], bounds, [68]],
    ["empty space over survey-only ground", [ankle, upper], [survey(foot, "dirt")], bounds, []],
    ["flat floor with a diagonal rise", [foot, ankle, { ...upper, y: 66 }, { ...upper, z: 1 }], [], bounds, []],
    ["the tread has no standing headroom", [foot, ankle, upper, { ...foot, y: 68 }], [], bounds, []],
    ["the neighboring step has no standing headroom", [foot, ankle, upper, { ...upper, y: 69 }], [], bounds, []],
    ["geometry alone declares no empty corridor", [foot, upper], [], bounds, []],
  ] as const) {
    const errors = validateDesign({ title, cells, observedCells, siteBounds }).filter(({ code }) => code === "incomplete_step_clearance");
    assert.deepEqual(errors.map(({ cell }) => cell), missingY.map((y) => ({ x: 0, y, z: 0 })), title);
  }
});

test("each surviving observed portal needs a reachable base cell, with a surveyed approach allowed around the site edge", () => {
  const siteBounds = { min: { x: 0, y: 65, z: 0 }, max: { x: 8, y: 73, z: 8 } };
  const second = { x: 7, y: 70, z: 7 };
  const firstOpening = [{ x: 0, y: 68, z: 0 }, { x: 0, y: 68, z: 1 }];
  const observedCells = [
    ...[...firstOpening, second].flatMap((cell) => [survey(cell, "nether_portal"), survey({ ...cell, y: cell.y - 1 }, "obsidian")]),
    survey({ x: -1, y: 66, z: 0 }, "stone"),
    survey({ x: -1, y: 65, z: -1 }, "stone"),
  ];
  for (const [title, cells, expected] of [
    ["reach only the first opening", [], [second]],
    ["the plan removes the second opening", [{ ...second, expect: "empty" }], []],
  ] as const) {
    const errors = validateDesign({ title, cells, siteBounds, observedCells }).filter(({ code }) => code === "unreachable_access_threshold");
    assert.deepEqual(errors.map(({ cell }) => cell), expected, title);
  }
});

test("one reachable exterior doorway suffices and only root phases contribute interior entry stances", () => {
  const siteBounds = { min: { x: 0, y: 65, z: 0 }, max: { x: 8, y: 73, z: 8 } };
  const vantage = { x: 3, y: 66, z: 4 };
  const eastDoor = { x: 5, y: 68, z: 4 };
  const southDoor = { x: 3, y: 68, z: 7 };
  const doors = [
    { ...eastDoor, expect: "oak_door", properties: { facing: "west", half: "lower" } },
    { ...southDoor, expect: "oak_door", properties: { facing: "north", half: "lower" } },
  ];
  const floor = doors.map((door) => ({ x: door.x, y: door.y - 1, z: door.z, expect: "cobblestone" }));
  const step = { x: 4, y: 66, z: 4, expect: "cobblestone" };
  const observedCells = [survey({ ...vantage, y: 65 }, "dirt")];
  for (const [title, dependsOn, approach, expected] of [
    ["grounded root phase with no path", [], [], [eastDoor]],
    ["later-phase vantage does not seed access", ["earlier"], [], []],
    ["only the east doorway is reached", [], [step], []],
  ] as const) {
    const cells = [...floor, ...doors, ...approach];
    const phases = [{ phaseId: "work", title, cells, dependsOn, suggestedVantage: vantage }];
    const errors = validateDesign({ title, cells, phases, siteBounds, observedCells }).filter(({ code }) => code === "unreachable_access_threshold");
    assert.deepEqual(errors.map(({ cell }) => cell), expected, title);
  }
});

test("minecraft blueprint static validator catches unhydrated farmland, blocked headroom, and missing farmland under crops", () => {
  const validate = MINECRAFT_BLUEPRINT_DESIGN_SPEC.validateDesign!;

  // 1. Hydrated 3x3 farm with central water + wheat above passes with 0 errors.
  const validCells = [
    { x: 0, y: 71, z: 0, expect: "water" },
    { x: 1, y: 71, z: 0, expect: "farmland" },
    { x: 1, y: 72, z: 0, expect: "wheat" },
    { x: -1, y: 71, z: 0, expect: "farmland" },
    { x: 0, y: 71, z: 1, expect: "farmland" },
    { x: 0, y: 71, z: -1, expect: "farmland" },
  ];
  const validIssues = validate({
    title: "Small irrigated farm",
    cells: validCells,
    phases: [
      farmPhase("p1_water", validCells.filter(({ expect }) => expect === "water")),
      farmPhase("p2_till", validCells.filter(({ expect }) => expect === "farmland"), ["p1_water"]),
      farmPhase("p3_crops", validCells.filter(({ expect }) => expect === "wheat"), ["p2_till"]),
    ],
  });
  assert.equal(validIssues.filter((i) => i.severity === "error").length, 0);

  // 2. Dry farmland without water within 4 blocks fails with unhydrated_farmland.
  const dryIssues = validate({
    title: "Dry farm",
    cells: [
      { x: 0, y: 71, z: 0, expect: "farmland" },
      { x: 1, y: 71, z: 0, expect: "farmland" },
    ],
  });
  assert.ok(dryIssues.some((i) => i.code === "unhydrated_farmland" && i.severity === "error"));

  // 3. Farmland hydrated by already-observed natural shoreline water passes!
  const shoreIssues = validate({
    title: "Shoreline farm",
    cells: [{ x: 2, y: 62, z: 0, expect: "farmland" }],
    observedCells: [
      { x: 0, y: 62, z: 0, status: "observed", actual: "water", empty: false },
    ],
  });
  assert.equal(shoreIssues.filter((i) => i.severity === "error").length, 0);

  // 4. Solid block directly above farmland fails with farmland_blocked_above.
  const blockedIssues = validate({
    title: "Covered farm",
    cells: [
      { x: 0, y: 71, z: 0, expect: "water" },
      { x: 1, y: 71, z: 0, expect: "farmland" },
      { x: 1, y: 72, z: 0, expect: "cobblestone" },
    ],
  });
  assert.ok(blockedIssues.some((i) => i.code === "farmland_blocked_above" && i.severity === "error"));

  // 5. Wheat declared without farmland underneath fails with crop_missing_farmland.
  const cropIssues = validate({
    title: "Floating wheat",
    cells: [
      { x: 0, y: 71, z: 0, expect: "dirt" },
      { x: 0, y: 72, z: 0, expect: "wheat" },
    ],
  });
  assert.ok(cropIssues.some((i) => i.code === "crop_missing_farmland" && i.severity === "error"));

  // 6. Water bordering observed air emits fluid_may_spill warning (not hard error).
  const spillIssues = validate({
    title: "Open water",
    cells: [{ x: 0, y: 71, z: 0, expect: "water" }],
    observedCells: [
      { x: 1, y: 71, z: 0, status: "observed", actual: "empty", empty: true },
    ],
  });
  assert.ok(spillIssues.some((i) => i.code === "fluid_may_spill" && i.severity === "warning"));
});

test("a recessed 9 by 9 farm uses existing ground to contain water before tilling", () => {
  const water = { x: 0, y: 70, z: 0, expect: "water" };
  const axis = [-4, -3, -2, -1, 0, 1, 2, 3, 4];
  const farmland = axis.flatMap((x) => axis.filter((z) => x !== 0 || z !== 0)
    .map((z) => ({ x, y: 70, z, expect: "farmland" })));
  const crops = farmland.map((cell) => ({ ...cell, y: 71, expect: "wheat" }));
  const phases = [
    farmPhase("p1_water", [water]),
    farmPhase("p2_till", farmland, ["p1_water"]),
    farmPhase("p3_crops", crops, ["p2_till"]),
  ];
  const observedCells = [
    survey({ x: 0, y: 70, z: 0 }, "grass_block"),
    ...[water, ...farmland].map(({ x, z }) => survey({ x, y: 69, z }, "dirt")),
    ...farmland.map(({ x, y, z }) => survey({ x, y, z }, (x + z) % 2 === 0 ? "dirt" : "grass_block")),
  ];
  assert.deepEqual(validateDesign({
    title: "Recessed farm", cells: [water, ...farmland, ...crops], phases, observedCells,
  }), []);
});

test("a recessed four-quadrant farm can backfill its soil rim before irrigation and till it afterward", () => {
  const water = { x: 0, y: 64, z: 0 };
  const suggestedVantage = { x: 0, y: 65, z: -2 };
  const west = { x: -1, y: 64, z: 0 };
  const east = { x: 1, y: 64, z: 0 };
  const bottom = { x: 0, y: 63, z: 0 };
  const axis = [-4, -3, -2, -1, 0, 1, 2, 3, 4];
  const surface = axis.flatMap((x) => axis.map((z) => ({ x, y: 64, z })));
  const field = surface.filter(({ x, z }) => (x !== 0 && z !== 0) || Math.abs(x) + Math.abs(z) === 1);
  const clearing = { x: -2, y: 65, z: -2, expect: "empty" };
  const fence = axis.map((x) => ({ x, y: 65, z: 5, expect: "oak_fence" }));
  const cases = [
    ["two gaps in the soil rim", "farmland", "air", "tall_grass", false, false, "water_rim_backfill_before_pour", "warning", "(-1,64,0)"],
    ["tall grass in the soil rim", "farmland", "tall_grass", "dirt", false, false, "water_rim_backfill_before_pour", "warning", "(-1,64,0)"],
    ["late cobblestone over air", "cobblestone", "air", "dirt", false, false, "farm_phase_order", "error", "(-1,64,0)"],
    ["soil explicitly cleared before water", "farmland", "dirt", "dirt", true, false, "farm_phase_order", "error", "(-1,64,0)"],
    ["late farmland beneath water", "farmland", "dirt", "dirt", false, true, "farm_phase_order", "error", "(0,63,0)"],
  ] as const;
  for (const [title, westBlock, westCover, eastCover, clearWest, tillBottom, code, severity, rim] of cases) {
    const till = field.filter(({ x, z }) => westBlock === "farmland" || x !== west.x || z !== west.z)
      .map((cell) => ({ ...cell, expect: "farmland" }));
    if (tillBottom) till.push({ ...bottom, expect: "farmland" });
    const cleared = clearWest ? [clearing, { ...west, expect: "empty" }] : [clearing];
    const lateSolids = westBlock === "cobblestone" ? [...fence, { ...west, expect: westBlock }] : fence;
    const issues = validateDesign({
      title,
      cells: [...cleared, { ...water, expect: "water" }, ...till, ...lateSolids],
      phases: [
        farmPhase("p1_clear_level", cleared),
        { ...farmPhase("p2_water", [water]), suggestedVantage },
        farmPhase("p3_till", till, ["p2_water"]),
        farmPhase("p4_fence", lateSolids, ["p3_till"]),
      ],
      observedCells: [
        ...surface.map((cell) => survey(cell,
          cell.z === 0 && cell.x === west.x ? westCover : cell.z === 0 && cell.x === east.x ? eastCover : "dirt")),
        ...surface.map(({ x, z }) => survey({ x, y: 63, z }, tillBottom && x === 0 && z === 0 ? "air" : "dirt")),
        survey({ ...bottom, y: 62 }, "dirt"),
        ...fence.map(({ x, z }) => survey({ x, y: 64, z }, "dirt")),
      ],
    });
    const relevant = issues.filter((issue) => issue.severity === "error" || issue.code === "water_rim_backfill_before_pour");
    const expected = [
      ...(tillBottom ? [["farmland_blocked_above", "error", water]] : []),
      [code, severity, water],
    ];
    assert.deepEqual(relevant.map((issue) => [issue.code, issue.severity, issue.cell]), expected, title);
    const diagnostic = relevant.at(-1)!;
    assert.ok(diagnostic.message.includes(rim), title);
    assert.match(diagnostic.message, severity === "warning" ? /dirt.*before pouring/ : /containment.*in or before.*water phase/, title);
  }
});

test("farm phases enforce both execution rank and transitive dependencies", () => {
  const source = { x: 0, y: 70, z: 0 };
  const soil = { x: 1, y: 70, z: 0 };
  const plant = { x: 1, y: 71, z: 0 };
  const water = farmPhase("water", [source]);
  const till = farmPhase("till", [soil]);
  const crop = farmPhase("crop", [plant]);
  const tillAfterWater = { ...till, dependsOn: ["water"] };
  const cropAfterTill = { ...crop, dependsOn: ["till"] };
  const cases = [
    ["omitted phases", undefined, []],
    ["empty phases", [], []],
    ["ordered phases without dependencies", [water, till, crop], []],
    ["dependencies override route list order", [cropAfterTill, tillAfterWater, water], []],
    ["transitive water dependency", [cropAfterTill, { ...till, dependsOn: ["access"] }, farmPhase("access", [], ["water"]), water], []],
    ["fall back to the first remaining blocked phase", [{ ...water, dependsOn: ["missing"] }, cropAfterTill, tillAfterWater], []],
    ["fallback can run planting before its dependency", [cropAfterTill, { ...water, dependsOn: ["missing"] }, tillAfterWater], [plant]],
    ["cycle without a water dependency fails", [water, { ...till, dependsOn: ["crop"] }, cropAfterTill], [soil]],
    ["water shares the tilling phase", [farmPhase("till", [source, soil]), cropAfterTill], [soil]],
    ["water follows tilling", [till, water, crop], [soil]],
    ["water depends on tilling", [{ ...water, dependsOn: ["till"] }, till, cropAfterTill], [soil]],
    ["tilling misses the water dependency", [water, till, cropAfterTill], [soil]],
    ["tilling is unscheduled", [water, crop], [soil, plant]],
    ["water is unscheduled", [till, crop], [soil]],
    ["wheat shares the tilling phase", [water, farmPhase("till", [soil, plant], ["water"])], [plant]],
    ["carrots precede tilling", [water, crop, till], [plant], "carrots"],
    ["planting misses the tilling dependency", [water, tillAfterWater, crop], [plant]],
    ["planting is unscheduled", [water, till], [plant]],
  ] as const;
  for (const [title, phases, offending, cropLabel = "wheat"] of cases) {
    const cells = [
      { ...source, expect: "water" },
      { ...soil, expect: "farmland" },
      { ...plant, expect: cropLabel },
    ];
    const errors = validateDesign({ title, cells, phases }).filter(({ severity }) => severity === "error");
    assert.deepEqual(errors.map(({ code, cell }) => [code, cell]),
      offending.map((cell) => ["farm_phase_order", cell]), title);
    for (const { cell, message } of errors) {
      assert.match(message, cell?.y === 70 ? /earlier phase.*water phase.*dependsOn/ : /later phase.*dependsOn.*tilling/, title);
    }
  }
});

test("observed irrigation and observed farmland can satisfy construction prerequisites", () => {
  const shore = { x: 0, y: 70, z: 0 };
  const soil = { x: 2, y: 70, z: 0 };
  const plant = { x: 2, y: 71, z: 0 };
  const replacementSource = { x: 4, y: 70, z: 0 };
  const field = [{ ...soil, expect: "farmland" }, { ...plant, expect: "wheat" }];
  const newWater = { ...replacementSource, expect: "water" };
  const fillShore = { ...shore, expect: "dirt" };
  const p1 = farmPhase("till", [soil]);
  const p2 = farmPhase("crops", [plant], ["till"]);
  const laterWater = farmPhase("water", [replacementSource], ["till"]);
  const cases = [
    ["shoreline farm", field, [p1, p2], [survey(shore, "water")], []],
    ["unscheduled tilling still has observed water", [field[0]], [farmPhase("access", [])], [survey(shore, "water")], []],
    ["existing water also declared as a later target", [...field, { ...shore, expect: "water" }], [p1, p2, farmPhase("water", [shore])], [survey(shore, "water")], []],
    ["shore is filled during tilling, with no replacement irrigation", [...field, fillShore],
      [farmPhase("till", [soil, shore]), p2], [survey(shore, "water")], ["unhydrated_farmland"]],
    ["shore is filled during tilling, with replacement irrigation too late", [...field, fillShore, newWater],
      [farmPhase("till", [soil, shore]), p2, laterWater], [survey(shore, "water")], ["farm_phase_order"]],
    ["shore is filled after tilling", [...field, fillShore, newWater],
      [p1, p2, laterWater, farmPhase("fill", [shore], ["water"])], [survey(shore, "water")], []],
    ["shore water is out of irrigation range", [...field, newWater],
      [p1, p2, laterWater], [survey({ ...shore, x: -3 }, "water")], ["farm_phase_order"]],
    ["planting directly on observed farmland", [field[1]], [farmPhase("crops", [plant])], [survey(soil, "farmland")], []],
  ] as const;
  for (const [title, cells, phases, observedCells, expected] of cases) {
    const errors = validateDesign({ title, cells, phases, observedCells }).filter(({ severity }) => severity === "error");
    assert.deepEqual(errors.map(({ code }) => code), expected, title);
    for (const { cell } of errors) assert.deepEqual(cell, soil, title);
  }
});

test("planned basin containment must be solid when the water phase runs", () => {
  const source = { x: 0, y: 70, z: 0 };
  const rim = { x: 1, y: 70, z: 0 };
  const bottom = { x: 0, y: 69, z: 0 };
  const water = farmPhase("water", [source]);
  const wall = farmPhase("rim", [rim]);
  const footing = farmPhase("floor", [bottom]);
  const cases = [
    ["late rim over a surveyed gap", rim, [water, wall], "air", true],
    ["early rim over a surveyed gap", rim, [wall, water], "air", false],
    ["same-phase rim over a surveyed gap", rim, [farmPhase("water", [source, rim])], "air", false],
    ["water depends on its rim even when listed first", rim, [{ ...water, dependsOn: ["rim"] }, wall], "air", false],
    ["late rim on existing ground", rim, [water, wall], "dirt", false],
    ["late rim on unsurveyed ground", rim, [water, wall], undefined, false],
    ["late floor over a surveyed gap", bottom, [water, footing], "air", true],
    ["early floor over a surveyed gap", bottom, [footing, water], "air", false],
    ["late rim after existing ground is cleared", rim, [farmPhase("clear", [rim]), water, wall], "dirt", true, "empty"],
    ["proposed later clearance leaves existing ground during watering", rim, [water, farmPhase("clear", [rim]), wall], "dirt", false, "empty"],
    ["repeated rim placement can contain water from its first phase", rim, [wall, water, farmPhase("repeat", [rim])], "air", false],
  ] as const;
  for (const [title, containment, phases, actual, late, cleared] of cases) {
    const cells = [
      ...(cleared ? [{ ...containment, expect: cleared }] : []),
      { ...source, expect: "water" },
      { ...containment, expect: "cobblestone" },
    ];
    const observedCells = actual ? [survey(containment, actual)] : [];
    const errors = validateDesign({ title, cells, phases, observedCells }).filter(({ severity }) => severity === "error");
    assert.deepEqual(errors.map(({ code, cell }) => [code, cell]), late ? [["farm_phase_order", source]] : [], title);
    if (late) assert.match(errors[0].message, /containment.*in or before.*water phase/, title);
  }
});

test("door headroom reserves the upper cell of a two-block door", () => {
  const lower = { x: -2, y: 70, z: 5 };
  const upper = { x: -2, y: 71, z: 5 };
  const lintel = { x: -2, y: 72, z: 5, expect: "stone_bricks" };
  const stone = { status: "observed", actual: "stone", empty: false };
  const cases = [
    ["wall over a lower door", "oak_door", { expect: "cobblestone" }, true],
    ["different door above", "iron_door", { expect: "spruce_door", properties: { half: "upper" } }, true],
    ["stacked door with unspecified half", "oak_door", { expect: "oak_door" }, true],
    ["stacked lower door", "oak_door", { expect: "oak_door", properties: { half: "lower" } }, true],
    ["different lower door above", "iron_door", { expect: "spruce_door", properties: { half: "lower" } }, true],
    ["declared clearance replaces observed stone", "oak_door", { expect: "empty" }, false, stone],
    ["matching upper half replaces observed stone below lintel", "oak_door", { expect: "oak_door", properties: { half: "upper" } }, false, stone],
    ["upper cell unspecified", "spruce_door", undefined, false],
    ["undeclared upper cell contains stone", "oak_door", undefined, true, stone],
    ["stale stone at the upper cell", "oak_door", undefined, false, { ...stone, status: "stale" }],
    ["unread upper cell", "oak_door", undefined, false, { status: "unobserved", actual: null, empty: false }],
    ["observed air at the upper cell", "oak_door", undefined, false, { ...stone, actual: "air", empty: true }],
    ["observed tall grass at the upper cell", "oak_door", undefined, false, { ...stone, actual: "tall_grass" }],
    ["observed canopy still occupies the upper cell", "oak_door", undefined, true, { ...stone, actual: "oak_leaves" }],
    ["observed matching door at the upper cell", "oak_door", undefined, false, { ...stone, actual: "oak_door" }],
    ["observed upper cell without a block label", "oak_door", undefined, false, { ...stone, actual: null }],
    ["single-cell trapdoor", "oak_trapdoor", { expect: "cobblestone" }, false],
    ["single-cell gate", "oak_fence_gate", { expect: "cobblestone" }, false],
  ] as const;

  for (const [title, expect, head, blocked, observation] of cases) {
    const issues = MINECRAFT_BLUEPRINT_DESIGN_SPEC.validateDesign!({
      title,
      cells: [lintel, ...(head ? [{ ...upper, ...head }] : []), { ...lower, expect }],
      observedCells: observation ? [{ ...upper, ...observation }] : [],
    });
    const errors = issues.filter((issue) => issue.code === "door_headroom_blocked");
    assert.deepEqual(
      errors.map(({ severity, cell }) => ({ severity, cell })),
      blocked ? [{ severity: "error", cell: upper }] : [],
      title,
    );
    if (blocked) {
      assert.match(errors[0].message, /\(-2,70,5\).*\(-2,71,5\)/, title);
      assert.ok(errors[0].message.includes(`"${expect}"`), title);
      const blocker = head ? `"${head.expect}"` : `observed "${observation.actual}" at (-2,71,5)`;
      assert.ok(errors[0].message.includes(blocker), title);
      assert.match(errors[0].message, /"empty".*upper.*lintel.*y\+2/i, title);
    }
  }
});

test("farmland, water and lower door sills require solid footing at the cell directly below", () => {
  const at = { x: -2, y: 66, z: 5 };
  const below = { x: -2, y: 65, z: 5 };
  const cases = [
    ["observed air", survey(below, "air"), undefined, true],
    ["observed without a label", survey(below, null), undefined, true],
    ["observed grass", survey(below, "grass"), undefined, true],
    ["observed canopy", survey(below, "oak_leaves"), undefined, true],
    ["observed snow layer", survey(below, "snow"), undefined, true],
    ["observed water", survey(below, "water"), undefined, true],
    ["grass block footing", survey(below, "grass_block"), undefined, false],
    ["stale water", survey(below, "water", "stale"), undefined, false],
    ["unread air", survey(below, "air", "unobserved"), undefined, false],
    ["unsurveyed", undefined, undefined, false],
    ["planned solid over observed water", survey(below, "water"), "dirt", false],
    ["planned flower replaces observed solid", survey(below, "stone"), "poppy", true],
    ["planned clearance on unsurveyed terrain", undefined, "empty", true],
  ] as const;
  for (const fixture of [
    { expect: "farmland" }, { expect: "water" }, { expect: "iron_door" },
    { expect: "oak_door", properties: { half: "lower" } },
  ]) {
    for (const [label, observed, fill, pit] of cases) {
      const title = `${fixture.expect} on ${label}`;
      const issues = terrainIssues({
        title,
        cells: [{ ...at, ...fixture }, ...(fill ? [{ ...below, expect: fill }] : [])],
        observedCells: observed ? [observed] : [],
      });
      assert.deepEqual(issues.map(({ code, severity, cell }) => [code, severity, cell]),
        pit ? [["unfilled_terrain_pit", "error", below]] : [], title);
      if (pit) assert.match(issues[0].message, /backfill.*\(-2,65,5\).*solid ground.*p1_clear_level/i, title);
    }
  }
  for (const fixture of [{ expect: "oak_door", properties: { half: "upper" } }, { expect: "oak_trapdoor" }]) {
    assert.deepEqual(terrainIssues({ title: fixture.expect, cells: [{ ...at, ...fixture }], observedCells: [survey(below, "air")] }), []);
  }
  const wetField = terrainIssues({
    title: "One unsupported farmland cell at an established ground course",
    cells: [{ ...at, expect: "farmland" }, { x: -1, y: 66, z: 5, expect: "farmland" }, { x: 0, y: 66, z: 5, expect: "water" }],
    observedCells: [survey(below, "air"), survey({ x: -1, y: 65, z: 5 }, "dirt")],
  });
  assert.deepEqual(wetField.map(({ code, severity, cell }) => [code, severity, cell]), [["unfilled_terrain_pit", "error", below]]);
});

test("ground-course foundations and floors are backfilled to the observed bottom of each pit", () => {
  const wall = { x: -4, y: 66, z: 2, expect: "stone_bricks" };
  const floor = { x: -3, y: 66, z: 2, expect: "oak_planks" };
  const upper = { x: -3, y: 65, z: 2 };
  const lower = { x: -3, y: 64, z: 2 };
  const solidLip = survey({ x: -4, y: 65, z: 2 }, "grass_block");
  const floorOfPit = survey({ x: -3, y: 63, z: 2 }, "stone");
  const dirt = { ...upper, expect: "dirt" };
  const cobble = { ...lower, expect: "cobblestone" };
  const shallow = [survey(upper, "air"), survey(lower, "stone")];
  const deep = [survey(upper, "air"), survey(lower, "air"), floorOfPit];
  const cases = [
    ["floor bridges a shallow pit", shallow, [], solidLip, upper],
    ["shallow pit filled", shallow, [dirt], solidLip, undefined],
    ["floor bridges a deep pit", deep, [], solidLip, upper],
    ["fill stops above the bottom", deep, [dirt], solidLip, lower],
    ["bottom fill leaves observed air below the floor", deep, [cobble], solidLip, upper],
    ["bottom fill leaves an observed canopy layer", [floorOfPit, survey(upper, "oak_leaves")], [cobble], solidLip, upper],
    ["middle layer explicitly cleared", [floorOfPit, survey(upper, "stone")], [cobble, { ...upper, expect: "empty" }], solidLip, upper],
    ["middle layer planned as tall grass", [floorOfPit], [cobble, { ...upper, expect: "tall_grass" }], solidLip, upper],
    ["middle layer already solid", [floorOfPit, survey(upper, "stone")], [cobble], solidLip, undefined],
    ["middle layer unsurveyed", [floorOfPit], [cobble], solidLip, undefined],
    ["middle layer stale", [floorOfPit, survey(upper, "water", "stale")], [cobble], solidLip, undefined],
    ["fill reaches the bottom", deep, [cobble, dirt], solidLip, undefined],
    ["flowers under the floor", [survey(upper, "dandelion")], [], solidLip, upper],
    ["unread bottom under the fill", [survey(lower, "air", "unobserved")], [dirt], solidLip, undefined],
    ["stale water under the floor", [survey(upper, "water", "stale")], [], solidLip, undefined],
    ["stale ground cannot establish the course", deep, [], { ...solidLip, status: "stale" }, undefined],
    ["canopy cannot establish the course", deep, [], { ...solidLip, actual: "oak_leaves" }, undefined],
  ] as const;
  for (const [title, observations, fill, lip, expected] of cases) {
    const issues = terrainIssues({
      title, cells: [floor, wall, ...fill], observedCells: [lip, ...observations],
      phases: [
        { phaseId: "p1_clear_level", title: "Backfill", cells: fill },
        { phaseId: "shell", title: "Floor and walls", cells: [wall, floor] },
      ],
    });
    assert.deepEqual(issues.map(({ code, severity, cell }) => [code, severity, cell]),
      expected ? [["unfilled_terrain_pit", "error", expected]] : [], title);
    if (expected) assert.match(issues[0].message, /backfill.*solid ground.*p1_clear_level/i, title);
  }

  const secondWall = { x: -2, y: 66, z: 2, expect: "cobblestone" };
  const both = terrainIssues({ title: "Two bridged columns", cells: [wall, floor, secondWall],
    observedCells: [solidLip, ...shallow, survey({ x: -2, y: 65, z: 2 }, "water")] });
  assert.equal(both.length, 1);
  assert.deepEqual(both[0].cell, upper);
  assert.match(both[0].message, /\b2\b.*\(-3,65,2\)/);
  const twoLayers = terrainIssues({
    title: "A three-block pit has two missing intermediate layers", cells: [floor, wall, { ...cobble, y: 63 }],
    observedCells: [solidLip, survey({ ...lower, y: 62 }, "stone"), survey(lower, "water"), survey(upper, "air")],
  });
  assert.deepEqual(twoLayers.map(({ code, severity, cell }) => [code, severity, cell]), [["unfilled_terrain_pit", "error", lower]]);
  assert.match(twoLayers[0].message, /\b2\b.*\(-3,64,2\)/);
  assert.deepEqual(terrainIssues({
    title: "A roof above a pier does not extend the foundation up to the ground course",
    cells: [wall, cobble, { ...floor, y: 70, expect: "oak_slab" }], observedCells: [solidLip, ...deep],
  }), []);
  const eave = { x: -2, y: 70, z: 2, expect: "oak_slab" };
  const underEave = { x: -2, y: 69, z: 2 };
  const secondLowWall = { ...wall, z: 1 };
  for (const [title, extraWalls, expected] of [
    ["higher course wins when natural footings tie", [], [["unfilled_terrain_pit", "error", underEave]]],
    ["eaves above the more frequent lower course", [secondLowWall], []],
  ] as const) {
    const issues = terrainIssues({
      title, cells: [{ ...floor, y: 70 }, eave, wall, ...extraWalls],
      observedCells: [survey({ ...floor, y: 69 }, "stone"), survey(underEave, "air"), solidLip, survey({ ...solidLip, z: 1 }, "dirt")],
    });
    assert.deepEqual(issues.map(({ code, severity, cell }) => [code, severity, cell]), expected, title);
  }
});

test("deep backfill preserves foundation, interior and perimeter diagnostics at the prevailing ground course", () => {
  const wall = { x: 0, y: 66, z: 0, expect: "cobblestone" };
  const secondWall = { ...wall, z: 1 };
  const filledColumn = [64, 65, 66].map((y) => ({ x: 1, y, z: 0, expect: y === 66 ? "oak_planks" : "dirt" }));
  const floorGap = { x: 2, y: 65, z: 0 };
  const roomGap = { x: 3, y: 65, z: 0 };
  const apron = { x: 4, y: 65, z: 0 };
  const observedCells = [
    survey({ ...wall, y: 65 }, "grass_block"), survey({ ...secondWall, y: 65 }, "grass_block"),
    survey({ x: 1, y: 63, z: 0 }, "stone"), survey({ x: 1, y: 64, z: 0 }, "air"), survey({ x: 1, y: 65, z: 0 }, "air"),
    survey(floorGap, "air"), survey(roomGap, "air"), survey(apron, "air"), survey({ ...apron, y: 64 }, "air"),
  ];
  const cases = [
    ["two high footings outnumber the deep fill", [wall, secondWall, ...filledColumn]],
    ["tie with the lower footing first", [...filledColumn, wall]],
    ["tie with the higher footing first", [wall, ...filledColumn]],
  ] as const;
  for (const [title, footings] of cases) {
    const issues = terrainIssues({
      title, cells: [...footings, { ...floorGap, y: 66, expect: "oak_planks" }, { ...roomGap, y: 66, expect: "empty" }], observedCells,
    });
    assert.deepEqual(issues.map(({ code, severity, cell }) => [code, severity, cell]), [
      ["unfilled_terrain_pit", "error", floorGap],
      ["unfilled_terrain_pit", "error", roomGap],
      ["adjacent_perimeter_pit", "warning", apron],
    ], title);
  }
});

test("cleared walking space inside a wall ring has a continuous ground floor", () => {
  const ring = [-1, 0, 1].flatMap((x) => [-1, 0, 1].filter((z) => x !== 0 || z !== 0)
    .map((z) => ({ x, y: 66, z, expect: "cobblestone" })));
  const room = { x: 0, y: 66, z: 0, expect: "empty" };
  const footing = { x: 0, y: 65, z: 0 };
  const site = ring.map(({ x, z }) => survey({ x, y: 65, z }, "grass_block"));
  const cases = [
    ["hole", survey(footing, "air"), undefined, true],
    ["water", survey(footing, "water"), undefined, true],
    ["lava", survey(footing, "lava"), undefined, true],
    ["observed empty with no label", survey(footing, null), undefined, true],
    ["planned clearance leaves a hole", survey(footing, "air"), "empty", true],
    ["natural walking floor", survey(footing, "grass_block"), undefined, false],
    ["dirt backfill", survey(footing, "air"), "dirt", false],
    ["cobblestone backfill", survey(footing, "water"), "cobblestone", false],
    ["plank floor", survey(footing, "air"), "oak_planks", false],
    ["unsurveyed footing", undefined, undefined, false],
    ["stale hole", survey(footing, "air", "stale"), undefined, false],
  ] as const;
  for (const [title, observation, fill, pit] of cases) {
    const issues = terrainIssues({
      title, cells: [room, ...ring, ...(fill ? [{ ...footing, expect: fill }] : [])],
      observedCells: observation ? [...site, observation] : site,
    });
    assert.deepEqual(issues.map(({ code, severity, cell }) => [code, severity, cell]),
      pit ? [["unfilled_terrain_pit", "error", footing]] : [], title);
  }
});

test("a phase's suggestedVantage uses the footing available when that phase runs", () => {
  const work = { x: 5, y: 66, z: 4, expect: "oak_planks" };
  const vantage = { x: 4, y: 66, z: 4 };
  const foot = { x: 4, y: 65, z: 4 };
  const cases = [
    ["open pit", survey(foot, "air"), undefined, undefined, true],
    ["snow over the ground", survey(foot, "snow"), undefined, undefined, true],
    ["natural footing", survey(foot, "dirt"), undefined, undefined, false],
    ["unread", undefined, undefined, undefined, false],
    ["stale pit", survey(foot, "air", "stale"), undefined, undefined, false],
    ["earlier backfill", survey(foot, "air"), "before", "dirt", false],
    ["backfill during the phase", survey(foot, "water"), "work", "stone", false],
    ["backfill comes too late", survey(foot, "air"), "after", "stone", true],
    ["earlier clearance of solid ground", survey(foot, "grass_block"), "before", "empty", true],
    ["current phase clears unsurveyed footing", undefined, "work", "empty", true],
    ["earlier water placement", survey(foot, "stone"), "before", "water", true],
    ["later clearance leaves natural footing for this phase", survey(foot, "grass_block"), "after", "empty", false],
  ] as const;
  for (const [title, observation, when, fill, pit] of cases) {
    const placements = fill ? [{ ...foot, expect: fill }] : [];
    const issues = terrainIssues({
      title, cells: [work, ...placements], observedCells: observation ? [observation] : [],
      phases: [
        { phaseId: "before", title: "Prepare", cells: when === "before" ? placements : [] },
        { phaseId: "work", title: "Build", cells: [work, ...(when === "work" ? placements : [])], suggestedVantage: vantage },
        { phaseId: "after", title: "Finish", cells: when === "after" ? placements : [] },
      ],
    });
    assert.deepEqual(issues.map(({ code, severity, cell }) => [code, severity, cell]),
      pit ? [["unfilled_terrain_pit", "error", foot]] : [], title);
    if (pit) {
      assert.match(issues[0].message, /suggestedVantage/, title);
      assert.match(issues[0].message, /phase "work"/, title);
    }
  }
});

test("surveyed footing cavities below siteBounds are warnings for both placements and vantages", () => {
  const low = { x: 0, y: 63, z: 0 };
  const high = { x: 3, y: 64, z: 0 };
  const source = { x: 0, y: 64, z: 0, expect: "water" };
  const higherSource = { x: 3, y: 65, z: 0, expect: "water" };
  const fence = { x: -3, y: 65, z: 0, expect: "oak_fence" };
  const error = ["unfilled_terrain_pit", "error"] as const;
  const warning = ["sub_bounds_cavity", "warning"] as const;
  const cases = [
    ["water footing below the site", 64, [source], undefined, [[...warning, low]]],
    ["water footing at the lower bound", 63, [source], undefined, [[...error, low]]],
    ["footing pits straddle the lower bound", 64, [source, higherSource], undefined, [[...error, high], [...warning, low]]],
    ["vantage footing below the site", 64, [fence], source, [[...warning, low]]],
    ["vantage footing at the lower bound", 63, [fence], source, [[...error, low]]],
  ] as const;
  for (const [title, minY, cells, suggestedVantage, expected] of cases) {
    const issues = validateDesign({
      title, cells, observedCells: [survey(low, "air"), survey(high, "air")],
      siteBounds: { min: { x: -4, y: minY, z: -4 }, max: { x: 4, y: 67, z: 4 } },
      phases: suggestedVantage ? [{ ...farmPhase("work", cells), suggestedVantage }] : undefined,
    });
    assert.deepEqual(issues.map(({ code, severity, cell }) => [code, severity, cell]), expected, title);
    for (const { severity, message } of issues) {
      if (severity === "warning") assert.match(message, /below siteBounds\.min\.y.*cannot be backfilled.*route\.warnings/, title);
    }
  }
});

test("both doorway thresholds follow the facing axis and distinguish inside pits from outside steps", () => {
  const door = { x: 10, y: 66, z: -8, expect: "oak_door" };
  const farCorner = { x: 12, y: 68, z: -6, expect: "wall_torch" };
  const north = { x: 10, y: 65, z: -9 };
  const south = { x: 10, y: 65, z: -7 };
  const east = { x: 11, y: 65, z: -8 };
  const west = { x: 9, y: 65, z: -8 };
  const error = ["unfilled_terrain_pit", "error"] as const;
  const warning = ["adjacent_perimeter_pit", "warning"] as const;
  const cases = [
    ["north door, inside exit", "north", south, survey(south, "air"), "dirt", [], error],
    ["south door, inside entry", "south", south, survey(south, "water"), undefined, [], error],
    ["west door, inside exit", "west", east, survey(east, null), undefined, [], error],
    ["east door, inside entry", "east", east, survey(east, "air"), undefined, [], error],
    ["north door, outside entry", "north", north, survey(north, "air"), "air", [], warning],
    ["south door, outside exit with unknown depth", "south", north, survey(north, "air"), undefined, [], warning],
    ["east door, outside exit into shallow water", "east", west, survey(west, "water"), "stone", [], warning],
    ["west door, outside entry over canopy", "west", west, survey(west, "air"), "oak_leaves", [], warning],
    ["outside landing one block lower", "north", north, survey(north, "air"), "grass_block", [], undefined],
    ["observed empty label over a solid landing", "north", north, survey(north, null), "stone", [], undefined],
    ["inside step up", "south", south, survey(south, "air"), undefined, [{ ...south, y: 66, expect: "stone_stairs" }], undefined],
    ["inside footing filled", "south", south, survey(south, "water"), undefined, [{ ...south, expect: "dirt" }], undefined],
    ["a torch on the step cannot cover a hole", "east", east, survey(east, "air"), undefined, [{ ...east, y: 66, expect: "torch" }], error],
    ["perpendicular side", "north", east, survey(east, "air"), undefined, [], undefined],
    ["unspecified axis", undefined, south, survey(south, "air"), undefined, [], undefined],
    ["invalid axis", "up", south, survey(south, "air"), undefined, [], undefined],
    ["stale outside air", "north", north, survey(north, "air", "stale"), "air", [], undefined],
    ["unread inside water", "south", south, survey(south, "water", "unobserved"), undefined, [], undefined],
  ] as const;
  for (const [title, facing, foot, top, landing, placements, expected] of cases) {
    const issues = terrainIssues({
      title, cells: [{ ...door, ...(facing ? { properties: { facing } } : {}) }, farCorner, ...placements],
      observedCells: [top, ...(landing ? [survey({ ...foot, y: 64 }, landing)] : [])],
    });
    assert.deepEqual(issues.map(({ code, severity, cell }) => [code, severity, cell]),
      expected ? [[...expected, foot]] : [], title);
  }
  assert.deepEqual(terrainIssues({
    title: "Upper half has no thresholds", cells: [{ ...door, properties: { facing: "south", half: "upper" } }, farCorner],
    observedCells: [survey(south, "air"), survey(north, "water")],
  }), []);
  const entry = terrainIssues({
    title: "Interior walking floor shared with the threshold",
    cells: [{ ...door, properties: { facing: "south" } }, { ...south, y: 66, expect: "empty" }],
    observedCells: [survey({ ...door, y: 65 }, "dirt"), survey(south, "water")],
  });
  assert.deepEqual(entry.map(({ code, severity, cell }) => [code, severity, cell]), [[...error, south]]);
});

test("the two-block perimeter apron reports only observed drops and groups distinct columns", () => {
  const wall = { x: -3, y: 66, z: 5, expect: "stone_bricks" };
  const farCorner = { x: -1, y: 68, z: 7, expect: "torch" };
  const ground = survey({ x: -3, y: 65, z: 5 }, "dirt");
  const near = { x: -4, y: 65, z: 6 };
  const diagonal = { x: 1, y: 65, z: 9 };
  const inside = { x: -2, y: 65, z: 6 };
  const tooFar = { x: -6, y: 65, z: 5 };
  const deeper = (cell: SpatialCellCoord, actual: string | null, status = "observed") =>
    survey({ ...cell, y: cell.y - 1 }, actual, status);
  const nearPit = [survey(near, "air"), deeper(near, "air")];
  const farPit = [survey(diagonal, "water"), deeper(diagonal, null)];
  const cases = [
    ["one-block apron", nearPit, ground, [near]],
    ["two-block diagonal apron", farPit, ground, [diagonal]],
    ["distinct apron pits", [...nearPit, ...farPit], ground, [near, diagonal]],
    ["inside the footprint", [survey(inside, "air"), deeper(inside, "water")], ground, []],
    ["three blocks outside", [survey(tooFar, "air"), deeper(tooFar, "air")], ground, []],
    ["a one-block ledge", [survey(near, "air"), deeper(near, "stone")], ground, []],
    ["air over canopy", [survey(near, "air"), deeper(near, "oak_leaves")], ground, [near]],
    ["water over tall grass", [survey(diagonal, "water"), deeper(diagonal, "tall_grass")], ground, [diagonal]],
    ["upper layer is foliage", [survey(near, "oak_leaves"), deeper(near, "air")], ground, []],
    ["stale canopy below the drop", [survey(near, "air"), deeper(near, "oak_leaves", "stale")], ground, []],
    ["unread tall grass below the drop", [survey(near, "air"), deeper(near, "tall_grass", "unobserved")], ground, []],
    ["only the lower layer is observed", [deeper(near, "air")], ground, []],
    ["only the upper layer is observed", [survey(near, "water")], ground, []],
    ["lower layer is stale", [survey(near, "air"), deeper(near, "water", "stale")], ground, []],
    ["upper layer is unread", [survey(near, "air", "unobserved"), deeper(near, "air")], ground, []],
    ["site footing is stale", nearPit, { ...ground, status: "stale" }, []],
  ] as const;
  for (const [title, apron, anchor, expected] of cases) {
    const issues = terrainIssues({ title, cells: [wall, farCorner], observedCells: [anchor, ...apron] });
    assert.deepEqual(issues.map(({ code, severity, cell }) => [code, severity, cell]),
      expected.length ? [["adjacent_perimeter_pit", "warning", expected[0]]] : [], title);
    if (expected.length) {
      assert.match(issues[0].message, new RegExp(`\\b${expected.length} perimeter`), title);
      for (const { x, y, z } of expected) assert.ok(issues[0].message.includes(`(${x},${y},${z})`), title);
      assert.match(issues[0].message, /route\.warnings/, title);
    }
  }
  const threshold = { x: -4, y: 65, z: 5 };
  const issues = terrainIssues({
    title: "Outside doorway and separate apron drop",
    cells: [{ ...wall, expect: "oak_door", properties: { facing: "west" } }, farCorner],
    observedCells: [ground, survey(threshold, "air"), deeper(threshold, "air"), ...farPit],
  });
  assert.deepEqual(issues.map(({ code, severity, cell }) => [code, severity, cell]), [
    ["adjacent_perimeter_pit", "warning", threshold], ["adjacent_perimeter_pit", "warning", diagonal],
  ]);
  const vantage = terrainIssues({
    title: "A phase already identifies the apron pit under its vantage",
    cells: [wall, farCorner], observedCells: [ground, ...nearPit],
    phases: [{ phaseId: "walls", title: "Walls", cells: [wall, farCorner], suggestedVantage: { ...near, y: 66 } }],
  });
  assert.deepEqual(vantage.map(({ code, severity, cell }) => [code, severity, cell]), [["unfilled_terrain_pit", "error", near]]);
});

test("solid placement requires a face-connected support available in the construction phase", () => {
  const eave = { x: 1, y: 75, z: 1, expect: "oak_slab" };
  const beam = { x: 1, y: 75, z: 0, expect: "oak_log" };
  const corner = { x: 0, y: 75, z: 0, expect: "oak_stairs" };
  const wall = { x: 0, y: 74, z: 0, expect: "stone_bricks" };
  const roof = [eave, beam, corner];
  const building = [...roof, wall];
  const wallAndStairs = [wall, corner];
  const clearedWall = { ...wall, expect: "empty" };
  const clearingAndRoof = [...roof, clearedWall];
  const phase = (phaseId: string, cells: readonly SpatialCellCoord[]) => ({
    phaseId, title: phaseId, cells: cells.map(({ x, y, z }) => ({ x, y, z })),
  });
  const roofPhase = phase("roof", roof);
  const wallPhase = phase("walls", [wall]);
  const clearPhase = phase("clear", [clearedWall]);

  // Survey every face as air except for the specified block.
  const siteWithBlock = (at: SpatialCellCoord, block: string) => [-1, 0, 1, 2].flatMap((x) => [73, 74, 75, 76].flatMap((y) =>
    [-1, 0, 1, 2].map((z) => {
      const occupied = x === at.x && y === at.y && z === at.z;
      return { x, y, z, status: "observed", actual: occupied ? block : "air", empty: !occupied };
    })
  ));
  const site = siteWithBlock({ x: 0, y: 73, z: 0 }, "grass_block");
  const floatingDirt = siteWithBlock(wall, "dirt");
  const existingWall = site.map((obs) => obs.x === 0 && obs.y === 74 && obs.z === 0
    ? { ...obs, actual: "stone", empty: false }
    : obs);
  const partialSurvey = site.filter(({ x, y, z }) => !(x === 0 && y === 75 && z === 0));
  const unreadWall = site.filter(({ x, y, z }) => !(x === 0 && y === 74 && z === 0));
  const cases = [
    ["isolated slab in observed air", [eave], undefined, site, 1, undefined],
    ["floating chest in observed air", [{ ...eave, expect: "chest" }], undefined, site, 1, undefined],
    ["floating furnace in observed air", [{ ...eave, expect: "furnace" }], undefined, site, 1, undefined],
    ["roof has no external anchor", roof, [], site, 3, undefined],
    ["separate floating pieces share one diagnostic", [eave, corner], [], site, 2, undefined],
    ["only the detached slab lacks support", [wall, eave], [], site, 1, undefined],
    ["unobserved site", roof, [roofPhase], [], 0, undefined],
    ["same phase replaces floating dirt below stairs", wallAndStairs, [phase("replace", wallAndStairs)], floatingDirt, 2, "replace", { x: 0, y: 74, z: 0 }],
    ["same replacement on a footing supports the stairs", wallAndStairs, [phase("replace", wallAndStairs)], existingWall, 0, undefined],
    ["unread in-phase corner cannot anchor the roof", roof, [roofPhase], partialSurvey, 3, "roof"],
    ["connected to ground without phases", building, undefined, site, 0, undefined],
    ["connected to ground in one phase", building, [phase("all", building)], site, 0, undefined],
    ["wall precedes roof", building, [wallPhase, roofPhase], site, 0, undefined],
    ["roof precedes wall", building, [roofPhase, wallPhase], site, 3, "roof"],
    ["out-of-plan wall coordinate supplies no support", roof, [wallPhase, roofPhase], site, 3, "roof"],
    ["earlier phase clears observed support", clearingAndRoof, [clearPhase, roofPhase], existingWall, 3, "roof"],
    ["earlier phase clears unread support", clearingAndRoof, [clearPhase, roofPhase], unreadWall, 3, "roof"],
    ["earlier phase replaces support with water", [...roof, { ...wall, expect: "water" }], [clearPhase, roofPhase], existingWall, 3, "roof"],
    ["same phase clears observed support", clearingAndRoof, [phase("combined", clearingAndRoof)], existingWall, 3, "combined"],
    ["same phase clears unread support", clearingAndRoof, [phase("combined", clearingAndRoof)], unreadWall, 3, "combined"],
    ["later clearing leaves support available for placement", clearingAndRoof, [roofPhase, clearPhase], existingWall, 0, undefined],
    ["later clearing leaves unread terrain available for placement", clearingAndRoof, [roofPhase, clearPhase], unreadWall, 0, undefined],
  ] as const;

  for (const [title, cells, phases, observedCells, count, phaseId, first = { x: 1, y: 75, z: 1 }] of cases) {
    const issues = MINECRAFT_BLUEPRINT_DESIGN_SPEC.validateDesign!({ title, cells, phases, observedCells });
    assert.ok(!issues.some(({ code }) => code === "unfilled_terrain_pit"), title);
    const errors = issues.filter((issue) => issue.code === "unsupported_solid_cell");
    assert.equal(errors.length, count ? 1 : 0, title);
    if (count) {
      const [issue] = errors;
      assert.equal(issue.severity, "error", title);
      assert.deepEqual(issue.cell, first, title);
      assert.match(issue.message, new RegExp(`\\b${count} unsupported solid`), title);
      assert.ok(issue.message.includes(`(${first.x},${first.y},${first.z})`), title);
      assert.match(issue.message, /bottom-up.*route\.phases/, title);
      if (phaseId) assert.ok(issue.message.includes(`phase "${phaseId}"`), title);
    }
  }
});

test("an unread support face remains possible while observed air, fluids and plants cannot anchor a solid", () => {
  const slab = { x: 2, y: 75, z: 4, expect: "oak_slab" };
  const above = { x: 2, y: 76, z: 4 };
  const otherFaces = [[1, 75, 4], [3, 75, 4], [2, 74, 4], [2, 75, 3], [2, 75, 5]].map(
    ([x, y, z]) => ({ x, y, z, status: "observed", actual: "air", empty: true })
  );
  const nonSupporting = [
    "empty", "air", "cave_air", "void_air", "water", "lava", "grass", "tall_grass", "fern",
    "large_fern", "dead_bush", "vine", "torch", "wall_torch", "wheat", "carrots", "potatoes",
    "beetroots", "melon_stem", "pumpkin_stem",
  ];
  const cases = [
    ["unsurveyed face", undefined, false],
    ["stale air", { status: "stale", actual: "air", empty: true }, false],
    ["observed ceiling", { status: "observed", actual: "stone", empty: false }, false],
    ["observed empty", { status: "observed", actual: null, empty: true }, true],
    ["observed without a block label", { status: "observed", actual: null, empty: false }, true],
    ...nonSupporting.map((actual) => [actual, { status: "observed", actual, empty: false }, true] as const),
  ] as const;
  for (const [title, face, floating] of cases) {
    const observedCells = face ? [...otherFaces, { ...above, ...face }] : otherFaces;
    const issues = MINECRAFT_BLUEPRINT_DESIGN_SPEC.validateDesign!({ title, cells: [slab], observedCells });
    assert.ok(!issues.some(({ code }) => code === "unfilled_terrain_pit"), title);
    const errors = issues.filter((issue) => issue.code === "unsupported_solid_cell");
    assert.deepEqual(errors.map((issue) => issue.cell), floating ? [{ x: 2, y: 75, z: 4 }] : [], title);
  }
});

test("existing farm, material, fluid-edge and phase-coverage rules survive placement validation", () => {
  const source = { x: 0, y: 71, z: 0 };
  const edge = { x: 1, y: 71, z: 0, expect: "empty" };
  const cases = [
    ...["material", "override_material", "<block>"].map((expect) => ({
      title: `unresolved ${expect}`, cells: [{ ...source, expect }], phases: [], observedCells: [],
      expected: [["invalid_block_placeholder", "error", source]],
    })),
    {
      title: "an open lava rim is missing from the route",
      cells: [{ ...source, expect: "lava" }, edge],
      phases: [{ phaseId: "lava", title: "Lava", cells: [source] }],
      observedCells: [],
      expected: [["fluid_may_spill", "warning", source], ["phase_coverage_gap", "warning", undefined]],
    },
    {
      title: "diagonal water at y+1 hydrates the field and the adjacent crop has observed farmland",
      cells: [{ ...source, expect: "farmland" }, { x: 1, y: 72, z: 0, expect: "wheat" }],
      phases: [],
      observedCells: [
        { x: 4, y: 72, z: 4, status: "observed", actual: "water", empty: false },
        { x: 1, y: 71, z: 0, status: "observed", actual: "farmland", empty: false },
      ],
      expected: [],
    },
  ];
  for (const { title, cells, phases, observedCells, expected } of cases) {
    const issues = MINECRAFT_BLUEPRINT_DESIGN_SPEC.validateDesign!({ title, cells, phases, observedCells });
    assert.deepEqual(issues.map(({ code, severity, cell }) => [code, severity, cell]), expected, title);
  }
});
