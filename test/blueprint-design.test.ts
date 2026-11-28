import assert from "node:assert/strict";
import test from "node:test";

import type { SpatialCellCoord } from "../src/blueprint-codec.ts";
import { MINECRAFT_BLUEPRINT_DESIGN_SPEC } from "../src/blueprint-design.ts";
import { minecraftAdapterModule } from "../src/module.ts";

test("minecraftAdapterModule exposes MINECRAFT_BLUEPRINT_DESIGN_SPEC with factual prompt", () => {
  assert.ok(minecraftAdapterModule.blueprintDesign !== undefined);
  assert.equal(minecraftAdapterModule.blueprintDesign?.domainId, "minecraft.voxel-3d");
  assert.equal(minecraftAdapterModule.blueprintDesign?.representation, "voxel-3d");
  const { designPrompt } = MINECRAFT_BLUEPRINT_DESIGN_SPEC;
  assert.equal(minecraftAdapterModule.blueprintDesign.designPrompt, designPrompt);
  const rules = [
    ["irrigation", [/Chebyshev horizontal distance <= 4/, /9x9/, /water_bucket/, /lava_bucket/]],
    ["site preparation", [/heightmap/i, /\*_leaves/, /fern/, /p1_clear_level/, /expect: "empty"/, /foundation gaps/]],
    ["structural materials", [/stone_bricks/, /\*_log.*properties.*axis/, /\*_wood.*axis/, /glass_pane/, /\*_fence/]],
    ["door states", [/1x2/, /\*_door.*facing/, /\*_door.*half.*"lower".*"upper"/, /\*_door.*hinge.*\bopen\b/]],
    ["roof states", [/\*_stairs.*properties.*facing.*half.*shape/, /\*_slab.*properties.*type.*"double"/]],
    ["directional blocks", [/\*_trapdoor.*facing/, /\*_fence_gate.*facing/, /wall_torch.*facing/, /ladder.*facing/]],
    ["interior clearance", [/0\.6.*1\.8/, />= 3 blocks/, /\*_bed.*2 horizontal/, /wall_torch/, /lantern/]],
    ["standing reach", [/eye\.y = feet\.y \+ 1\.62/, /3\.5-4\.2/, /eye\.y > support\.y \+ 1/, /y\+2.*side face/]],
    ["sightlines", [/overhang.*lower wall/, /support_face_not_visible/, /near floor.*far/i]],
    ["phase access", [/lower walls.*upper walls.*roof.*interior/, /suggestedVantage.*outside/, /layers >= 2 blocks/i, /elevated.*suggestedVantage/, /phase\.note/]],
  ] as const;
  for (const [topic, patterns] of rules) {
    for (const pattern of patterns) assert.match(designPrompt, pattern, `${topic} requires ${pattern}`);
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
