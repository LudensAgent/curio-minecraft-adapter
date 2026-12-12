/**
 * Shared anti-jitter hostile-approach detector for long-running capabilities
 * (`block.excavate`, `block.gather`, `move.travel_to`, `move.explore_toward`).
 *
 * Consumes only already-observed, line-of-sight filtered entity facts from a
 * `MinecraftObservationSnapshot` (never x-raying through walls) and ignores
 * hostiles separated by a direct physical barrier (`entity.<id>.barrier`).
 * When a hostile was already within range at execution start, it only triggers
 * a stop if the hostile actively closes in (>= 0.75m) or enters imminent melee
 * range (<= 4m), preventing stop-start jitter when the caller chooses to keep
 * working with a distant stationary mob in view.
 */

import { compassLabelFromBearing } from "./sound.ts";
import { CONDITIONAL_NEUTRAL_MOBS, type MinecraftObservationSnapshot } from "./snapshot.ts";

export const MIN_STOP_ON_HOSTILE_DISTANCE = 2;
export const MAX_STOP_ON_HOSTILE_DISTANCE = 16;

const HOSTILE_CLOSING_DELTA_BLOCKS = 0.75;
const HOSTILE_EXIT_HYSTERESIS_BLOCKS = 2;
const HOSTILE_IMMINENT_MELEE_BLOCKS = 4;
/** A conditional neutral must move this far toward the player on its own. */
const CONDITIONAL_NEUTRAL_APPROACH_BLOCKS = 0.35;
/** Two consecutive self-driven approach frames prove an active charge. */
const CONDITIONAL_NEUTRAL_APPROACH_FRAMES = 2;

export interface ObservedHostileStopFact {
  readonly entityId: string;
  readonly name: string;
  readonly distance: number;
  readonly position: { readonly x: number; readonly y: number; readonly z: number } | null;
  readonly summary: string;
}

export interface HostileApproachWatch {
  readonly maxDistance: number;
  check(snapshot: MinecraftObservationSnapshot | null): ObservedHostileStopFact | null;
}

interface SnapshotHostileEntity {
  readonly entityId: string;
  readonly name: string;
  readonly distance: number;
  readonly position: { readonly x: number; readonly y: number; readonly z: number } | null;
  readonly hasBarrier: boolean;
  /** True for mobs that are only hostile after provocation. */
  readonly conditionalNeutral: boolean;
  /** Direct metadata state; null means the transport exposed no evidence. */
  readonly hostility: "provoked" | "unprovoked" | null;
  readonly aggressive: boolean | null;
}

export function validateStopOnHostileDistance(value: unknown, field = "stopOnHostileDistance"): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < MIN_STOP_ON_HOSTILE_DISTANCE ||
    value > MAX_STOP_ON_HOSTILE_DISTANCE
  ) {
    throw new RangeError(
      `${field} must be a finite number in [${MIN_STOP_ON_HOSTILE_DISTANCE}, ${MAX_STOP_ON_HOSTILE_DISTANCE}]`
    );
  }
  return value;
}

function readSelfFeet(
  snapshot: MinecraftObservationSnapshot
): { readonly x: number; readonly y: number; readonly z: number } | null {
  for (const obs of snapshot.observations) {
    if (obs.key !== "self.position" || obs.status !== "observed" || obs.value?.type !== "json") continue;
    const raw = obs.value.value;
    if (
      typeof raw === "object" &&
      raw !== null &&
      typeof (raw as { x?: unknown }).x === "number" &&
      typeof (raw as { y?: unknown }).y === "number" &&
      typeof (raw as { z?: unknown }).z === "number"
    ) {
      const { x, y, z } = raw as { x: number; y: number; z: number };
      return { x, y, z };
    }
  }
  return null;
}

function normalizeEntityName(name: string): string {
  return name.trim().toLowerCase().replace(/^minecraft:/, "");
}

function readObservedHostiles(snapshot: MinecraftObservationSnapshot): readonly SnapshotHostileEntity[] {
  const byId = new Map<
    string,
    {
      type?: string;
      category?: string;
      name?: string;
      distance?: number;
      position?: { readonly x: number; readonly y: number; readonly z: number };
      hasBarrier?: boolean;
      hostility?: "provoked" | "unprovoked";
      aggressive?: boolean;
    }
  >();
  for (const obs of snapshot.observations) {
    if (obs.status !== "observed" || obs.subject.kind !== "entity") continue;
    const entityId = obs.subject.entityId;
    if (entityId === undefined || entityId.length === 0) continue;
    let record = byId.get(entityId);
    if (record === undefined) {
      record = {};
      byId.set(entityId, record);
    }
    const propName = obs.property.name;
    if (propName === "entity.type" && obs.value?.type === "string") {
      record.type = obs.value.value;
    } else if (propName === "entity.category" && obs.value?.type === "string") {
      record.category = obs.value.value;
    } else if (propName === "entity.name" && obs.value?.type === "string") {
      record.name = obs.value.value;
    } else if (propName === "entity.distance" && obs.value?.type === "number") {
      record.distance = obs.value.value;
    } else if (propName === "entity.barrier" && obs.value?.type === "json") {
      record.hasBarrier = true;
    } else if (propName === "entity.aggressive" && obs.value?.type === "boolean") {
      record.aggressive = obs.value.value;
    } else if (
      propName === "entity.hostility" &&
      (obs.value?.type === "enum" || obs.value?.type === "string") &&
      (obs.value.value === "provoked" || obs.value.value === "unprovoked")
    ) {
      record.hostility = obs.value.value;
    } else if (propName === "entity.position" && obs.value?.type === "json") {
      const raw = obs.value.value;
      if (
        typeof raw === "object" &&
        raw !== null &&
        typeof (raw as { x?: unknown }).x === "number" &&
        typeof (raw as { y?: unknown }).y === "number" &&
        typeof (raw as { z?: unknown }).z === "number"
      ) {
        const { x, y, z } = raw as { x: number; y: number; z: number };
        record.position = { x, y, z };
      }
    }
  }
  const hostiles: SnapshotHostileEntity[] = [];
  for (const [entityId, record] of byId.entries()) {
    // Passive-type conditional neutrals (wolf, bee, llama, ...) are not
    // promoted here: the live false-positive baseline is the hostile-typed
    // enderman/zombified_piglin pair. This keeps the existing inclusion set.
    const isHostile = record.type === "hostile" || record.category === "Hostile mobs";
    if (!isHostile || record.distance === undefined || !Number.isFinite(record.distance)) continue;
    hostiles.push({
      entityId,
      name: record.name ?? "hostile",
      distance: record.distance,
      position: record.position ?? null,
      hasBarrier: record.hasBarrier === true,
      conditionalNeutral: record.name !== undefined &&
        CONDITIONAL_NEUTRAL_MOBS.has(normalizeEntityName(record.name)),
      hostility: record.hostility ?? null,
      aggressive: record.aggressive ?? null,
    });
  }
  hostiles.sort((left, right) => left.distance - right.distance || left.entityId.localeCompare(right.entityId));
  return hostiles;
}

function formatHostileSummary(
  entity: SnapshotHostileEntity,
  selfFeet: { readonly x: number; readonly y: number; readonly z: number } | null
): string {
  const posText =
    entity.position === null
      ? ""
      : ` @(${Math.round(entity.position.x)},${Math.round(entity.position.y)},${Math.round(entity.position.z)})`;
  let bearingText = "";
  if (selfFeet !== null && entity.position !== null) {
    const dx = entity.position.x - selfFeet.x;
    const dz = entity.position.z - selfFeet.z;
    if (dx !== 0 || dz !== 0) {
      const bearing = compassLabelFromBearing(Math.atan2(-dx, -dz));
      if (bearing !== null) bearingText = ` ${bearing}`;
    }
  }
  return `${entity.name} id=${entity.entityId}${posText} ${entity.distance.toFixed(1)}m${bearingText}`;
}

export function createHostileApproachWatch(
  maxDistance: number | undefined,
  initialSnapshot: MinecraftObservationSnapshot | null
): HostileApproachWatch | null {
  const validated = validateStopOnHostileDistance(maxDistance);
  if (validated === undefined) return null;
  const baselineById = new Map<string, number>();
  /** Previous observed entity positions, used to separate self-driven approach. */
  const previousPositions = new Map<string, { readonly x: number; readonly y: number; readonly z: number }>();
  /** Consecutive frames where the mob itself moved toward the player. */
  const approachFrames = new Map<string, number>();
  let previousSelfFeet: { readonly x: number; readonly y: number; readonly z: number } | null = null;
  if (initialSnapshot !== null) {
    for (const hostile of readObservedHostiles(initialSnapshot)) {
      if (hostile.position !== null) previousPositions.set(hostile.entityId, hostile.position);
      if (!hostile.hasBarrier && hostile.distance <= validated) {
        baselineById.set(hostile.entityId, hostile.distance);
      }
    }
    previousSelfFeet = readSelfFeet(initialSnapshot);
  }
  const imminentThreshold = Math.min(validated, HOSTILE_IMMINENT_MELEE_BLOCKS);
  const exitThreshold = validated + HOSTILE_EXIT_HYSTERESIS_BLOCKS;

  /** Mob self-motion projected onto the line to the player; ignores player walking. */
  const selfDrivenApproach = (
    hostile: SnapshotHostileEntity
  ): number => {
    if (hostile.position === null || previousSelfFeet === null) return 0;
    const previous = previousPositions.get(hostile.entityId);
    if (previous === undefined) return 0;
    const towardX = previousSelfFeet.x - previous.x;
    const towardY = previousSelfFeet.y - previous.y;
    const towardZ = previousSelfFeet.z - previous.z;
    const length = Math.hypot(towardX, towardY, towardZ);
    if (length < 0.5) return 0;
    return (
      ((hostile.position.x - previous.x) * towardX +
        (hostile.position.y - previous.y) * towardY +
        (hostile.position.z - previous.z) * towardZ) /
      length
    );
  };

  return Object.freeze({
    maxDistance: validated,
    check(snapshot: MinecraftObservationSnapshot | null): ObservedHostileStopFact | null {
      if (snapshot === null) return null;
      const hostiles = readObservedHostiles(snapshot);
      const seenIds = new Set<string>();
      for (const hostile of hostiles) {
        seenIds.add(hostile.entityId);
        if (hostile.hasBarrier || hostile.distance > exitThreshold) {
          baselineById.delete(hostile.entityId);
          approachFrames.delete(hostile.entityId);
        }
      }
      for (const trackedId of [...baselineById.keys()]) {
        if (!seenIds.has(trackedId)) {
          baselineById.delete(trackedId);
        }
      }
      for (const trackedId of [...previousPositions.keys()]) {
        if (!seenIds.has(trackedId)) {
          previousPositions.delete(trackedId);
          approachFrames.delete(trackedId);
        }
      }
      const selfFeet = readSelfFeet(snapshot);
      for (const hostile of hostiles) {
        if (!hostile.conditionalNeutral) continue;
        const approach = selfDrivenApproach(hostile);
        if (hostile.hasBarrier || hostile.distance > exitThreshold || approach < CONDITIONAL_NEUTRAL_APPROACH_BLOCKS) {
          approachFrames.delete(hostile.entityId);
        } else {
          approachFrames.set(hostile.entityId, (approachFrames.get(hostile.entityId) ?? 0) + 1);
        }
      }
      let stop: ObservedHostileStopFact | null = null;
      for (const hostile of hostiles) {
        if (hostile.hasBarrier || hostile.distance > validated) continue;
        const baseline = baselineById.get(hostile.entityId);
        const newlyEntered = baseline === undefined;
        const activelyClosing = baseline !== undefined && hostile.distance <= baseline - HOSTILE_CLOSING_DELTA_BLOCKS;
        const imminentMelee = hostile.distance <= imminentThreshold;
        let triggers: boolean;
        if (!hostile.conditionalNeutral) {
          // True hostiles keep the exact existing alert behavior.
          triggers = newlyEntered || activelyClosing || imminentMelee;
        } else {
          const provoked = hostile.hostility === "provoked" || hostile.aggressive === true;
          const unprovoked = !provoked &&
            (hostile.hostility === "unprovoked" || hostile.aggressive === false);
          triggers = provoked
            ? true
            : unprovoked
              ? (approachFrames.get(hostile.entityId) ?? 0) >= CONDITIONAL_NEUTRAL_APPROACH_FRAMES
              // No aggression evidence: stay conservative and keep the old rule.
              : newlyEntered || activelyClosing || imminentMelee;
        }
        if (!triggers) continue;
        stop = Object.freeze({
          entityId: hostile.entityId,
          name: hostile.name,
          distance: hostile.distance,
          position: hostile.position === null ? null : Object.freeze({ ...hostile.position }),
          summary: formatHostileSummary(hostile, selfFeet),
        });
        break;
      }
      for (const hostile of hostiles) {
        if (hostile.position !== null) previousPositions.set(hostile.entityId, hostile.position);
      }
      if (selfFeet !== null) previousSelfFeet = selfFeet;
      return stop;
    },
  });
}
