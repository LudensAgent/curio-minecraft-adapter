/**
 * L5 observation intake for the adapter host.
 *
 * The Adapter produces Minecraft observation snapshots but never creates an
 * L5 store/provider, allocates a world id/generation, or writes world state.
 * The trusted host supplies the world identity and intake time, maps the
 * snapshot to the public `WorldObservationBatch` contract, and may submit the
 * batches through a provider's `ingest`.
 *
 * Unknown/not-loaded snapshot facts are not asserted. `reported` facts keep
 * adapter provenance; only direct SDK observation becomes `observed`.
 */

import type {
  EvidenceRef,
  EvidenceRelation,
  ProvenanceKind,
} from "@ludens/cognitive-resources/contracts";
import {
  WORLD_BATCH_LIMITS,
  type WorldAssertionObservation,
  type WorldFactOrigin,
  type WorldObservationBatch,
} from "@ludens/cognitive-resources/world/observation";
import type {
  WorldFactScope,
  WorldIdentity,
  WorldSubjectRef,
} from "@ludens/cognitive-resources/world/identity";
import type { WorldModelProvider } from "@ludens/cognitive-resources/world/provider";
import type {
  WorldIngestionItemResult,
  WorldIngestionStatus,
} from "@ludens/cognitive-resources/world/query";

import type {
  MinecraftContainerFact,
  MinecraftObservation,
  MinecraftObservationSnapshot,
} from "../index.ts";

export interface MinecraftL5MappingConfig {
  /** Trusted world identity; `adapterId` must match the snapshot source. */
  readonly world: WorldIdentity;
  /** Trusted intake time used for provenance/recording timestamps. */
  readonly recordedAt: number;
  /** Provider id used inside evidence refs. Defaults to the snapshot source. */
  readonly evidenceProviderId?: string;
}

export interface MinecraftL5IntakeConfig
  extends Omit<MinecraftL5MappingConfig, "recordedAt"> {
  readonly provider: Pick<WorldModelProvider, "ingest">;
  readonly factScope: WorldFactScope;
  readonly signal?: AbortSignal;
  /** Trusted acceptance clock; defaults to `Date.now`. */
  readonly now?: () => number;
}

export interface MinecraftL5IntakeReport {
  readonly batches: number;
  readonly accepted: number;
  readonly rejected: number;
  readonly duplicate: number;
  readonly late: number;
  readonly results: readonly WorldIngestionItemResult[];
  /** False when a provider or transport failure stopped later batches. */
  readonly ok: boolean;
  readonly failedBatches: number;
  readonly errors: readonly string[];
}

interface TrustedWorld {
  readonly world: WorldIdentity;
  readonly generation: string;
  readonly providerId: string;
}

interface OriginMapping {
  readonly origin: WorldFactOrigin;
  readonly kind: ProvenanceKind;
  readonly relation: EvidenceRelation;
}

function trustedWorld(
  config: MinecraftL5MappingConfig,
  snapshot: MinecraftObservationSnapshot
): TrustedWorld {
  if (typeof config.world.worldId !== "string" || config.world.worldId.length === 0) {
    throw new Error("trusted worldId is required");
  }
  if (
    typeof config.world.generation !== "string" ||
    config.world.generation.length === 0
  ) {
    throw new Error("trusted generation is required");
  }
  if (config.world.adapterId !== snapshot.sourceId) {
    throw new Error("trusted world adapterId must match the snapshot sourceId");
  }
  if (typeof config.recordedAt !== "number" || !Number.isFinite(config.recordedAt)) {
    throw new Error("trusted recordedAt must be a finite Unix millisecond value");
  }
  if (
    config.evidenceProviderId !== undefined &&
    config.evidenceProviderId.length === 0
  ) {
    throw new Error("evidenceProviderId must be non-empty when provided");
  }
  return {
    world: {
      ...config.world,
      adapterId: snapshot.sourceId,
      generation: config.world.generation,
    },
    generation: config.world.generation,
    providerId: config.evidenceProviderId ?? snapshot.sourceId,
  };
}

function originMapping(observation: MinecraftObservation): OriginMapping {
  switch (observation.origin) {
    case "current_view":
    case "local_sensor":
    case "touch_or_interaction":
      return {
        origin: "observed",
        kind: "direct_observation",
        relation: "observed_at",
      };
    case "reported":
      return { origin: "reported", kind: "adapter_report", relation: "supports" };
    case "historical_map":
      // A stored past map is not a current report. Mapping it without an
      // applicability window would present history as current state.
      throw new Error(
        "historical_map observations require applicability metadata and are unsupported in B04"
      );
    case "inferred":
      // The snapshot's `inferred` origin is rule-derived (guidance §4.3), not
      // a model guess. It maps to L5 `derived` with explicit derivation.
      return { origin: "derived", kind: "system_generated", relation: "derived_from" };
  }
}

function subjectOf(
  observation: MinecraftObservation,
  snapshot: MinecraftObservationSnapshot,
  trusted: TrustedWorld
): WorldSubjectRef {
  const { worldId } = trusted.world;
  const generation = trusted.generation;
  switch (observation.subject.kind) {
    case "self":
      // The game's own avatar is a player. Naming the world subject
      // `minecraft:player` lets "player" and "inventory" lexical queries
      // match the Agent's own facts instead of an internal-only alias.
      return { kind: "object", objectId: "minecraft:player", worldId, generation };
    case "world":
      return { kind: "object", objectId: "minecraft:world", worldId, generation };
    case "entity":
      return {
        kind: "entity",
        entityId: `minecraft:entity:${observation.subject.entityId}`,
        worldId,
        generation,
        nativeIdentity: {
          adapterId: trusted.world.adapterId,
          nativeEntityId: observation.subject.entityId,
          generation,
          idStability: "session",
          nativeRevision: String(snapshot.sourceEpoch),
        },
      };
    case "block": {
      const { x, y, z } = observation.subject.position;
      const objectId = `minecraft:block:${x},${y},${z}`;
      return {
        kind: "object",
        objectId,
        worldId,
        generation,
        locationRef: {
          providerId: trusted.providerId,
          resourceType: "block_position",
          resourceId: objectId,
        },
      };
    }
  }
}

type AssertedObservation = MinecraftObservation & {
  readonly status: "observed";
  readonly value: NonNullable<MinecraftObservation["value"]>;
};

function assertionOf(
  observation: AssertedObservation,
  snapshot: MinecraftObservationSnapshot,
  config: MinecraftL5MappingConfig,
  trusted: TrustedWorld
): WorldAssertionObservation {
  const observationId = `${snapshot.captureId}:${observation.evidenceRef}`;
  if (observationId.length > WORLD_BATCH_LIMITS.maxObservationIdChars) {
    throw new Error("observationId exceeds the L5 limit");
  }
  const mapping = originMapping(observation);
  const derivation =
    mapping.origin === "derived"
      ? (() => {
          if (observation.derivation === undefined) {
            throw new Error("inferred observations require derivation metadata");
          }
          return {
            ruleId: observation.derivation.ruleId,
            ruleVersion: observation.derivation.ruleVersion,
            inputRefs: observation.derivation.inputRefs.map((inputRef) => ({
              providerId: trusted.providerId,
              resourceType: "minecraft_observation",
              resourceId: `${snapshot.captureId}:${inputRef}`,
              revision: snapshot.captureId,
            })),
          };
        })()
      : undefined;
  const evidence: EvidenceRef = {
    id: observation.evidenceRef,
    source: {
      providerId: trusted.providerId,
      resourceType: "minecraft_observation",
      resourceId: snapshot.captureId,
      revision: snapshot.captureId,
    },
    relation: mapping.relation,
  };
  return {
    kind: "assertion",
    observationId,
    world: trusted.world,
    subject: subjectOf(observation, snapshot, trusted),
    property: {
      namespace: observation.property.namespace,
      name: observation.property.name,
    },
    value: observation.value,
    origin: mapping.origin,
    observedAt: observation.observedAt,
    assertedAt: snapshot.capturedAt,
    recordedAt: config.recordedAt,
    source: {
      kind: mapping.kind,
      recordedAt: config.recordedAt,
      sourceId: snapshot.sourceId,
      method: observation.method,
    },
    evidenceRefs: [evidence],
    sourceRevision: snapshot.captureId,
    idempotencyKey: observationId,
    ...(derivation === undefined ? {} : { derivation }),
  };
}

function serializedBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

/**
 * Maps one snapshot to one or more bounded L5 batches. Unknown/not-loaded
 * facts are skipped; they are never asserted as null/false/zero.
 */
export function mapMinecraftSnapshotToBatches(
  snapshot: MinecraftObservationSnapshot,
  config: MinecraftL5MappingConfig
): WorldObservationBatch[] {
  const trusted = trustedWorld(config, snapshot);
  const assertions = snapshot.observations
    .filter(
      (observation): observation is AssertedObservation =>
        observation.status === "observed" && observation.value !== undefined
    )
    .map((observation) => assertionOf(observation, snapshot, config, trusted));

  const batches: WorldObservationBatch[] = [];
  let current: WorldAssertionObservation[] = [];
  for (const assertion of assertions) {
    if (current.length >= WORLD_BATCH_LIMITS.maxObservations) {
      batches.push({ world: trusted.world, observations: current });
      current = [];
    }
    const candidate = [...current, assertion];
    const candidateBatch = { world: trusted.world, observations: candidate };
    if (
      serializedBytes(candidateBatch) > WORLD_BATCH_LIMITS.maxSerializedBytes
    ) {
      if (current.length > 0) {
        batches.push({ world: trusted.world, observations: current });
      }
      const single = { world: trusted.world, observations: [assertion] };
      if (serializedBytes(single) > WORLD_BATCH_LIMITS.maxSerializedBytes) {
        throw new Error("one observation exceeds the L5 serialized batch limit");
      }
      current = [assertion];
      continue;
    }
    current = candidate;
  }
  if (current.length > 0) {
    batches.push({ world: trusted.world, observations: current });
  }
  return batches;
}

/**
 * Maps host-observed container facts (`readContainerFacts()`) into L5 World
 * Model assertion batches so `resource__query({ source: "world" })`, live
 * economic cognition, and live environment cognition can locate stored items
 * and containers honestly with provenance and staleness metadata.
 */
export function mapContainerFactsToBatches(
  facts: readonly MinecraftContainerFact[],
  config: MinecraftL5MappingConfig
): WorldObservationBatch[] {
  if (facts.length === 0) return [];
  const providerId = config.evidenceProviderId ?? config.world.adapterId;
  const world: WorldIdentity = {
    ...config.world,
    generation: config.world.generation,
  };
  const assertions: WorldAssertionObservation[] = [];
  for (const fact of facts) {
    const { x, y, z } = fact.position;
    const objectId = `minecraft:block:${x},${y},${z}`;
    const items: Record<string, number> = {};
    const slots: Array<{ readonly slot: number; readonly name: string; readonly count: number }> = [];
    for (const slot of fact.slots) {
      if (slot.namespace !== "window" || slot.item === null) continue;
      items[slot.item.name] = (items[slot.item.name] ?? 0) + slot.item.count;
      slots.push({
        slot: slot.slot,
        name: slot.item.name,
        count: slot.item.count,
      });
    }
    const observationId = `container:${fact.dimension}:${x},${y},${z}:${fact.observedAt}`;
    const evidence: EvidenceRef = {
      id: `container:${x},${y},${z}:${fact.observedAt}`,
      source: {
        providerId,
        resourceType: "minecraft_container",
        resourceId: objectId,
        revision: String(fact.observedAt),
      },
      relation: "observed_at",
    };
    assertions.push({
      kind: "assertion",
      observationId,
      world,
      subject: {
        kind: "object",
        objectId,
        worldId: world.worldId,
        generation: config.world.generation,
        locationRef: {
          providerId,
          resourceType: "block_position",
          resourceId: objectId,
        },
      },
      property: {
        namespace: "minecraft",
        name: "container.contents",
      },
      value: {
        type: "json",
        schemaId: "minecraft.container_contents.v1",
        value: {
          block: fact.blockName,
          dimension: fact.dimension,
          position: fact.position,
          confirmedEmpty: fact.confirmedEmpty,
          stale: fact.stale,
          fromPriorSession: fact.fromPriorSession === true,
          items,
          slots,
        },
      },
      origin: "observed",
      observedAt: fact.observedAt,
      assertedAt: fact.observedAt,
      recordedAt: config.recordedAt,
      source: {
        kind: "direct_observation",
        recordedAt: config.recordedAt,
        sourceId: config.world.adapterId,
        method: "window.container_readback",
      },
      evidenceRefs: [evidence],
      sourceRevision: String(fact.observedAt),
      idempotencyKey: observationId,
    });
  }
  const batches: WorldObservationBatch[] = [];
  let current: WorldAssertionObservation[] = [];
  for (const assertion of assertions) {
    if (current.length >= WORLD_BATCH_LIMITS.maxObservations) {
      batches.push({ world, observations: current });
      current = [];
    }
    const candidate = [...current, assertion];
    if (
      serializedBytes({ world, observations: candidate }) >
      WORLD_BATCH_LIMITS.maxSerializedBytes
    ) {
      if (current.length > 0) {
        batches.push({ world, observations: current });
      }
      current = [assertion];
      continue;
    }
    current = candidate;
  }
  if (current.length > 0) {
    batches.push({ world, observations: current });
  }
  return batches;
}

const EMPTY_COUNTS: Readonly<Record<WorldIngestionStatus, number>> = Object.freeze({
  accepted: 0,
  duplicate: 0,
  late: 0,
  rejected: 0,
});

/**
 * Maps a snapshot and submits every batch through the existing provider
 * `ingest`. Acceptance stays provider-owned; this function only counts the
 * per-item statuses so the composition can report
 * accepted/rejected/duplicate/late.
 */
export async function ingestMinecraftSnapshot(
  snapshot: MinecraftObservationSnapshot,
  config: MinecraftL5IntakeConfig
): Promise<MinecraftL5IntakeReport> {
  const now = config.now ?? Date.now;
  const recordedAt = now();
  if (typeof recordedAt !== "number" || !Number.isFinite(recordedAt)) {
    throw new Error("trusted acceptance clock must return a finite Unix millisecond value");
  }
  const batches = mapMinecraftSnapshotToBatches(snapshot, {
    world: config.world,
    recordedAt,
    ...(config.evidenceProviderId === undefined
      ? {}
      : { evidenceProviderId: config.evidenceProviderId }),
  });
  const counts = { ...EMPTY_COUNTS };
  const results: WorldIngestionItemResult[] = [];
  const errors: string[] = [];
  let failedBatches = 0;
  for (let index = 0; index < batches.length; index += 1) {
    try {
      const result = await config.provider.ingest(batches[index]!, {
        scope: config.factScope,
        ...(config.signal === undefined ? {} : { signal: config.signal }),
      });
      for (const item of result.results) {
        counts[item.status] += 1;
      }
      results.push(...result.results);
    } catch (error) {
      failedBatches += 1;
      errors.push(
        error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      );
      break;
    }
  }
  return Object.freeze({
    batches: batches.length,
    ...counts,
    results: Object.freeze(results),
    ok: failedBatches === 0,
    failedBatches,
    errors: Object.freeze(errors),
  });
}
