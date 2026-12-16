/**
 * Bounded exact-position block readback.
 *
 * B10 capabilities need the identity of an exact cell outside the body
 * neighbourhood (a portal entrance, a torch target, an excavation cell). This
 * is a `local_sensor` read of the loaded world view, not visibility and not a
 * map: an unloaded cell is `not_loaded`, an unreadable transport is `unknown`,
 * and neither becomes air. The reader performs no game write and no scan.
 */

import { Vec3 } from "vec3";

import type {
  MinecraftBlockPosition,
  MinecraftSnapshotOnlineState,
} from "./snapshot.ts";

export const MAX_BLOCK_READS = 32;

export interface MinecraftEntityPathBarrier {
  readonly block: string;
  readonly label: string;
  readonly position: MinecraftBlockPosition;
  readonly open?: boolean;
}

const NON_OPAQUE_OCCLUSION_BLOCKS: ReadonlySet<string> = new Set([
  "air",
  "cave_air",
  "void_air",
  "water",
  "flowing_water",
  "torch",
  "wall_torch",
  "soul_torch",
  "soul_wall_torch",
  "redstone_torch",
  "redstone_wall_torch",
  "lantern",
  "soul_lantern",
  "short_grass",
  "grass",
  "tall_grass",
  "fern",
  "large_fern",
  "dead_bush",
  "vine",
  "glow_lichen",
  "snow",
  "ladder",
  "scaffolding",
  "cobweb",
  "rail",
  "powered_rail",
  "detector_rail",
  "activator_rail",
  "sugar_cane",
  "kelp",
  "kelp_plant",
  "seagrass",
  "tall_seagrass",
  "tripwire",
  "tripwire_hook",
  "string",
  "lever",
  "glass",
  "glass_pane",
  "iron_bars",
  "chain",
  "bamboo",
  "bamboo_sapling",
  "dandelion",
  "poppy",
  "blue_orchid",
  "allium",
  "azure_bluet",
  "oxeye_daisy",
  "cornflower",
  "lily_of_the_valley",
  "sunflower",
  "lilac",
  "rose_bush",
  "peony",
  "red_mushroom",
  "brown_mushroom",
  "crimson_fungus",
  "warped_fungus",
  "torchflower",
  "pitcher_plant",
  "sweet_berry_bush",
  "cave_vines",
  "cave_vines_plant",
  "wheat",
  "carrots",
  "potatoes",
  "beetroots",
  "nether_wart",
  "nether_portal",
  "end_portal",
  "end_gateway",
  "redstone_wire",
]);

type BlockProperties = Readonly<Record<string, unknown>>;

const PARTIAL_VOLUME_BLOCKS: ReadonlySet<string> = new Set([
  "chest",
  "trapped_chest",
  "ender_chest",
  "enchanting_table",
  "lectern",
  "anvil",
  "chipped_anvil",
  "damaged_anvil",
  "hopper",
  "brewing_stand",
  "cauldron",
  "water_cauldron",
  "lava_cauldron",
  "powder_snow_cauldron",
  "end_portal_frame",
  "bell",
  "daylight_detector",
  "composter",
  "grindstone",
  "stonecutter",
]);

const FACE_NORMALS: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

/**
 * Returns true when a block occludes physical line of sight (solid opaque
 * terrain, rock, ores, wood, etc.). Non-opaque air, fluids, foliage, glass,
 * torches, and thin attachments let sight pass through. A property reader
 * enables partial-volume handling for block sight without changing name-only
 * callers.
 */
export function isOpaqueOcclusionBlock(
  name: string,
  readProperties?: () => BlockProperties | null
): boolean {
  if (NON_OPAQUE_OCCLUSION_BLOCKS.has(name)) return false;
  if (name === "tinted_glass") return true;
  if (
    name.endsWith("_leaves") ||
    name.endsWith("_glass") ||
    name.endsWith("_glass_pane") ||
    name.endsWith("_sapling") ||
    name.endsWith("_carpet") ||
    name.endsWith("_sign") ||
    name.endsWith("_banner") ||
    name.endsWith("_button") ||
    name.endsWith("_pressure_plate") ||
    name.endsWith("_fence") ||
    name.endsWith("_fence_gate") ||
    name.endsWith("_tulip")
  ) {
    return false;
  }
  if (readProperties !== undefined) {
    // Partial blocks can expose a voxel face without a full shape raycast.
    if (name.endsWith("_stairs") || name.endsWith("_bed") || PARTIAL_VOLUME_BLOCKS.has(name)) {
      return false;
    }
    if (hasOpenBlockState(name)) {
      return readOpenBlockState(readProperties()) !== true;
    }
    if (name.endsWith("_slab")) {
      const type = readProperties()?.type;
      return type !== "bottom" && type !== "top";
    }
  }
  return true;
}

/** Whether the block has a 1.5-block collision height when closed or solid. */
export function isTallBarrierBlock(name: string): boolean {
  return name.endsWith("_fence") || name.endsWith("_fence_gate") || name.endsWith("_wall");
}

function hasOpenBlockState(name: string): boolean {
  return name.endsWith("_door") || name.endsWith("_trapdoor") || name.endsWith("_fence_gate");
}

export function readOpenBlockState(properties: BlockProperties | null | undefined): boolean | null {
  const open = properties?.open;
  if (open === true || open === "true") return true;
  if (open === false || open === "false") return false;
  return null;
}

export function isCaveVineBlock(name: string): boolean {
  return name === "cave_vines" || name === "cave_vines_plant";
}

export function readCaveVineBerriesState(
  properties: BlockProperties | null | undefined
): boolean | null {
  const berries = properties?.berries;
  if (berries === true || berries === "true") return true;
  if (berries === false || berries === "false") return false;
  return null;
}

export function readEndPortalFrameEyeState(
  properties: BlockProperties | null | undefined
): boolean | null {
  const eye = properties?.eye;
  if (eye === true || eye === "true") return true;
  if (eye === false || eye === "false") return false;
  return null;
}

export const CROP_MAX_AGE: Readonly<Record<string, number>> = Object.freeze({
  wheat: 7,
  carrots: 7,
  potatoes: 7,
  melon_stem: 7,
  pumpkin_stem: 7,
  beetroots: 3,
  nether_wart: 3,
  sweet_berry_bush: 3,
  cocoa: 2,
});

export function readNonNegativeIntProperty(
  properties: Readonly<Record<string, unknown>> | null | undefined,
  key: string
): number | null {
  if (properties === null || properties === undefined) return null;
  const raw = properties[key];
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) {
    return raw;
  }
  if (typeof raw === "string" && /^\d+$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Formats observed crop age counts in descending age order, e.g.
 * `6/7 x1, 5/7 x3, 1/7 x4`.
 */
export function formatCropAgeBreakdown(
  ageCounts: ReadonlyMap<number, number>,
  maxAge: number,
  options?: { readonly markMature?: boolean }
): string {
  const markMature = options?.markMature === true;
  return [...ageCounts.entries()]
    .filter(([age, count]) => Number.isInteger(age) && age >= 0 && count > 0)
    .sort((left, right) => right[0] - left[0])
    .map(([age, count]) =>
      markMature && age >= maxAge
        ? `${age}/${maxAge}(mature) x${count}`
        : `${age}/${maxAge} x${count}`
    )
    .join(", ");
}

/**
 * Formats a concise block label with known state. Missing or unrecognized
 * properties leave the label unchanged.
 */
export function formatBlockLabelWithState(
  name: string,
  properties: Readonly<Record<string, unknown>> | null | undefined
): string {
  const maxAge = CROP_MAX_AGE[name];
  if (maxAge !== undefined) {
    const age = readNonNegativeIntProperty(properties, "age");
    if (age !== null && age <= maxAge) {
      return `${name}(age=${age}/${maxAge}${age >= maxAge ? ",mature" : ""})`;
    }
  }
  if (name === "farmland") {
    const moisture = readNonNegativeIntProperty(properties, "moisture");
    if (moisture !== null && moisture <= 7) {
      return `farmland(moisture=${moisture}/7${moisture === 0 ? ",dry" : ""})`;
    }
  }
  if (name === "water" || name === "lava") {
    const level = readNonNegativeIntProperty(properties, "level");
    if (level !== null && level <= 15) {
      if (level === 0) return `${name}(source)`;
      if (level <= 7) return `${name}(flowing,level=${level})`;
      return `${name}(falling,level=${level})`;
    }
  }
  if (isCaveVineBlock(name)) {
    const berries = readCaveVineBerriesState(properties);
    if (berries !== null) return `${name}(${berries ? "berries" : "no_berries"})`;
  }
  if (hasOpenBlockState(name)) {
    const open = readOpenBlockState(properties);
    if (open !== null) return `${name}(${open ? "open" : "closed"})`;
  }
  if (name === "end_portal_frame") {
    const eye = readEndPortalFrameEyeState(properties);
    if (eye !== null) return `end_portal_frame(eye=${eye})`;
  }
  if (name === "composter") {
    const level = readNonNegativeIntProperty(properties, "level");
    if (level !== null && level <= 8) {
      return `composter(level=${level}/8${level === 8 ? ",ready" : ""})`;
    }
  }
  if (name.endsWith("_sapling")) {
    const stage = readNonNegativeIntProperty(properties, "stage");
    if (stage !== null && stage <= 1) {
      return `${name}(stage=${stage})`;
    }
  }
  if (name.endsWith("_slab")) {
    const type = properties?.type;
    if (type === "bottom" || type === "top" || type === "double") return `${name}(${type})`;
  }
  if (name.endsWith("_stairs")) {
    const half = properties?.half;
    if (half === "top" || half === "bottom") return `${name}(${half})`;
  }
  return name;
}

/** Returns true when a block name has state annotations formatted by `formatBlockLabelWithState`. */
export function hasStateLabelAnnotation(name: string): boolean {
  return (
    name === "farmland" ||
    name === "water" ||
    name === "lava" ||
    name === "end_portal_frame" ||
    name === "composter" ||
    name.endsWith("_sapling") ||
    isCaveVineBlock(name) ||
    CROP_MAX_AGE[name] !== undefined ||
    hasOpenBlockState(name) ||
    name.endsWith("_slab") ||
    name.endsWith("_stairs")
  );
}

/** Samples walk barriers along a bounded feet-level segment through loaded cells. */
export function findDirectPathBarrier(
  readName: (x: number, y: number, z: number) => string | null,
  fromFeet: { readonly x: number; readonly y: number; readonly z: number },
  toFeet: { readonly x: number; readonly y: number; readonly z: number },
  readProperties?: (x: number, y: number, z: number) => BlockProperties | null,
  maxDistance = 16
): MinecraftEntityPathBarrier | null {
  const dx = toFeet.x - fromFeet.x;
  const dy = toFeet.y - fromFeet.y;
  const dz = toFeet.z - fromFeet.z;
  const distance = Math.hypot(dx, dy, dz);
  if (!Number.isFinite(distance) || distance > maxDistance) return null;

  const barrierAt = (x: number, y: number, z: number, start: boolean): MinecraftEntityPathBarrier | null => {
    const block = readName(x, y, z);
    if (block === null) return null;
    if (block.endsWith("_fence_gate") || block.endsWith("_door")) {
      const props = readProperties?.(x, y, z);
      const open = readOpenBlockState(props);
      if (open === true || (start && open !== false)) return null;
      return {
        block,
        label: formatBlockLabelWithState(block, props),
        position: { x, y, z },
        ...(open === null ? {} : { open }),
      };
    }
    if (start) return null;
    if (
      isTallBarrierBlock(block) ||
      block === "glass" ||
      block === "tinted_glass" ||
      block === "glass_pane" ||
      block.endsWith("_glass") ||
      block.endsWith("_glass_pane") ||
      block === "iron_bars"
    ) {
      return { block, label: block, position: { x, y, z } };
    }
    if (isOpaqueOcclusionBlock(block, readProperties && (() => readProperties(x, y, z)))) {
      const above = readName(x, y + 1, z);
      if (above !== null && isOpaqueOcclusionBlock(above, readProperties && (() => readProperties(x, y + 1, z)))) {
        return { block, label: block, position: { x, y, z } };
      }
    }
    return null;
  };

  const fromY = fromFeet.y + 0.5;
  let x = Math.floor(fromFeet.x);
  let y = Math.floor(fromY);
  let z = Math.floor(fromFeet.z);
  const targetX = Math.floor(toFeet.x);
  const targetY = Math.floor(toFeet.y + 0.5);
  const targetZ = Math.floor(toFeet.z);
  const stepX = Math.sign(dx);
  const stepY = Math.sign(dy);
  const stepZ = Math.sign(dz);
  const tDeltaX = Math.abs(1 / dx);
  const tDeltaY = Math.abs(1 / dy);
  const tDeltaZ = Math.abs(1 / dz);
  let tMaxX = x === targetX ? Infinity : (x + (stepX > 0 ? 1 : 0) - fromFeet.x) / dx;
  let tMaxY = y === targetY ? Infinity : (y + (stepY > 0 ? 1 : 0) - fromY) / dy;
  let tMaxZ = z === targetZ ? Infinity : (z + (stepZ > 0 ? 1 : 0) - fromFeet.z) / dz;

  for (let steps = 0; steps < 32; steps += 1) {
    const barrier = barrierAt(x, y, z, steps === 0);
    if (barrier !== null) return barrier;
    if (x === targetX && y === targetY && z === targetZ) break;

    // Advance tied axes together so a corner touch does not sample a side cell.
    const nextT = Math.min(tMaxX, tMaxY, tMaxZ);
    if (tMaxX === nextT) {
      x += stepX;
      tMaxX = x === targetX ? Infinity : tMaxX + tDeltaX;
    }
    if (tMaxY === nextT) {
      y += stepY;
      tMaxY = y === targetY ? Infinity : tMaxY + tDeltaY;
    }
    if (tMaxZ === nextT) {
      z += stepZ;
      tMaxZ = z === targetZ ? Infinity : tMaxZ + tDeltaZ;
    }
  }
  return null;
}

/** Blocks a fired projectile while still letting light and sight through. */
function isProjectileBarrierBlock(block: string | null): block is string {
  return block !== null && (
    block === "iron_bars" ||
    block === "glass" ||
    block === "tinted_glass" ||
    block === "glass_pane" ||
    block.endsWith("_glass") ||
    block.endsWith("_glass_pane") ||
    isOpaqueOcclusionBlock(block)
  );
}

/**
 * Reports the viewer-facing wall of a crystal enclosure (3x3x3 at radius 1 or
 * vanilla Java 1.20.1 End Pillar 5x5x4 `iron_bars` cage at radius 2).
 *
 * End crystals rest inside transparent `iron_bars` cages, so terrain sight
 * still sees the crystal while a fired arrow cannot reach it. Only the
 * viewer-facing wall cells along the ray (and the roof when the viewer is
 * above) are sampled: breaking the facing wall leaves `air` there and yields
 * null, telling the caller that this side of the cage is open.
 */
export function findCrystalEnclosureBarrier(
  readName: (x: number, y: number, z: number) => string | null,
  viewerPos: { readonly x: number; readonly y: number; readonly z: number },
  crystalPos: { readonly x: number; readonly y: number; readonly z: number }
): MinecraftEntityPathBarrier | null {
  const cx = Math.floor(crystalPos.x);
  const cy = Math.floor(crystalPos.y);
  const cz = Math.floor(crystalPos.z);
  const dx = viewerPos.x - crystalPos.x;
  const dy = viewerPos.y - crystalPos.y;
  const dz = viewerPos.z - crystalPos.z;
  const maxAbs = Math.max(Math.abs(dx), Math.abs(dz));
  const cells: Array<readonly [number, number, number]> = [];
  if (maxAbs >= 0.5) {
    // Project the crystal-to-viewer direction onto both radius-1 (3x3) and
    // radius-2 (vanilla 5x5x4 End Pillar) cage shells so an off-axis viewer
    // only checks the wall its ray actually crosses.
    for (const radius of [1, 2] as const) {
      const ox = Math.round((dx / maxAbs) * radius);
      const oz = Math.round((dz / maxAbs) * radius);
      cells.push([cx + ox, cy, cz + oz], [cx + ox, cy + 1, cz + oz]);
    }
  }
  if (dy > 1.5) cells.push([cx, cy + 2, cz], [cx, cy + 3, cz]);
  for (const [x, y, z] of cells) {
    const block = readName(x, y, z);
    if (isProjectileBarrierBlock(block)) {
      return { block, label: block, position: { x, y, z } };
    }
  }
  return null;
}

/**
 * Visual height (in blocks, `(0, 1)`) of a horizontal flowing lava voxel
 * (`level` 1..7) when no lava sits immediately above it, matching vanilla Java
 * 1.20.1 (`(8 - level) / 9`). Returns `null` for non-lava blocks, sources
 * (`level === 0`), falling lava (`level >= 8`), missing/invalid levels, or any
 * flowing lava capped by lava above — all of which remain full 1x1x1 opaque
 * occluders (zero x-ray under lava lakes or behind lava falls).
 */
export function partialFlowingLavaHeight(
  name: string,
  properties: Readonly<Record<string, unknown>> | null | undefined,
  blockAbove?: string | null
): number | null {
  if (name !== "lava" && name !== "flowing_lava") return null;
  if (blockAbove === "lava" || blockAbove === "flowing_lava") return null;
  const level = readNonNegativeIntProperty(properties, "level");
  if (level === null || level < 1 || level > 7) return null;
  return (8 - level) / 9;
}

/**
 * Returns the vertical occlusion height in `[0, 1]` of one loaded voxel:
 * `0` for non-occluding cells, `(0, 1)` for horizontal flowing lava `level 1..7`
 * (not capped by lava above), and `1` for unloaded or full-opaque blocks.
 */
function voxelOcclusionHeight(
  readName: (x: number, y: number, z: number) => string | null,
  readProperties: ((x: number, y: number, z: number) => BlockProperties | null) | undefined,
  x: number,
  y: number,
  z: number
): number {
  const name = readName(x, y, z);
  if (name === null) return 1;
  const props = readProperties === undefined ? null : readProperties(x, y, z);
  if (!isOpaqueOcclusionBlock(name, readProperties === undefined ? undefined : () => props)) {
    return 0;
  }
  if (readProperties !== undefined) {
    const partial = partialFlowingLavaHeight(name, props, readName(x, y + 1, z));
    if (partial !== null) return partial;
  }
  return 1;
}

function targetVisualTopY(
  readName: (x: number, y: number, z: number) => string | null,
  readProperties: ((x: number, y: number, z: number) => BlockProperties | null) | undefined,
  target: MinecraftBlockPosition
): number {
  const name = readName(target.x, target.y, target.z);
  if (name !== "lava" && name !== "flowing_lava") return 1;
  const above = readName(target.x, target.y + 1, target.z);
  if (above === "lava" || above === "flowing_lava") return 1;
  const level = readNonNegativeIntProperty(readProperties?.(target.x, target.y, target.z), "level");
  if (level === null || level >= 8) return 1;
  return (8 - level) / 9;
}

function rayClearToBlock(
  occlusionHeightAt: (x: number, y: number, z: number) => number,
  eye: { readonly x: number; readonly y: number; readonly z: number },
  targetPoint: { readonly x: number; readonly y: number; readonly z: number },
  targetBlock: MinecraftBlockPosition
): boolean {
  const dx = targetPoint.x - eye.x;
  const dy = targetPoint.y - eye.y;
  const dz = targetPoint.z - eye.z;
  const startX = Math.floor(eye.x);
  const startY = Math.floor(eye.y);
  const startZ = Math.floor(eye.z);
  let vx = startX;
  let vy = startY;
  let vz = startZ;

  const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;

  const tDeltaX = stepX === 0 ? Number.POSITIVE_INFINITY : Math.abs(1 / dx);
  const tDeltaY = stepY === 0 ? Number.POSITIVE_INFINITY : Math.abs(1 / dy);
  const tDeltaZ = stepZ === 0 ? Number.POSITIVE_INFINITY : Math.abs(1 / dz);

  let tMaxX =
    stepX === 0
      ? Number.POSITIVE_INFINITY
      : ((stepX > 0 ? vx + 1 : vx) - eye.x) / dx;
  let tMaxY =
    stepY === 0
      ? Number.POSITIVE_INFINITY
      : ((stepY > 0 ? vy + 1 : vy) - eye.y) / dy;
  let tMaxZ =
    stepZ === 0
      ? Number.POSITIVE_INFINITY
      : ((stepZ > 0 ? vz + 1 : vz) - eye.z) / dz;

  let entryT = 0;
  for (let steps = 0; steps < 64; steps += 1) {
    if (vx === targetBlock.x && vy === targetBlock.y && vz === targetBlock.z) {
      return true;
    }
    const nextT = Math.min(tMaxX, tMaxY, tMaxZ);
    const exitT = Math.min(nextT, 1);
    if (vx !== startX || vy !== startY || vz !== startZ) {
      const occHeight = occlusionHeightAt(vx, vy, vz);
      if (occHeight >= 1) return false;
      if (occHeight > 0) {
        const yEntry = eye.y + dy * entryT;
        const yExit = eye.y + dy * exitT;
        if (Math.min(yEntry, yExit) <= vy + occHeight + 1e-6) {
          return false;
        }
      }
    }
    if (nextT > 1) return true;
    entryT = nextT;
    if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
      vx += stepX;
      tMaxX += tDeltaX;
    } else if (tMaxY <= tMaxZ) {
      vy += stepY;
      tMaxY += tDeltaY;
    } else {
      vz += stepZ;
      tMaxZ += tDeltaZ;
    }
  }
  return false;
}

const FACE_SAMPLE_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [0.5, 0.5],
  [0.2, 0.2],
  [0.2, 0.8],
  [0.8, 0.2],
  [0.8, 0.8],
];

const PARTIAL_STRIP_HORIZONTAL_OFFSETS: readonly number[] = [0.5, 0.2, 0.8];

/**
 * Physical line-of-sight check that prevents x-ray perception through solid
 * terrain and opaque fluid bodies. Uses an O(1) exposed-face prefilter followed
 * by 3D DDA raycasts from the eye position to each exposed face (center and
 * four inset corners, or the exposed upper air strip above adjacent horizontal
 * flowing lava, closest face first).
 */
export function isBlockVisuallyObserved(
  readName: (x: number, y: number, z: number) => string | null,
  eye: { readonly x: number; readonly y: number; readonly z: number },
  target: MinecraftBlockPosition,
  readProperties?: (x: number, y: number, z: number) => BlockProperties | null
): boolean {
  if (
    Math.floor(eye.x) === target.x &&
    Math.floor(eye.y) === target.y &&
    Math.floor(eye.z) === target.z
  ) {
    return true;
  }
  const occlusionHeightAt = (x: number, y: number, z: number): number =>
    voxelOcclusionHeight(readName, readProperties, x, y, z);
  const exposedFaces: Array<{
    readonly nx: number;
    readonly ny: number;
    readonly nz: number;
    readonly distSq: number;
    readonly stripMinY: number | null;
    readonly stripMaxY: number | null;
  }> = [];
  let cachedTargetTopY: number | null = null;
  for (const [nx, ny, nz] of FACE_NORMALS) {
    const adjOcc = occlusionHeightAt(target.x + nx, target.y + ny, target.z + nz);
    if (adjOcc >= 1) continue;
    // Partial flowing lava sitting directly on top of a block covers its top face.
    if (ny === 1 && adjOcc > 0) continue;
    let stripMinY: number | null = null;
    let stripMaxY: number | null = null;
    if (ny === 0 && adjOcc > 0) {
      if (cachedTargetTopY === null) {
        cachedTargetTopY = targetVisualTopY(readName, readProperties, target);
      }
      const minV = adjOcc + 0.04;
      const maxV = Math.min(cachedTargetTopY - 0.02, 0.96);
      if (minV >= maxV) continue;
      stripMinY = minV;
      stripMaxY = maxV;
    }
    const fx = target.x + 0.5 + nx * 0.48;
    const fy =
      stripMinY !== null && stripMaxY !== null
        ? target.y + (stripMinY + stripMaxY) / 2
        : target.y + 0.5 + ny * 0.48;
    const fz = target.z + 0.5 + nz * 0.48;
    const distSq = (fx - eye.x) ** 2 + (fy - eye.y) ** 2 + (fz - eye.z) ** 2;
    exposedFaces.push({ nx, ny, nz, distSq, stripMinY, stripMaxY });
  }
  if (exposedFaces.length === 0) return false;
  exposedFaces.sort((left, right) => left.distSq - right.distSq);
  for (const face of exposedFaces) {
    if (face.stripMinY !== null && face.stripMaxY !== null) {
      const yOffsets = [(face.stripMinY + face.stripMaxY) / 2, face.stripMaxY];
      for (const yOff of yOffsets) {
        for (const w of PARTIAL_STRIP_HORIZONTAL_OFFSETS) {
          const point =
            face.nx !== 0
              ? { x: target.x + 0.5 + face.nx * 0.48, y: target.y + yOff, z: target.z + w }
              : { x: target.x + w, y: target.y + yOff, z: target.z + 0.5 + face.nz * 0.48 };
          if (rayClearToBlock(occlusionHeightAt, eye, point, target)) {
            return true;
          }
        }
      }
      continue;
    }
    for (const [u, w] of FACE_SAMPLE_OFFSETS) {
      const point =
        face.nx !== 0
          ? { x: target.x + 0.5 + face.nx * 0.48, y: target.y + u, z: target.z + w }
          : face.ny !== 0
            ? { x: target.x + u, y: target.y + 0.5 + face.ny * 0.48, z: target.z + w }
            : { x: target.x + u, y: target.y + w, z: target.z + 0.5 + face.nz * 0.48 };
      if (rayClearToBlock(occlusionHeightAt, eye, point, target)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Finds the first visible foreground blocker along a zero-x-ray 3D DDA ray from
 * `eye` toward the center of `targetBlock`. Stops at the very first opaque,
 * fluid-body, or unloaded cell before reaching `targetBlock`, never reading or
 * revealing `targetBlock` itself.
 */
export function findFirstLineOfSightBlocker(
  readName: (x: number, y: number, z: number) => string | null,
  readProperties: ((x: number, y: number, z: number) => BlockProperties | null) | undefined,
  eye: { readonly x: number; readonly y: number; readonly z: number },
  targetBlock: MinecraftBlockPosition
): MinecraftEntityPathBarrier | null {
  const startX = Math.floor(eye.x);
  const startY = Math.floor(eye.y);
  const startZ = Math.floor(eye.z);
  if (startX === targetBlock.x && startY === targetBlock.y && startZ === targetBlock.z) {
    return null;
  }
  const eyeName = readName(startX, startY, startZ);
  if (eyeName === null) {
    return { block: "unloaded", label: "unloaded", position: { x: startX, y: startY, z: startZ } };
  }
  const eyeProps = readProperties?.(startX, startY, startZ) ?? null;
  if (isOpaqueOcclusionBlock(eyeName, readProperties === undefined ? undefined : () => eyeProps)) {
    return {
      block: eyeName,
      label: formatBlockLabelWithState(eyeName, eyeProps),
      position: { x: startX, y: startY, z: startZ },
    };
  }

  const targetPoint = {
    x: targetBlock.x + 0.5,
    y: targetBlock.y + 0.5,
    z: targetBlock.z + 0.5,
  };
  const dx = targetPoint.x - eye.x;
  const dy = targetPoint.y - eye.y;
  const dz = targetPoint.z - eye.z;
  let vx = startX;
  let vy = startY;
  let vz = startZ;

  const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;

  const tDeltaX = stepX === 0 ? Number.POSITIVE_INFINITY : Math.abs(1 / dx);
  const tDeltaY = stepY === 0 ? Number.POSITIVE_INFINITY : Math.abs(1 / dy);
  const tDeltaZ = stepZ === 0 ? Number.POSITIVE_INFINITY : Math.abs(1 / dz);

  let tMaxX =
    stepX === 0
      ? Number.POSITIVE_INFINITY
      : ((stepX > 0 ? vx + 1 : vx) - eye.x) / dx;
  let tMaxY =
    stepY === 0
      ? Number.POSITIVE_INFINITY
      : ((stepY > 0 ? vy + 1 : vy) - eye.y) / dy;
  let tMaxZ =
    stepZ === 0
      ? Number.POSITIVE_INFINITY
      : ((stepZ > 0 ? vz + 1 : vz) - eye.z) / dz;

  let entryT = 0;
  for (let steps = 0; steps < 64; steps += 1) {
    if (vx === targetBlock.x && vy === targetBlock.y && vz === targetBlock.z) {
      return null;
    }
    const nextT = Math.min(tMaxX, tMaxY, tMaxZ);
    const exitT = Math.min(nextT, 1);
    if (vx !== startX || vy !== startY || vz !== startZ) {
      const name = readName(vx, vy, vz);
      if (name === null) {
        return { block: "unloaded", label: "unloaded", position: { x: vx, y: vy, z: vz } };
      }
      const occHeight = voxelOcclusionHeight(readName, readProperties, vx, vy, vz);
      const blocked =
        occHeight >= 1 ||
        (occHeight > 0 &&
          Math.min(eye.y + dy * entryT, eye.y + dy * exitT) <= vy + occHeight + 1e-6);
      if (blocked) {
        return {
          block: name,
          label: formatBlockLabelWithState(name, readProperties?.(vx, vy, vz)),
          position: { x: vx, y: vy, z: vz },
        };
      }
    }
    if (nextT > 1) return null;
    entryT = nextT;
    if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
      vx += stepX;
      tMaxX += tDeltaX;
    } else if (tMaxY <= tMaxZ) {
      vy += stepY;
      tMaxY += tDeltaY;
    } else {
      vz += stepZ;
      tMaxZ += tDeltaZ;
    }
  }
  return null;
}

function findObservedOpaqueRayBlocker(
  readName: (x: number, y: number, z: number) => string | null,
  eye: { readonly x: number; readonly y: number; readonly z: number },
  targetPoint: { readonly x: number; readonly y: number; readonly z: number }
): MinecraftEntityPathBarrier | null {
  const dx = targetPoint.x - eye.x;
  const dy = targetPoint.y - eye.y;
  const dz = targetPoint.z - eye.z;
  const startX = Math.floor(eye.x);
  const startY = Math.floor(eye.y);
  const startZ = Math.floor(eye.z);
  const targetX = Math.floor(targetPoint.x);
  const targetY = Math.floor(targetPoint.y);
  const targetZ = Math.floor(targetPoint.z);

  let vx = startX;
  let vy = startY;
  let vz = startZ;

  const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;

  const tDeltaX = stepX === 0 ? Number.POSITIVE_INFINITY : Math.abs(1 / dx);
  const tDeltaY = stepY === 0 ? Number.POSITIVE_INFINITY : Math.abs(1 / dy);
  const tDeltaZ = stepZ === 0 ? Number.POSITIVE_INFINITY : Math.abs(1 / dz);

  let tMaxX =
    stepX === 0
      ? Number.POSITIVE_INFINITY
      : ((stepX > 0 ? vx + 1 : vx) - eye.x) / dx;
  let tMaxY =
    stepY === 0
      ? Number.POSITIVE_INFINITY
      : ((stepY > 0 ? vy + 1 : vy) - eye.y) / dy;
  let tMaxZ =
    stepZ === 0
      ? Number.POSITIVE_INFINITY
      : ((stepZ > 0 ? vz + 1 : vz) - eye.z) / dz;

  const maxSteps = Math.min(
    256,
    Math.abs(targetX - startX) +
      Math.abs(targetY - startY) +
      Math.abs(targetZ - startZ) +
      2
  );
  for (let steps = 0; steps < maxSteps; steps += 1) {
    if (vx !== startX || vy !== startY || vz !== startZ) {
      const name = readName(vx, vy, vz);
      // Partial terrain can leave open space within its voxel. Keep slabs
      // opaque here because the name also describes a full double slab.
      if (
        name !== null &&
        isOpaqueOcclusionBlock(name) &&
        !/_(?:stairs|wall|trapdoor|door|bed)$/.test(name)
      ) {
        return { block: name, label: name, position: { x: vx, y: vy, z: vz } };
      }
    }
    // An edge sample may end inside a solid voxel next to the entity.
    if (vx === targetX && vy === targetY && vz === targetZ) {
      return null;
    }
    const nextT = Math.min(tMaxX, tMaxY, tMaxZ);
    if (nextT > 1) return null;
    if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
      vx += stepX;
      tMaxX += tDeltaX;
    } else if (tMaxY <= tMaxZ) {
      vy += stepY;
      tMaxY += tDeltaY;
    } else {
      vz += stepZ;
      tMaxZ += tDeltaZ;
    }
  }
  return null;
}

/**
 * Returns the first observed opaque terrain blocker when every line-of-sight
 * ray from the player's eye to the entity's body (feet, torso, head, and
 * torso/head horizontal edges) hits an observed opaque block, or null if any
 * ray is clear. Unloaded cells (`null`) do not count as confirmed occlusion.
 */
export function findEntityTerrainOccluder(
  readName: (x: number, y: number, z: number) => string | null,
  eye: { readonly x: number; readonly y: number; readonly z: number },
  entityPosition: { readonly x: number; readonly y: number; readonly z: number },
  entityHeight: number | null,
  entityWidth: number | null = null
): MinecraftEntityPathBarrier | null {
  const height =
    entityHeight !== null && Number.isFinite(entityHeight) && entityHeight > 0.1
      ? Math.min(entityHeight, 8)
      : 1.6;
  const wideEntity =
    entityWidth !== null && Number.isFinite(entityWidth) && entityWidth > 1;
  const headY = entityPosition.y + height * (wideEntity ? 0.95 : 0.85);
  const midY = entityPosition.y + height * 0.5;
  const feetY = entityPosition.y + Math.min(0.25, height * 0.25);
  const dx = entityPosition.x - eye.x;
  const dz = entityPosition.z - eye.z;
  const horiz = Math.hypot(dx, dz);
  const sideOffset =
    entityWidth !== null && Number.isFinite(entityWidth) && entityWidth > 0.6
      ? Math.min(entityWidth * 0.42, 1.5)
      : 0.28;
  const perpX = horiz > 1e-4 ? (-dz / horiz) * sideOffset : sideOffset;
  const perpZ = horiz > 1e-4 ? (dx / horiz) * sideOffset : 0;
  let samplePoints = [
    { x: entityPosition.x, y: headY, z: entityPosition.z },
    { x: entityPosition.x, y: midY, z: entityPosition.z },
    { x: entityPosition.x, y: feetY, z: entityPosition.z },
    { x: entityPosition.x + perpX, y: headY, z: entityPosition.z + perpZ },
    { x: entityPosition.x - perpX, y: headY, z: entityPosition.z - perpZ },
    { x: entityPosition.x + perpX, y: midY, z: entityPosition.z + perpZ },
    { x: entityPosition.x - perpX, y: midY, z: entityPosition.z - perpZ },
  ];
  if (wideEntity && horiz > 1e-4) {
    // Also sample the viewer-facing upper edge of wide entities (e.g. 2x2x2
    // end crystals on 5x5 obsidian pillars) so steep upward sightlines do not
    // falsely hide an exposed crystal behind the pillar rim.
    const frontX = entityPosition.x - (dx / horiz) * sideOffset;
    const frontZ = entityPosition.z - (dz / horiz) * sideOffset;
    samplePoints.push({ x: frontX, y: headY, z: frontZ });
  }
  if (entityHeight !== null && Number.isFinite(entityHeight) && entityHeight > 0 && entityHeight <= 0.5) {
    const cellX = Math.floor(entityPosition.x);
    const cellY = Math.floor(entityPosition.y);
    const cellZ = Math.floor(entityPosition.z);
    samplePoints.push({
      x: entityPosition.x,
      y: Math.min(cellY + 0.85, entityPosition.y + 0.45),
      z: entityPosition.z,
    });
    // A compact entity's body and edge samples must stay inside its voxel.
    const clampToCell = (value: number, cell: number) =>
      Math.max(cell, Math.min(value, cell + 1 - 1e-6));
    samplePoints = samplePoints.map(({ x, y, z }) => ({
      x: clampToCell(x, cellX),
      y: clampToCell(y, cellY),
      z: clampToCell(z, cellZ),
    }));
  }
  let firstBlocker: MinecraftEntityPathBarrier | null = null;
  for (const point of samplePoints) {
    const blocker = findObservedOpaqueRayBlocker(readName, eye, point);
    if (blocker === null) return null;
    firstBlocker ??= blocker;
  }
  return firstBlocker;
}

/**
 * Returns true only when every line-of-sight ray from the player's eye to the
 * entity's body hits an observed opaque block.
 */
export function isEntityOccludedByTerrain(
  readName: (x: number, y: number, z: number) => string | null,
  eye: { readonly x: number; readonly y: number; readonly z: number },
  entityPosition: { readonly x: number; readonly y: number; readonly z: number },
  entityHeight: number | null,
  entityWidth: number | null = null
): boolean {
  return findEntityTerrainOccluder(readName, eye, entityPosition, entityHeight, entityWidth) !== null;
}

export type MinecraftBlockReadStatus = "observed" | "not_loaded" | "unknown";

export interface MinecraftBlockReadFact {
  readonly position: MinecraftBlockPosition;
  readonly status: MinecraftBlockReadStatus;
  /** Block name when observed; never a guessed name. */
  readonly block: string | null;
  readonly stateId: number | null;
  readonly properties: Readonly<Record<string, unknown>> | null;
  readonly origin: "local_sensor";
  readonly method: "bot.blockAt";
  readonly observedAt: number;
  readonly diagnostic?: string;
}

export interface MinecraftBlockReadContext {
  readonly onlineState: MinecraftSnapshotOnlineState;
  readonly capturedAt: number;
  readonly sourceEpoch: number;
  readonly environmentRevision: string;
  readonly worldIdentity: string;
  readonly dimension: string;
}

export interface MinecraftBlockReadInput extends MinecraftBlockReadContext {
  readonly bot: {
    blockAt?(position: MinecraftBlockPosition): unknown;
  } | null;
  readonly positions: readonly MinecraftBlockPosition[];
}

export interface MinecraftBlockReadResult extends MinecraftBlockReadContext {
  readonly facts: readonly MinecraftBlockReadFact[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, 512);
  try {
    return String(error).slice(0, 512);
  } catch {
    return "unknown error";
  }
}

function assertPositions(positions: unknown): asserts positions is readonly MinecraftBlockPosition[] {
  if (!Array.isArray(positions) || positions.length < 1) {
    throw new TypeError("readBlocks requires between 1 and 32 positions");
  }
  if (positions.length > MAX_BLOCK_READS) {
    throw new TypeError(`readBlocks accepts at most ${MAX_BLOCK_READS} positions`);
  }
  for (const position of positions) {
    if (
      !isRecord(position) ||
      !Number.isInteger(position.x) ||
      !Number.isInteger(position.y) ||
      !Number.isInteger(position.z)
    ) {
      throw new TypeError("readBlocks positions must be integer block coordinates");
    }
  }
}

function readOne(
  bot: { blockAt?(position: MinecraftBlockPosition): unknown } | null,
  onlineState: MinecraftSnapshotOnlineState,
  position: MinecraftBlockPosition,
  observedAt: number
): MinecraftBlockReadFact {
  const base = {
    position: Object.freeze({ x: position.x, y: position.y, z: position.z }),
    origin: "local_sensor" as const,
    method: "bot.blockAt" as const,
    observedAt,
  };
  if (onlineState !== "online" || bot === null || typeof bot.blockAt !== "function") {
    return Object.freeze({
      ...base,
      status: "unknown" as const,
      block: null,
      stateId: null,
      properties: null,
      diagnostic:
        onlineState === "online"
          ? "the transport does not expose bot.blockAt"
          : `the connection is ${onlineState}`,
    });
  }
  try {
    const block: unknown = bot.blockAt(new Vec3(position.x, position.y, position.z));
    if (block === null || block === undefined) {
      return Object.freeze({
        ...base,
        status: "not_loaded" as const,
        block: null,
        stateId: null,
        properties: null,
      });
    }
    if (!isRecord(block) || typeof block.name !== "string" || block.name.length === 0) {
      return Object.freeze({
        ...base,
        status: "unknown" as const,
        block: null,
        stateId: null,
        properties: null,
        diagnostic: "the block view has no readable name",
      });
    }
    const stateId =
      typeof block.stateId === "number" && Number.isFinite(block.stateId)
        ? block.stateId
        : null;
    let properties: Record<string, unknown> | null = null;
    if (typeof block.getProperties === "function") {
      try {
        const value: unknown = (block.getProperties as () => unknown)();
        properties = isRecord(value) ? { ...value } : null;
      } catch {
        properties = null;
      }
    }
    return Object.freeze({
      ...base,
      status: "observed" as const,
      block: block.name,
      stateId,
      properties: properties === null ? null : Object.freeze(properties),
    });
  } catch (error) {
    return Object.freeze({
      ...base,
      status: "unknown" as const,
      block: null,
      stateId: null,
      properties: null,
      diagnostic: describeError(error),
    });
  }
}

export function readMinecraftBlocks(input: MinecraftBlockReadInput): MinecraftBlockReadResult {
  assertPositions(input.positions);
  return Object.freeze({
    onlineState: input.onlineState,
    capturedAt: input.capturedAt,
    sourceEpoch: input.sourceEpoch,
    environmentRevision: input.environmentRevision,
    worldIdentity: input.worldIdentity,
    dimension: input.dimension,
    facts: Object.freeze(
      input.positions.map((position) =>
        readOne(input.bot, input.onlineState, position, input.capturedAt)
      )
    ),
  });
}
