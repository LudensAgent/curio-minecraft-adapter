import assert from "node:assert/strict";
import test from "node:test";

import type { SpatialCellCoord } from "../src/blueprint-codec.ts";
import { MINECRAFT_BLUEPRINT_DESIGN_SPEC } from "../src/blueprint-design.ts";
import { minecraftAdapterModule } from "../src/module.ts";

const validateDesign = MINECRAFT_BLUEPRINT_DESIGN_SPEC.validateDesign!;

function terrainIssues(input: Parameters<typeof validateDesign>[0]) {
  return validateDesign(input).filter(({ code }) => code === "unfilled_terrain_pit" || code === "adjacent_perimeter_pit");
}

function survey(cell: SpatialCellCoord, actual: string | null, status = "observed") {
  return { ...cell, status, actual, empty: actual === "air" };
}

test("minecraftAdapterModule exposes MINECRAFT_BLUEPRINT_DESIGN_SPEC with factual prompt", () => {
  assert.ok(minecraftAdapterModule.blueprintDesign !== undefined);
  assert.equal(minecraftAdapterModule.blueprintDesign?.domainId, "minecraft.voxel-3d");
  assert.equal(minecraftAdapterModule.blueprintDesign?.representation, "voxel-3d");
  const { designPrompt } = MINECRAFT_BLUEPRINT_DESIGN_SPEC;
  assert.equal(minecraftAdapterModule.blueprintDesign.designPrompt, designPrompt);
  const rules = [
    ["irrigation", [/Chebyshev horizontal distance <= 4/, /9x9/, /water_bucket/, /lava_bucket/]],
    ["site preparation", [/heightmap/i, /\*_leaves/, /fern/, /p1_clear_level/, /expect: "empty"/, /foundation gaps/]],
    ["terrain pits", [/depressions/i, /backfill.*observed solid ground/i, /walking space/i, /sill/i, /threshold/i]],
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
    ]],
  ] as const;
  for (const [topic, patterns] of rules) {
    for (const pattern of patterns) assert.match(designPrompt, pattern, `${topic} requires ${pattern}`);
  }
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
    phases: [{ phaseId: "p1", title: "All", cells: validCells.map(({ x, y, z }) => ({ x, y, z })) }],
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
