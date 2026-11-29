/**
 * Strict readers for the B04 snapshot fields navigation is allowed to use.
 * Missing or unreadable fields stay `null`/unknown; nothing is inferred from a
 * field name or a previous capture.
 */

import type {
  MinecraftObservation,
  MinecraftObservationSnapshot,
} from "../perception/snapshot.ts";
import { isFiniteVec3, vec } from "./coordinates.ts";
import type {
  MinecraftNavigationMeasure,
  MinecraftNavigationSighting,
  MinecraftNavigationVec3,
} from "./types.ts";

function observationByKey(
  snapshot: MinecraftObservationSnapshot,
  key: string
): MinecraftObservation | null {
  for (const observation of snapshot.observations) {
    if (observation.key === key) return observation;
  }
  return null;
}

function vecOf(observation: MinecraftObservation | null): MinecraftNavigationVec3 | null {
  if (observation === null || observation.status !== "observed") return null;
  if (observation.value?.type !== "json") return null;
  const value = observation.value.value;
  if (value === null || typeof value !== "object") return null;
  return isFiniteVec3(value) ? vec(value.x, value.y, value.z) : null;
}

function stringOf(observation: MinecraftObservation | null): string | null {
  if (observation === null || observation.status !== "observed") return null;
  if (observation.value === undefined) return null;
  if (observation.value.type === "string") return observation.value.value;
  if (observation.value.type === "json") {
    const value = observation.value.value;
    if (value === null || typeof value !== "object") return null;
    const name = (value as Record<string, unknown>).name;
    return typeof name === "string" && name.length > 0 ? name : null;
  }
  return null;
}

function booleanOf(observation: MinecraftObservation | null): boolean | null {
  if (observation === null || observation.status !== "observed") return null;
  return observation.value?.type === "boolean" ? observation.value.value : null;
}

export function isInFluid(snapshot: MinecraftObservationSnapshot): boolean {
  return (
    booleanOf(observationByKey(snapshot, "self.in_water")) === true ||
    booleanOf(observationByKey(snapshot, "self.in_lava")) === true
  );
}

export function measureOf(
  snapshot: MinecraftObservationSnapshot
): MinecraftNavigationMeasure {
  const supportObservation = observationByKey(snapshot, "world.support_block");
  const supportPosition =
    supportObservation !== null &&
    supportObservation.subject.kind === "block" &&
    supportObservation.status === "observed"
      ? vec(
          supportObservation.subject.position.x,
          supportObservation.subject.position.y,
          supportObservation.subject.position.z
        )
      : null;
  return Object.freeze({
    captureId: snapshot.captureId,
    capturedAt: snapshot.capturedAt,
    onlineState: snapshot.onlineState,
    dimension: snapshot.dimension,
    sourceEpoch: snapshot.sourceEpoch,
    feet: vecOf(observationByKey(snapshot, "self.position")),
    eye: vecOf(observationByKey(snapshot, "self.eye_position")),
    onGround: booleanOf(observationByKey(snapshot, "self.on_ground")),
    support:
      supportPosition === null
        ? null
        : Object.freeze({
            position: supportPosition,
            block: stringOf(supportObservation),
          }),
  });
}

interface EntityView {
  readonly entityId: string;
  readonly type: string | null;
  readonly name: string | null;
  readonly position: MinecraftNavigationVec3 | null;
  readonly distance: number | null;
  readonly observedAt: number;
}

function entityViews(
  snapshot: MinecraftObservationSnapshot
): readonly EntityView[] {
  const byId = new Map<
    string,
    {
      entityId: string;
      type: string | null;
      name: string | null;
      position: MinecraftNavigationVec3 | null;
      distance: number | null;
      observedAt: number;
    }
  >();
  for (const observation of snapshot.observations) {
    if (
      observation.subject.kind !== "entity" ||
      observation.status !== "observed" ||
      observation.origin !== "local_sensor"
    ) {
      continue;
    }
    const entityId = observation.subject.entityId;
    let entry = byId.get(entityId);
    if (entry === undefined) {
      entry = {
        entityId,
        type: null,
        name: null,
        position: null,
        distance: null,
        observedAt: observation.observedAt,
      };
      byId.set(entityId, entry);
    }
    const property = observation.property.name;
    if (property === "entity.type") {
      entry.type = stringOf(observation);
    } else if (property === "entity.name") {
      entry.name = stringOf(observation);
    } else if (property === "entity.position") {
      entry.position = vecOf(observation);
    } else if (property === "entity.distance") {
      entry.distance =
        observation.value?.type === "number"
          ? observation.value.value
          : null;
    }
    entry.observedAt = Math.min(entry.observedAt, observation.observedAt);
  }
  return [...byId.values()];
}

/**
 * B09 `until-visible` requires a real current-view sighting, not the nearby
 * entity sensor. The only committed current-view entity evidence is the
 * crosshair target (`view.target_entity`, `minecraft.entity_hit.v1`). A
 * `local_sensor` entity can enrich identity/distance for the same entity id,
 * but it can never satisfy visibility by itself.
 */
export function findVisibleEntity(
  snapshot: MinecraftObservationSnapshot,
  target: string,
  maxDistance: number
): MinecraftNavigationSighting | null {
  const needle = target.trim().toLowerCase();
  if (needle.length === 0) return null;
  if (snapshot.onlineState !== "online") return null;
  const view = observationByKey(snapshot, "view.target_entity");
  if (
    view === null ||
    view.origin !== "current_view" ||
    view.status !== "observed" ||
    view.value?.type !== "json" ||
    view.value.schemaId !== "minecraft.entity_hit.v1"
  ) {
    return null;
  }
  const hit = view.value.value;
  if (hit === null || typeof hit !== "object") return null;
  const record = hit as Record<string, unknown>;
  const entityIdRaw = record.entityId;
  const entityId =
    typeof entityIdRaw === "string" || typeof entityIdRaw === "number"
      ? String(entityIdRaw)
      : null;
  if (entityId === null) return null;
  const hitName = typeof record.name === "string" ? record.name : null;
  const hitPosition = isFiniteVec3(record.position)
    ? (record.position as MinecraftNavigationVec3)
    : null;
  const entity = entityViews(snapshot).find(
    (candidate) => candidate.entityId === entityId
  );
  const names = [hitName, entity?.name, entity?.type]
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.toLowerCase());
  if (!names.includes(needle)) return null;
  const self = vecOf(observationByKey(snapshot, "self.position"));
  const distance =
    hitPosition !== null && self !== null
      ? Math.hypot(hitPosition.x - self.x, hitPosition.y - self.y, hitPosition.z - self.z)
      : entity?.distance ?? null;
  if (distance === null || distance > maxDistance) return null;
  return Object.freeze({
    entityId,
    name: hitName ?? entity?.name ?? entity?.type ?? entityId,
    distance,
    position: hitPosition ?? entity?.position ?? null,
    captureId: snapshot.captureId,
    observedAt: view.observedAt,
  });
}
