/**
 * Pure collision-shape-driven heading selection for bounded horizontal retreat.
 *
 * Uses Minecraft 1.20.1 blockstate collision shapes from
 * `minecraftCollisionShapeProvider` so non-colliding foliage/roots/carpets,
 * open doors/gates, and 1.5-block tall barriers (fences/walls/closed gates) are
 * classified from real geometry rather than hardcoded name guesses.
 *
 * Pure execution assistance: evaluates only caller-supplied away headings and
 * observed block cells. Never chooses a goal, destination, or gameplay strategy.
 */

import type { NeighborRead } from "@ludensagent/minecraft-3d-memory";
import { minecraftCollisionShapeProvider } from "../navigation/rules.ts";
import {
  isTallBarrierBlock,
  readOpenBlockState,
  type MinecraftBlockReadFact,
} from "../perception/blocks.ts";
import type { MinecraftBlockPosition } from "../perception/snapshot.ts";
import { BODY_PASSABLE, isLavaBlock, isWaterBlock } from "./observe.ts";
import type { MinecraftCapabilityVec3 } from "./types.ts";

/**
 * Non-lava damaging or movement-impeding passable blocks. Avoided whenever any
 * safe dry or water heading exists; permitted only as a cautious last-resort
 * escape when all non-hazard headings are blocked.
 */
export const RETREAT_HAZARD_PASSABLE_BLOCKS: ReadonlySet<string> = new Set([
  "fire",
  "soul_fire",
  "sweet_berry_bush",
  "wither_rose",
  "cobweb",
  "powder_snow",
]);

/**
 * Non-lava damaging solid support blocks. Avoided whenever safe footing exists;
 * permitted only in the last-resort cautious hazard fallback.
 */
export const RETREAT_HAZARD_SUPPORT_BLOCKS: ReadonlySet<string> = new Set([
  "magma_block",
  "campfire",
  "soul_campfire",
  "cactus",
]);

export type RetreatCellClass =
  | "unknown"
  | "lava"
  | "water"
  | "hazard_passable"
  | "hazard_support"
  | "passable"
  | "thin_auto_step"
  | "auto_step"
  | "solid"
  | "tall_barrier";

export type RetreatBlockReader = (
  positions: readonly MinecraftBlockPosition[]
) => readonly MinecraftBlockReadFact[];

export interface RetreatHeadingChoice {
  readonly yaw: number;
  readonly needsJump: boolean;
  /** True when the heading approaches a 2-block-ahead hazard/cliff, safe drop, or emergency hazard cell. */
  readonly cautious?: boolean;
  /** True when stepping off a 2-3 block zero-fall-damage ledge: suppress jump and sprint on exit. */
  readonly safeDrop?: boolean;
  /** True when no non-hazard heading existed and this heading traverses a non-lava hazard cell (e.g. fire). */
  readonly hazardFallback?: boolean;
}

export interface RetreatBlockerCounts {
  readonly walls: number;
  readonly tallBarriers: number;
  readonly lava: number;
  readonly cliffs: number;
  readonly hazards: number;
  readonly unknown: number;
}

export interface RetreatHeadingEvaluation {
  readonly choice: RetreatHeadingChoice | null;
  readonly blockers: RetreatBlockerCounts;
}

export interface ChooseRetreatHeadingOptions {
  readonly inWater: boolean;
  readonly avoidYaw?: number;
  readonly avoidedYaws?: readonly number[];
}

const DUMMY_CELL = Object.freeze({ x: 0, y: 0, z: 0 });
const UNKNOWN_NEIGHBOR_READ: NeighborRead = Object.freeze({
  cell: (x: number, y: number, z: number) => ({ kind: "unobserved" as const, pos: { x, y, z } }),
});

const RETREAT_HEADING_OFFSETS_RAD: readonly number[] = [
  0,
  (35 * Math.PI) / 180,
  (-35 * Math.PI) / 180,
  (70 * Math.PI) / 180,
  (-70 * Math.PI) / 180,
  (110 * Math.PI) / 180,
  (-110 * Math.PI) / 180,
];
const RETREAT_CORNER_ESCAPE_OFFSETS_RAD: readonly number[] = [
  (145 * Math.PI) / 180,
  (-145 * Math.PI) / 180,
];
const RETREAT_FULL_TURN_OFFSETS_RAD: readonly number[] = [
  0,
  Math.PI / 4,
  -Math.PI / 4,
  Math.PI / 2,
  -Math.PI / 2,
  (3 * Math.PI) / 4,
  (-3 * Math.PI) / 4,
  Math.PI,
];
const MAX_DRY_FLAT_PREFER_OFFSET_RAD = (75 * Math.PI) / 180;
const AVOID_YAW_HALF_SECTOR_RAD = 0.38;
const MAX_PASS1_CANDIDATES = 8;

/** Normalize Mineflayer yaw to `[-PI, PI)`. */
export function normalizeRetreatYaw(yaw: number): number {
  let value = yaw;
  while (value >= Math.PI) value -= Math.PI * 2;
  while (value < -Math.PI) value += Math.PI * 2;
  return value;
}

/** Shortest signed angle from `from` to `to` in `[-PI, PI]`. */
export function retreatYawDelta(from: number, to: number): number {
  const delta = normalizeRetreatYaw(to) - normalizeRetreatYaw(from);
  return Math.atan2(Math.sin(delta), Math.cos(delta));
}

function toStringProperties(
  properties: Readonly<Record<string, unknown>> | null | undefined
): Record<string, string> {
  if (properties === null || properties === undefined) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(properties)) {
    if (typeof value === "string") {
      out[key] = value;
    } else if (typeof value === "boolean" || typeof value === "number") {
      out[key] = String(value);
    }
  }
  return out;
}

/**
 * Classify one observed block cell for bounded retreat using real Minecraft
 * 1.20.1 collision shapes plus explicit fluid/hazard semantics.
 */
export function classifyRetreatCell(
  fact: MinecraftBlockReadFact | undefined
): RetreatCellClass {
  if (fact === undefined || fact.status !== "observed" || fact.block === null) {
    return "unknown";
  }
  // Check fluids before collision lookup because flowing_lava / flowing_water
  // are non-vanilla registry aliases in some transports.
  if (isLavaBlock(fact)) return "lava";
  if (isWaterBlock(fact)) return "water";

  const name = fact.block.startsWith("minecraft:") ? fact.block.slice(10) : fact.block;
  if (RETREAT_HAZARD_PASSABLE_BLOCKS.has(name)) return "hazard_passable";
  if (RETREAT_HAZARD_SUPPORT_BLOCKS.has(name)) return "hazard_support";

  if (
    (name.endsWith("_door") ||
      name.endsWith("_trapdoor") ||
      name.endsWith("_fence_gate")) &&
    readOpenBlockState(fact.properties) === true
  ) {
    return "passable";
  }

  const resolved = minecraftCollisionShapeProvider.resolve(
    { name, properties: toStringProperties(fact.properties) },
    DUMMY_CELL,
    UNKNOWN_NEIGHBOR_READ
  );
  if (resolved.kind !== "shape") {
    if (BODY_PASSABLE.has(name)) return "passable";
    if (isTallBarrierBlock(name)) return "tall_barrier";
    return "unknown";
  }
  if (resolved.shape.boxes.length === 0) {
    return "passable";
  }
  let maxY = 0;
  for (const box of resolved.shape.boxes) {
    if (box.maxY > maxY) maxY = box.maxY;
  }
  if (maxY > 1.0) return "tall_barrier";
  if (maxY <= 0.19) return "thin_auto_step";
  if (maxY <= 0.5625) return "auto_step";
  return "solid";
}

function isHeadClear(cls: RetreatCellClass): boolean {
  return cls === "passable" || cls === "water";
}

function isHeadClearOrHazard(cls: RetreatCellClass): boolean {
  return isHeadClear(cls) || cls === "hazard_passable";
}

function isDryFlatSupport(cls: RetreatCellClass): boolean {
  return cls === "solid" || cls === "auto_step" || cls === "thin_auto_step";
}

function isHazardOrDrySupport(cls: RetreatCellClass): boolean {
  return isDryFlatSupport(cls) || cls === "hazard_support";
}

function isFeetWalkable(
  feetCls: RetreatCellClass,
  aboveHeadCls: RetreatCellClass
): boolean {
  if (feetCls === "passable" || feetCls === "water" || feetCls === "thin_auto_step") {
    return true;
  }
  // A 0.25-0.5 block auto-step (e.g. bottom slab) elevates the 1.8-block body into aboveHead.
  return feetCls === "auto_step" && isHeadClear(aboveHeadCls);
}

type RetreatTier =
  | "nearDryFlat"
  | "dryStepUp"
  | "wideDryFlat"
  | "water"
  | "hazardFallback";

interface TierPicks {
  nearDryFlat: RetreatHeadingChoice | null;
  dryStepUp: RetreatHeadingChoice | null;
  wideDryFlat: RetreatHeadingChoice | null;
  water: RetreatHeadingChoice | null;
  avoided: RetreatHeadingChoice | null;
  hazardFallback: RetreatHeadingChoice | null;
}

interface Pass1Candidate {
  readonly tier: RetreatTier;
  readonly choice: RetreatHeadingChoice;
  readonly farX: number;
  readonly farZ: number;
  readonly landingY: number;
}

interface SampledHeading {
  readonly offset: number;
  readonly yaw: number;
  readonly stepX: number;
  readonly stepZ: number;
  readonly below: RetreatCellClass;
  readonly atFeet: RetreatCellClass;
  readonly atHead: RetreatCellClass;
  readonly aboveHead: RetreatCellClass;
}

function emptyPicks(): TierPicks {
  return {
    nearDryFlat: null,
    dryStepUp: null,
    wideDryFlat: null,
    water: null,
    avoided: null,
    hazardFallback: null,
  };
}

function pickBest(target: TierPicks): RetreatHeadingChoice | null {
  return (
    target.nearDryFlat ??
    target.dryStepUp ??
    target.wideDryFlat ??
    target.water ??
    target.avoided ??
    target.hazardFallback
  );
}

/** Format measured blocker counts into a concise factual summary clause. */
export function formatRetreatBlockers(blockers: RetreatBlockerCounts): string {
  const parts: string[] = [];
  if (blockers.lava > 0) parts.push(`${blockers.lava} lava`);
  if (blockers.tallBarriers > 0) parts.push(`${blockers.tallBarriers} tall_barrier`);
  if (blockers.walls > 0) parts.push(`${blockers.walls} wall`);
  if (blockers.cliffs > 0) parts.push(`${blockers.cliffs} cliff`);
  if (blockers.hazards > 0) parts.push(`${blockers.hazards} hazard`);
  if (blockers.unknown > 0) parts.push(`${blockers.unknown} unknown`);
  return parts.length === 0 ? "none" : parts.join(", ");
}

/**
 * Evaluate bounded candidate headings away from `awayYaw` using observed
 * block reads (each batch <= 32 cells) and 1.20.1 collision shapes.
 */
export function evaluateRetreatHeading(
  readBlocks: RetreatBlockReader,
  feet: MinecraftCapabilityVec3,
  awayYaw: number,
  allowFullTurn: boolean,
  options: ChooseRetreatHeadingOptions
): RetreatHeadingEvaluation {
  const feetY = Math.floor(feet.y + 0.15);
  const selfCellX = Math.floor(feet.x);
  const selfCellZ = Math.floor(feet.z);
  const avoidedList: number[] = [];
  if (options.avoidYaw !== undefined) avoidedList.push(options.avoidYaw);
  if (options.avoidedYaws !== undefined) {
    for (const yaw of options.avoidedYaws) avoidedList.push(yaw);
  }
  const isAvoided = (yaw: number): boolean =>
    avoidedList.some((avoid) => Math.abs(retreatYawDelta(yaw, avoid)) <= AVOID_YAW_HALF_SECTOR_RAD);

  const blockerCounts = {
    walls: 0,
    tallBarriers: 0,
    lava: 0,
    cliffs: 0,
    hazards: 0,
    unknown: 0,
  };

  const pass1: Pass1Candidate[] = [];
  const recordCandidate = (
    tier: RetreatTier,
    choice: RetreatHeadingChoice,
    yaw: number,
    landingY = feetY
  ): void => {
    if (pass1.length >= MAX_PASS1_CANDIDATES) return;
    const fx = -Math.sin(yaw);
    const fz = -Math.cos(yaw);
    pass1.push({
      tier,
      choice,
      farX: Math.floor(feet.x + fx * 2.15),
      farZ: Math.floor(feet.z + fz * 2.15),
      landingY,
    });
  };

  const sampleFan = (offsets: readonly number[]): SampledHeading[] => {
    const raw: Array<{ offset: number; yaw: number; stepX: number; stepZ: number }> = [];
    const positions: MinecraftBlockPosition[] = [];
    for (const offset of offsets) {
      const yaw = normalizeRetreatYaw(awayYaw + offset);
      const fx = -Math.sin(yaw);
      const fz = -Math.cos(yaw);
      let stepX = Math.floor(feet.x + fx * 1.15);
      let stepZ = Math.floor(feet.z + fz * 1.15);
      if (stepX === selfCellX && stepZ === selfCellZ) {
        stepX = Math.floor(feet.x + fx * 1.5);
        stepZ = Math.floor(feet.z + fz * 1.5);
      }
      raw.push({ offset, yaw, stepX, stepZ });
      positions.push(
        { x: stepX, y: feetY - 1, z: stepZ },
        { x: stepX, y: feetY, z: stepZ },
        { x: stepX, y: feetY + 1, z: stepZ },
        { x: stepX, y: feetY + 2, z: stepZ }
      );
    }
    const facts = readBlocks(positions);
    return raw.map((entry, idx) => ({
      ...entry,
      below: classifyRetreatCell(facts[idx * 4]),
      atFeet: classifyRetreatCell(facts[idx * 4 + 1]),
      atHead: classifyRetreatCell(facts[idx * 4 + 2]),
      aboveHead: classifyRetreatCell(facts[idx * 4 + 3]),
    }));
  };

  const deepDropCandidates: Array<{
    readonly heading: SampledHeading;
    readonly isNear: boolean;
    readonly feetWater: boolean;
  }> = [];
  const hazardCandidates: Array<{
    readonly heading: SampledHeading;
    readonly dropCls: RetreatCellClass | null;
  }> = [];

  const evaluateSafeSample = (sampled: readonly SampledHeading[], countBlockers: boolean): void => {
    // Batch-read y-2 cells for any headings that need a 1-block drop check (<= 8 cells).
    const dropProbeIndices: number[] = [];
    const dropProbePositions: MinecraftBlockPosition[] = [];
    for (let i = 0; i < sampled.length; i += 1) {
      const s = sampled[i]!;
      const hasLava =
        s.below === "lava" || s.atFeet === "lava" || s.atHead === "lava" || s.aboveHead === "lava";
      if (hasLava) continue;
      if (
        isFeetWalkable(s.atFeet, s.aboveHead) &&
        isHeadClear(s.atHead) &&
        !isDryFlatSupport(s.below) &&
        s.below !== "water" &&
        s.below !== "tall_barrier" &&
        s.below !== "hazard_support" &&
        s.below !== "unknown"
      ) {
        dropProbeIndices.push(i);
        dropProbePositions.push({ x: s.stepX, y: feetY - 2, z: s.stepZ });
      }
    }
    const dropByIndex = new Map<number, RetreatCellClass>();
    if (dropProbePositions.length > 0) {
      const dropFacts = readBlocks(dropProbePositions);
      for (let j = 0; j < dropProbeIndices.length; j += 1) {
        dropByIndex.set(dropProbeIndices[j]!, classifyRetreatCell(dropFacts[j]));
      }
    }

    for (let i = 0; i < sampled.length; i += 1) {
      const s = sampled[i]!;
      if (
        s.below === "lava" ||
        s.atFeet === "lava" ||
        s.atHead === "lava" ||
        s.aboveHead === "lava"
      ) {
        if (countBlockers) blockerCounts.lava += 1;
        continue;
      }
      const isNear = Math.abs(s.offset) <= MAX_DRY_FLAT_PREFER_OFFSET_RAD;
      const feetWater = s.atFeet === "water";

      if (isFeetWalkable(s.atFeet, s.aboveHead) && isHeadClear(s.atHead)) {
        if (isDryFlatSupport(s.below)) {
          if (feetWater) {
            recordCandidate("water", { yaw: s.yaw, needsJump: true }, s.yaw);
          } else {
            recordCandidate(
              isNear ? "nearDryFlat" : "wideDryFlat",
              { yaw: s.yaw, needsJump: options.inWater },
              s.yaw
            );
          }
          continue;
        }
        if (s.below === "water") {
          recordCandidate("water", { yaw: s.yaw, needsJump: true }, s.yaw);
          continue;
        }
        if (s.below === "hazard_support") {
          hazardCandidates.push({ heading: s, dropCls: null });
          if (countBlockers) blockerCounts.hazards += 1;
          continue;
        }
        if (s.below === "tall_barrier") {
          if (countBlockers) blockerCounts.tallBarriers += 1;
          continue;
        }
        if (s.below === "unknown") {
          if (countBlockers) blockerCounts.unknown += 1;
          continue;
        }
        const dropCls = dropByIndex.get(i) ?? "unknown";
        if (dropCls === "lava") {
          if (countBlockers) blockerCounts.lava += 1;
          continue;
        }
        if (isDryFlatSupport(dropCls) && !feetWater) {
          recordCandidate(
            isNear ? "nearDryFlat" : "wideDryFlat",
            { yaw: s.yaw, needsJump: options.inWater },
            s.yaw,
            feetY - 1
          );
          continue;
        }
        if (dropCls === "water" || (feetWater && isDryFlatSupport(dropCls))) {
          recordCandidate("water", { yaw: s.yaw, needsJump: true }, s.yaw, feetY - 1);
          continue;
        }
        if (s.below === "hazard_passable" || dropCls === "hazard_support") {
          hazardCandidates.push({ heading: s, dropCls });
          if (countBlockers) blockerCounts.hazards += 1;
          continue;
        }
        if (
          (s.below === "passable" || s.below === "thin_auto_step") &&
          dropCls === "passable"
        ) {
          deepDropCandidates.push({ heading: s, isNear, feetWater });
          continue;
        }
        if (countBlockers) {
          if (dropCls === "tall_barrier") blockerCounts.tallBarriers += 1;
          else if (dropCls === "unknown") blockerCounts.unknown += 1;
          else blockerCounts.cliffs += 1;
        }
        continue;
      }

      // 1-block dry step-up onto solid footing (never onto 1.5-block fences/walls).
      if (
        s.atFeet === "solid" &&
        s.atHead === "passable" &&
        isHeadClear(s.aboveHead)
      ) {
        recordCandidate(
          "dryStepUp",
          { yaw: s.yaw, needsJump: true },
          s.yaw,
          feetY + 1
        );
        continue;
      }

      // Record non-lava hazard cells (e.g. fire / soul_fire / magma_block) as last-resort candidates.
      if (
        (s.atFeet === "hazard_passable" || s.atHead === "hazard_passable") &&
        isHeadClearOrHazard(s.atHead) &&
        (s.atFeet === "hazard_passable" || isFeetWalkable(s.atFeet, s.aboveHead)) &&
        s.below !== "unknown" &&
        s.below !== "tall_barrier"
      ) {
        hazardCandidates.push({ heading: s, dropCls: null });
        if (countBlockers) blockerCounts.hazards += 1;
        continue;
      }

      if (countBlockers) {
        if (
          s.atFeet === "tall_barrier" ||
          s.atHead === "tall_barrier" ||
          s.aboveHead === "tall_barrier"
        ) {
          blockerCounts.tallBarriers += 1;
        } else if (
          s.atFeet === "unknown" ||
          s.atHead === "unknown" ||
          s.aboveHead === "unknown" ||
          s.below === "unknown"
        ) {
          blockerCounts.unknown += 1;
        } else {
          blockerCounts.walls += 1;
        }
      }
    }
  };

  const primaryOffsets = allowFullTurn
    ? RETREAT_FULL_TURN_OFFSETS_RAD
    : RETREAT_HEADING_OFFSETS_RAD;
  const primarySampled = sampleFan(primaryOffsets);
  evaluateSafeSample(primarySampled, true);

  // If every primary heading (0..+-110 deg) is blocked, probe corner-escape angles (+-145 deg).
  if (pass1.length === 0 && !allowFullTurn) {
    const cornerSampled = sampleFan(RETREAT_CORNER_ESCAPE_OFFSETS_RAD);
    evaluateSafeSample(cornerSampled, true);
  }

  // Fallback when no 0-1 block heading exists: allow Minecraft's zero-fall-damage
  // 2-3 block drop onto confirmed solid non-lava or water support.
  if (pass1.length === 0 && deepDropCandidates.length > 0) {
    const deepProbeCells: MinecraftBlockPosition[] = [];
    for (const { heading } of deepDropCandidates) {
      deepProbeCells.push(
        { x: heading.stepX, y: feetY - 3, z: heading.stepZ },
        { x: heading.stepX, y: feetY - 4, z: heading.stepZ }
      );
    }
    const deepFacts = readBlocks(deepProbeCells);
    for (let i = 0; i < deepDropCandidates.length; i += 1) {
      const { heading, isNear, feetWater } = deepDropCandidates[i]!;
      const yMinus3 = classifyRetreatCell(deepFacts[i * 2]);
      const yMinus4 = classifyRetreatCell(deepFacts[i * 2 + 1]);
      if (yMinus3 === "lava") {
        blockerCounts.lava += 1;
        continue;
      }
      const dropChoice: RetreatHeadingChoice = {
        yaw: heading.yaw,
        needsJump: false,
        cautious: true,
        safeDrop: true,
      };
      if (isDryFlatSupport(yMinus3) && !feetWater) {
        recordCandidate(
          isNear ? "nearDryFlat" : "wideDryFlat",
          dropChoice,
          heading.yaw,
          feetY - 2
        );
      } else if (yMinus3 === "water" || (feetWater && isDryFlatSupport(yMinus3))) {
        recordCandidate("water", dropChoice, heading.yaw, feetY - 2);
      } else if (yMinus3 === "passable" && yMinus4 !== "lava") {
        if (isDryFlatSupport(yMinus4) && !feetWater) {
          recordCandidate(
            isNear ? "nearDryFlat" : "wideDryFlat",
            dropChoice,
            heading.yaw,
            feetY - 3
          );
        } else if (yMinus4 === "water" || (feetWater && isDryFlatSupport(yMinus4))) {
          recordCandidate("water", dropChoice, heading.yaw, feetY - 3);
        } else {
          blockerCounts.cliffs += 1;
        }
      } else if (yMinus3 === "passable" && yMinus4 === "lava") {
        blockerCounts.lava += 1;
      } else {
        blockerCounts.cliffs += 1;
      }
    }
  } else if (deepDropCandidates.length > 0) {
    blockerCounts.cliffs += deepDropCandidates.length;
  }

  // Emergency-only fallback when zero safe headings exist: allow stepping through
  // non-lava passable hazards (e.g. fire/soul_fire/berry bush) or over non-lava
  // hazard supports (e.g. magma_block) rather than standing immobile in fire.
  if (pass1.length === 0 && hazardCandidates.length > 0) {
    const needDropIndices: number[] = [];
    const needDropPositions: MinecraftBlockPosition[] = [];
    for (let i = 0; i < hazardCandidates.length; i += 1) {
      const { heading, dropCls } = hazardCandidates[i]!;
      if (
        dropCls === null &&
        !isHazardOrDrySupport(heading.below) &&
        heading.below !== "water"
      ) {
        needDropIndices.push(i);
        needDropPositions.push({ x: heading.stepX, y: feetY - 2, z: heading.stepZ });
      }
    }
    const extraDrops = new Map<number, RetreatCellClass>();
    if (needDropPositions.length > 0) {
      const facts = readBlocks(needDropPositions);
      for (let j = 0; j < needDropIndices.length; j += 1) {
        extraDrops.set(needDropIndices[j]!, classifyRetreatCell(facts[j]));
      }
    }
    for (let i = 0; i < hazardCandidates.length; i += 1) {
      const { heading, dropCls } = hazardCandidates[i]!;
      const hasImmediateSupport =
        isHazardOrDrySupport(heading.below) || heading.below === "water";
      const resolvedDrop = dropCls ?? extraDrops.get(i) ?? "unknown";
      const hasOneBlockDropSupport =
        (heading.below === "passable" || heading.below === "hazard_passable") &&
        (isHazardOrDrySupport(resolvedDrop) || resolvedDrop === "water");
      if (!hasImmediateSupport && !hasOneBlockDropSupport) continue;
      recordCandidate(
        "hazardFallback",
        {
          yaw: heading.yaw,
          needsJump: options.inWater || heading.below === "water",
          cautious: true,
          hazardFallback: true,
        },
        heading.yaw,
        hasImmediateSupport ? feetY : feetY - 1
      );
    }
  }

  if (pass1.length === 0) {
    return Object.freeze({ choice: null, blockers: Object.freeze(blockerCounts) });
  }

  // Probe the second block along every candidate heading (<= 32 cells total)
  // so movement never lunges into lava, a deep cliff, or a dead-end pocket 2 blocks ahead.
  const farProbeCells: MinecraftBlockPosition[] = [];
  for (const entry of pass1) {
    farProbeCells.push(
      { x: entry.farX, y: entry.landingY - 2, z: entry.farZ },
      { x: entry.farX, y: entry.landingY - 1, z: entry.farZ },
      { x: entry.farX, y: entry.landingY, z: entry.farZ },
      { x: entry.farX, y: entry.landingY + 1, z: entry.farZ }
    );
  }
  const farProbeFacts = readBlocks(farProbeCells);

  const safePicks = emptyPicks();
  const deadEndPicks = emptyPicks();
  const cautiousPicks = emptyPicks();

  const placePick = (
    target: TierPicks,
    tier: RetreatTier,
    choice: RetreatHeadingChoice
  ): void => {
    if (tier !== "hazardFallback" && isAvoided(choice.yaw)) {
      if (target.avoided === null) {
        target.avoided = { ...choice, needsJump: choice.safeDrop ? false : true };
      }
      return;
    }
    if (target[tier] === null) {
      target[tier] = choice;
    }
  };

  for (let i = 0; i < pass1.length; i += 1) {
    const entry = pass1[i]!;
    const base = i * 4;
    const farDrop = classifyRetreatCell(farProbeFacts[base]);
    const farBelow = classifyRetreatCell(farProbeFacts[base + 1]);
    const farFeet = classifyRetreatCell(farProbeFacts[base + 2]);
    const farHead = classifyRetreatCell(farProbeFacts[base + 3]);

    const hasFarLava =
      farDrop === "lava" ||
      farBelow === "lava" ||
      farFeet === "lava" ||
      farHead === "lava";
    // Horizontal momentum across a 2-3 block drop can carry into (farX, farZ);
    // never step off a ledge directly toward observed lava.
    if (entry.choice.safeDrop && hasFarLava) {
      blockerCounts.lava += 1;
      continue;
    }
    const farWalkable =
      farFeet === "passable" || farFeet === "water" || farFeet === "thin_auto_step" || farFeet === "auto_step";
    const hasFarCliff =
      farWalkable &&
      !isDryFlatSupport(farBelow) &&
      farBelow !== "water" &&
      !isDryFlatSupport(farDrop) &&
      farDrop !== "water";
    const hasFarDeadEnd =
      farFeet === "tall_barrier" ||
      farHead === "tall_barrier" ||
      farHead === "solid" ||
      (farFeet === "solid" && farHead !== "passable");

    if (hasFarLava || hasFarCliff || entry.choice.hazardFallback) {
      placePick(cautiousPicks, entry.tier, { ...entry.choice, cautious: true });
    } else if (hasFarDeadEnd) {
      placePick(deadEndPicks, entry.tier, entry.choice);
    } else {
      placePick(safePicks, entry.tier, entry.choice);
    }
  }

  const chosen =
    pickBest(safePicks) ?? pickBest(deadEndPicks) ?? pickBest(cautiousPicks);
  if (chosen === null || chosen.needsJump || chosen.safeDrop || chosen.hazardFallback) {
    return Object.freeze({ choice: chosen, blockers: Object.freeze(blockerCounts) });
  }

  // Look ahead to the second block along a flat dry heading so a 1-block solid
  // step (never a 1.5-block fence/wall) triggers a jump instead of colliding.
  const fx = -Math.sin(chosen.yaw);
  const fz = -Math.cos(chosen.yaw);
  const farX = Math.floor(feet.x + fx * 2.15);
  const farZ = Math.floor(feet.z + fz * 2.15);
  const farFacts = readBlocks([
    { x: farX, y: feetY, z: farZ },
    { x: farX, y: feetY + 1, z: farZ },
    { x: farX, y: feetY + 2, z: farZ },
  ]);
  const farFeet = classifyRetreatCell(farFacts[0]);
  const farHead = classifyRetreatCell(farFacts[1]);
  const farAbove = classifyRetreatCell(farFacts[2]);
  if (farFeet === "solid" && farHead === "passable" && isHeadClear(farAbove)) {
    return Object.freeze({
      choice: {
        yaw: chosen.yaw,
        needsJump: true,
        ...(chosen.cautious ? { cautious: true } : {}),
      },
      blockers: Object.freeze(blockerCounts),
    });
  }

  return Object.freeze({ choice: chosen, blockers: Object.freeze(blockerCounts) });
}
