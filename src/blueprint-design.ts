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

const NON_SUPPORTING_BLOCKS: ReadonlySet<string> = new Set([
  "empty", "air", "cave_air", "void_air",
  "grass", "tall_grass", "fern", "large_fern", "dead_bush", "vine",
  "torch", "wall_torch", ...FLUID_BLOCKS, ...CROP_BLOCKS,
]);

function keyOf(x: number, y: number, z: number): string {
  return `${x},${y},${z}`;
}

function adjacentKeys({ x, y, z }: SpatialCellCoord): string[] {
  return [
    keyOf(x - 1, y, z), keyOf(x + 1, y, z),
    keyOf(x, y - 1, z), keyOf(x, y + 1, z),
    keyOf(x, y, z - 1), keyOf(x, y, z + 1),
  ];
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
  "3. Terrain leveling and architectural components",
  "   - Canopy (`*_leaves`, logs), `grass`/`tall_grass` and `fern`/`large_fern` can obstruct placement sightlines. Bumps and drops can leave a wall perimeter unsupported. If observations or the heightmap show either problem within the planned footprint, use `p1_clear_level` first to clear obstructions (`expect: \"empty\"`) and fill foundation gaps for a continuous solid base beneath walls, floors or farmland.",
  "   - Declare 1-2 blocks of \"empty\" clearance over ground, floors or crops where headroom or sunlight is needed so reconciliation identifies obstructions.",
  "   - For buildings, match components to `intent` and `availableMaterials`. A continuous foundation or floor can use `cobblestone`, `stone_bricks` or `*_planks`. For `*_log` and `*_wood` posts or beams, `properties.axis` is \"x\", \"y\" or \"z\". Infill walls can leave window openings or use `glass`, `glass_pane` or `*_fence`.",
  "   - A 1x2 \"empty\" opening provides a doorway. A `*_door` has `facing`, `half` (\"lower\"/\"upper\"), `hinge` (\"left\"/\"right\") and `open` (true/false). Its lower half at y occupies y+1. Reserve y+1 as \"empty\" or declare the matching door with `properties: { half: \"upper\" }`. A lintel fits at y+2.",
  "   - Stepped, pitched or overhanging roofs can use `*_stairs` with `properties` for `facing`, `half` (\"bottom\"/\"top\") and `shape` (e.g. \"straight\"), or `*_slab` with `properties.type` (\"bottom\"/\"top\"/\"double\").",
  "   - `*_trapdoor`, `*_fence_gate`, `wall_torch` and `ladder` use horizontal `facing` (north/south/east/west). Other lighting options include `torch` and `lantern`.",
  "   - The standing player hitbox is 0.6 blocks wide by 1.8 high. Reserving >= 3 blocks of \"empty\" headroom over walking space prevents ceiling suffocation and camera clipping. Allow separate space for fixtures such as `crafting_table`, `furnace` or `chest`. A `*_bed` spans 2 horizontal blocks.",
  "4. Resumable construction and placement access (`route.phases`)",
  "   - Assign every cell in `cells[]` to a phase. Order the chosen building components bottom-up from clearing, leveling and foundation through lower walls, upper walls, roof and interior fixtures. Each solid needs a face-connected path to existing terrain or earlier construction. On farms, containment precedes water and tilling precedes planting.",
  "   - Roof overhangs and lintels placed early can hide lower wall supports (`support_face_not_visible`). From a fixed vantage, near floor cells can hide far supports. Place the far floor cells first when they share a sightline.",
  "   - Set `suggestedVantage` to a reachable adjacent standing position outside the phase cells. On a surface with its top at feet.y, `eye.y = feet.y + 1.62`. Allow ~3.5-4.2 blocks of working placement reach from the eye to a visible face (survival limit ~4.5 blocks).",
  "   - Clicking a full block's `up` face requires `eye.y > support.y + 1`. With feet at y, the highest cell placeable this way is y+1. At y+2 or higher, click a visible side face of an already-placed neighbor or step up.",
  "   - Give layers >= 2 blocks above surrounding ground a dedicated upper phase. Choose an elevated, reachable `suggestedVantage` or describe temporary step-up/pillar access in `phase.note`.",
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

  // 6. Reserve upper halves bottom-up so a malformed upper cell cannot start another door.
  const lowerDoors = [...plannedByKey.values()]
    .filter(({ expect, properties }) => expect.endsWith("_door") && properties?.half !== "upper")
    .sort((a, b) => a.y - b.y);
  const upperDoorCells = new Set<string>();
  for (const { x, y, z, expect } of lowerDoors) {
    if (upperDoorCells.has(keyOf(x, y, z))) continue;
    const aboveKey = keyOf(x, y + 1, z);
    upperDoorCells.add(aboveKey);
    const above = plannedByKey.get(aboveKey);
    let blocker: string;
    if (above !== undefined) {
      if (above.expect === "empty" || (above.expect === expect && above.properties?.half === "upper")) continue;
      blocker = `planned "${above.expect}"`;
    } else {
      const obsAbove = observedByKey.get(aboveKey);
      if (obsAbove?.status !== "observed" || obsAbove.empty || obsAbove.actual === null ||
          NON_SUPPORTING_BLOCKS.has(obsAbove.actual) || obsAbove.actual === expect) continue;
      blocker = `observed "${obsAbove.actual}"`;
    }
    issues.push({
      code: "door_headroom_blocked",
      severity: "error",
      cell: { x, y: y + 1, z },
      message: `The lower "${expect}" at (${x},${y},${z}) has its upper half blocked by ${blocker} at (${x},${y + 1},${z}). Declare "empty" or the matching door with half "upper" at y+1 and place the lintel at y+2.`,
    });
  }

  // 7. Check face-connected placement support at the time of each phase.
  const placedSolids = new Set<string>();
  const cleared = new Set<string>();
  const phases = input.phases?.length ? input.phases : [{ phaseId: undefined, cells: input.cells }];
  for (const { phaseId, cells } of phases) {
    const phaseSolids = new Map<string, SpatialCellCoord>();
    for (const { x, y, z } of cells) {
      const key = keyOf(x, y, z);
      const cell = plannedByKey.get(key);
      if (cell === undefined) continue;
      if (NON_SUPPORTING_BLOCKS.has(cell.expect)) {
        cleared.add(key);
        placedSolids.delete(key);
      } else {
        phaseSolids.set(key, cell);
      }
    }

    const floating = new Map(phaseSolids);
    const reachable: SpatialCellCoord[] = [];
    for (const [key, cell] of phaseSolids) {
      const anchored = placedSolids.has(key) || adjacentKeys(cell).some((neighbor) => {
        if (placedSolids.has(neighbor)) return true;
        // Same-phase solids acquire support through the traversal below.
        if (phaseSolids.has(neighbor)) return false;
        if (cleared.has(neighbor)) return false;
        const obs = observedByKey.get(neighbor);
        // Unread terrain may contain a support.
        if (obs?.status !== "observed") return true;
        return !obs.empty && obs.actual !== null && !NON_SUPPORTING_BLOCKS.has(obs.actual);
      });
      if (anchored) {
        floating.delete(key);
        reachable.push(cell);
      }
    }
    // Each reachable placement exposes its faces to the rest of this phase.
    for (let i = 0; i < reachable.length; i += 1) {
      for (const neighbor of adjacentKeys(reachable[i])) {
        const next = floating.get(neighbor);
        if (next !== undefined) {
          floating.delete(neighbor);
          reachable.push(next);
        }
      }
    }

    const first = floating.values().next().value;
    if (first !== undefined) {
      const { x, y, z } = first;
      const scope = phaseId === undefined ? "" : ` in phase "${phaseId}"`;
      issues.push({
        code: "unsupported_solid_cell",
        severity: "error",
        cell: { x, y, z },
        message: `${floating.size} unsupported solid cell(s)${scope}. The first is (${x},${y},${z}), with no face-connected placement support. Add bottom-up support or reorder route.phases so supporting walls and foundations precede upper layers and roofs.`,
      });
    }
    for (const key of phaseSolids.keys()) placedSolids.add(key);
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
