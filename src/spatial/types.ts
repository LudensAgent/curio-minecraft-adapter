/**
 * B08 spatial fact surface: configuration, ingestion reports and lifecycle
 * errors.
 *
 * The read-only port itself is the L5.4 `SpatialFactsPort` contract; this
 * module does not restate it. These types only describe the Minecraft-side
 * composition, the trusted world scope and the observable ingestion results.
 */

import type { ResidencyLimits } from "@ludensagent/minecraft-3d-memory";

import type { MinecraftBlockPosition } from "../perception/snapshot.ts";

export const MINECRAFT_SPATIAL_PROVIDER_ID = "minecraft-spatial-facts";
export const MINECRAFT_SPATIAL_SOURCE_ID = "minecraft-mineflayer";
export const MINECRAFT_SPATIAL_GAME_ID = "minecraft";
export const MINECRAFT_SPATIAL_PACKAGE_ID = "@ludensagent/minecraft-adapter";
export const MINECRAFT_SPATIAL_FRAME_ID = "minecraft:voxel-grid/v1";
export const MINECRAFT_SPATIAL_FRAME_REVISION = "voxel-grid/v1";

/**
 * The fixed spatial backend this adapter consumes.
 */
export const MINECRAFT_SPATIAL_BACKEND = Object.freeze({
  packageName: "@ludensagent/minecraft-3d-memory",
  packageVersion: "0.12.0",
  commit: "c7a206bd4f521083ca13db3be62d8b70b25a0992",
});

/** Trusted world identity supplied by composition, never derived from host/port. */
export interface MinecraftSpatialWorldConfig {
  /** Stable save identity. Never a `host:port` fallback. */
  readonly worldId: string;
  /** Reset/rollback generation. Different generations never share facts. */
  readonly generation: string;
  /**
   * Trusted L3 world key. Echoed into the spatial scope so composition's P7
   * identity check sees the same world key it supplied. Never inferred from
   * host/port.
   */
  readonly worldKey?: string;
  /**
   * The adapter's trusted `worldIdentity` value. Snapshots whose
   * `worldIdentity` differs are rejected, which keeps an owner bound to the
   * composition-provided world.
   */
  readonly adapterWorldIdentity: string;
}

export interface MinecraftSpatialResidencyConfig {
  readonly maxResidentSections?: number;
  readonly maxResidentBytes?: number;
  readonly maxLoadBatchSections?: number;
  readonly maxResidentCellEvidence?: number;
}

export interface MinecraftSpatialMemoryConfig {
  /** Absolute SQLite path owned by composition. Never defaulted. */
  readonly databasePath: string;
  readonly world: MinecraftSpatialWorldConfig;
  /** Adapter source epoch at construction time. */
  readonly sourceEpoch: number;
  /** Observer session id; defaults to a generation/epoch-scoped value. */
  readonly sessionId?: string;
  /** Minecraft version recorded on checkpoints. Defaults to `1.20.1`. */
  readonly gameVersion?: string;
  /** Provider id exposed by `describe`; defaults to the adapter id. */
  readonly providerId?: string;
  /** Optional trusted environment revision retained in scope identity. */
  readonly environmentRevision?: string;
  /** Trusted adapter owner instance token; action receipts must match it. */
  readonly adapterOwnerId?: string;
  /** Manual residency bounds. The default uses the backend defaults. */
  readonly residency?: MinecraftSpatialResidencyConfig;
  /** Bound for open/checkpoint/close worker waits. */
  readonly timeoutMs?: number;
  /**
   * When true, current-evidence reads also require the active observer
   * session. Defaults to false so persisted voxels retain their freshness.
   */
  readonly staleRestoredEvidence?: boolean;
}

export type MinecraftSpatialIngestRejectionCode =
  | "not_initialized"
  | "closed"
  | "world_mismatch"
  | "generation_mismatch"
  | "dimension_unknown"
  | "offline"
  | "stale_epoch"
  | "unbound_epoch"
  | "unsupported_origin"
  | "not_observed"
  | "stale_evidence"
  | "malformed"
  | "unconfirmed"
  | "unrepresentable_state"
  | "residency_unavailable"
  | "backend_rejected";

export interface MinecraftSpatialIngestRejection {
  readonly code: MinecraftSpatialIngestRejectionCode;
  readonly detail: string;
  readonly count: number;
}

export interface MinecraftSpatialIngestReport {
  /** Observations accepted by the backend (including same-state refreshes). */
  readonly accepted: number;
  /** Cells the backend ignored because an equal/newer observation exists. */
  readonly superseded: number;
  /** Observations attempted. */
  readonly attempted: number;
  /** Observations rejected before or by the backend. */
  readonly rejected: number;
  readonly rejections: readonly MinecraftSpatialIngestRejection[];
  /** Sections whose revision advanced in this call (excludes refresh-only sections). */
  readonly changedSections: number;
  /** Cells the backend reported as inserted/changed/restored/staled (excludes same-state refreshes). */
  readonly changedCells: number;
  /** Cells observed for the first time in this call (`kind === "inserted"`). */
  readonly insertedCells?: number;
  /** Requested-but-unobserved cells reported as diagnostics only. */
  readonly gaps: number;
  /** True when no observation was rejected; gaps are diagnostics, not rejections. */
  readonly ok: boolean;
}

/** One package-internal vision surface, already normalized by the scanner. */
export interface MinecraftSpatialVisionSurface {
  readonly position: MinecraftBlockPosition;
  readonly name: string;
  /** `null` means the property set was not readable; the state is partial. */
  readonly properties: Readonly<Record<string, string>> | null;
  readonly observedAt: number;
}

/** One ray-confirmed air cell; only occupied resident cells can be updated. */
export interface MinecraftSpatialVisionAir {
  readonly position: MinecraftBlockPosition;
  readonly observedAt: number;
}

/**
 * One bounded vision batch from the package-internal scanner. The trusted
 * adapter world/generation/owner scope is checked again at queue execution and
 * before the backend write; it never advances the epoch.
 */
export interface MinecraftSpatialVisionBatch {
  /** Must be true; the scan was captured from a live connection. */
  readonly online: boolean;
  readonly worldIdentity: string;
  readonly worldGeneration: string;
  readonly ownerId: string;
  readonly dimension: string;
  readonly sourceEpoch: number;
  readonly environmentRevision: string;
  readonly surfaces: readonly MinecraftSpatialVisionSurface[];
  readonly air: readonly MinecraftSpatialVisionAir[];
  /** Scanner gap count; diagnostics only, never written as observations. */
  readonly gaps: number;
  /** Total observations admitted to one backend write. Defaults to 512. */
  readonly maxWrites?: number;
  /** Air updates admitted before surfaces. Defaults to 256. */
  readonly maxAirUpdates?: number;
}

export interface MinecraftSpatialVisionIngestReport
  extends MinecraftSpatialIngestReport {
  readonly surfacesAccepted: number;
  readonly airAccepted: number;
  /** Air candidates that were not resident, not occupied or not newer. */
  readonly airSkipped: number;
  readonly surfaceOverflow: number;
  readonly airOverflow: number;
}

export interface MinecraftSpatialContainerIngestReport {
  readonly outcome:
    | "inserted"
    | "updated"
    | "duplicate"
    | "conflict"
    | "rejected";
  readonly id: string | null;
  readonly detail: string | null;
}

export interface MinecraftSpatialContainerAnchorView {
  readonly id: string;
  readonly dim: string;
  readonly pos: { readonly x: number; readonly y: number; readonly z: number };
  readonly externalRef: string;
  readonly observedAt: number;
  readonly gone: boolean;
}

export interface MinecraftSpatialContainerAnchorPage {
  readonly items: readonly MinecraftSpatialContainerAnchorView[];
  readonly nextAfter?: string;
}

export interface MinecraftSpatialDiagnostics {
  readonly initialized: boolean;
  readonly closed: boolean;
  readonly sourceEpoch: number;
  readonly sessionId: string;
  readonly backendWorldId: string;
  /** Trusted adapter world identity this owner was constructed for. */
  readonly adapterWorldIdentity: string;
  /** Trusted adapter owner token when composition supplied one. */
  readonly adapterOwnerId: string | null;
  /** World generation this owner was constructed for. */
  readonly worldGeneration: string;
  readonly pendingChanges: boolean;
  readonly lastCheckpointId: string | null;
  readonly changeSubscriptions: number;
  readonly changeBatchesDelivered: number;
  readonly changeBatchesDropped: number;
  readonly changeDeliveryErrors: number;
  readonly ingestionRejections: number;
}

export type MinecraftSpatialErrorCode =
  | "invalid_config"
  | "invalid_request"
  | "unsupported_runtime"
  | "not_initialized"
  | "already_initialized"
  | "closed"
  | "backend_unavailable"
  | "scope_mismatch";

export class MinecraftSpatialError extends Error {
  readonly code: MinecraftSpatialErrorCode;
  override readonly cause?: unknown;

  constructor(
    code: MinecraftSpatialErrorCode,
    message: string,
    options: { cause?: unknown } = {}
  ) {
    super(message);
    this.name = "MinecraftSpatialError";
    this.code = code;
    this.cause = options.cause;
  }
}

/** Resolved config kept by one spatial memory instance. */
export interface ResolvedSpatialConfig {
  readonly databasePath: string;
  readonly world: MinecraftSpatialWorldConfig;
  readonly backendWorldId: string;
  readonly gameVersion: string;
  readonly providerId: string;
  readonly environmentRevision?: string;
  readonly adapterOwnerId?: string;
  readonly residency: ResidencyLimits | undefined;
  readonly timeoutMs: number;
  readonly staleRestoredEvidence: boolean;
}
