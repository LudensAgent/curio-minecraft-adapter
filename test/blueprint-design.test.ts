import assert from "node:assert/strict";
import test from "node:test";

import { MINECRAFT_BLUEPRINT_DESIGN_SPEC } from "../src/blueprint-design.ts";
import { minecraftAdapterModule } from "../src/module.ts";

test("minecraftAdapterModule exposes MINECRAFT_BLUEPRINT_DESIGN_SPEC with factual prompt", () => {
  assert.ok(minecraftAdapterModule.blueprintDesign !== undefined);
  assert.equal(minecraftAdapterModule.blueprintDesign?.domainId, "minecraft.voxel-3d");
  assert.equal(minecraftAdapterModule.blueprintDesign?.representation, "voxel-3d");
  assert.match(MINECRAFT_BLUEPRINT_DESIGN_SPEC.designPrompt, /Chebyshev horizontal distance <= 4/);
  assert.match(MINECRAFT_BLUEPRINT_DESIGN_SPEC.designPrompt, /water_bucket/);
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
