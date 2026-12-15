/**
 * Incremental coarse partition summaries and declarative recall vocabulary for
 * the Minecraft voxel backend.
 *
 * Summaries are derived strictly from observed voxel sections and never expose
 * unobserved geometry or x-ray behind `local_rescan` solid cells. They satisfy
 * the game-agnostic L5.4 `SpatialPartitionSummary` contract so Core performs
 * clustering and semantic recall without any Minecraft-specific code.
 */

import Database from "better-sqlite3";
import {
  decodeVoxelSectionPayload,
  type Section,
  type SectionKey,
} from "@ludensagent/minecraft-3d-memory";
import type { ResourceDiagnostics } from "@ludensagent/cognitive-resources/contracts";
import type {
  SpatialBounds3,
  SpatialScope,
} from "@ludensagent/cognitive-resources/spatial/contracts";

import type { MinecraftFootprintFact } from "./footprints.ts";
import { partitionIdOf } from "./read.ts";

const SECTION_SIZE = 16;
const SECTION_CELLS = 4_096;
const MAX_SUMMARY_TAGS = 32;
const BITMASK_BYTES = 32; // 256 (lx, lz) columns
const DIGEST_SCHEMA_VERSION = 1;

const ARTIFICIAL_LIGHT_BLOCKS = new Set([
  "torch",
  "wall_torch",
  "soul_torch",
  "soul_wall_torch",
  "redstone_torch",
  "redstone_wall_torch",
  "lantern",
  "soul_lantern",
  "glowstone",
  "sea_lantern",
  "shroomlight",
  "jack_o_lantern",
  "campfire",
  "soul_campfire",
  "redstone_lamp",
  "end_rod",
  "ochre_froglight",
  "verdant_froglight",
  "pearlescent_froglight",
]);

const OPEN_AIR_OR_FLORA = new Set([
  "air",
  "cave_air",
  "void_air",
  "grass",
  "tall_grass",
  "fern",
  "large_fern",
  "dandelion",
  "poppy",
  "blue_orchid",
  "allium",
  "azure_bluet",
  "red_tulip",
  "orange_tulip",
  "white_tulip",
  "pink_tulip",
  "oxeye_daisy",
  "cornflower",
  "lily_of_the_valley",
  "sunflower",
  "lilac",
  "rose_bush",
  "peony",
  "dead_bush",
  "seagrass",
  "tall_seagrass",
  "vine",
  "cave_vines",
  "cave_vines_plant",
  "snow",
  "sweet_berry_bush",
  "sugar_cane",
  "wheat",
  "carrots",
  "potatoes",
  "beetroots",
  "brown_mushroom",
  "red_mushroom",
  "glow_lichen",
  "hanging_roots",
]);

function isCanopyBlock(bare: string): boolean {
  return (
    bare.endsWith("_leaves") ||
    bare === "azalea_leaves" ||
    bare === "flowering_azalea_leaves" ||
    bare === "mangrove_roots"
  );
}

function bareBlockName(raw: string): string {
  const bracket = raw.indexOf("[");
  const base = bracket === -1 ? raw : raw.slice(0, bracket);
  return base.replace(/^minecraft:/, "").toLowerCase();
}

function readPaletteIndex(cells: Uint8Array, bits: number, index: number): number {
  const bitOffset = index * bits;
  let value = 0;
  for (let b = 0; b < bits; b += 1) {
    const pos = bitOffset + b;
    if (((cells[pos >> 3] ?? 0) & (1 << (pos & 7))) !== 0) {
      value |= 1 << b;
    }
  }
  return value;
}

function popcountBytes(bytes: Uint8Array): number {
  let total = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    let v = bytes[i]!;
    while (v !== 0) {
      v &= v - 1;
      total += 1;
    }
  }
  return total;
}

function popcountOverlap(left: Uint8Array, right: Uint8Array): number {
  let total = 0;
  const len = Math.min(left.length, right.length);
  for (let i = 0; i < len; i += 1) {
    let v = left[i]! & right[i]!;
    while (v !== 0) {
      v &= v - 1;
      total += 1;
    }
  }
  return total;
}

function roundRatio(value: number): number {
  return Math.max(0, Math.min(1, Math.round(value * 1000) / 1000));
}

export interface MinecraftSpatialPartitionSummary {
  readonly partitionId: string;
  readonly bounds: SpatialBounds3;
  readonly center: readonly [number, number, number];
  readonly observedAt: number;
  readonly stale: boolean;
  readonly observedRatio: number;
  readonly openCount: number;
  readonly enclosedRatio?: number;
  readonly maxHorizontalSpan?: number;
  readonly verticalClearanceRange?: readonly [number, number];
  readonly walkableCount: number;
  readonly elevationRange?: readonly [number, number];
  readonly terrainRelief?: number;
  readonly tags?: Readonly<Record<string, number>>;
  readonly traversedRatio: number;
  readonly modifiedRatio: number;
  readonly frontierRatio?: number;
  readonly hazardTags?: readonly string[];
}

export interface MinecraftReadPartitionSummariesQuery {
  readonly scope: SpatialScope;
  readonly center?: readonly number[];
  readonly maxPartitions?: number;
  readonly timeoutMs?: number;
}

export interface MinecraftReadPartitionSummariesResult {
  readonly summaries: readonly MinecraftSpatialPartitionSummary[];
  readonly truncated: boolean;
  readonly totalPartitions: number;
  readonly diagnostics: ResourceDiagnostics;
}

export interface MinecraftSpatialRecallPredicate {
  readonly enclosure?: "open" | "enclosed" | "any";
  readonly minOpenCount?: number;
  readonly minWalkableCount?: number;
  readonly minHorizontalSpan?: number;
  readonly minVerticalClearance?: number;
  readonly maxTerrainRelief?: number;
  readonly elevationRange?: readonly [number, number];
  readonly includeTags?: readonly string[];
  readonly tagMatch?: "any" | "all";
  readonly minTagCount?: number;
  readonly excludeTags?: readonly string[];
  readonly hazardTags?: readonly string[];
  readonly activity?: "natural" | "modified" | "traversed" | "untraversed" | "frontier";
  readonly reference?: readonly number[];
  readonly minDistance?: number;
  readonly maxDistance?: number;
  readonly limit?: number;
}

export interface MinecraftSpatialRecallConcept {
  readonly concept: string;
  readonly aliases: readonly string[];
  readonly predicate: MinecraftSpatialRecallPredicate;
  readonly spaceIds?: readonly string[];
}

/**
 * Declarative domain vocabulary translating natural Minecraft spatial terms
 * into game-agnostic L5.4 recall predicates. Contains zero strategy or goals.
 */
export const MINECRAFT_SPATIAL_RECALL_VOCABULARY: readonly MinecraftSpatialRecallConcept[] =
  Object.freeze([
    Object.freeze({
      concept: "overworld_cave",
      aliases: Object.freeze([
        "cave",
        "caves",
        "cavern",
        "caverns",
        "grotto",
        "underground chamber",
        "洞穴",
        "溶洞",
        "山洞",
        "矿洞",
        "地下洞",
      ]),
      predicate: Object.freeze({
        enclosure: "enclosed" as const,
        minHorizontalSpan: 3,
        minVerticalClearance: 2,
        minWalkableCount: 6,
        elevationRange: Object.freeze([-64, 62] as const),
        activity: "natural" as const,
      }),
      spaceIds: Object.freeze(["overworld"]),
    }),
    Object.freeze({
      concept: "nether_cavern",
      aliases: Object.freeze(["cave", "cavern", "hollow", "洞穴", "溶洞"]),
      predicate: Object.freeze({
        enclosure: "enclosed" as const,
        minHorizontalSpan: 4,
        minVerticalClearance: 3,
        minWalkableCount: 8,
      }),
      spaceIds: Object.freeze(["the_nether"]),
    }),
    Object.freeze({
      concept: "large_cave",
      aliases: Object.freeze([
        "large cave",
        "big cave",
        "huge cave",
        "大洞",
        "大洞穴",
        "大型洞穴",
        "深洞",
      ]),
      predicate: Object.freeze({
        enclosure: "enclosed" as const,
        minOpenCount: 180,
        minHorizontalSpan: 4,
        minVerticalClearance: 3,
        elevationRange: Object.freeze([-64, 62] as const),
        activity: "natural" as const,
      }),
      spaceIds: Object.freeze(["overworld"]),
    }),
    Object.freeze({
      concept: "dark_unlit",
      aliases: Object.freeze([
        "dark",
        "unlit",
        "no torch",
        "mob spawn",
        "spawn mob",
        "暗",
        "黑暗",
        "无火把",
        "没插火把",
        "刷怪",
      ]),
      predicate: Object.freeze({
        excludeTags: Object.freeze(["light:*"]),
        minWalkableCount: 6,
        minVerticalClearance: 2,
      }),
    }),
    Object.freeze({
      concept: "underground_deep",
      aliases: Object.freeze(["underground", "deep", "deepslate", "地下", "深层", "深处"]),
      predicate: Object.freeze({
        elevationRange: Object.freeze([-64, 48] as const),
      }),
      spaceIds: Object.freeze(["overworld"]),
    }),
    Object.freeze({
      concept: "water_body",
      aliases: Object.freeze([
        "water",
        "lake",
        "river",
        "ocean",
        "pond",
        "sea",
        "水面",
        "水域",
        "水源",
        "水体",
        "水池",
        "水塘",
        "湖",
        "河",
        "海",
      ]),
      predicate: Object.freeze({
        includeTags: Object.freeze(["water"]),
        minTagCount: 24,
      }),
    }),
    Object.freeze({
      concept: "lava_pool",
      aliases: Object.freeze(["lava", "magma", "岩浆", "熔岩"]),
      predicate: Object.freeze({
        includeTags: Object.freeze(["lava"]),
        hazardTags: Object.freeze(["lava"]),
      }),
    }),
    Object.freeze({
      concept: "flat_clearing",
      aliases: Object.freeze([
        "flat",
        "plain",
        "plains",
        "clearing",
        "open ground",
        "平地",
        "空地",
        "平原",
        "开阔地",
      ]),
      predicate: Object.freeze({
        enclosure: "open" as const,
        maxTerrainRelief: 2,
        minWalkableCount: 24,
        minHorizontalSpan: 4,
      }),
    }),
    Object.freeze({
      concept: "forest",
      aliases: Object.freeze(["forest", "woods", "trees", "树林", "森林"]),
      predicate: Object.freeze({
        includeTags: Object.freeze(["*_log", "*_leaves"]),
        minTagCount: 16,
      }),
      spaceIds: Object.freeze(["overworld"]),
    }),
    Object.freeze({
      concept: "warped_forest",
      aliases: Object.freeze([
        "warped_forest",
        "warped forest",
        "诡异森林",
        "诡异林",
        "扭曲森林",
      ]),
      predicate: Object.freeze({
        includeTags: Object.freeze([
          "biome:warped_forest",
          "warped_nylium",
          "warped_stem",
          "warped_wart_block",
        ]),
        tagMatch: "any" as const,
        minTagCount: 1,
      }),
      spaceIds: Object.freeze(["the_nether"]),
    }),
    Object.freeze({
      concept: "crimson_forest",
      aliases: Object.freeze([
        "crimson_forest",
        "crimson forest",
        "绯红森林",
        "绯红林",
      ]),
      predicate: Object.freeze({
        includeTags: Object.freeze([
          "biome:crimson_forest",
          "crimson_nylium",
          "crimson_stem",
          "nether_wart_block",
        ]),
        tagMatch: "any" as const,
        minTagCount: 1,
      }),
      spaceIds: Object.freeze(["the_nether"]),
    }),
    Object.freeze({
      concept: "nether_wastes",
      aliases: Object.freeze(["nether_wastes", "nether wastes", "下界荒地"]),
      predicate: Object.freeze({
        includeTags: Object.freeze(["biome:nether_wastes"]),
        minTagCount: 1,
      }),
      spaceIds: Object.freeze(["the_nether"]),
    }),
    Object.freeze({
      concept: "soul_sand_valley",
      aliases: Object.freeze([
        "soul_sand_valley",
        "soul sand valley",
        "灵魂沙峡谷",
      ]),
      predicate: Object.freeze({
        includeTags: Object.freeze([
          "biome:soul_sand_valley",
          "soul_soil",
          "bone_block",
        ]),
        tagMatch: "any" as const,
        minTagCount: 1,
      }),
      spaceIds: Object.freeze(["the_nether"]),
    }),
    Object.freeze({
      concept: "basalt_deltas",
      aliases: Object.freeze(["basalt_deltas", "basalt deltas", "玄武岩三角洲"]),
      predicate: Object.freeze({
        includeTags: Object.freeze(["biome:basalt_deltas"]),
        minTagCount: 1,
      }),
      spaceIds: Object.freeze(["the_nether"]),
    }),
    Object.freeze({
      concept: "swamp_biome",
      aliases: Object.freeze(["swamp", "mangrove_swamp", "沼泽", "红树林沼泽"]),
      predicate: Object.freeze({
        includeTags: Object.freeze(["biome:swamp", "biome:mangrove_swamp"]),
        tagMatch: "any" as const,
        minTagCount: 1,
      }),
      spaceIds: Object.freeze(["overworld"]),
    }),
    Object.freeze({
      concept: "desert_biome",
      aliases: Object.freeze(["desert", "沙漠"]),
      predicate: Object.freeze({
        includeTags: Object.freeze(["biome:desert"]),
        minTagCount: 1,
      }),
      spaceIds: Object.freeze(["overworld"]),
    }),
    Object.freeze({
      concept: "jungle_biome",
      aliases: Object.freeze(["jungle", "丛林"]),
      predicate: Object.freeze({
        includeTags: Object.freeze([
          "biome:jungle",
          "biome:sparse_jungle",
          "biome:bamboo_jungle",
        ]),
        tagMatch: "any" as const,
        minTagCount: 1,
      }),
      spaceIds: Object.freeze(["overworld"]),
    }),
    Object.freeze({
      concept: "taiga_biome",
      aliases: Object.freeze(["taiga", "针叶林"]),
      predicate: Object.freeze({
        includeTags: Object.freeze(["biome:*taiga*"]),
        minTagCount: 1,
      }),
      spaceIds: Object.freeze(["overworld"]),
    }),
    Object.freeze({
      concept: "savanna_biome",
      aliases: Object.freeze(["savanna", "热带草原"]),
      predicate: Object.freeze({
        includeTags: Object.freeze(["biome:*savanna*"]),
        minTagCount: 1,
      }),
      spaceIds: Object.freeze(["overworld"]),
    }),
    Object.freeze({
      concept: "badlands_biome",
      aliases: Object.freeze(["badlands", "恶地", "粘土山"]),
      predicate: Object.freeze({
        includeTags: Object.freeze(["biome:*badlands*"]),
        minTagCount: 1,
      }),
      spaceIds: Object.freeze(["overworld"]),
    }),
    Object.freeze({
      concept: "cherry_grove_biome",
      aliases: Object.freeze(["cherry_grove", "cherry grove", "樱花林", "樱花树林"]),
      predicate: Object.freeze({
        includeTags: Object.freeze(["biome:cherry_grove", "cherry_log", "cherry_leaves"]),
        tagMatch: "any" as const,
        minTagCount: 1,
      }),
      spaceIds: Object.freeze(["overworld"]),
    }),
    Object.freeze({
      concept: "snowy_biome",
      aliases: Object.freeze(["snowy", "ice_spikes", "雪原", "冰刺", "雪地"]),
      predicate: Object.freeze({
        includeTags: Object.freeze(["biome:snowy_*", "biome:ice_spikes", "biome:frozen_*"]),
        tagMatch: "any" as const,
        minTagCount: 1,
      }),
      spaceIds: Object.freeze(["overworld"]),
    }),
    Object.freeze({
      concept: "mushroom_fields_biome",
      aliases: Object.freeze(["mushroom_fields", "mushroom island", "蘑菇岛"]),
      predicate: Object.freeze({
        includeTags: Object.freeze(["biome:mushroom_fields", "mycelium"]),
        tagMatch: "any" as const,
        minTagCount: 1,
      }),
      spaceIds: Object.freeze(["overworld"]),
    }),
    Object.freeze({
      concept: "dripstone",
      aliases: Object.freeze(["dripstone", "滴水石", "钟乳石"]),
      predicate: Object.freeze({
        includeTags: Object.freeze(["dripstone_block", "pointed_dripstone"]),
        minTagCount: 4,
      }),
    }),
    Object.freeze({
      concept: "structure_or_ruin",
      aliases: Object.freeze([
        "village",
        "ruin",
        "fortress",
        "bastion",
        "stronghold",
        "mineshaft",
        "村庄",
        "遗迹",
        "要塞",
        "堡垒",
        "废弃矿井",
      ]),
      predicate: Object.freeze({
        includeTags: Object.freeze([
          "nether_bricks",
          "blackstone",
          "polished_blackstone_bricks",
          "stone_bricks",
          "mossy_stone_bricks",
          "rail",
          "spawner",
        ]),
        minTagCount: 8,
      }),
    }),
  ]);

interface SectionCellSample {
  readonly index: number;
  readonly bareName: string;
  readonly observedAt: number;
  readonly source: string;
  readonly sessionId: string;
  readonly stale: boolean;
}

interface StoredSectionDigest {
  readonly dim: string;
  readonly cx: number;
  readonly cz: number;
  readonly sy: number;
  readonly revision: number;
  readonly observedAt: number;
  readonly sessionId: string;
  readonly staleCells: number;
  readonly observedCells: number;
  readonly center: readonly [number, number, number];
  readonly openCount: number;
  readonly localRoofedAir: number;
  readonly caveAirCount: number;
  readonly unroofedAirCells: number;
  readonly solidColMaskB64: string;
  readonly unroofedColMaskB64: string;
  readonly maxHorizontalSpan: number;
  readonly minClearance: number | null;
  readonly maxClearance: number | null;
  readonly walkableCount: number;
  readonly minOpenY: number | null;
  readonly maxOpenY: number | null;
  readonly terrainRelief: number | null;
  readonly tags: Readonly<Record<string, number>>;
  readonly traversedCells: number;
  readonly modifiedCells: number;
  readonly frontierOpenCells: number;
  readonly hazardTags: readonly string[];
}

function digestKey(dim: string, cx: number, cz: number, sy: number): string {
  return `${dim}|${cx},${cz},${sy}`;
}

function computeDigestFromSamples(input: {
  readonly dim: string;
  readonly cx: number;
  readonly cz: number;
  readonly sy: number;
  readonly revision: number;
  readonly samples: Iterable<SectionCellSample>;
  readonly traversed: Uint8Array;
  readonly modified: Uint8Array;
}): StoredSectionDigest | null {
  // 0=unobserved, 1=open air/flora, 2=structural solid, 3=water, 4=lava, 5=canopy
  const grid = new Uint8Array(SECTION_CELLS);
  let observedCells = 0;
  let staleCells = 0;
  let latestObservedAt = 0;
  let latestSessionId = "";
  let openCount = 0;
  let caveAirCount = 0;
  let openSumX = 0;
  let openSumY = 0;
  let openSumZ = 0;
  let anySumX = 0;
  let anySumY = 0;
  let anySumZ = 0;
  let minOpenY = Number.POSITIVE_INFINITY;
  let maxOpenY = Number.NEGATIVE_INFINITY;
  let artificialLightCount = 0;
  let hasLava = false;
  const tagCounts = new Map<string, number>();

  for (const sample of input.samples) {
    const idx = sample.index;
    if (idx < 0 || idx >= SECTION_CELLS) continue;
    observedCells += 1;
    if (sample.stale) staleCells += 1;
    if (sample.observedAt >= latestObservedAt) {
      latestObservedAt = sample.observedAt;
      latestSessionId = sample.sessionId;
    }
    const lx = idx & 15;
    const lz = (idx >> 4) & 15;
    const ly = idx >> 8;
    const wx = input.cx * SECTION_SIZE + lx;
    const wy = input.sy * SECTION_SIZE + ly;
    const wz = input.cz * SECTION_SIZE + lz;
    anySumX += wx;
    anySumY += wy;
    anySumZ += wz;

    const bare = sample.bareName;
    if (OPEN_AIR_OR_FLORA.has(bare)) {
      grid[idx] = 1;
      openCount += 1;
      if (bare === "cave_air") caveAirCount += 1;
      openSumX += wx;
      openSumY += wy;
      openSumZ += wz;
      if (wy < minOpenY) minOpenY = wy;
      if (wy > maxOpenY) maxOpenY = wy;
    } else if (bare === "water" || bare === "bubble_column") {
      grid[idx] = 3;
      if (sample.source === "vision" || sample.source === "agent_action") {
        tagCounts.set("water", (tagCounts.get("water") ?? 0) + 1);
      }
    } else if (bare === "lava") {
      grid[idx] = 4;
      if (sample.source === "vision" || sample.source === "agent_action") {
        hasLava = true;
        tagCounts.set("lava", (tagCounts.get("lava") ?? 0) + 1);
      }
    } else if (isCanopyBlock(bare)) {
      grid[idx] = 5;
      if (sample.source === "vision" || sample.source === "agent_action") {
        tagCounts.set(bare, (tagCounts.get(bare) ?? 0) + 1);
      }
    } else if (bare.length > 0) {
      grid[idx] = 2;
      if (sample.source === "vision" || sample.source === "agent_action") {
        if (ARTIFICIAL_LIGHT_BLOCKS.has(bare)) {
          artificialLightCount += 1;
        }
        tagCounts.set(bare, (tagCounts.get(bare) ?? 0) + 1);
      }
    }
  }

  if (observedCells === 0) return null;

  // Largest contiguous horizontal square span across open layers (2D DP).
  let maxHorizontalSpan = 0;
  if (openCount > 0) {
    const dp = new Uint8Array(256);
    for (let ly = 0; ly < SECTION_SIZE; ly += 1) {
      dp.fill(0);
      const layerBase = ly << 8;
      for (let lz = 0; lz < SECTION_SIZE; lz += 1) {
        const rowBase = lz << 4;
        for (let lx = 0; lx < SECTION_SIZE; lx += 1) {
          if (grid[layerBase | rowBase | lx] !== 1) continue;
          const left = lx > 0 ? dp[rowBase | (lx - 1)]! : 0;
          const up = lz > 0 ? dp[((lz - 1) << 4) | lx]! : 0;
          const diag = lx > 0 && lz > 0 ? dp[((lz - 1) << 4) | (lx - 1)]! : 0;
          const span = 1 + Math.min(left, up, diag);
          dp[rowBase | lx] = span;
          if (span > maxHorizontalSpan) maxHorizontalSpan = span;
        }
      }
    }
  }

  const solidColMask = new Uint8Array(BITMASK_BYTES);
  const unroofedColMask = new Uint8Array(BITMASK_BYTES);
  let localRoofedAir = 0;
  let unroofedAirCells = 0;
  let walkableCount = 0;
  let minClearance = Number.POSITIVE_INFINITY;
  let maxClearance = 0;
  let minWalkY = Number.POSITIVE_INFINITY;
  let maxWalkY = Number.NEGATIVE_INFINITY;
  let frontierOpenCells = 0;

  for (let lz = 0; lz < SECTION_SIZE; lz += 1) {
    for (let lx = 0; lx < SECTION_SIZE; lx += 1) {
      const colBit = (lz << 4) | lx;
      let seenStructuralSolid = false;
      let airRun = 0;
      let columnUnroofedAir = 0;
      for (let ly = SECTION_SIZE - 1; ly >= 0; ly -= 1) {
        const idx = (ly << 8) | colBit;
        const g = grid[idx]!;
        if (g === 2) {
          seenStructuralSolid = true;
          solidColMask[colBit >> 3] = solidColMask[colBit >> 3]! | (1 << (colBit & 7));
          airRun = 0;
        } else if (g === 1) {
          if (seenStructuralSolid) {
            localRoofedAir += 1;
          } else {
            columnUnroofedAir += 1;
          }
          airRun += 1;
          // Walkable cell: structural floor directly below and at least 2 blocks headroom.
          if (ly > 0 && grid[((ly - 1) << 8) | colBit] === 2 && airRun >= 2) {
            walkableCount += 1;
            const wy = input.sy * SECTION_SIZE + ly;
            if (wy < minWalkY) minWalkY = wy;
            if (wy > maxWalkY) maxWalkY = wy;
            if (airRun < minClearance) minClearance = airRun;
            if (airRun > maxClearance) maxClearance = airRun;
          }
          // Frontier check: observed open cell directly bordering an unobserved in-section neighbor.
          const touchesUnknown =
            (lx > 0 && grid[idx - 1] === 0) ||
            (lx < 15 && grid[idx + 1] === 0) ||
            (lz > 0 && grid[idx - 16] === 0) ||
            (lz < 15 && grid[idx + 16] === 0) ||
            (ly > 0 && grid[idx - 256] === 0) ||
            (ly < 15 && grid[idx + 256] === 0);
          if (touchesUnknown) frontierOpenCells += 1;
        } else {
          airRun = 0;
        }
      }
      if (columnUnroofedAir > 0) {
        unroofedAirCells += columnUnroofedAir;
        unroofedColMask[colBit >> 3] = unroofedColMask[colBit >> 3]! | (1 << (colBit & 7));
      }
    }
  }

  const topTags: Record<string, number> = {};
  const maxMaterialTags = artificialLightCount > 0 ? MAX_SUMMARY_TAGS - 1 : MAX_SUMMARY_TAGS;
  const sortedTags = [...tagCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, maxMaterialTags);
  for (const [tag, count] of sortedTags) {
    topTags[tag] = count;
  }
  if (artificialLightCount > 0) {
    topTags["light:artificial"] = artificialLightCount;
  }

  const center: readonly [number, number, number] =
    openCount > 0
      ? [
          Math.round(openSumX / openCount),
          Math.round(openSumY / openCount),
          Math.round(openSumZ / openCount),
        ]
      : [
          Math.round(anySumX / observedCells),
          Math.round(anySumY / observedCells),
          Math.round(anySumZ / observedCells),
        ];

  return {
    dim: input.dim,
    cx: input.cx,
    cz: input.cz,
    sy: input.sy,
    revision: input.revision,
    observedAt: latestObservedAt,
    sessionId: latestSessionId,
    staleCells,
    observedCells,
    center,
    openCount,
    localRoofedAir,
    caveAirCount,
    unroofedAirCells,
    solidColMaskB64: Buffer.from(solidColMask).toString("base64"),
    unroofedColMaskB64: Buffer.from(unroofedColMask).toString("base64"),
    maxHorizontalSpan,
    minClearance: maxClearance > 0 ? minClearance : null,
    maxClearance: maxClearance > 0 ? maxClearance : null,
    walkableCount,
    minOpenY: openCount > 0 ? minOpenY : null,
    maxOpenY: openCount > 0 ? maxOpenY : null,
    terrainRelief: walkableCount > 1 ? maxWalkY - minWalkY : walkableCount === 1 ? 0 : null,
    tags: topTags,
    traversedCells: popcountBytes(input.traversed),
    modifiedCells: popcountBytes(input.modified),
    frontierOpenCells,
    hazardTags: hasLava ? ["lava"] : [],
  };
}

export function digestResidentSection(section: Section): StoredSectionDigest | null {
  function* iterSamples(): Iterable<SectionCellSample> {
    for (const [index, ev] of section.evidence) {
      yield {
        index,
        bareName: bareBlockName(ev.observation.state.name),
        observedAt: ev.observation.observedAt,
        source: ev.observation.source,
        sessionId: ev.observation.sessionId,
        stale: ev.freshness === "STALE",
      };
    }
  }
  return computeDigestFromSamples({
    dim: section.key.dim,
    cx: section.key.cx,
    cz: section.key.cz,
    sy: section.key.sy,
    revision: section.revision,
    samples: iterSamples(),
    traversed: section.traversed,
    modified: section.modified,
  });
}

export function digestSqliteSectionPayload(
  row: {
    readonly dim: string;
    readonly cx: number;
    readonly cz: number;
    readonly sy: number;
    readonly revision: number;
    readonly payload: string;
  },
): StoredSectionDigest | null {
  const decoded = decodeVoxelSectionPayload(JSON.parse(row.payload));
  const paletteNames = decoded.palette.map((entry) => bareBlockName(entry));
  function* iterSamples(): Iterable<SectionCellSample> {
    for (const item of decoded.evidence) {
      const paletteIndex = readPaletteIndex(decoded.cells, decoded.bits, item.index);
      const bareName = paletteNames[paletteIndex] ?? "";
      yield {
        index: item.index,
        bareName,
        observedAt: item.evidence.observedAt,
        source: item.evidence.source,
        sessionId: item.evidence.sessionId,
        stale: item.evidence.freshness === "STALE",
      };
    }
  }
  return computeDigestFromSamples({
    dim: row.dim,
    cx: row.cx,
    cz: row.cz,
    sy: row.sy,
    revision: row.revision,
    samples: iterSamples(),
    traversed: decoded.traversed ?? new Uint8Array(0),
    modified: decoded.modified ?? new Uint8Array(0),
  });
}

export interface PartitionSummaryIndex {
  markDirty(keys: readonly SectionKey[]): void;
  updateFromSection(section: Section): boolean;
  backfillFromSqlite(databasePath: string, worldId: string): number;
  projectDimension(input: {
    readonly dim: string;
    readonly frameRef: SpatialBounds3["frameRef"];
    readonly currentSessionId: string;
    readonly staleRestoredEvidence: boolean;
    readonly center?: readonly number[];
    readonly maxPartitions: number;
    readonly footprints?: readonly MinecraftFootprintFact[];
  }): {
    readonly summaries: readonly MinecraftSpatialPartitionSummary[];
    readonly truncated: boolean;
    readonly totalPartitions: number;
  };
  drainDirtyKeys(): readonly SectionKey[];
  load(rawJson: string, expectedWorldId: string): void;
  serialize(worldId: string): string;
  clear(): void;
  readonly size: number;
}

export function createPartitionSummaryIndex(): PartitionSummaryIndex {
  const digests = new Map<string, StoredSectionDigest>();
  const dirtyKeys = new Map<string, SectionKey>();
  let backfilledWorldKey: string | null = null;

  return {
    get size(): number {
      return digests.size;
    },

    markDirty(keys: readonly SectionKey[]): void {
      for (const key of keys) {
        dirtyKeys.set(digestKey(key.dim, key.cx, key.cz, key.sy), key);
      }
    },

    drainDirtyKeys(): readonly SectionKey[] {
      if (dirtyKeys.size === 0) return [];
      const keys = [...dirtyKeys.values()];
      dirtyKeys.clear();
      return keys;
    },

    updateFromSection(section: Section): boolean {
      const key = digestKey(section.key.dim, section.key.cx, section.key.cz, section.key.sy);
      const existing = digests.get(key);
      if (existing !== undefined && existing.revision === section.revision) {
        return false;
      }
      const next = digestResidentSection(section);
      if (next === null) {
        return digests.delete(key);
      }
      digests.set(key, next);
      return true;
    },

    backfillFromSqlite(databasePath: string, worldId: string): number {
      const worldKey = `${databasePath}::${worldId}`;
      if (databasePath === ":memory:" || backfilledWorldKey === worldKey) {
        return 0;
      }
      backfilledWorldKey = worldKey;
      let db: Database.Database | null = null;
      let updated = 0;
      try {
        db = new Database(databasePath, { readonly: true, fileMustExist: true });
        const rows = db
          .prepare(
            "SELECT dimension, cx, cz, sy, revision, payload FROM spatial_sections WHERE world_id = ?"
          )
          .all(worldId) as Array<{
          readonly dimension: string;
          readonly cx: number;
          readonly cz: number;
          readonly sy: number;
          readonly revision: number;
          readonly payload: string;
        }>;
        for (const row of rows) {
          const key = digestKey(row.dimension, row.cx, row.cz, row.sy);
          const existing = digests.get(key);
          if (existing !== undefined && existing.revision === row.revision) {
            continue;
          }
          const next = digestSqliteSectionPayload({
            dim: row.dimension,
            cx: row.cx,
            cz: row.cz,
            sy: row.sy,
            revision: row.revision,
            payload: row.payload,
          });
          if (next !== null) {
            digests.set(key, next);
            updated += 1;
          }
        }
      } catch {
        // Missing or unreadable SQLite file leaves resident digests usable without breaking reads.
      } finally {
        db?.close();
      }
      return updated;
    },

    projectDimension(input) {
      const dimDigests: StoredSectionDigest[] = [];
      for (const digest of digests.values()) {
        if (digest.dim === input.dim) dimDigests.push(digest);
      }
      // Compute cross-section roof masks per (cx, cz) column stack from top sy down.
      const stacks = new Map<string, StoredSectionDigest[]>();
      for (const digest of dimDigests) {
        const colKey = `${digest.cx},${digest.cz}`;
        const list = stacks.get(colKey);
        if (list === undefined) stacks.set(colKey, [digest]);
        else list.push(digest);
      }

      const crossRoofedBonus = new Map<StoredSectionDigest, number>();
      for (const stack of stacks.values()) {
        if (stack.length <= 1) continue;
        stack.sort((a, b) => b.sy - a.sy);
        const roofAbove = new Uint8Array(BITMASK_BYTES);
        let hasAnyRoofAbove = false;
        for (const entry of stack) {
          if (hasAnyRoofAbove && entry.unroofedAirCells > 0) {
            const unroofedMask = Buffer.from(entry.unroofedColMaskB64, "base64");
            const unroofedCols = popcountBytes(unroofedMask);
            if (unroofedCols > 0) {
              const coveredCols = popcountOverlap(unroofedMask, roofAbove);
              if (coveredCols > 0) {
                crossRoofedBonus.set(
                  entry,
                  Math.round(entry.unroofedAirCells * (coveredCols / unroofedCols)),
                );
              }
            }
          }
          const solidMask = Buffer.from(entry.solidColMaskB64, "base64");
          for (let i = 0; i < BITMASK_BYTES; i += 1) {
            const bits = solidMask[i] ?? 0;
            if (bits !== 0) {
              roofAbove[i] = roofAbove[i]! | bits;
              hasAnyRoofAbove = true;
            }
          }
        }
      }

      const center = input.center;
      const ordered =
        center !== undefined && center.length >= 3
          ? [...dimDigests].sort((a, b) => {
              const da =
                (a.center[0] - center[0]!) ** 2 +
                (a.center[1] - center[1]!) ** 2 +
                (a.center[2] - center[2]!) ** 2;
              const db =
                (b.center[0] - center[0]!) ** 2 +
                (b.center[1] - center[1]!) ** 2 +
                (b.center[2] - center[2]!) ** 2;
              return da - db || a.cx - b.cx || a.sy - b.sy || a.cz - b.cz;
            })
          : [...dimDigests].sort(
              (a, b) => a.cx - b.cx || a.sy - b.sy || a.cz - b.cz,
            );

      const totalPartitions = ordered.length;
      const limit = Math.max(1, input.maxPartitions);
      const sliced = ordered.slice(0, limit);
      let biomeTagsBySection: Map<string, Map<string, number>> | undefined;
      if (input.footprints !== undefined && input.footprints.length > 0) {
        const targetDim = input.dim.trim().toLowerCase().replace(/^minecraft:/, "");
        for (const fp of input.footprints) {
          if (typeof fp.biome !== "string") continue;
          const biomeName = fp.biome.trim().toLowerCase().replace(/^minecraft:/, "");
          if (biomeName.length === 0) continue;
          const fpDim = fp.dimension.trim().toLowerCase().replace(/^minecraft:/, "");
          if (fpDim !== targetDim) continue;
          const secKey = `${Math.floor(fp.position.x / SECTION_SIZE)},${Math.floor(fp.position.z / SECTION_SIZE)},${Math.floor(fp.position.y / SECTION_SIZE)}`;
          biomeTagsBySection ??= new Map();
          let counts = biomeTagsBySection.get(secKey);
          if (counts === undefined) {
            counts = new Map();
            biomeTagsBySection.set(secKey, counts);
          }
          const tag = `biome:${biomeName}`;
          counts.set(tag, (counts.get(tag) ?? 0) + 1);
        }
      }
      const summaries: MinecraftSpatialPartitionSummary[] = sliced.map((entry) => {
        const key: SectionKey = {
          worldId: "",
          dim: entry.dim,
          cx: entry.cx,
          cz: entry.cz,
          sy: entry.sy,
        };
        const extraRoofed = crossRoofedBonus.get(entry) ?? 0;
        const effectiveRoofed = Math.min(
          entry.openCount,
          Math.max(entry.localRoofedAir + extraRoofed, entry.caveAirCount),
        );
        const stale =
          entry.staleCells === entry.observedCells ||
          (input.staleRestoredEvidence && entry.sessionId !== input.currentSessionId);
        const sectionBiomes = biomeTagsBySection?.get(`${entry.cx},${entry.cz},${entry.sy}`);
        let mergedTags: Readonly<Record<string, number>> = entry.tags;
        if (sectionBiomes !== undefined && sectionBiomes.size > 0) {
          const biomeEntries = [...sectionBiomes.entries()]
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .slice(0, MAX_SUMMARY_TAGS);
          const reserved = new Map<string, number>(biomeEntries);
          if (entry.tags["light:artificial"] !== undefined && reserved.size < MAX_SUMMARY_TAGS) {
            reserved.set("light:artificial", entry.tags["light:artificial"]);
          }
          const remainingBudget = MAX_SUMMARY_TAGS - reserved.size;
          const nextTags: Record<string, number> = {};
          let kept = 0;
          for (const [tag, count] of Object.entries(entry.tags)) {
            if (reserved.has(tag)) continue;
            if (kept >= remainingBudget) break;
            nextTags[tag] = count;
            kept += 1;
          }
          for (const [tag, count] of reserved) {
            nextTags[tag] = count;
          }
          mergedTags = nextTags;
        }
        const tagKeys = Object.keys(mergedTags);
        return Object.freeze({
          partitionId: partitionIdOf(key),
          bounds: Object.freeze({
            kind: "bounds-3d" as const,
            frameRef: input.frameRef,
            min: Object.freeze([
              entry.cx * SECTION_SIZE,
              entry.sy * SECTION_SIZE,
              entry.cz * SECTION_SIZE,
            ] as const),
            max: Object.freeze([
              entry.cx * SECTION_SIZE + SECTION_SIZE - 1,
              entry.sy * SECTION_SIZE + SECTION_SIZE - 1,
              entry.cz * SECTION_SIZE + SECTION_SIZE - 1,
            ] as const),
          }),
          center: Object.freeze([...entry.center] as [number, number, number]),
          observedAt: entry.observedAt,
          stale,
          observedRatio: roundRatio(entry.observedCells / SECTION_CELLS),
          openCount: entry.openCount,
          ...(entry.openCount > 0
            ? { enclosedRatio: roundRatio(effectiveRoofed / entry.openCount) }
            : {}),
          ...(entry.maxHorizontalSpan > 0
            ? { maxHorizontalSpan: entry.maxHorizontalSpan }
            : {}),
          ...(entry.minClearance !== null && entry.maxClearance !== null
            ? {
                verticalClearanceRange: Object.freeze([
                  entry.minClearance,
                  entry.maxClearance,
                ] as const),
              }
            : {}),
          walkableCount: entry.walkableCount,
          ...(entry.minOpenY !== null && entry.maxOpenY !== null
            ? {
                elevationRange: Object.freeze([
                  entry.minOpenY,
                  entry.maxOpenY,
                ] as const),
              }
            : {}),
          ...(entry.terrainRelief !== null ? { terrainRelief: entry.terrainRelief } : {}),
          ...(tagKeys.length > 0 ? { tags: Object.freeze({ ...mergedTags }) } : {}),
          traversedRatio: roundRatio(entry.traversedCells / SECTION_CELLS),
          modifiedRatio: roundRatio(entry.modifiedCells / SECTION_CELLS),
          ...(entry.openCount > 0
            ? { frontierRatio: roundRatio(entry.frontierOpenCells / entry.openCount) }
            : {}),
          ...(entry.hazardTags.length > 0
            ? { hazardTags: Object.freeze([...entry.hazardTags]) }
            : {}),
        });
      });

      return {
        summaries: Object.freeze(summaries),
        truncated: totalPartitions > sliced.length,
        totalPartitions,
      };
    },

    load(rawJson: string, expectedWorldId: string): void {
      digests.clear();
      dirtyKeys.clear();
      backfilledWorldKey = null;
      const parsed = JSON.parse(rawJson) as {
        readonly version?: unknown;
        readonly worldId?: unknown;
        readonly entries?: unknown;
      };
      if (
        parsed?.version !== DIGEST_SCHEMA_VERSION ||
        parsed.worldId !== expectedWorldId ||
        !Array.isArray(parsed.entries)
      ) {
        return;
      }
      for (const item of parsed.entries) {
        if (typeof item !== "object" || item === null) continue;
        const entry = item as StoredSectionDigest;
        if (
          typeof entry.dim !== "string" ||
          !Number.isInteger(entry.cx) ||
          !Number.isInteger(entry.cz) ||
          !Number.isInteger(entry.sy) ||
          !Number.isInteger(entry.revision)
        ) {
          continue;
        }
        digests.set(digestKey(entry.dim, entry.cx, entry.cz, entry.sy), entry);
      }
    },

    serialize(worldId: string): string {
      return JSON.stringify({
        version: DIGEST_SCHEMA_VERSION,
        worldId,
        entries: [...digests.values()],
      });
    },

    clear(): void {
      digests.clear();
      dirtyKeys.clear();
      backfilledWorldKey = null;
    },
  };
}
