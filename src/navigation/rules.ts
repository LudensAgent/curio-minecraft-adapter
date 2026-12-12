/**
 * Minecraft 1.20.1 land geometry rules for B09 navigation.
 *
 * These are game-domain collision/support/climb/jump rules, not L5 spatial
 * cognition. The collision shape provider resolves a recorded block state
 * through the locked `prismarine-block` data; an unknown shape is reported as
 * a capability gap and never guessed.
 */

import { createRequire } from "node:module";

import {
  isIntegralDelta,
  MAX_JUMP_DISTANCE,
  MIN_JUMP_DISTANCE,
} from "./coordinates.ts";

import type {
  BlockState,
  ClimbCellInput,
  ClimbRegionProvider,
  ClimbRegionResolution,
  CollisionShape,
  CollisionShapeProvider,
  LandMotionInput,
  LandMotionModel,
  LandMotionResolution,
  LandRules,
  NeighborRead,
  ShapeResolution,
  SupportFace,
  UnitBox,
  Vec3Like,
} from "@ludensagent/minecraft-3d-memory";

const EMPTY: CollisionShape = Object.freeze({
  boxes: Object.freeze([]),
  supportFaces: Object.freeze([]),
});
const FULL_CUBE: CollisionShape = Object.freeze({
  boxes: Object.freeze([
    Object.freeze({
      minX: 0,
      minY: 0,
      minZ: 0,
      maxX: 1,
      maxY: 1,
      maxZ: 1,
    }),
  ]),
  supportFaces: Object.freeze([
    Object.freeze({ top: 1, minX: 0, minZ: 0, maxX: 1, maxZ: 1 }),
  ]),
});

const AIR = new Set(["air", "cave_air", "void_air"]);
const LIQUIDS = new Set(["water", "lava", "bubble_column"]);
export const PORTAL_BLOCKS: ReadonlySet<string> = new Set([
  "nether_portal",
  "end_portal",
  "end_gateway",
]);
export const PORTAL_UNSUPPORTED_DETAIL_PREFIX =
  "land movement does not enter portal block ";
/** Minecraft Java 1.20.1 `#minecraft:climbable` blocks that can suspend a body. */
export const CLIMBABLE_BLOCK_NAMES: ReadonlySet<string> = new Set([
  "ladder",
  "vine",
  "cave_vines",
  "cave_vines_plant",
  "twisting_vines",
  "twisting_vines_plant",
  "weeping_vines",
  "weeping_vines_plant",
  "scaffolding",
]);

interface BlockLike {
  readonly shapes?: readonly (readonly number[])[];
  readonly boundingBox?: string;
}

interface BlockFactory {
  fromProperties(
    name: string,
    properties: Record<string, string>,
    biome?: number
  ): BlockLike;
}

const require = createRequire(import.meta.url);
let blockFactory: BlockFactory | null = null;

function blocks(): BlockFactory {
  if (blockFactory === null) {
    blockFactory = require("prismarine-block")("1.20.1") as BlockFactory;
  }
  return blockFactory;
}

function normalizedName(name: string): string {
  return name.charCodeAt(0) === 109 && name.startsWith("minecraft:") ? name.slice(10) : name;
}

function stateKey(name: string, properties: Record<string, string>): string {
  let firstKey: string | undefined;
  let count = 0;
  for (const key in properties) {
    if (!Object.prototype.hasOwnProperty.call(properties, key)) continue;
    count += 1;
    if (count === 1) {
      firstKey = key;
    } else {
      break;
    }
  }
  if (count === 0) return `${name}|`;
  if (count === 1 && firstKey !== undefined) {
    return `${name}|${firstKey}=${String(properties[firstKey])}`;
  }
  const entries = Object.keys(properties)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((key) => `${key}=${String(properties[key])}`);
  return `${name}|${entries.join(",")}`;
}

function hasOwnProperties(properties: Record<string, string>): boolean {
  for (const key in properties) {
    if (Object.prototype.hasOwnProperty.call(properties, key)) return true;
  }
  return false;
}

function shapeOfNormalized(
  normalized: string,
  properties: Record<string, string>
): CollisionShape | null {
  if (AIR.has(normalized) || LIQUIDS.has(normalized)) return EMPTY;
  if (PORTAL_BLOCKS.has(normalized)) return null;
  const emptyProps = !hasOwnProperties(properties);
  if (emptyProps) {
    const simpleHit = simpleShapeCache.get(normalized);
    if (simpleHit !== undefined) return simpleHit;
  }
  const key = emptyProps ? `${normalized}|` : stateKey(normalized, properties);
  const cached = shapeCache.get(key);
  if (cached !== undefined) {
    if (emptyProps) simpleShapeCache.set(normalized, cached);
    return cached;
  }
  let block: BlockLike;
  try {
    const defaults: Record<string, string> | undefined = normalized.endsWith("_fence")
      ? { east: "false", north: "false", south: "false", west: "false", waterlogged: "false" }
      : normalized.endsWith("_wall")
        ? { up: "true", east: "none", north: "none", south: "none", west: "none", waterlogged: "false" }
        : normalized.endsWith("_fence_gate") || normalized.endsWith("_trapdoor")
          ? { open: "false" }
          : undefined;
    block = blocks().fromProperties(normalized, { ...defaults, ...properties }, 0);
  } catch {
    shapeCache.set(key, null);
    if (emptyProps) simpleShapeCache.set(normalized, null);
    return null;
  }
  const raw = Array.isArray(block.shapes) ? block.shapes : null;
  if (raw === null) {
    const resolved = block.boundingBox === "empty" ? EMPTY : null;
    shapeCache.set(key, resolved);
    if (emptyProps) simpleShapeCache.set(normalized, resolved);
    return resolved;
  }
  const boxes = raw.filter(
    (shape): shape is readonly number[] =>
      Array.isArray(shape) &&
      shape.length === 6 &&
      shape.every((value) => Number.isFinite(value))
  );
  if (boxes.length === 0) {
    shapeCache.set(key, EMPTY);
    if (emptyProps) simpleShapeCache.set(normalized, EMPTY);
    return EMPTY;
  }
  const mapped = boxes.map((box) =>
    Object.freeze({
      minX: box[0] as number,
      minY: box[1] as number,
      minZ: box[2] as number,
      maxX: box[3] as number,
      maxY: box[4] as number,
      maxZ: box[5] as number,
    })
  );
  const shape: CollisionShape =
    mapped.length === 1 &&
    mapped[0]!.minX === 0 &&
    mapped[0]!.minY === 0 &&
    mapped[0]!.minZ === 0 &&
    mapped[0]!.maxX === 1 &&
    mapped[0]!.maxY === 1 &&
    mapped[0]!.maxZ === 1
      ? FULL_CUBE
      : Object.freeze({
          boxes: Object.freeze(mapped),
          supportFaces: Object.freeze(
            // Projecting collision boxes still block movement. The land backend
            // only checks support faces in the feet cell or the cell below it.
            mapped.filter(box => box.maxY <= 1).map((box) =>
              Object.freeze({
                top: box.maxY,
                minX: box.minX,
                minZ: box.minZ,
                maxX: box.maxX,
                maxZ: box.maxZ,
              })
            )
          ),
        });
  shapeCache.set(key, shape);
  if (emptyProps) simpleShapeCache.set(normalized, shape);
  return shape;
}

const simpleShapeCache = new Map<string, CollisionShape | null>();
const shapeCache = new Map<string, CollisionShape | null>();
const protrudingBoxCache = new WeakMap<CollisionShape, readonly UnitBox[]>();
const projectedEmptyResolutionCache = new WeakMap<CollisionShape, ShapeResolution>();
const coversLowerHalfCache = new WeakMap<CollisionShape, boolean>([
  [EMPTY, false],
  [FULL_CUBE, true],
]);
const EMPTY_SHAPE_RESOLUTION: ShapeResolution = Object.freeze({
  kind: "shape" as const,
  shape: EMPTY,
});
const FULL_CUBE_SHAPE_RESOLUTION: ShapeResolution = Object.freeze({
  kind: "shape" as const,
  shape: FULL_CUBE,
});
const shapeResolutionCache = new WeakMap<CollisionShape, ShapeResolution>([
  [EMPTY, EMPTY_SHAPE_RESOLUTION],
  [FULL_CUBE, FULL_CUBE_SHAPE_RESOLUTION],
]);
const EMPTY_PROTRUDING_BOXES: readonly UnitBox[] = Object.freeze([]);
const EMPTY_CLIMB_REGIONS: ClimbRegionResolution = Object.freeze({
  kind: "regions" as const,
  regions: Object.freeze([]),
});

function shapeResolutionOf(shape: CollisionShape): ShapeResolution {
  if (shape === FULL_CUBE) return FULL_CUBE_SHAPE_RESOLUTION;
  if (shape === EMPTY) return EMPTY_SHAPE_RESOLUTION;
  let cached = shapeResolutionCache.get(shape);
  if (cached === undefined) {
    cached = Object.freeze({ kind: "shape" as const, shape });
    shapeResolutionCache.set(shape, cached);
  }
  return cached;
}

/** Collision boxes expressed in the space of the cell directly above their block. */
export function protrudingBoxesOf(shape: CollisionShape): readonly UnitBox[] {
  if (shape === FULL_CUBE || shape === EMPTY) return EMPTY_PROTRUDING_BOXES;
  const cached = protrudingBoxCache.get(shape);
  if (cached !== undefined) return cached;
  const boxes = shape.boxes.filter(box => box.maxY > 1).map(box => Object.freeze({
    minX: box.minX,
    minY: 0,
    minZ: box.minZ,
    maxX: box.maxX,
    maxY: Math.min(1, box.maxY - 1),
    maxZ: box.maxZ,
  }));
  const frozen = boxes.length === 0 ? EMPTY_PROTRUDING_BOXES : Object.freeze(boxes);
  protrudingBoxCache.set(shape, frozen);
  return frozen;
}

/**
 * Every protruding Minecraft 1.20.1 collider has maxY <= 1.5 (fences, walls,
 * closed fence gates = 1.5; piston_head = 1.25), so any block covering the
 * cell's full lower half [0,1] x [0,0.5] x [0,1] already swallows any
 * projection from y - 1 without needing to read the block below.
 */
function coversLowerHalf(shape: CollisionShape): boolean {
  const cached = coversLowerHalfCache.get(shape);
  if (cached !== undefined) return cached;
  const result = shape.boxes.some(box =>
    box.minX <= 0 && box.maxX >= 1 &&
    box.minZ <= 0 && box.maxZ >= 1 &&
    box.minY <= 0 && box.maxY >= 0.5
  );
  coversLowerHalfCache.set(shape, result);
  return result;
}

/** Support faces expressed in the space of the cell directly above their block. */
export function protrudingSupportFacesOf(shape: CollisionShape): readonly SupportFace[] {
  return Object.freeze(shape.boxes.filter(box => box.maxY > 1).map(box => Object.freeze({
    top: box.maxY - 1, minX: box.minX, minZ: box.minZ, maxX: box.maxX, maxZ: box.maxZ,
  })));
}

/** Versioned 1.20.1 blockstate collision provider; unknown shapes are gaps. */
export const minecraftCollisionShapeProvider: CollisionShapeProvider = Object.freeze({
  version: "minecraft-1.20.1-blockstates/v3",
  resolve(
    state: BlockState,
    cell: Vec3Like,
    read: NeighborRead
  ): ShapeResolution {
    if (
      state === null ||
      typeof state !== "object" ||
      typeof state.name !== "string" ||
      state.properties === null ||
      typeof state.properties !== "object"
    ) {
      return Object.freeze({
        kind: "unsupported_shape" as const,
        block: "malformed",
        detail: "block state is malformed",
      });
    }
    const normalized = normalizedName(state.name);
    const shape = shapeOfNormalized(normalized, state.properties);
    if (shape === null) {
      return Object.freeze({
        kind: "unsupported_shape" as const,
        block: `${state.name}|${stateKey(state.name, state.properties)}`,
        detail: PORTAL_BLOCKS.has(normalized)
          ? `${PORTAL_UNSUPPORTED_DETAIL_PREFIX}${normalized} (use portal.traverse to cross a portal, or move.step/route around it)`
          : `cannot resolve a 1.20.1 collision shape for ${state.name}`,
      });
    }
    if (shape === FULL_CUBE) return FULL_CUBE_SHAPE_RESOLUTION;
    if (!coversLowerHalf(shape)) {
      const below = read.cell(cell.x, cell.y - 1, cell.z);
      if (below.kind === "observed") {
        const belowShape = shapeOfNormalized(
          normalizedName(below.state.name),
          below.state.properties
        );
        if (belowShape !== null && belowShape !== FULL_CUBE && belowShape !== EMPTY) {
          const protruding = protrudingBoxesOf(belowShape);
          if (protruding.length > 0) {
            if (shape === EMPTY) {
              let projected = projectedEmptyResolutionCache.get(belowShape);
              if (projected === undefined) {
                projected = Object.freeze({
                  kind: "shape" as const,
                  shape: Object.freeze({
                    boxes: protruding,
                    supportFaces: EMPTY.supportFaces,
                  }),
                });
                projectedEmptyResolutionCache.set(belowShape, projected);
              }
              return projected;
            }
            return Object.freeze({
              kind: "shape" as const,
              shape: Object.freeze({
                boxes: Object.freeze([...shape.boxes, ...protruding]),
                supportFaces: shape.supportFaces,
              }),
            });
          }
        }
      }
    }
    return shapeResolutionOf(shape);
  },
});

/**
 * Geometric standing jump model. It accepts only the 0.6 x 1.8 standing body
 * and same-height horizontal moves; it is not a Minecraft physics simulation.
 */
export const minecraftWalkJumpModel: LandMotionModel = Object.freeze({
  version: "minecraft-java-1.20.1-standing-jump/v1",
  resolve({ from, to, body }: LandMotionInput): LandMotionResolution {
    if (body.width !== 0.6 || body.height !== 1.8 || body.pose !== "standing") {
      return Object.freeze({
        kind: "unsupported" as const,
        detail: "the jump model accepts only a 0.6 x 1.8 standing body",
      });
    }
    if (Math.abs(from.y - to.y) > 1e-9) {
      return Object.freeze({
        kind: "unsupported" as const,
        detail: "the jump model accepts only same-height horizontal moves",
      });
    }
    const dx = to.x - from.x;
    const dz = to.z - from.z;
    const ix = Math.round(dx);
    const iz = Math.round(dz);
    const horizontal = Math.abs(ix) + Math.abs(iz);
    if (
      !isIntegralDelta(dx) ||
      !isIntegralDelta(dz) ||
      horizontal < MIN_JUMP_DISTANCE ||
      horizontal > MAX_JUMP_DISTANCE ||
      (ix !== 0 && iz !== 0)
    ) {
      return Object.freeze({
        kind: "unsupported" as const,
        detail:
          "the jump model accepts only 1-2 block single-axis horizontal moves",
      });
    }
    return Object.freeze({
      kind: "supported" as const,
      trajectory: Object.freeze({ apexHeight: 1.25 }),
    });
  },
});

/** Explicit climbable set; never inferred from an empty collision box. */
export const minecraftClimbProvider: ClimbRegionProvider = Object.freeze({
  version: "minecraft-java-1.20.1-climbable/v1",
  resolve(input: ClimbCellInput): ClimbRegionResolution {
    if (
      input.body.width !== 0.6 ||
      input.body.height !== 1.8 ||
      input.body.pose !== "standing"
    ) {
      return Object.freeze({
        kind: "unsupported" as const,
        detail: "climbing accepts only a 0.6 x 1.8 standing body",
      });
    }
    if (!CLIMBABLE_BLOCK_NAMES.has(normalizedName(input.state.name))) {
      return EMPTY_CLIMB_REGIONS;
    }
    return Object.freeze({
      kind: "regions" as const,
      regions: Object.freeze([
        Object.freeze({ minFeetY: input.cell.y, maxFeetY: input.cell.y + 1 }),
      ]),
    });
  },
});

/** The versioned rule set shared by search, live-edge verification and probing. */
export function createMinecraftNavigationRules(): LandRules {
  return Object.freeze({
    shapeProvider: minecraftCollisionShapeProvider,
    jumpModel: minecraftWalkJumpModel,
    climbProvider: minecraftClimbProvider,
  });
}
