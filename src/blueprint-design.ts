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
  readonly suggestedVantage?: SpatialCellCoord;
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
  readonly nonSupportingLabels?: readonly string[];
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

const CLEARABLE_DOOR_HEADROOM: ReadonlySet<string> = new Set([
  "empty", "air", "cave_air", "void_air",
  "grass", "tall_grass", "fern", "large_fern", "dead_bush", "vine",
  "torch", "wall_torch", ...FLUID_BLOCKS, ...CROP_BLOCKS,
]);

const NON_SUPPORTING_BLOCKS: ReadonlySet<string> = new Set([
  ...CLEARABLE_DOOR_HEADROOM,
  "dandelion", "poppy", "blue_orchid", "allium", "azure_bluet", "oxeye_daisy", "cornflower",
  "lily_of_the_valley", "wither_rose", "red_tulip", "orange_tulip", "white_tulip", "pink_tulip",
  "sunflower", "lilac", "rose_bush", "peony", "pink_petals", "torchflower", "pitcher_plant", "snow",
  "torchflower_crop", "pitcher_crop", "sweet_berry_bush", "sugar_cane", "nether_wart",
  "oak_leaves", "spruce_leaves", "birch_leaves", "jungle_leaves", "acacia_leaves", "dark_oak_leaves",
  "mangrove_leaves", "cherry_leaves", "azalea_leaves", "flowering_azalea_leaves",
  "soul_torch", "soul_wall_torch", "redstone_torch", "redstone_wall_torch",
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

function observedGap(obs: SpatialBlueprintObservedCell | undefined, nonSupporting = NON_SUPPORTING_BLOCKS) {
  if (obs?.status === "observed" && (obs.empty || obs.actual === null || nonSupporting.has(obs.actual))) return obs;
}

function observedSolid(obs: SpatialBlueprintObservedCell | undefined) {
  return obs?.status === "observed" && !obs.empty && obs.actual !== null && !NON_SUPPORTING_BLOCKS.has(obs.actual);
}

function isLowerDoor({ expect, properties }: SpatialBlueprintCell) {
  return expect.endsWith("_door") && properties?.half !== "upper";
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
  "   - Inspect the footprint heightmap for depressions and check any reported perimeter apron drops. Canopy (`*_leaves`, logs), `grass`/`tall_grass` and `fern`/`large_fern` can obstruct placement sightlines. In `p1_clear_level`, clear obstructions (`expect: \"empty\"`) and backfill pits, holes and foundation gaps down to observed solid ground with blocks such as `dirt` or `cobblestone`. Never bridge a hollow wall ring, floor, `farmland` or `water` cell over an observed cavity or non-supporting vegetation.",
  "   - Keep continuous solid footing beneath interior ground-floor walking space (`expect: \"empty\"`), each `*_door` sill and both entry and exit thresholds (along `facing` and its opposite), and each phase's `suggestedVantage` when used.",
  "   - Grade bumps and fill pits within `siteBounds` around doorways and walkways. Where the observed perimeter apron drops just outside `siteBounds`, avoid an unguarded doorway or vantage leading into the pit and record the adjacent pit coordinates in `route.warnings`.",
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
  "   - If upper walls or roofs >= 2 blocks above ground require temporary pillars (e.g. `dirt` or `cobblestone` scaffolding alongside exterior walls or inside the room), include a final cleanup phase whose `dependsOn` lists the applicable upper wall and roof phases.",
  "     Reserve `expect: \"empty\"` for the air cells in a 1-block exterior perimeter collar within `siteBounds` from ground + 1 through roof height, and for interior clearance. Keep planned overhangs and fixtures at their specified blocks. `blueprint__plan` flags observed leftover pillar blocks in the reserved cells as `misplaced` for dismantling before completion.",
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
    .filter(isLowerDoor)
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
          CLEARABLE_DOOR_HEADROOM.has(obsAbove.actual) || obsAbove.actual === expect) continue;
      blocker = `observed "${obsAbove.actual}"`;
    }
    issues.push({
      code: "door_headroom_blocked",
      severity: "error",
      cell: { x, y: y + 1, z },
      message: `The lower "${expect}" at (${x},${y},${z}) has its upper half blocked by ${blocker} at (${x},${y + 1},${z}). Declare "empty" or the matching door with half "upper" at y+1 and place the lintel at y+2.`,
    });
  }

  const reportedPitKeys = new Set<string>();
  const reportFootingPits = (use: string, pits: readonly SpatialCellCoord[]) => {
    const unreported = pits.filter(({ x, y, z }) => {
      const key = keyOf(x, y, z);
      if (reportedPitKeys.has(key)) return false;
      reportedPitKeys.add(key);
      return true;
    });
    const [first] = unreported;
    if (!first) return;
    issues.push({
      code: "unfilled_terrain_pit",
      severity: "error",
      cell: first,
      message: `${unreported.length} ${use} cell(s) need solid footing. Backfill each gap, including (${first.x},${first.y},${first.z}), down to observed solid ground in p1_clear_level.`,
    });
  };
  const plannedSolidAt = (key: string) => {
    const cell = plannedByKey.get(key);
    return cell !== undefined && !NON_SUPPORTING_BLOCKS.has(cell.expect);
  };

  const sillAndFarmPits: SpatialCellCoord[] = [];
  for (const cell of plannedByKey.values()) {
    const { x, y, z, expect } = cell;
    if (expect !== "farmland" && expect !== "water" && !isLowerDoor(cell)) continue;
    const belowKey = keyOf(x, y - 1, z);
    const below = plannedByKey.get(belowKey);
    if (below ? NON_SUPPORTING_BLOCKS.has(below.expect) : observedGap(observedByKey.get(belowKey))) {
      sillAndFarmPits.push({ x, y: y - 1, z });
    }
  }
  reportFootingPits("farm or door sill", sillAndFarmPits);

  // Use the most common natural footing height, favoring the higher course in a tie.
  const footingCounts = new Map<number, number>();
  let groundCourseY = -Infinity;
  let bestCount = 0;
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const cell of plannedByKey.values()) {
    const { x, y, z } = cell;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
    if (NON_SUPPORTING_BLOCKS.has(cell.expect)) continue;
    const belowKey = keyOf(x, y - 1, z);
    if (!plannedByKey.has(belowKey) && observedSolid(observedByKey.get(belowKey))) {
      const count = (footingCounts.get(y) ?? 0) + 1;
      footingCounts.set(y, count);
      if (count > bestCount || (count === bestCount && y > groundCourseY)) {
        groundCourseY = y;
        bestCount = count;
      }
    }
  }
  const distanceFromFootprint = (x: number, z: number) => Math.max(0, minX - x, x - maxX, minZ - z, z - maxZ);
  const thresholdPits: SpatialCellCoord[] = [];
  for (const { x, y, z, properties } of lowerDoors) {
    const facing = properties?.facing;
    const alongX = facing === "east" || facing === "west";
    if (!alongX && facing !== "north" && facing !== "south") continue;
    for (const delta of [-1, 1]) {
      const tx = alongX ? x + delta : x;
      const tz = alongX ? z : z + delta;
      const belowKey = keyOf(tx, y - 1, tz);
      const gap = observedGap(observedByKey.get(belowKey), FLUID_BLOCKS);
      if (!gap || plannedSolidAt(keyOf(tx, y, tz)) || plannedSolidAt(belowKey)) continue;
      const foot = { x: tx, y: y - 1, z: tz };
      if (distanceFromFootprint(tx, tz) === 0) {
        thresholdPits.push(foot);
      } else if ((gap.actual !== null && FLUID_BLOCKS.has(gap.actual)) || !observedSolid(observedByKey.get(keyOf(tx, y - 2, tz)))) {
        reportedPitKeys.add(belowKey);
        issues.push({
          code: "adjacent_perimeter_pit",
          severity: "warning",
          cell: foot,
          message: `The doorway at (${x},${y},${z}) has no solid threshold at (${belowKey}) outside the footprint and no confirmed safe step down. Record this hazard in route.warnings.`,
        });
      }
    }
  }
  reportFootingPits("doorway threshold", thresholdPits);

  if (bestCount > 0) {
    const foundationColumns = new Map<string, { x: number; z: number; minY: number; maxY: number }>();
    for (const { x, y, z, expect } of plannedByKey.values()) {
      if (y > groundCourseY || NON_SUPPORTING_BLOCKS.has(expect)) continue;
      const key = `${x},${z}`;
      const column = foundationColumns.get(key);
      if (column) {
        column.minY = Math.min(column.minY, y);
        column.maxY = Math.max(column.maxY, y);
      } else {
        foundationColumns.set(key, { x, z, minY: y, maxY: y });
      }
    }
    const foundationPits: SpatialCellCoord[] = [];
    for (const { x, z, minY, maxY } of foundationColumns.values()) {
      const belowKey = keyOf(x, minY - 1, z);
      if (!plannedByKey.has(belowKey) && observedGap(observedByKey.get(belowKey))) {
        foundationPits.push({ x, y: minY - 1, z });
      }
      for (let y = minY + 1; y < maxY; y += 1) {
        const key = keyOf(x, y, z);
        const planned = plannedByKey.get(key);
        if (planned ? NON_SUPPORTING_BLOCKS.has(planned.expect) : observedGap(observedByKey.get(key))) {
          foundationPits.push({ x, y, z });
        }
      }
    }
    reportFootingPits("foundation or floor", foundationPits);

    const interiorPits: SpatialCellCoord[] = [];
    for (const { x, y, z, expect } of plannedByKey.values()) {
      if (expect !== "empty" || y !== groundCourseY) continue;
      const belowKey = keyOf(x, y - 1, z);
      if (!plannedSolidAt(belowKey) && observedGap(observedByKey.get(belowKey), FLUID_BLOCKS)) {
        interiorPits.push({ x, y: y - 1, z });
      }
    }
    reportFootingPits("ground-floor walking", interiorPits);
  }

  // Check face-connected placement support at the time of each phase.
  const placedSolids = new Set<string>();
  const cleared = new Set<string>();
  const phases = input.phases?.length ? input.phases : [{ phaseId: undefined, cells: input.cells, suggestedVantage: undefined }];
  for (const { phaseId, cells, suggestedVantage } of phases) {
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
        // Unread terrain may contain a support.
        return !observedGap(observedByKey.get(neighbor));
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
    if (suggestedVantage) {
      const { x, y, z } = suggestedVantage;
      const belowKey = keyOf(x, y - 1, z);
      if (cleared.has(belowKey) || (!placedSolids.has(belowKey) && observedGap(observedByKey.get(belowKey)))) {
        reportedPitKeys.add(belowKey);
        issues.push({
          code: "unfilled_terrain_pit",
          severity: "error",
          cell: { x, y: y - 1, z },
          message: `The suggestedVantage at (${x},${y},${z}) in phase "${phaseId}" lacks footing at (${belowKey}). Provide solid footing by that phase or choose a supported vantage.`,
        });
      }
    }
  }

  if (bestCount > 0) {
    const groundFloorY = groundCourseY - 1;
    const apronPits: SpatialCellCoord[] = [];
    for (const [key, obs] of observedByKey) {
      const { x, y, z } = obs;
      if (y !== groundFloorY || reportedPitKeys.has(key)) continue;
      const distance = distanceFromFootprint(x, z);
      if (distance === 0 || distance > 2) continue;
      if (observedGap(obs, FLUID_BLOCKS) && observedGap(observedByKey.get(keyOf(x, y - 1, z)))) {
        apronPits.push({ x, y, z });
      }
    }
    if (apronPits.length) {
      const samples = apronPits.slice(0, 3).map(({ x, y, z }) => `(${x},${y},${z})`).join(", ");
      issues.push({
        code: "adjacent_perimeter_pit",
        severity: "warning",
        cell: apronPits[0],
        message: `${apronPits.length} perimeter apron column(s) have two surveyed levels without solid footing, starting at ${samples}. Record these adjacent pits in route.warnings.`,
      });
    }
  }

  return issues;
}

export const MINECRAFT_BLUEPRINT_DESIGN_SPEC: BlueprintDesignDomainSpec = Object.freeze({
  domainId: "minecraft.voxel-3d",
  representation: "voxel-3d",
  designPrompt: MINECRAFT_BLUEPRINT_DESIGN_PROMPT,
  nonSupportingLabels: Object.freeze([...NON_SUPPORTING_BLOCKS]),
  validateDesign: validateMinecraftBlueprintDesign,
  codec: MINECRAFT_BLUEPRINT_CODEC,
});
