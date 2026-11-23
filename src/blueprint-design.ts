/**
 * Minecraft 1.20.1 domain design specification for Ludens's game-agnostic L5
 * blueprint-design Subagent (`blueprint__design`).
 *
 * Supplies objective game mechanics, material/block vocabulary, construction
 * ergonomics, and a deterministic static feasibility validator. Never encodes
 * a mandatory strategy, fixed walkthrough, or automatic action queue.
 */

import {
  MINECRAFT_BLUEPRINT_CODEC,
  type BlueprintFormatCodec,
  type SpatialBlueprintCell,
  type SpatialCellCoord,
} from "./blueprint-codec.ts";

interface SpatialBlueprintObservedCell extends SpatialCellCoord {
  readonly status: string;
  readonly actual: string | null;
  readonly empty: boolean;
}

interface SpatialConstructionPhase {
  readonly phaseId: string;
  readonly title: string;
  readonly cells: readonly SpatialCellCoord[];
}

export interface BlueprintDesignValidationIssue {
  readonly code: string;
  readonly severity: "error" | "warning";
  readonly message: string;
  readonly cell?: SpatialCellCoord;
}

export interface BlueprintDesignDomainSpec {
  readonly domainId: string;
  readonly representation: string;
  readonly designPrompt: string;
  readonly validateDesign?: (input: {
    readonly title: string;
    readonly cells: readonly SpatialBlueprintCell[];
    readonly phases?: readonly SpatialConstructionPhase[];
    readonly observedCells?: readonly SpatialBlueprintObservedCell[];
  }) => readonly BlueprintDesignValidationIssue[];
  readonly codec?: BlueprintFormatCodec;
}

const CROP_BLOCKS: ReadonlySet<string> = new Set([
  "wheat",
  "carrots",
  "potatoes",
  "beetroots",
  "melon_stem",
  "pumpkin_stem",
]);

const PASSABLE_ABOVE_FARMLAND: ReadonlySet<string> = new Set([
  "empty",
  "air",
  "cave_air",
  "void_air",
  "torch",
  "wall_torch",
  "lantern",
  ...CROP_BLOCKS,
]);

const FLUID_BLOCKS: ReadonlySet<string> = new Set(["water", "lava"]);

function keyOf(x: number, y: number, z: number): string {
  return `${x},${y},${z}`;
}

export const MINECRAFT_BLUEPRINT_DESIGN_PROMPT = [
  "Minecraft Java 1.20.1 Voxel Architecture & Terrain Rules (factual mechanics only):",
  "1. Block vocabulary: use exact lowercase Minecraft block ids (e.g., dirt, grass_block, farmland, water, lava, wheat, cobblestone, oak_planks, oak_log, oak_fence, oak_door, torch, glass, obsidian) or \"empty\" for required-empty air/clearance cells.",
  "2. Farm & Irrigation mechanics:",
  "   - Every `farmland` cell MUST be within Chebyshev horizontal distance <= 4 (max(|dx|,|dz|) <= 4) of a `water` block at the SAME y level (or y+1), otherwise dry farmland decays back to dirt.",
  "   - A single central `water` source cell at (cx, y, cz) irrigates up to a 9x9 farmland area around it; larger farms or buildings (up to 16x16x16 / 16,384 cells) are fully supported via compact box `regions[]` + point `cells[]` overrides and optional block `properties` (e.g. `facing`, `half`, `axis`, `waterlogged`).",
  "   - Include solid containment around any placed `water` (and a solid block below `water` and `farmland` so water never spills out or floats over a pit).",
  "   - Every `farmland` cell MUST have \"empty\" or a crop (`wheat`, `carrots`, `potatoes`, `beetroots`) directly above it at y+1; a solid block directly above farmland turns it back to dirt.",
  "   - Water/lava placement uses `item.use` with `water_bucket` / `lava_bucket` (after scooping a source block with an empty `bucket`). If `water_bucket` is not in availableMaterials and no natural water is observed at the chosen y level, list `water_bucket` (or `bucket` + water source) in `route.prerequisites` OR place the plot at observed natural water shoreline y.",
  "3. Terrain leveling, enclosures, and structures:",
  "   - Declare \"empty\" clearance cells above ground/floor/crops (at least 1-2 blocks high where headroom or sunlight is needed) so live reconciliation highlights bumps, leaves, or grass blocks to clear first.",
  "   - Keep structures physically supported bottom-up (no floating solid cells without adjacent support in earlier phases).",
  "   - For shelters/enclosures, include doorways (\"empty\" 1x2 openings) and interior lighting (`torch`) when relevant to the brief.",
  "4. Resumable construction route design (`route.phases`):",
  "   - Order phases by physical dependency: e.g., `p1_clear_level` (clear obstructions & fill holes/pad) -> `p2_water_or_foundation` (contain and pour water / lay base) -> `p3_till_or_build` (till farmland / build walls bottom-up) -> `p4_plant_or_finish` (plant crops / place torches/fences).",
  "   - Assign EVERY cell in `cells[]` to a phase so live reconciliation tracks 100% of the blueprint.",
  "   - Set `suggestedVantage` to a reachable adjacent standing position (player reach is ~4.5 blocks from eye) outside cells being placed or dug.",
].join("\n");

function validateMinecraftBlueprintDesign(input: {
  readonly title: string;
  readonly cells: readonly SpatialBlueprintCell[];
  readonly phases?: readonly SpatialConstructionPhase[];
  readonly observedCells?: readonly SpatialBlueprintObservedCell[];
}): readonly BlueprintDesignValidationIssue[] {
  const issues: BlueprintDesignValidationIssue[] = [];
  const plannedByKey = new Map<string, SpatialBlueprintCell>();
  const waterPositions: SpatialCellCoord[] = [];
  const farmlandCells: SpatialBlueprintCell[] = [];
  const cropCells: SpatialBlueprintCell[] = [];

  for (const cell of input.cells) {
    if (
      cell.expect === "material" ||
      cell.expect === "override_material" ||
      cell.expect.startsWith("<")
    ) {
      issues.push({
        code: "invalid_block_placeholder",
        severity: "error",
        message: `cell (${cell.x},${cell.y},${cell.z}) uses placeholder label "${cell.expect}"; use an exact lowercase Minecraft block id (e.g. dirt, cobblestone, farmland, water) or "empty".`,
        cell: { x: cell.x, y: cell.y, z: cell.z },
      });
    }
    plannedByKey.set(keyOf(cell.x, cell.y, cell.z), cell);
    if (cell.expect === "water") {
      waterPositions.push({ x: cell.x, y: cell.y, z: cell.z });
    } else if (cell.expect === "farmland") {
      farmlandCells.push(cell);
    } else if (CROP_BLOCKS.has(cell.expect)) {
      cropCells.push(cell);
    }
  }

  const observedByKey = new Map<string, SpatialBlueprintObservedCell>();
  for (const obs of input.observedCells ?? []) {
    observedByKey.set(keyOf(obs.x, obs.y, obs.z), obs);
    if (
      obs.status === "observed" &&
      obs.actual === "water" &&
      !plannedByKey.has(keyOf(obs.x, obs.y, obs.z))
    ) {
      waterPositions.push({ x: obs.x, y: obs.y, z: obs.z });
    }
  }

  // 1. Every farmland cell must be irrigated (water within Chebyshev <= 4 at y or y+1).
  let unhydratedCount = 0;
  let firstUnhydrated: SpatialCellCoord | undefined;
  for (const cell of farmlandCells) {
    const hydrated = waterPositions.some(
      (w) =>
        (w.y === cell.y || w.y === cell.y + 1) &&
        Math.max(Math.abs(w.x - cell.x), Math.abs(w.z - cell.z)) <= 4
    );
    if (!hydrated) {
      unhydratedCount += 1;
      firstUnhydrated ??= { x: cell.x, y: cell.y, z: cell.z };
    }
  }
  if (unhydratedCount > 0) {
    issues.push({
      code: "unhydrated_farmland",
      severity: "error",
      message: `${unhydratedCount}/${farmlandCells.length} farmland cell(s) have no water within 4 horizontal blocks at the same y (or y+1); add a contained water source cell in the blueprint or align with observed water.`,
      ...(firstUnhydrated === undefined ? {} : { cell: firstUnhydrated }),
    });
  }

  // 2. Farmland cannot have a solid non-crop block declared directly above it.
  for (const cell of farmlandCells) {
    const above = plannedByKey.get(keyOf(cell.x, cell.y + 1, cell.z));
    if (above !== undefined && !PASSABLE_ABOVE_FARMLAND.has(above.expect)) {
      issues.push({
        code: "farmland_blocked_above",
        severity: "error",
        message: `farmland at (${cell.x},${cell.y},${cell.z}) has solid block "${above.expect}" declared directly above it at y+1, which reverts farmland to dirt.`,
        cell: { x: cell.x, y: cell.y + 1, z: cell.z },
      });
    }
  }

  // 3. Crops must sit directly on farmland (declared in blueprint or already observed).
  for (const cell of cropCells) {
    const belowKey = keyOf(cell.x, cell.y - 1, cell.z);
    const belowPlanned = plannedByKey.get(belowKey);
    const belowObserved = observedByKey.get(belowKey);
    const hasFarmland =
      belowPlanned !== undefined
        ? belowPlanned.expect === "farmland"
        : belowObserved?.status === "observed" && belowObserved.actual === "farmland";
    if (!hasFarmland) {
      issues.push({
        code: "crop_missing_farmland",
        severity: "error",
        message: `crop "${cell.expect}" at (${cell.x},${cell.y},${cell.z}) requires farmland directly below at (${cell.x},${cell.y - 1},${cell.z}).`,
        cell: { x: cell.x, y: cell.y, z: cell.z },
      });
    }
  }

  // 4. Warn if placed water/lava has an observed open horizontal edge not bounded in blueprint.
  for (const cell of input.cells) {
    if (!FLUID_BLOCKS.has(cell.expect)) continue;
    const neighbors = [
      { x: cell.x + 1, y: cell.y, z: cell.z },
      { x: cell.x - 1, y: cell.y, z: cell.z },
      { x: cell.x, y: cell.y, z: cell.z + 1 },
      { x: cell.x, y: cell.y, z: cell.z - 1 },
    ];
    for (const n of neighbors) {
      const nk = keyOf(n.x, n.y, n.z);
      const nPlanned = plannedByKey.get(nk);
      if (nPlanned !== undefined) {
        if (nPlanned.expect === "empty") {
          issues.push({
            code: "fluid_may_spill",
            severity: "warning",
            message: `${cell.expect} at (${cell.x},${cell.y},${cell.z}) borders planned empty cell (${n.x},${n.y},${n.z}) and may spill.`,
            cell: { x: cell.x, y: cell.y, z: cell.z },
          });
          break;
        }
        continue;
      }
      const nObs = observedByKey.get(nk);
      if (nObs !== undefined && nObs.status === "observed" && nObs.empty) {
        issues.push({
          code: "fluid_may_spill",
          severity: "warning",
          message: `${cell.expect} at (${cell.x},${cell.y},${cell.z}) borders observed air at (${n.x},${n.y},${n.z}); add rim containment if spilling is undesired.`,
          cell: { x: cell.x, y: cell.y, z: cell.z },
        });
        break;
      }
    }
  }

  // 5. Warn if any blueprint cells are omitted from route phases.
  if (input.phases !== undefined && input.phases.length > 0) {
    const covered = new Set<string>();
    for (const phase of input.phases) {
      for (const c of phase.cells) covered.add(keyOf(c.x, c.y, c.z));
    }
    const uncovered = input.cells.length - covered.size;
    if (uncovered > 0) {
      issues.push({
        code: "phase_coverage_gap",
        severity: "warning",
        message: `${uncovered} blueprint cell(s) are not assigned to any construction route phase.`,
      });
    }
  }

  return issues;
}

export const MINECRAFT_BLUEPRINT_DESIGN_SPEC: BlueprintDesignDomainSpec = Object.freeze({
  domainId: "minecraft.voxel-3d",
  representation: "voxel-3d",
  designPrompt: MINECRAFT_BLUEPRINT_DESIGN_PROMPT,
  validateDesign: validateMinecraftBlueprintDesign,
  codec: MINECRAFT_BLUEPRINT_CODEC,
});
