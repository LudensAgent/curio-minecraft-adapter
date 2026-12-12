/**
 * Bounded entity visibility evidence.
 *
 * The scanner receives already-synchronized entity candidates from the owner,
 * filters them by distance and the current camera FOV, and casts a small
 * number of LOS rays at body heights. Compact drops get an upper sample
 * within the same block cell. Only a point that the shared AVS geometry
 * proves clear becomes `seen`. Unloaded blocks, unknown shapes and
 * exhausted budgets stay unconfirmed instead of becoming visible.
 */

import {
  visibilityCameraBasis,
  visibilityViewOffset,
  type MinecraftVisibilityBounds,
  type MinecraftVisibilityCameraBasis,
  type MinecraftVisibilityRayCastResult,
  type MinecraftVisibilityScope,
  type MinecraftVisibilityVec3,
  type MinecraftVisibilityPose,
} from "./visibility.ts";

export interface MinecraftEntityCandidate {
  readonly entityId: number;
  readonly name: string;
  readonly type: string | null;
  readonly position: MinecraftVisibilityVec3;
  readonly height: number | null;
  readonly item?: { readonly name: string; readonly count: number } | null;
  /** Read time of this synchronized entity view. */
  readonly observedAt: number;
}

export interface MinecraftEntityVisibilityConfig {
  readonly maxDistance: number;
  readonly horizontalFovDegrees: number;
  readonly verticalFovDegrees: number;
  readonly maxCandidates: number;
  readonly maxRaysPerCandidate: number;
  readonly maxRays: number;
  readonly maxDdaSteps: number;
  readonly sliceBudgetMs: number;
  readonly softDeadlineMs: number;
}

export const DEFAULT_ENTITY_VISIBILITY_CONFIG: MinecraftEntityVisibilityConfig =
  Object.freeze({
    maxDistance: 96,
    horizontalFovDegrees: 105,
    verticalFovDegrees: 70,
    maxCandidates: 32,
    maxRaysPerCandidate: 2,
    maxRays: 64,
    maxDdaSteps: 8_192,
    sliceBudgetMs: 4,
    softDeadlineMs: 50,
  });

export type MinecraftEntityPoint = "body_50" | "body_90";

export interface MinecraftSeenEntity {
  readonly entityId: number;
  readonly name: string;
  readonly type: string | null;
  readonly position: MinecraftVisibilityVec3;
  readonly item?: { readonly name: string; readonly count: number } | null;
  readonly distance: number;
  /** Normalized eye-to-entity direction. */
  readonly direction: MinecraftVisibilityVec3;
  /** Mineflayer yaw convention: atan2(-dx, -dz). */
  readonly bearingRadians: number;
  readonly observedAt: number;
  readonly point: MinecraftEntityPoint;
}

export type MinecraftEntityVisibilityStatus =
  | "complete"
  | "partial"
  | "discarded";
export type MinecraftEntityDiscardReason = "cancelled" | "scope_changed";
export type MinecraftEntityPartialReason =
  | "soft_deadline"
  | "ray_budget"
  | "step_budget"
  | "candidate_budget";

export interface MinecraftEntityCoverage {
  readonly candidates: number;
  readonly distance: number;
  readonly fov: number;
  readonly sizeUnknown: number;
  readonly blocked: number;
  readonly unconfirmed: number;
  readonly rayBudget: number;
  readonly stepBudget: number;
  readonly truncated: number;
}

export interface MinecraftEntityVisibilityResult {
  readonly scope: MinecraftVisibilityScope;
  readonly pose: MinecraftVisibilityPose;
  readonly config: MinecraftEntityVisibilityConfig;
  readonly status: MinecraftEntityVisibilityStatus;
  readonly discardReason: MinecraftEntityDiscardReason | null;
  readonly partialReason: MinecraftEntityPartialReason | null;
  readonly considered: number;
  readonly tested: number;
  readonly rays: number;
  readonly ddaSteps: number;
  readonly blockReads: number;
  readonly seen: readonly MinecraftSeenEntity[];
  readonly coverage: MinecraftEntityCoverage;
  readonly slices: number;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly elapsedMs: number;
}

export interface MinecraftEntityVisibilityInput {
  readonly pose: MinecraftVisibilityPose;
  readonly scope: MinecraftVisibilityScope;
  readonly config: MinecraftEntityVisibilityConfig;
  readonly candidates: readonly MinecraftEntityCandidate[];
  /** The owner bounded its candidate read before this list. */
  readonly candidatesTruncated: boolean;
  readonly castRay: (
    direction: MinecraftVisibilityVec3,
    maxDistance: number,
    maxSteps: number
  ) => MinecraftVisibilityRayCastResult;
  readonly now: () => number;
  readonly yieldControl: () => Promise<void>;
  readonly isScopeCurrent: () => boolean;
  readonly signal?: AbortSignal;
}

function finite(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`entityVisibility.${field} must be a finite number`);
  }
  return value;
}

function range(
  value: unknown,
  field: string,
  min: number,
  max: number,
  integer: boolean
): number {
  const resolved = finite(value, field);
  if (integer && !Number.isSafeInteger(resolved)) {
    throw new TypeError(`entityVisibility.${field} must be a safe integer`);
  }
  if (resolved < min || resolved > max) {
    throw new TypeError(
      `entityVisibility.${field} must be between ${min} and ${max}`
    );
  }
  return resolved;
}

export function resolveEntityVisibilityConfig(
  overrides: Partial<MinecraftEntityVisibilityConfig> = {}
): MinecraftEntityVisibilityConfig {
  const value = { ...DEFAULT_ENTITY_VISIBILITY_CONFIG, ...overrides };
  return Object.freeze({
    maxDistance: range(value.maxDistance, "maxDistance", 1, 128, false),
    horizontalFovDegrees: range(
      value.horizontalFovDegrees,
      "horizontalFovDegrees",
      Number.EPSILON,
      180,
      false
    ),
    verticalFovDegrees: range(
      value.verticalFovDegrees,
      "verticalFovDegrees",
      Number.EPSILON,
      180,
      false
    ),
    maxCandidates: range(value.maxCandidates, "maxCandidates", 1, 256, true),
    maxRaysPerCandidate: range(
      value.maxRaysPerCandidate,
      "maxRaysPerCandidate",
      1,
      2,
      true
    ),
    maxRays: range(value.maxRays, "maxRays", 1, 256, true),
    maxDdaSteps: range(value.maxDdaSteps, "maxDdaSteps", 1, 65_536, true),
    sliceBudgetMs: range(value.sliceBudgetMs, "sliceBudgetMs", 0, 1_000, false),
    softDeadlineMs: range(
      value.softDeadlineMs,
      "softDeadlineMs",
      Number.EPSILON,
      60_000,
      false
    ),
  });
}

/**
 * Boss objectives, aerial threats, and their projectiles stay ahead of closer
 * mobs in the bounded raycast queue so a distant End crystal or dragon is seen.
 */
const HIGH_PRIORITY_ENTITY_NAMES: ReadonlySet<string> = new Set([
  "ender_dragon", "wither", "end_crystal", "ender_crystal", "ghast",
  "fireball", "dragon_fireball", "wither_skull",
]);

const VILLAGE_LANDMARK_ENTITY_NAMES: ReadonlySet<string> = new Set([
  "villager", "iron_golem",
]);

const VEHICLE_ENTITY_NAMES: ReadonlySet<string> = new Set([
  "boat", "chest_boat", "minecart",
]);

const ENTITY_CLUTTER_NAMES: ReadonlySet<string> = new Set([
  "item", "item_stack", "experience_orb", "arrow", "spectral_arrow",
  "projectile", "orb", "object",
  "cod", "salmon", "tropical_fish", "pufferfish", "squid", "glow_squid", "bat",
]);

function normalizedEntityName(value: string | null): string {
  return (value ?? "").trim().toLowerCase().replace(/^minecraft:/, "");
}

/**
 * 0 = immediate threat or objective, 1 = hostile or village landmark,
 * 2 = neutral/passive/vehicle, 3 = drops, ambient fish/bats, and other clutter.
 * High-priority projectile names are checked before the clutter lookup so a
 * dragon fireball or wither skull stays tier 0.
 */
function entityThreatTier(candidate: MinecraftEntityCandidate, distance: number): number {
  const name = normalizedEntityName(candidate.name);
  const type = normalizedEntityName(candidate.type);
  if (
    HIGH_PRIORITY_ENTITY_NAMES.has(name) ||
    name === "player" ||
    type === "player" ||
    (type === "hostile" && distance <= 12)
  ) {
    return 0;
  }
  if (type === "hostile" || VILLAGE_LANDMARK_ENTITY_NAMES.has(name)) return 1;
  if (VEHICLE_ENTITY_NAMES.has(name)) return 2;
  if (
    ENTITY_CLUTTER_NAMES.has(name) ||
    ENTITY_CLUTTER_NAMES.has(type) ||
    type === "projectile" ||
    type === "orb" ||
    type === "object"
  ) {
    return 3;
  }
  return 2;
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted;
}

function distanceBetween(
  left: MinecraftVisibilityVec3,
  right: MinecraftVisibilityVec3
): number {
  return Math.hypot(right.x - left.x, right.y - left.y, right.z - left.z);
}

function bearingOf(
  eye: MinecraftVisibilityVec3,
  position: MinecraftVisibilityVec3
): number {
  return Math.atan2(-(position.x - eye.x), -(position.z - eye.z));
}

function directionBetween(
  eye: MinecraftVisibilityVec3,
  position: MinecraftVisibilityVec3
): MinecraftVisibilityVec3 {
  const dx = position.x - eye.x;
  const dy = position.y - eye.y;
  const dz = position.z - eye.z;
  const length = Math.hypot(dx, dy, dz);
  if (length === 0) return { x: 0, y: 0, z: 0 };
  return { x: dx / length, y: dy / length, z: dz / length };
}

function inFov(
  offset: { horizontalRadians: number; verticalRadians: number },
  config: MinecraftEntityVisibilityConfig
): boolean {
  const h = (config.horizontalFovDegrees * Math.PI) / 360;
  const v = (config.verticalFovDegrees * Math.PI) / 360;
  return (
    Math.abs(offset.horizontalRadians) <= h &&
    Math.abs(offset.verticalRadians) <= v
  );
}

function emptyCoverage(): Record<keyof MinecraftEntityCoverage, number> {
  return {
    candidates: 0,
    distance: 0,
    fov: 0,
    sizeUnknown: 0,
    blocked: 0,
    unconfirmed: 0,
    rayBudget: 0,
    stepBudget: 0,
    truncated: 0,
  };
}

export async function scanMinecraftEntities(
  input: MinecraftEntityVisibilityInput
): Promise<MinecraftEntityVisibilityResult> {
  const { signal } = input;
  const pose: MinecraftVisibilityPose = Object.freeze({
    eye: Object.freeze({ ...input.pose.eye }),
    yaw: input.pose.yaw,
    pitch: input.pose.pitch,
  });
  const scope = Object.freeze({ ...input.scope });
  const config = Object.freeze({ ...input.config });
  const basis: MinecraftVisibilityCameraBasis = visibilityCameraBasis(pose);
  const startedAt = input.now();
  let sliceStartedAt = startedAt;
  let slices = 1;
  const coverage = emptyCoverage();
  const seen = new Map<number, MinecraftSeenEntity>();
  let considered = 0;
  let tested = 0;
  let rays = 0;
  let ddaSteps = 0;
  let blockReads = 0;
  let partialReason: MinecraftEntityPartialReason | null = null;
  let discardReason: MinecraftEntityDiscardReason | null = null;

  const unique = new Map<number, MinecraftEntityCandidate>();
  for (const candidate of input.candidates) {
    if (
      !Number.isSafeInteger(candidate?.entityId) ||
      candidate.entityId <= 0 ||
      typeof candidate.name !== "string" ||
      candidate.name.length === 0
    ) {
      continue;
    }
    const existing = unique.get(candidate.entityId);
    if (
      existing === undefined ||
      candidate.observedAt > existing.observedAt
    ) {
      unique.set(candidate.entityId, candidate);
    }
  }
  const sorted = [...unique.values()]
    .map((candidate) => {
      const distance = distanceBetween(pose.eye, candidate.position);
      return { candidate, distance, tier: entityThreatTier(candidate, distance) };
    })
    .filter(
      (entry) =>
        Number.isFinite(entry.distance) &&
        Number.isFinite(entry.candidate.position.x) &&
        Number.isFinite(entry.candidate.position.y) &&
        Number.isFinite(entry.candidate.position.z)
    )
    .sort(
      (left, right) =>
        left.tier - right.tier ||
        left.distance - right.distance ||
        left.candidate.entityId - right.candidate.entityId
    );
  coverage.truncated += input.candidatesTruncated ? 1 : 0;
  const capped = sorted.slice(0, config.maxCandidates);
  coverage.truncated += sorted.length - capped.length;
  if (coverage.truncated > 0) partialReason = "candidate_budget";

  outer: for (const { candidate } of capped) {
    if (isAborted(signal)) {
      discardReason = "cancelled";
      break;
    }
    if (!input.isScopeCurrent()) {
      discardReason = "scope_changed";
      break;
    }
    const at = input.now();
    if (at - startedAt >= config.softDeadlineMs) {
      partialReason = "soft_deadline";
      break;
    }
    if (at - sliceStartedAt >= config.sliceBudgetMs) {
      await input.yieldControl();
      slices += 1;
      sliceStartedAt = input.now();
      if (isAborted(signal)) {
        discardReason = "cancelled";
        break;
      }
      if (!input.isScopeCurrent()) {
        discardReason = "scope_changed";
        break;
      }
      if (input.now() - startedAt >= config.softDeadlineMs) {
        partialReason = "soft_deadline";
        break;
      }
    }
    if (rays >= config.maxRays) {
      coverage.rayBudget += 1;
      partialReason = "ray_budget";
      break;
    }
    if (ddaSteps >= config.maxDdaSteps) {
      coverage.stepBudget += 1;
      partialReason = "step_budget";
      break;
    }

    const distance = distanceBetween(pose.eye, candidate.position);
    if (distance > config.maxDistance) {
      coverage.distance += 1;
      continue;
    }
    const height = candidate.height;
    if (
      typeof height !== "number" ||
      !Number.isFinite(height) ||
      height <= 0
    ) {
      coverage.sizeUnknown += 1;
      continue;
    }
    considered += 1;
    coverage.candidates += 1;
    let testedCandidate = false;
    let visible: MinecraftSeenEntity | null = null;
    let fovPoints = 0;
    let blockedPoints = 0;
    let unconfirmedPoints = 0;
    const { x, y, z } = candidate.position;
    // A compact drop can bob above a step edge while remaining in its cell.
    const compact = height <= 0.4;
    const cellTop = compact ? Math.floor(y) + 1 - 1e-6 : Infinity;
    const upperOffset = compact ? Math.min(0.45, Math.max(height * 0.9, 0.35)) : height * 0.9;
    const points = [
      { y: Math.min(cellTop, y + height * 0.5), label: "body_50" },
      { y: Math.min(cellTop, y + upperOffset), label: "body_90" },
    ] as const;
    for (const point of points.slice(0, config.maxRaysPerCandidate)) {
      if (rays >= config.maxRays) {
        coverage.rayBudget += 1;
        partialReason = "ray_budget";
        break outer;
      }
      const target = { x, y: point.y, z };
      const offset = visibilityViewOffset(pose.eye, target, basis);
      if (offset === null) continue;
      if (!inFov(offset, config)) {
        fovPoints += 1;
        continue;
      }
      if (offset.distance > config.maxDistance) {
        coverage.distance += 1;
        continue;
      }
      if (!testedCandidate) {
        testedCandidate = true;
        tested += 1;
      }
      rays += 1;
      const remainingSteps = Math.max(1, config.maxDdaSteps - ddaSteps);
      const cast = input.castRay(
        offset.direction,
        offset.distance,
        remainingSteps
      );
      ddaSteps += cast.ddaSteps;
      blockReads += cast.blockReads;
      if (cast.status === "clear") {
        visible = {
          entityId: candidate.entityId,
          name: candidate.name,
          type: candidate.type,
          ...(candidate.item === undefined ? {} : { item: candidate.item }),
          position: Object.freeze({ ...candidate.position }),
          distance,
          direction: directionBetween(pose.eye, candidate.position),
          bearingRadians: bearingOf(pose.eye, candidate.position),
          observedAt: candidate.observedAt,
          point: point.label,
        };
        break;
      }
      if (cast.status === "blocked") blockedPoints += 1;
      else if (cast.status === "budget") {
        coverage.stepBudget += 1;
        partialReason = "step_budget";
        break outer;
      } else unconfirmedPoints += 1;
    }
    if (visible !== null) {
      seen.set(candidate.entityId, visible);
      continue;
    }
    if (testedCandidate) {
      coverage.blocked += blockedPoints > 0 ? 1 : 0;
      coverage.unconfirmed += unconfirmedPoints > 0 ? 1 : 0;
    } else if (fovPoints > 0) {
      coverage.fov += 1;
    }
  }

  const discarded = discardReason !== null;
  const finishedAt = input.now();
  return Object.freeze({
    scope,
    pose,
    config,
    status: discarded
      ? "discarded"
      : partialReason !== null
        ? "partial"
        : "complete",
    discardReason,
    partialReason: discarded ? null : partialReason,
    considered,
    tested,
    rays,
    ddaSteps,
    blockReads,
    seen: Object.freeze(discarded ? [] : [...seen.values()]),
    coverage: Object.freeze({ ...coverage }),
    slices,
    startedAt,
    finishedAt,
    elapsedMs: finishedAt - startedAt,
  });
}
