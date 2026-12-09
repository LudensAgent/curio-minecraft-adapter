/**
 * Pure mappings from Adapter evidence to backend observations and anchors.
 *
 * Only facts that were actually observed become cells: a B04 `current_view`
 * or `local_sensor` block sample, or a B05 target readback. Reported events,
 * inferred values, unknown/not-loaded samples, SDK promises and unconfirmed
 * operation effects are never promoted to an observed cell. Container
 * contents are dropped here; only the shell anchor is retained.
 */

import type {
  BlockState,
  ContainerAnchorFact,
  Observation,
  ObservationGap,
} from "@ludensagent/minecraft-3d-memory";

import type { MinecraftActionResult } from "../actions/types.ts";
import type { MinecraftContainerFact } from "../inventory/types.ts";
import type {
  MinecraftBlockPosition,
  MinecraftObservation,
  MinecraftObservationSnapshot,
} from "../perception/snapshot.ts";
import type { MinecraftSpatialIngestRejectionCode } from "./types.ts";

export interface SpatialMappingContext {
  readonly backendWorldId: string;
  readonly adapterWorldIdentity: string;
  readonly adapterOwnerId?: string;
  readonly generation: string;
  readonly sourceEpoch: number;
  readonly sessionId: string;
  /** Monotonic boundary receive order for the current session. */
  nextSequence(): number;
}

export interface RejectionTally {
  readonly code: MinecraftSpatialIngestRejectionCode;
  readonly detail: string;
  readonly count: number;
}

export class RejectionCollector {
  private readonly entries = new Map<
    string,
    { code: MinecraftSpatialIngestRejectionCode; detail: string; count: number }
  >();

  add(code: MinecraftSpatialIngestRejectionCode, detail: string, count = 1): void {
    if (count <= 0) return;
    const key = `${code}\u0000${detail}`;
    const existing = this.entries.get(key);
    if (existing === undefined) {
      this.entries.set(key, { code, detail, count });
    } else {
      existing.count += count;
    }
  }

  get total(): number {
    let total = 0;
    for (const entry of this.entries.values()) total += entry.count;
    return total;
  }

  list(): readonly RejectionTally[] {
    return Object.freeze(
      [...this.entries.values()].map((entry) =>
        Object.freeze({ ...entry })
      )
    );
  }
}

export interface MappedObservations {
  readonly observations: readonly Observation[];
  readonly gaps: readonly ObservationGap[];
  readonly ok: boolean;
}

export interface MappedActionObservations extends MappedObservations {
  readonly modified: readonly {
    readonly dim: string;
    readonly pos: MinecraftBlockPosition;
    readonly actionId: string;
  }[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function integerPosition(value: unknown): MinecraftBlockPosition | null {
  if (!isRecord(value)) return null;
  const { x, y, z } = value;
  if (
    !Number.isSafeInteger(x) ||
    !Number.isSafeInteger(y) ||
    !Number.isSafeInteger(z)
  ) {
    return null;
  }
  return { x: x as number, y: y as number, z: z as number };
}

function positionKey(position: MinecraftBlockPosition): string {
  return `${position.x},${position.y},${position.z}`;
}

function finiteTime(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function isKnownDimension(dim: unknown): dim is string {
  return typeof dim === "string" && dim.length > 0 && dim !== "unknown";
}

export function isAirName(name: string): boolean {
  return name === "air" || name === "minecraft:air";
}

function stateFromName(name: string): BlockState | null {
  const trimmed = name.trim();
  if (trimmed.length === 0) return null;
  return { name: trimmed, properties: {} };
}

export function normalizeProperties(
  value: unknown
): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const properties: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === "string") {
      properties[key] = raw;
    } else if (
      typeof raw === "number" ||
      typeof raw === "boolean"
    ) {
      properties[key] = String(raw);
    } else {
      // A nested object/null/undefined means the property set cannot be
      // represented as a backend state record. Keep the name only.
      return null;
    }
  }
  return properties;
}

function gapReason(
  status: "unknown" | "not_loaded" | "stale"
): ObservationGap["reason"] {
  return status === "not_loaded" ? "unloaded" : "unknown";
}

export interface EnvelopeProblem {
  readonly code: MinecraftSpatialIngestRejectionCode;
  readonly detail: string;
}

/** Shape/world gates that must run before any epoch can be advanced. */
export function snapshotEnvelopeProblem(
  snapshot: MinecraftObservationSnapshot,
  adapterWorldIdentity: string
): EnvelopeProblem | null {
  if (snapshot.onlineState !== "online") {
    return { code: "offline", detail: "snapshot was captured while not online" };
  }
  if (snapshot.worldIdentity !== adapterWorldIdentity) {
    return {
      code: "world_mismatch",
      detail: "snapshot worldIdentity does not match the trusted adapter world",
    };
  }
  if (!isKnownDimension(snapshot.dimension)) {
    return { code: "dimension_unknown", detail: "snapshot dimension is not known" };
  }
  return null;
}

function trustedWorldProblem(
  worldIdentity: string,
  worldGeneration: string,
  dimension: string,
  trustedWorldIdentity: string,
  trustedGeneration: string,
  subject: string
): EnvelopeProblem | null {
  if (worldIdentity !== trustedWorldIdentity) {
    return {
      code: "world_mismatch",
      detail: `${subject} belongs to another adapter world`,
    };
  }
  if (worldGeneration !== trustedGeneration) {
    return {
      code: "generation_mismatch",
      detail: `${subject} belongs to another world generation`,
    };
  }
  if (!isKnownDimension(dimension)) {
    return { code: "dimension_unknown", detail: `${subject} dimension is not known` };
  }
  return null;
}

export function actionEnvelopeProblem(
  result: MinecraftActionResult,
  adapterWorldIdentity: string,
  generation: string,
  adapterOwnerId?: string
): EnvelopeProblem | null {
  const world = trustedWorldProblem(
    result.worldIdentity,
    result.worldGeneration,
    result.dimension,
    adapterWorldIdentity,
    generation,
    "action receipt"
  );
  if (world !== null) return world;
  if (adapterOwnerId !== undefined && result.ownerId !== adapterOwnerId) {
    return {
      code: "world_mismatch",
      detail: "action receipt belongs to another adapter owner instance",
    };
  }
  return null;
}

export function containerEnvelopeProblem(
  fact: MinecraftContainerFact,
  adapterWorldIdentity: string,
  generation: string
): EnvelopeProblem | null {
  const world = trustedWorldProblem(
    fact.worldIdentity,
    fact.worldGeneration,
    fact.dimension,
    adapterWorldIdentity,
    generation,
    "container fact"
  );
  if (world !== null) return world;
  if (fact.fromPriorSession === true || fact.stale) {
    // Persisted prior-session or stale container facts carry historical
    // sourceEpochs from earlier connections/processes and must be rejected
    // before any epoch advancement runs.
    return {
      code: "stale_evidence",
      detail:
        fact.fromPriorSession === true
          ? "container shell observation was loaded from a prior session"
          : "container shell observation is older than the caller's freshness bound",
    };
  }
  return null;
}

interface Candidate {
  readonly observation: Observation;
  readonly originPriority: number;
}

/**
 * Map one B04 snapshot. All snapshot blocks with stable positions are
 * considered; only observed states become observations. Cells that were
 * requested but could not be observed become diagnostics-only gaps.
 */
export function mapSnapshotObservations(
  snapshot: MinecraftObservationSnapshot,
  context: SpatialMappingContext,
  rejections: RejectionCollector
): MappedObservations {
  const envelope = snapshotEnvelopeProblem(
    snapshot,
    context.adapterWorldIdentity
  );
  if (envelope !== null) {
    rejections.add(envelope.code, envelope.detail);
    return { observations: [], gaps: [], ok: false };
  }
  if (snapshot.sourceEpoch !== context.sourceEpoch) {
    rejections.add(
      "stale_epoch",
      `snapshot source epoch ${snapshot.sourceEpoch} is not the active epoch ${context.sourceEpoch}`
    );
    return { observations: [], gaps: [], ok: false };
  }

  const candidates = new Map<string, Candidate>();
  const gaps: ObservationGap[] = [];

  for (const sample of snapshot.observations) {
    if (sample.subject.kind !== "block") continue;
    const position = integerPosition(sample.subject.position);
    if (position === null) {
      rejections.add("malformed", `block sample ${sample.key} has no integer position`);
      continue;
    }
    if (sample.status === "unknown" || sample.status === "not_loaded" || sample.status === "stale") {
      // Not an observation: an unloaded/unknown cell must stay unknown.
      gaps.push({ pos: position, reason: gapReason(sample.status) });
      continue;
    }
    if (sample.origin !== "current_view" && sample.origin !== "local_sensor") {
      rejections.add(
        "unsupported_origin",
        `block sample ${sample.key} has origin ${sample.origin}`
      );
      continue;
    }
    const observedAt = finiteTime(sample.observedAt);
    if (observedAt === null) {
      rejections.add("malformed", `block sample ${sample.key} has no finite observedAt`);
      continue;
    }
    const parsed = blockStateOfSample(sample, position);
    if (parsed === null) {
      rejections.add("malformed", `block sample ${sample.key} has no usable block state`);
      continue;
    }
    // Direct current-view observations and physical body-contact cells
    // (`world.support_block`, `world.body_cell_block`) carry visible material
    // provenance ("vision"). Behind-wall navigation collision samples
    // (`world.nav_block.*`, `world.sample_block.*`, or generic `local_sensor`)
    // stay `local_rescan` so they supply pathfinding occupancy without ever
    // leaking unseen materials or semantic anchors.
    const isDirectContact =
      sample.key === "world.support_block" ||
      sample.key === "world.body_cell_block";
    const observation: Observation = {
      pos: position,
      state: parsed.state,
      stateComplete: parsed.stateComplete,
      evidence: "seen",
      observedAt,
      source:
        sample.origin === "current_view" || isDirectContact
          ? "vision"
          : "local_rescan",
      sessionId: context.sessionId,
      sequence: context.nextSequence(),
      dim: snapshot.dimension,
      worldId: context.backendWorldId,
    };
    const priority = sample.origin === "current_view" ? 2 : 1;
    const key = positionKey(position);
    const existing = candidates.get(key);
    if (existing === undefined) {
      candidates.set(key, { observation, originPriority: priority });
      continue;
    }
    // The same position can be sampled by several snapshot entries. Keep one
    // deterministic observation; a same-time conflicting pair must not reach
    // the backend where it would be stored as a STALE conflict.
    const incomingWins =
      observation.observedAt > existing.observation.observedAt ||
      (observation.observedAt === existing.observation.observedAt &&
        (observation.stateComplete !== existing.observation.stateComplete
          ? observation.stateComplete
          : priority > existing.originPriority));
    if (incomingWins) {
      candidates.set(key, { observation, originPriority: priority });
    }
  }

  return {
    observations: Object.freeze(
      [...candidates.values()].map((candidate) => candidate.observation)
    ),
    gaps: Object.freeze(gaps),
    ok: true,
  };
}

export function blockStateOfSample(
  sample: MinecraftObservation,
  position: MinecraftBlockPosition
): { state: BlockState; stateComplete: boolean } | null {
  const value = sample.value;
  if (value === undefined) return null;
  if (value.type === "string") {
    const state = stateFromName(value.value);
    return state === null
      ? null
      : { state, stateComplete: isAirName(state.name) };
  }
  if (value.type === "json" && value.schemaId === "minecraft.block_state.v1") {
    if (!isRecord(value.value)) return null;
    const name = value.value.name;
    if (typeof name !== "string" || name.length === 0) return null;
    const properties = normalizeProperties(value.value.properties ?? {});
    return properties === null
      ? null
      : { state: { name, properties }, stateComplete: true };
  }
  if (value.type === "json" && value.schemaId === "minecraft.block_hit.v1") {
    if (!isRecord(value.value)) return null;
    const name = value.value.name;
    if (typeof name !== "string" || name.length === 0) return null;
    const observedPosition = integerPosition(value.value.position);
    if (
      observedPosition !== null &&
      positionKey(observedPosition) !== positionKey(position)
    ) {
      return null;
    }
    const state = stateFromName(name);
    return state === null
      ? null
      : { state, stateComplete: isAirName(state.name) };
  }
  return null;
}

function parseCellTarget(target: string): MinecraftBlockPosition | null {
  const parts = target.split(",");
  if (parts.length !== 3) return null;
  const [x, y, z] = parts.map((part) => Number(part));
  if (
    !Number.isSafeInteger(x) ||
    !Number.isSafeInteger(y) ||
    !Number.isSafeInteger(z)
  ) {
    return null;
  }
  return { x: x!, y: y!, z: z! };
}

/**
 * Map one B05 receipt. Only the last `block.identity` readback for a cell is
 * taken: the earlier `before` sample must not overwrite the after state when
 * the action clock did not advance between the two reads.
 */
export function mapActionResult(
  result: MinecraftActionResult,
  context: SpatialMappingContext,
  rejections: RejectionCollector,
  operationId?: string
): MappedActionObservations {
  const envelope = actionEnvelopeProblem(
    result,
    context.adapterWorldIdentity,
    context.generation,
    context.adapterOwnerId
  );
  if (envelope !== null) {
    rejections.add(envelope.code, envelope.detail);
    return { observations: [], gaps: [], modified: [], ok: false };
  }
  if (result.sourceEpoch !== context.sourceEpoch) {
    rejections.add(
      "stale_epoch",
      `action source epoch ${result.sourceEpoch} is not the active epoch ${context.sourceEpoch}`
    );
    return { observations: [], gaps: [], modified: [], ok: false };
  }
  const confirmed =
    result.status === "completed" &&
    result.observedOutcome === "confirmed" &&
    result.attribution === "exact_target_effect" &&
    result.effectsKnown === true;
  const byTarget = new Map<string, {
    position: MinecraftBlockPosition;
    observed: Record<string, unknown>;
    observedAt: number;
  }>();
  for (const effect of result.observedEffects) {
    if (effect.kind !== "block.identity" || effect.source !== "readback") continue;
    const position = parseCellTarget(effect.target);
    if (position === null || !isRecord(effect.observed)) continue;
    const observedAt = finiteTime(effect.observedAt);
    if (observedAt === null) continue;
    // Later entries in the receipt are the after-readback.
    byTarget.set(positionKey(position), {
      position,
      observed: effect.observed,
      observedAt,
    });
  }
  const observations: Observation[] = [];
  for (const entry of byTarget.values()) {
    const name = entry.observed.name;
    if (typeof name !== "string" || name.length === 0) {
      rejections.add("malformed", "action readback has no block name");
      continue;
    }
    const properties = normalizeProperties(entry.observed.properties);
    const state: BlockState = {
      name,
      properties: properties ?? {},
    };
    const stateComplete = isAirName(name) || properties !== null;
    const verifiedId = operationId ?? result.actionId;
    observations.push({
      pos: entry.position,
      state,
      stateComplete,
      evidence: confirmed ? "confirmed_effect" : "seen",
      observedAt: entry.observedAt,
      source: confirmed ? "agent_action" : "vision",
      sessionId: context.sessionId,
      sequence: context.nextSequence(),
      ...(confirmed ? { actionId: verifiedId } : {}),
      dim: result.dimension,
      worldId: context.backendWorldId,
    });
  }
  const modified =
    confirmed && (result.actionType === "mine_cell" || result.actionType === "place_cell")
      ? observations.map((observation) => ({
          dim: result.dimension,
          pos: observation.pos,
          actionId: operationId ?? result.actionId,
        }))
      : [];
  return {
    observations: Object.freeze(observations),
    gaps: [],
    modified: Object.freeze(modified),
    ok: true,
  };
}

/**
 * Map a B07 container shell. Slots and `confirmedEmpty` are deliberately not
 * copied: container contents remain host-led. The stable external reference is
 * the dimension + exact cell, so re-observing the same shell updates one
 * anchor instead of creating a new identity.
 */
export function mapContainerFact(
  fact: MinecraftContainerFact,
  context: SpatialMappingContext,
  rejections: RejectionCollector
): ContainerAnchorFact | null {
  const envelope = containerEnvelopeProblem(
    fact,
    context.adapterWorldIdentity,
    context.generation
  );
  if (envelope !== null) {
    rejections.add(envelope.code, envelope.detail);
    return null;
  }
  if (fact.sourceEpoch !== context.sourceEpoch) {
    rejections.add(
      "stale_epoch",
      `container fact source epoch ${fact.sourceEpoch} is not the active epoch ${context.sourceEpoch}`
    );
    return null;
  }
  if (fact.stale) {
    // The shell was last observed before the caller's freshness bound. It must
    // not refresh an anchor as if it were a current observation.
    rejections.add(
      "stale_evidence",
      "container shell observation is older than the caller's freshness bound"
    );
    return null;
  }
  const position = integerPosition(fact.position);
  const observedAt = finiteTime(fact.observedAt);
  if (position === null || observedAt === null || observedAt < 0) {
    rejections.add("malformed", "container fact has no integer position or observation time");
    return null;
  }
  if (typeof fact.blockName !== "string" || fact.blockName.length === 0) {
    rejections.add("malformed", "container fact has no block name");
    return null;
  }
  const externalRef = `${fact.dimension}:${positionKey(position)}`;
  return {
    id: `container:${externalRef}`,
    worldId: context.backendWorldId,
    dim: fact.dimension,
    pos: position,
    externalRef,
    observedAt,
    source: {
      source: "window_container_shell",
      sessionId: context.sessionId,
    },
    gone: false,
    hostData: { blockName: fact.blockName },
  };
}
