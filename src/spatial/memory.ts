/**
 * Minecraft-owned lifecycle and `SpatialFactsPort` implementation.
 *
 * Construction performs no I/O. `initialize()` explicitly opens the SQLite
 * spatial session; `checkpoint()` is the only save trigger; `close()` reports
 * an unconfirmed or dirty shutdown instead of claiming success. The same
 * owner ingests B04/B05/B07 evidence and serves bounded read-only facts.
 */

import { randomUUID } from "node:crypto";

import {
  blockToSection,
  type ChangeReport,
  type Observation,
  type ObservationGap,
  type SectionKey,
} from "curio-minecraft-3d-memory";
import {
  openSpatialSession,
  WorkingSetManager,
  type CloseResult,
  type SpatialCheckpointResult,
  type SpatialSession,
} from "curio-minecraft-3d-memory/storage/sqlite";
import { spatialScopeKey } from "@ludens/cognitive-resources/spatial/contracts";
import type { ResourceDiagnostics } from "@ludens/cognitive-resources/contracts";
import { DomainProviderError } from "@ludens/cognitive-resources/contracts/errors";
import { assertSpatialBinding } from "@ludens/cognitive-resources/spatial/contracts";
import type {
  SpatialChangeBatch,
  SpatialChangeListener,
  SpatialDescribeQuery,
  SpatialDescribeResult,
  SpatialFactsContext,
  SpatialFactsPort,
  SpatialReadLimits,
  SpatialReadWindowQuery,
  SpatialReadWindowResult,
  SpatialScope,
  SpatialSpaceDescription,
  SpatialSubscription,
  SpatialValidateRefsQuery,
  SpatialValidateRefsResult,
  SpatialWorldBinding,
} from "@ludens/cognitive-resources/spatial/contracts";
import { SPATIAL_FACTS_LIMITS } from "@ludens/cognitive-resources/spatial/contracts";

import type { MinecraftActionResult } from "../actions/types.ts";
import type { MinecraftContainerFact } from "../inventory/types.ts";
import type { MinecraftObservationSnapshot } from "../perception/snapshot.ts";
import {
  actionEnvelopeProblem,
  containerEnvelopeProblem,
  mapActionResult,
  mapContainerFact,
  mapSnapshotObservations,
  RejectionCollector,
  snapshotEnvelopeProblem,
  type SpatialMappingContext,
} from "./ingest.ts";
import {
  probeRouteFrontier,
  prepareRouteSections,
  recordMeasuredStance,
  searchRouteCandidate,
  verifyRouteTransition,
} from "./navigation.ts";
import type {
  MinecraftRouteFrontierRequest,
  MinecraftRouteFrontierResult,
  MinecraftRoutePreparation,
  MinecraftRouteSearchRequest,
  MinecraftRouteSearchResult,
  MinecraftRouteSectionKey,
  MinecraftRouteTransitionRequest,
  MinecraftRouteTransitionVerdict,
  MinecraftRouteVec3,
} from "./navigation-types.ts";
import {
  readMetricWindow,
  readTopologyNeighborhood,
  type SpatialReadRuntime,
} from "./read.ts";
import {
  assertSupportedRuntime,
  createSpatialScope,
  createSpatialWorldBinding,
  defaultSessionId,
  resolveSpatialConfig,
  scopeMatches,
  SPATIAL_REPRESENTATION,
  spatialFrame,
} from "./scope.ts";
import {
  MINECRAFT_SPATIAL_BACKEND,
  MinecraftSpatialError,
  type MinecraftSpatialContainerAnchorPage,
  type MinecraftSpatialContainerIngestReport,
  type MinecraftSpatialDiagnostics,
  type MinecraftSpatialIngestRejectionCode,
  type MinecraftSpatialIngestReport,
  type MinecraftSpatialMemoryConfig,
  type ResolvedSpatialConfig,
} from "./types.ts";
import { validateSpatialRefs } from "./validate.ts";

const MAX_PENDING_INGESTIONS = 16;
const MAX_CHANGE_QUEUE = 256;
const MAX_CHANGE_BATCH_ITEMS = SPATIAL_FACTS_LIMITS.maxChangeBatchItems;
const CONTRACT_VERSION = "0.2.0";

const EMPTY_DIAGNOSTICS: ResourceDiagnostics = Object.freeze({
  completeness: "complete",
  failedProviderIds: Object.freeze([]) as readonly string[],
  notQueriedProviderIds: Object.freeze([]) as readonly string[],
  truncated: false,
  issues: Object.freeze([]),
});

type Lifecycle = "idle" | "starting" | "open" | "closing" | "closed";

export interface MinecraftSpatialActionIngestOptions {
  /** Durable B06 operation id; only a confirmed effect is correlated with it. */
  readonly operationId?: string;
}

export interface MinecraftSpatialMemory extends SpatialFactsPort {
  initialize(): Promise<void>;
  /** Explicit persistence boundary. Never called implicitly. */
  checkpoint(): Promise<SpatialCheckpointResult>;
  close(): Promise<CloseResult>;
  /** Trusted scope for composition; not a second contract. */
  createScope(spaceId: string): SpatialScope;
  createWorldBinding(): SpatialWorldBinding;
  /**
   * Explicitly advance the connection incarnation after a reconnect. The
   * persistent map is retained; observations from the old epoch are rejected.
   */
  bindSourceEpoch(sourceEpoch: number): void;
  ingestSnapshot(snapshot: MinecraftObservationSnapshot): Promise<MinecraftSpatialIngestReport>;
  ingestActionResult(
    result: MinecraftActionResult,
    options?: MinecraftSpatialActionIngestOptions
  ): Promise<MinecraftSpatialIngestReport>;
  ingestContainerFact(fact: MinecraftContainerFact): MinecraftSpatialContainerIngestReport;
  /** Bounded host-led container shell anchors; contents are not stored. */
  readContainerAnchors(options?: {
    readonly dim?: string;
    readonly limit?: number;
    readonly after?: string;
  }): MinecraftSpatialContainerAnchorPage;
  readDiagnostics(): MinecraftSpatialDiagnostics;
  /** B09: bounded candidate search on this owner's map; never executable. */
  searchRouteCandidate(
    request: MinecraftRouteSearchRequest
  ): Promise<MinecraftRouteSearchResult>;
  /** B09: current-evidence verification for one declared transition. */
  verifyRouteTransition(
    request: MinecraftRouteTransitionRequest
  ): Promise<MinecraftRouteTransitionVerdict>;
  /** B09: bounded unknown-frontier probe inside a frozen corridor. */
  probeRouteFrontier(
    request: MinecraftRouteFrontierRequest
  ): Promise<MinecraftRouteFrontierResult>;
  /** B09: bounded section preparation with every lease released. */
  prepareRouteSections(
    sections: readonly MinecraftRouteSectionKey[],
    signal?: AbortSignal
  ): Promise<MinecraftRoutePreparation>;
  /** B09: marks only a measured stance, never a route candidate. */
  recordMeasuredStance(
    position: MinecraftRouteVec3,
    dim: string
  ): { readonly recorded: boolean; readonly reason: string | null };
}

interface SubscriptionEntry {
  readonly token: symbol;
  readonly spaceId: string;
  readonly listener: SpatialChangeListener;
}

function emptyReport(
  code: Parameters<RejectionCollector["add"]>[0],
  detail: string
): MinecraftSpatialIngestReport {
  return Object.freeze({
    accepted: 0,
    superseded: 0,
    attempted: 0,
    rejected: 1,
    rejections: Object.freeze([Object.freeze({ code, detail, count: 1 })]),
    changedSections: 0,
    changedCells: 0,
    gaps: 0,
    ok: false,
  });
}

function clampi(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function readLimits(limits: SpatialReadLimits): SpatialReadLimits {
  return {
    maxElements: clampi(limits.maxElements, 1, SPATIAL_FACTS_LIMITS.maxElementsPerRead),
    maxPartitions: clampi(limits.maxPartitions, 1, SPATIAL_FACTS_LIMITS.maxPartitionsPerRead),
    maxSnapshotBytes: clampi(limits.maxSnapshotBytes, 1, SPATIAL_FACTS_LIMITS.maxSnapshotBytes),
    maxResultBytes: clampi(limits.maxResultBytes, 1, SPATIAL_FACTS_LIMITS.maxResultBytes),
    timeoutMs: clampi(limits.timeoutMs, 1, SPATIAL_FACTS_LIMITS.maxTimeoutMs),
  };
}

function capabilitiesFor(): SpatialSpaceDescription["capabilities"] {
  const common = {
    contractVersion: CONTRACT_VERSION,
    supportsSnapshotConsistency: true,
    supportsVersionValidation: true,
    maxElements: SPATIAL_FACTS_LIMITS.maxElementsPerRead,
    maxPartitions: SPATIAL_FACTS_LIMITS.maxPartitionsPerRead,
    maxSnapshotBytes: SPATIAL_FACTS_LIMITS.maxSnapshotBytes,
    precision:
      "integer block grid; block names are exact, state properties may be incomplete",
  };
  return Object.freeze([
    Object.freeze({
      operationId: "spatial.read.voxel-window/v1",
      ...common,
      representations: Object.freeze([SPATIAL_REPRESENTATION]),
      fields: Object.freeze(["occupancy", "material"] as const),
    }),
    Object.freeze({
      operationId: "spatial.read.topology-neighborhood/v1",
      ...common,
      representations: Object.freeze([SPATIAL_REPRESENTATION]),
      fields: Object.freeze(["occupancy"] as const),
    }),
    Object.freeze({
      operationId: "spatial.changes.partition-events/v1",
      ...common,
      representations: Object.freeze([SPATIAL_REPRESENTATION]),
      fields: Object.freeze(["occupancy"] as const),
    }),
  ]);
}

/**
 * Creates one spatial memory owner. No database is opened and no directory is
 * created until `initialize()` is called explicitly.
 */
export function createMinecraftSpatialMemory(
  config: MinecraftSpatialMemoryConfig
): MinecraftSpatialMemory {
  const resolved: ResolvedSpatialConfig = resolveSpatialConfig(config);
  const configuredSessionId = config.sessionId;

  let lifecycle: Lifecycle = "idle";
  let session: SpatialSession | null = null;
  let manager: WorkingSetManager | null = null;
  const ownerToken = randomUUID();
  let currentEpoch = config.sourceEpoch;
  let sessionId = sessionIdFor(currentEpoch);
  let sequence = 0;
  let lastCheckpointId: string | null = null;
  let unsubscribeMap: (() => void) | null = null;
  let pendingIngestions = 0;
  let ingestChain: Promise<unknown> = Promise.resolve();
  let initializeAttempt: Promise<void> | null = null;
  let closeAttempt: Promise<CloseResult> | null = null;

  const subscriptions = new Map<symbol, SubscriptionEntry>();
  const changeQueue: ChangeReport[] = [];
  let deliveryScheduled = false;
  let changeBatchesDelivered = 0;
  let changeBatchesDropped = 0;
  let changeDeliveryErrors = 0;
  let ingestionRejections = 0;
  let deliveredSequence = 0;

  function runtime(): SpatialReadRuntime {
    if (lifecycle !== "open" || session === null) {
      throw new DomainProviderError(
        "provider_unavailable",
        "spatial memory is not initialized"
      );
    }
    return {
      map: session.voxel,
      manager,
      releasePins: (tokens) => {
        session?.releasePins(tokens);
      },
      maxPrepareBatchSections: session.residencyLimits.maxLoadBatchSections,
      config: resolved,
      sourceEpoch: currentEpoch,
      sessionId,
      staleRestoredEvidence: resolved.staleRestoredEvidence,
    };
  }

  function scopeFor(spaceId: string): SpatialScope {
    return createSpatialScope(resolved, spaceId, currentEpoch, sessionId);
  }

  function sessionIdFor(epoch: number): string {
    const base =
      configuredSessionId ??
      defaultSessionId(resolved.world.generation, epoch);
    // The owner token makes restored evidence from a previous process
    // distinguishable even when composition reuses the same session prefix and
    // epoch. Without it, persisted observations would look like this session's.
    return `${base}:epoch-${epoch}:${ownerToken}`;
  }

  function assertContextMatches(
    scope: SpatialScope,
    context: SpatialFactsContext
  ): void {
    if (lifecycle !== "open" || session === null) {
      throw new DomainProviderError(
        "provider_unavailable",
        "spatial memory is not initialized"
      );
    }
    if (!scopeMatches(scope, resolved, currentEpoch)) {
      throw new DomainProviderError(
        "permission_denied",
        "spatial scope does not match the trusted world binding"
      );
    }
    assertSpatialBinding(
      scope,
      createSpatialWorldBinding(resolved, currentEpoch, sessionId)
    );
    if (spatialScopeKey(scope) !== spatialScopeKey(context.spatialScope)) {
      throw new DomainProviderError(
        "permission_denied",
        "spatial call context does not match the query scope"
      );
    }
  }

  function clearSubscriptions(): void {
    subscriptions.clear();
  }

  function bindSourceEpoch(sourceEpoch: number): void {
    if (!Number.isSafeInteger(sourceEpoch) || sourceEpoch < 0) {
      throw new MinecraftSpatialError(
        "scope_mismatch",
        "source epoch must be a non-negative safe integer"
      );
    }
    if (sourceEpoch < currentEpoch) {
      throw new MinecraftSpatialError(
        "scope_mismatch",
        `source epoch cannot move backwards (${sourceEpoch} < ${currentEpoch})`
      );
    }
    if (sourceEpoch === currentEpoch) return;
    currentEpoch = sourceEpoch;
    sessionId = sessionIdFor(sourceEpoch);
    // A new incarnation invalidates subscriptions bound to the old scope.
    clearSubscriptions();
    if (lifecycle === "open" && session !== null) {
      session.voxel.beginSession(sessionId);
    }
  }

  function rejectReport(
    code: MinecraftSpatialIngestRejectionCode,
    detail: string
  ): MinecraftSpatialIngestReport {
    ingestionRejections += 1;
    return emptyReport(code, detail);
  }

  function advanceEpochIfNewer(epoch: unknown): void {
    if (Number.isSafeInteger(epoch) && (epoch as number) > currentEpoch) {
      bindSourceEpoch(epoch as number);
    }
  }

  function mappingContext(): SpatialMappingContext {
    return {
      backendWorldId: resolved.backendWorldId,
      adapterWorldIdentity: resolved.world.adapterWorldIdentity,
      adapterOwnerId: resolved.adapterOwnerId,
      generation: resolved.world.generation,
      sourceEpoch: currentEpoch,
      sessionId,
      nextSequence: () => {
        sequence += 1;
        return sequence;
      },
    };
  }

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (pendingIngestions >= MAX_PENDING_INGESTIONS) {
      return Promise.reject(
        new MinecraftSpatialError(
          "backend_unavailable",
          "too many spatial ingestions are already pending"
        )
      );
    }
    pendingIngestions += 1;
    const next = ingestChain.then(operation, operation);
    ingestChain = next.then(
      () => undefined,
      () => undefined
    );
    return next.finally(() => {
      pendingIngestions -= 1;
    });
  }

  async function ensureResident(observations: readonly Observation[]): Promise<{
    readonly blocked: readonly Observation[];
    readonly detail: string | null;
  }> {
    const active = session;
    if (active === null) {
      return { blocked: [...observations], detail: "session is not open" };
    }
    const keys = new Map<string, SectionKey>();
    for (const observation of observations) {
      const { cx, cz, sy } = blockToSection(
        observation.pos.x,
        observation.pos.y,
        observation.pos.z
      );
      const key: SectionKey = {
        worldId: active.voxel.worldId,
        dim: observation.dim,
        cx,
        cz,
        sy,
      };
      const info = active.voxel.sectionResidency(key);
      if (info.residency === "not_resident") {
        keys.set(`${observation.dim}|${cx},${cz},${sy}`, key);
      }
    }
    const failedKeys = new Set<string>();
    if (keys.size > 0) {
      const batchSize = active.residencyLimits.maxLoadBatchSections;
      const all = [...keys.values()];
      try {
        for (let index = 0; index < all.length; index += batchSize) {
          const batch = all.slice(index, index + batchSize);
          try {
            await active.loadSections(batch);
          } catch {
            for (const key of batch) {
              failedKeys.add(`${key.dim}|${key.cx},${key.cz},${key.sy}`);
            }
          }
        }
      } catch (error) {
        return {
          blocked: [...observations],
          detail: `failed to prepare observation sections: ${String(error)}`,
        };
      }
    }
    const blocked: Observation[] = [];
    for (const observation of observations) {
      const { cx, cz, sy } = blockToSection(
        observation.pos.x,
        observation.pos.y,
        observation.pos.z
      );
      const key: SectionKey = {
        worldId: active.voxel.worldId,
        dim: observation.dim,
        cx,
        cz,
        sy,
      };
      const residency = active.voxel.sectionResidency(key).residency;
      if (
        failedKeys.has(`${key.dim}|${key.cx},${key.cz},${key.sy}`) ||
        residency === "not_resident" ||
        residency === "loading" ||
        residency === "load_failed"
      ) {
        blocked.push(observation);
      }
    }
    return {
      blocked,
      detail: blocked.length === 0 ? null : "observation sections are not resident",
    };
  }

  function ingestReport(
    attempted: number,
    rejections: RejectionCollector,
    change: ChangeReport | null,
    superseded: number,
    gaps: number,
    accepted: number
  ): MinecraftSpatialIngestReport {
    const changedSections = change?.sections.length ?? 0;
    let changedCells = 0;
    for (const section of change?.sections ?? []) changedCells += section.cells.length;
    const rejectionList = rejections.list();
    const rejected = rejections.total;
    ingestionRejections += rejected;
    return Object.freeze({
      accepted,
      superseded,
      attempted,
      rejected,
      rejections: rejectionList,
      changedSections,
      changedCells,
      gaps,
      ok: rejected === 0,
    });
  }

  function countSuperseded(observations: readonly Observation[]): number {
    if (session === null) return 0;
    let superseded = 0;
    for (const observation of observations) {
      const view = session.voxel.cellAt(
        observation.dim,
        observation.pos.x,
        observation.pos.y,
        observation.pos.z
      );
      if (!view.observed) continue;
      if (view.evidence.observation.observedAt > observation.observedAt) {
        superseded += 1;
      }
    }
    return superseded;
  }

  async function applyObservations(
    observations: readonly Observation[],
    gaps: readonly ObservationGap[],
    rejections: RejectionCollector
  ): Promise<{ change: ChangeReport | null; accepted: number }> {
    const active = session;
    if (active === null) return { change: null, accepted: 0 };
    const prepared = await ensureResident(observations);
    if (prepared.blocked.length > 0) {
      const blocked = new Set(prepared.blocked);
      rejections.add(
        "residency_unavailable",
        prepared.detail ?? "section unavailable",
        prepared.blocked.length
      );
      const accepted = observations.filter((observation) => !blocked.has(observation));
      if (accepted.length === 0) return { change: null, accepted: 0 };
      try {
        const result = active.voxel.observeBatch({
          observations: [...accepted],
          unobserved: [...gaps],
        });
        return { change: result, accepted: accepted.length };
      } catch (error) {
        rejections.add("backend_rejected", String(error));
        return { change: null, accepted: 0 };
      }
    }
    try {
      const result = active.voxel.observeBatch({
        observations: [...observations],
        unobserved: [...gaps],
      });
      return { change: result, accepted: observations.length };
    } catch (error) {
      rejections.add("backend_rejected", String(error));
      return { change: null, accepted: 0 };
    }
  }

  async function ingestSnapshot(
    snapshot: MinecraftObservationSnapshot
  ): Promise<MinecraftSpatialIngestReport> {
    if (lifecycle !== "open") {
      return rejectReport(
        lifecycle === "idle" ? "not_initialized" : "closed",
        lifecycle === "closing" ? "spatial memory is closing" : "spatial memory is not open"
      );
    }
    return enqueue(async () => {
      const rejections = new RejectionCollector();
      const envelope = snapshotEnvelopeProblem(
        snapshot,
        resolved.world.adapterWorldIdentity
      );
      if (envelope !== null) {
        return rejectReport(envelope.code, envelope.detail);
      }
      advanceEpochIfNewer(snapshot.sourceEpoch);
      const mapped = mapSnapshotObservations(snapshot, mappingContext(), rejections);
      if (!mapped.ok) {
        return ingestReport(
          mapped.observations.length + mapped.gaps.length,
          rejections,
          null,
          0,
          mapped.gaps.length,
          0
        );
      }
      const superseded = countSuperseded(mapped.observations);
      const applied = await applyObservations(
        mapped.observations,
        mapped.gaps,
        rejections
      );
      return ingestReport(
        mapped.observations.length + mapped.gaps.length,
        rejections,
        applied.change,
        superseded,
        mapped.gaps.length,
        applied.accepted
      );
    });
  }

  async function ingestActionResult(
    result: MinecraftActionResult,
    options: MinecraftSpatialActionIngestOptions = {}
  ): Promise<MinecraftSpatialIngestReport> {
    if (
      options.operationId !== undefined &&
      (typeof options.operationId !== "string" ||
        options.operationId.length === 0)
    ) {
      return rejectReport("malformed", "operationId must be a non-empty string");
    }
    if (lifecycle !== "open") {
      return rejectReport(
        lifecycle === "idle" ? "not_initialized" : "closed",
        lifecycle === "closing" ? "spatial memory is closing" : "spatial memory is not open"
      );
    }
    return enqueue(async () => {
      const rejections = new RejectionCollector();
      const envelope = actionEnvelopeProblem(
        result,
        resolved.world.adapterWorldIdentity,
        resolved.world.generation,
        resolved.adapterOwnerId
      );
      if (envelope !== null) {
        return rejectReport(envelope.code, envelope.detail);
      }
      advanceEpochIfNewer(result.sourceEpoch);
      const mapped = mapActionResult(
        result,
        mappingContext(),
        rejections,
        options.operationId
      );
      if (!mapped.ok) {
        return ingestReport(
          mapped.observations.length,
          rejections,
          null,
          0,
          0,
          0
        );
      }
      const superseded = countSuperseded(mapped.observations);
      const applied = await applyObservations(mapped.observations, [], rejections);
      if (session !== null && applied.change !== null) {
        for (const modified of mapped.modified) {
          try {
            session.voxel.markModified(
              modified.dim,
              modified.pos,
              modified.actionId
            );
          } catch (error) {
            rejections.add("backend_rejected", `modified history rejected: ${String(error)}`);
          }
        }
      }
      return ingestReport(
        mapped.observations.length,
        rejections,
        applied.change,
        superseded,
        0,
        applied.accepted
      );
    });
  }

  function ingestContainerFact(
    fact: MinecraftContainerFact
  ): MinecraftSpatialContainerIngestReport {
    if (lifecycle !== "open" || session === null) {
      return Object.freeze({
        outcome: "rejected",
        id: null,
        detail: "spatial memory is not open",
      });
    }
    const envelope = containerEnvelopeProblem(
      fact,
      resolved.world.adapterWorldIdentity,
      resolved.world.generation
    );
    if (envelope !== null) {
      return Object.freeze({
        outcome: "rejected",
        id: null,
        detail: envelope.detail,
      });
    }
    const rejections = new RejectionCollector();
    advanceEpochIfNewer(fact.sourceEpoch);
    const anchor = mapContainerFact(fact, mappingContext(), rejections);
    if (anchor === null) {
      ingestionRejections += rejections.total;
      return Object.freeze({
        outcome: "rejected",
        id: null,
        detail: rejections.list()[0]?.detail ?? "container fact rejected",
      });
    }
    try {
      const written = session.facts.upsertContainer(anchor);
      return Object.freeze({
        outcome: written.outcome,
        id: written.record.id,
        detail:
          written.outcome === "conflict"
            ? "a different anchor already owns this container identity"
            : null,
      });
    } catch (error) {
      return Object.freeze({
        outcome: "rejected",
        id: null,
        detail: `container anchor rejected by the backend: ${String(error)}`,
      });
    }
  }

  function readContainerAnchors(options: {
    readonly dim?: string;
    readonly limit?: number;
    readonly after?: string;
  } = {}): MinecraftSpatialContainerAnchorPage {
    if (lifecycle !== "open" || session === null) {
      return Object.freeze({ items: Object.freeze([]) });
    }
    const limit = clampi(options.limit ?? 100, 1, 1_000);
    const page = session.facts.containers({
      ...(options.dim === undefined ? {} : { dim: options.dim }),
      includeGone: false,
      limit,
      ...(options.after === undefined ? {} : { after: options.after }),
    });
    return Object.freeze({
      items: Object.freeze(
        page.items.map((item) =>
          Object.freeze({
            id: item.id,
            dim: item.dim,
            pos: Object.freeze({ ...item.pos }),
            externalRef: item.externalRef,
            observedAt: item.observedAt,
            gone: item.gone,
          })
        )
      ),
      ...(page.nextAfter === undefined ? {} : { nextAfter: page.nextAfter }),
    });
  }

  function buildChangeBatches(report: ChangeReport): SpatialChangeBatch[] {
    const bySpace = new Map<string, { items: number; changes: NonNullable<SpatialChangeBatch["changes"]>[number][] }>();
    for (const section of report.sections) {
      const spaceId = section.key.dim;
      let target = bySpace.get(spaceId);
      if (target === undefined) {
        target = { items: 0, changes: [] };
        bySpace.set(spaceId, target);
      }
      if (target.items < MAX_CHANGE_BATCH_ITEMS) {
        target.changes.push({
          kind: "partition",
          id: `section:${section.key.cx},${section.key.cz},${section.key.sy}`,
          version: `r${section.revision}`,
          spaceId,
        });
        target.items += 1;
      }
      for (const cell of section.cells) {
        if (target.items >= MAX_CHANGE_BATCH_ITEMS) break;
        target.changes.push({
          kind: "element",
          id: `cell:${spaceId}:${cell.pos.x},${cell.pos.y},${cell.pos.z}`,
          spaceId,
        });
        target.items += 1;
      }
    }
    const batches: SpatialChangeBatch[] = [];
    for (const [spaceId, target] of bySpace) {
      deliveredSequence += 1;
      batches.push(
        Object.freeze({
          scope: scopeFor(spaceId),
          sourceEpoch: String(currentEpoch),
          sequence: `${currentEpoch}:${deliveredSequence}`,
          changes: Object.freeze(target.changes),
        })
      );
    }
    return batches;
  }

  function scheduleDelivery(): void {
    if (deliveryScheduled) return;
    deliveryScheduled = true;
    queueMicrotask(() => {
      deliveryScheduled = false;
      deliverChanges();
    });
  }

  function deliverChanges(): void {
    if (subscriptions.size === 0) {
      changeQueue.length = 0;
      return;
    }
    while (changeQueue.length > 0) {
      const report = changeQueue.shift()!;
      for (const batch of buildChangeBatches(report)) {
        for (const entry of subscriptions.values()) {
          if (entry.spaceId !== batch.scope.spaceId) continue;
          changeBatchesDelivered += 1;
          try {
            const returned = entry.listener(batch);
            if (returned instanceof Promise) {
              returned.catch(() => {
                changeDeliveryErrors += 1;
              });
            }
          } catch {
            changeDeliveryErrors += 1;
          }
        }
      }
    }
  }

  function onMapChange(report: ChangeReport): void {
    if (report.sections.length === 0) return;
    changeQueue.push(report);
    while (changeQueue.length > MAX_CHANGE_QUEUE) {
      changeQueue.shift();
      changeBatchesDropped += 1;
    }
    scheduleDelivery();
  }

  function initialize(): Promise<void> {
    if (lifecycle === "open") {
      return Promise.reject(
        new MinecraftSpatialError(
          "already_initialized",
          "spatial memory is already initialized"
        )
      );
    }
    if (lifecycle === "closed" || lifecycle === "closing") {
      return Promise.reject(
        new MinecraftSpatialError(
          "closed",
          "spatial memory is closed and cannot be reopened"
        )
      );
    }
    if (lifecycle === "starting" && initializeAttempt !== null) {
      return initializeAttempt;
    }
    lifecycle = "starting";
    initializeAttempt = (async () => {
      assertSupportedRuntime();
      let opened: SpatialSession | null = null;
      try {
        opened = await openSpatialSession({
          databasePath: resolved.databasePath,
          worldId: resolved.backendWorldId,
          gameVersion: resolved.gameVersion,
          voxelLoading: "manual",
          timeoutMs: resolved.timeoutMs,
          ...(resolved.residency === undefined
            ? {}
            : { residencyLimits: resolved.residency }),
        });
        const workingSet = new WorkingSetManager(opened);
        opened.voxel.beginSession(sessionId);
        session = opened;
        manager = workingSet;
        unsubscribeMap = opened.voxel.subscribeChanges(onMapChange, {
          onError: () => {
            changeDeliveryErrors += 1;
          },
        });
        lifecycle = "open";
      } catch (error) {
        if (opened !== null) {
          try {
            await opened.close();
          } catch {
            // The open failure is the primary diagnostic.
          }
        }
        session = null;
        manager = null;
        if (lifecycle === "starting") lifecycle = "idle";
        throw new MinecraftSpatialError(
          "backend_unavailable",
          `failed to open the spatial backend: ${String(error)}`,
          { cause: error }
        );
      }
    })();
    return initializeAttempt;
  }

  async function checkpoint(): Promise<SpatialCheckpointResult> {
    if (lifecycle !== "open" || session === null) {
      throw new MinecraftSpatialError(
        "not_initialized",
        "spatial memory is not open"
      );
    }
    const result = await session.checkpoint();
    lastCheckpointId = result.checkpointId;
    return result;
  }

  function beginClose(): Promise<CloseResult> {
    if (lifecycle === "idle") {
      lifecycle = "closed";
      closeAttempt = Promise.resolve(
        Object.freeze({
          completed: true,
          lastConfirmedCheckpointId: null,
          unconfirmedRequest: false,
          dirty: false,
          error: null,
        })
      );
      return closeAttempt;
    }
    const active = session;
    if (active === null) {
      throw new MinecraftSpatialError(
        "closed",
        "spatial memory has no open session to close"
      );
    }
    lifecycle = "closing";
    closeAttempt = (async () => {
      clearSubscriptions();
      changeQueue.length = 0;
      // Wait for admitted ingestions before closing the persistence channel so
      // a late observation cannot write after the database is shut down.
      await ingestChain.catch(() => undefined);
      try {
        unsubscribeMap?.();
      } catch {
        // Subscription release must not prevent closing the persistence channel.
      }
      unsubscribeMap = null;
      try {
        return await active.close();
      } finally {
        lifecycle = "closed";
        session = null;
        manager = null;
      }
    })();
    return closeAttempt;
  }

  function close(): Promise<CloseResult> {
    if (closeAttempt !== null) return closeAttempt;
    if (lifecycle === "starting") {
      const pending = initializeAttempt;
      if (pending === null) {
        return beginClose();
      }
      closeAttempt = pending.then(
        () => beginClose(),
        () => beginClose()
      );
      return closeAttempt;
    }
    return beginClose();
  }

  function readDiagnostics(): MinecraftSpatialDiagnostics {
    return Object.freeze({
      initialized: lifecycle === "open",
      closed: lifecycle === "closed",
      sourceEpoch: currentEpoch,
      sessionId,
      backendWorldId: resolved.backendWorldId,
      adapterWorldIdentity: resolved.world.adapterWorldIdentity,
      adapterOwnerId: resolved.adapterOwnerId ?? null,
      worldGeneration: resolved.world.generation,
      pendingChanges:
        session === null ? false : session.voxel.hasPendingChanges(),
      lastCheckpointId,
      changeSubscriptions: subscriptions.size,
      changeBatchesDelivered,
      changeBatchesDropped,
      changeDeliveryErrors,
      ingestionRejections,
    });
  }

  return {
    initialize,
    checkpoint,
    close,
    bindSourceEpoch,
    ingestSnapshot,
    ingestActionResult,
    ingestContainerFact,
    readContainerAnchors,
    readDiagnostics,
    searchRouteCandidate: (request) => searchRouteCandidate(runtime(), request),
    verifyRouteTransition: (request) =>
      verifyRouteTransition(runtime(), request),
    probeRouteFrontier: (request) => probeRouteFrontier(runtime(), request),
    prepareRouteSections: (sections, signal) =>
      prepareRouteSections(runtime(), sections, signal),
    recordMeasuredStance: (position, dim) =>
      recordMeasuredStance(runtime(), position, dim),
    createScope: scopeFor,
    createWorldBinding: () =>
      createSpatialWorldBinding(resolved, currentEpoch, sessionId),

    async describe(
      query: SpatialDescribeQuery,
      context: SpatialFactsContext
    ): Promise<SpatialDescribeResult> {
      assertContextMatches(query.scope, context);
      context.signal?.throwIfAborted();
      const description: SpatialSpaceDescription = Object.freeze({
        spaceId: query.scope.spaceId,
        representation: SPATIAL_REPRESENTATION,
        frame: spatialFrame(),
        capabilities: capabilitiesFor(),
        changeSubscription: true,
        limitations: Object.freeze([
          `backend: ${MINECRAFT_SPATIAL_BACKEND.packageName}@${MINECRAFT_SPATIAL_BACKEND.packageVersion} (${MINECRAFT_SPATIAL_BACKEND.commit})`,
          "Only cells actually observed by B04 or a confirmed B05 readback are present; unobserved cells stay unknown.",
          "Block names are exact on the observed cell, but block-state properties may be incomplete.",
          "Container contents remain host-led; the spatial backend stores the shell anchor only.",
          "Geometric adjacency is not actor reachability, traversability or action authorization.",
          "Evidence restored from disk is reported STALE until re-observed; it is never treated as current.",
          "Reads are bounded by partitions, elements, bytes and wall time; budget-limited scope stays unscanned.",
          "Only bounds-3d metric windows and topology seed/hop neighbourhoods are supported; object-geometry and 2D reads are unsupported.",
          "Metric reads accept at most 1024 cells per axis plus up to 8 blocks of halo.",
          "Committed sections are prepared within the read budget; failed loads report unreadable or not-resident ranges.",
          "Only observed cells are returned; occluded or never-scanned cells cannot be distinguished once B04 reports them as unknown.",
          "No room, cave, fortress or building interpretation is performed here.",
        ]),
      });
      return Object.freeze({
        providerId: resolved.providerId,
        spaces: Object.freeze([description]),
        diagnostics: EMPTY_DIAGNOSTICS,
      });
    },

    async readWindow(
      query: SpatialReadWindowQuery,
      context: SpatialFactsContext
    ): Promise<SpatialReadWindowResult> {
      assertContextMatches(query.scope, context);
      const active = runtime();
      const limits = readLimits(query.limits);
      if (query.target.kind === "topology-neighborhood") {
        return readTopologyNeighborhood(
          active,
          query.scope,
          query.target,
          query.fields,
          limits,
          context.signal
        );
      }
      if (query.target.kind === "metric-window") {
        return readMetricWindow(
          active,
          query.scope,
          query.target,
          query.fields,
          limits,
          context.signal
        );
      }
      throw new DomainProviderError(
        "unsupported_operation",
        "the Minecraft voxel backend has no object-geometry read"
      );
    },

    async validateRefs(
      query: SpatialValidateRefsQuery,
      context: SpatialFactsContext
    ): Promise<SpatialValidateRefsResult> {
      assertContextMatches(query.scope, context);
      const active = runtime();
      const timeoutMs = clampi(
        query.timeoutMs ?? SPATIAL_FACTS_LIMITS.defaultOperationTimeoutMs,
        1,
        SPATIAL_FACTS_LIMITS.maxTimeoutMs
      );
      return validateSpatialRefs(
        active,
        query.scope,
        query.dependencies,
        timeoutMs,
        context.signal
      );
    },

    async subscribeChanges(
      listener: SpatialChangeListener,
      context: SpatialFactsContext
    ): Promise<SpatialSubscription> {
      if (typeof listener !== "function") {
        throw new DomainProviderError(
          "invalid_input",
          "spatial change listener must be a function"
        );
      }
      assertContextMatches(context.spatialScope, context);
      const token = Symbol("spatial-subscription");
      subscriptions.set(token, {
        token,
        spaceId: context.spatialScope.spaceId,
        listener,
      });
      return Object.freeze({
        close: async () => {
          subscriptions.delete(token);
        },
      });
    },
  };
}
