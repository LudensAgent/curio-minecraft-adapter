/**
 * Main-thread Producer-Consumer host for the off-thread `PerceptionWorker`.
 *
 * Responsibilities:
 * - Pushes the static `stateId -> OpticalClass` table once per registry.
 * - Streams loaded chunks, chunk unloads, and microtask-coalesced block
 *   updates (`Int32Array` zero-copy transfers) to the consumer Worker.
 * - Fences every world reset / dimension change with a monotonic `worldEpoch`
 *   so stale in-flight worker results are never accepted.
 * - Lazily hydrates block `properties` ONLY on the small set of returned hit
 *   surfaces via a memoized `stateId -> properties` cache (zero `Block`
 *   allocations).
 */

import { Worker } from "node:worker_threads";

import type {
  MinecraftEntityCandidate,
  MinecraftEntityVisibilityConfig,
  MinecraftEntityVisibilityResult,
} from "./entity-visibility.ts";
import type {
  MinecraftHorizonScanConfig,
  MinecraftHorizonScanResult,
} from "./horizon.ts";
import type {
  MinecraftVisibilityBounds,
  MinecraftVisibilityLimits,
  MinecraftVisibilityPose,
  MinecraftVisibilityScanResult,
  MinecraftVisibilityScope,
  MinecraftVisibilitySurface,
} from "./visibility.ts";
import type {
  PerceptionWorkerRequest,
  PerceptionWorkerResponse,
} from "./perception-worker.ts";
import {
  buildPerceptionRegistryTable,
  extractCompactChunkColumn,
  resolveRegistryStateProperties,
  type SerializedRegistryTable,
} from "./world-mirror.ts";

export interface MinecraftPerceptionLoadedColumn {
  readonly cx: number;
  readonly cz: number;
  readonly column: unknown;
}

export interface MinecraftPerceptionWorldEventHandlers {
  readonly onChunkLoad: (cx: number, cz: number, column: unknown) => void;
  readonly onChunkUnload: (cx: number, cz: number) => void;
  readonly onBlockUpdate: (x: number, y: number, z: number, stateId: number) => void;
}

/**
 * Minimal world-mirror source exposed on the visibility seam when a real
 * Mineflayer `bot.world` + `bot.registry` is attached.
 */
export interface MinecraftPerceptionWorldSource {
  readonly registry: unknown;
  getLoadedColumns(): readonly MinecraftPerceptionLoadedColumn[];
  subscribeWorldEvents(handlers: MinecraftPerceptionWorldEventHandlers): () => void;
}

interface PendingRpc {
  readonly kind: "visibility" | "horizon" | "entities";
  readonly worldEpoch: number;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
  readonly cleanup: () => void;
}

function workerEntryUrl(): URL {
  const filename = import.meta.url.endsWith(".ts")
    ? "./perception-worker.ts"
    : "./perception-worker.js";
  return new URL(filename, import.meta.url);
}

export class PerceptionWorkerHost {
  private worker: Worker | null = null;
  private disposed = false;
  private failed = false;
  private worldEpoch = 0;
  private nextRequestId = 1;
  private activeSource: MinecraftPerceptionWorldSource | null = null;
  private activeRegistryRef: unknown = null;
  private activeOpticalClass: Uint8Array | null = null;
  private unsubscribeWorld: (() => void) | null = null;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly propertiesCache = new Map<
    number,
    Readonly<Record<string, string>> | null
  >();
  private pendingBlockUpdates: number[] = [];
  private blockFlushScheduled = false;

  /**
   * Ensures the worker is spawned, initialized with `source.registry`, and
   * subscribed to chunk/block events for `source`. Returns `false` if the
   * source cannot supply a valid registry table or the worker failed.
   */
  attachSource(source: MinecraftPerceptionWorldSource): boolean {
    if (this.disposed || this.failed) return false;
    if (this.activeSource === source && this.worker !== null) {
      return true;
    }

    const table = buildPerceptionRegistryTable(source.registry);
    if (table === null) return false;

    if (!this.ensureWorker()) return false;

    this.detachSource();
    this.activeSource = source;
    this.activeOpticalClass = table.opticalClass;

    if (this.activeRegistryRef !== source.registry) {
      this.activeRegistryRef = source.registry;
      this.propertiesCache.clear();
      this.postRegistryInit(table);
    }

    this.resetWorldMirror(source);
    this.unsubscribeWorld = source.subscribeWorldEvents({
      onChunkLoad: (cx, cz, column) => {
        if (this.activeSource !== source) return;
        this.pushChunkColumn(cx, cz, column);
      },
      onChunkUnload: (cx, cz) => {
        if (this.activeSource !== source) return;
        this.flushPendingBlockUpdates();
        this.postMessage({
          type: "chunk_unload",
          worldEpoch: this.worldEpoch,
          cx,
          cz,
        });
      },
      onBlockUpdate: (x, y, z, stateId) => {
        if (this.activeSource !== source) return;
        this.pendingBlockUpdates.push(x, y, z, stateId);
        if (!this.blockFlushScheduled) {
          this.blockFlushScheduled = true;
          queueMicrotask(() => {
            this.blockFlushScheduled = false;
            this.flushPendingBlockUpdates();
          });
        }
      },
    });
    return true;
  }

  /**
   * Resets the worker chunk mirror (e.g. on dimension change / respawn) and
   * re-seeds currently loaded columns from the active source.
   */
  resetWorldMirror(source?: MinecraftPerceptionWorldSource): void {
    if (this.disposed || this.failed || this.worker === null) return;
    const target = source ?? this.activeSource;
    this.pendingBlockUpdates.length = 0;
    this.worldEpoch += 1;
    const epoch = this.worldEpoch;
    this.rejectAllPending("perception world mirror reset");
    this.postMessage({ type: "reset", worldEpoch: epoch });
    if (target === null) return;
    const columns = target.getLoadedColumns();
    for (const entry of columns) {
      this.pushChunkColumn(entry.cx, entry.cz, entry.column);
    }
  }

  isReadyFor(source: MinecraftPerceptionWorldSource): boolean {
    return (
      !this.disposed &&
      !this.failed &&
      this.worker !== null &&
      this.activeSource === source
    );
  }

  async scanVisibility(input: {
    readonly pose: MinecraftVisibilityPose;
    readonly bounds: MinecraftVisibilityBounds;
    readonly scope: MinecraftVisibilityScope;
    readonly config: MinecraftVisibilityLimits;
    readonly observedAt: number;
    readonly signal?: AbortSignal;
  }): Promise<MinecraftVisibilityScanResult> {
    const raw = await this.dispatchScan<MinecraftVisibilityScanResult>(
      "visibility",
      (requestId, worldEpoch) => ({
        type: "scan_visibility",
        requestId,
        worldEpoch,
        pose: input.pose,
        bounds: input.bounds,
        scope: input.scope,
        config: input.config,
        observedAt: input.observedAt,
      }),
      input.signal
    );
    return this.hydrateVisibilityResult(raw);
  }

  async scanHorizon(input: {
    readonly pose: MinecraftVisibilityPose;
    readonly bounds: MinecraftVisibilityBounds;
    readonly scope: MinecraftVisibilityScope;
    readonly config: MinecraftHorizonScanConfig;
    readonly observedAt: number;
    readonly signal?: AbortSignal;
  }): Promise<MinecraftHorizonScanResult> {
    const raw = await this.dispatchScan<MinecraftHorizonScanResult>(
      "horizon",
      (requestId, worldEpoch) => ({
        type: "scan_horizon",
        requestId,
        worldEpoch,
        pose: input.pose,
        bounds: input.bounds,
        scope: input.scope,
        config: input.config,
        observedAt: input.observedAt,
      }),
      input.signal
    );
    return this.hydrateHorizonResult(raw);
  }

  async scanEntities(input: {
    readonly pose: MinecraftVisibilityPose;
    readonly bounds: MinecraftVisibilityBounds;
    readonly scope: MinecraftVisibilityScope;
    readonly config: MinecraftEntityVisibilityConfig;
    readonly candidates: readonly MinecraftEntityCandidate[];
    readonly candidatesTruncated: boolean;
    readonly observedAt: number;
    readonly signal?: AbortSignal;
  }): Promise<MinecraftEntityVisibilityResult> {
    return this.dispatchScan<MinecraftEntityVisibilityResult>(
      "entities",
      (requestId, worldEpoch) => ({
        type: "scan_entities",
        requestId,
        worldEpoch,
        pose: input.pose,
        bounds: input.bounds,
        scope: input.scope,
        config: input.config,
        candidates: input.candidates,
        candidatesTruncated: input.candidatesTruncated,
        observedAt: input.observedAt,
      }),
      input.signal
    );
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.detachSource();
    this.pendingBlockUpdates.length = 0;
    this.rejectAllPending("perception worker host disposed");
    const worker = this.worker;
    this.worker = null;
    if (worker !== null) {
      try {
        await worker.terminate();
      } catch {
        // Worker termination failure must not block adapter shutdown.
      }
    }
  }

  private detachSource(): void {
    const unsub = this.unsubscribeWorld;
    this.unsubscribeWorld = null;
    this.activeSource = null;
    if (unsub !== null) {
      try {
        unsub();
      } catch {
        // Ignore teardown failures on disconnected transport.
      }
    }
  }

  private ensureWorker(): boolean {
    if (this.worker !== null) return true;
    if (this.disposed || this.failed) return false;
    try {
      const worker = new Worker(workerEntryUrl());
      // Never block process exit if an owner forgets to call dispose().
      worker.unref();
      worker.on("message", (msg: PerceptionWorkerResponse) => {
        this.onWorkerMessage(msg);
      });
      worker.on("error", (error) => {
        this.failed = true;
        this.worker = null;
        this.detachSource();
        this.rejectAllPending(
          `perception worker error: ${error instanceof Error ? error.message : String(error)}`
        );
      });
      worker.on("exit", (code) => {
        if (!this.disposed) {
          this.failed = true;
          this.worker = null;
          this.detachSource();
          this.rejectAllPending(`perception worker exited unexpectedly with code ${code}`);
        }
      });
      this.worker = worker;
      return true;
    } catch {
      this.failed = true;
      return false;
    }
  }

  private postRegistryInit(table: SerializedRegistryTable): void {
    // Copy TypedArrays for transfer so main thread keeps its own `activeOpticalClass`.
    const opticalCopy = new Uint8Array(table.opticalClass);
    const nameIdxCopy = new Uint16Array(table.blockNameIndex);
    const payload: SerializedRegistryTable = {
      ...table,
      opticalClass: opticalCopy,
      blockNameIndex: nameIdxCopy,
    };
    this.postMessage(
      { type: "init", registry: payload },
      [opticalCopy.buffer, nameIdxCopy.buffer]
    );
  }

  private pushChunkColumn(cx: number, cz: number, rawColumn: unknown): void {
    if (this.activeOpticalClass === null || this.worker === null) return;
    const extracted = extractCompactChunkColumn(
      rawColumn,
      cx,
      cz,
      this.activeOpticalClass
    );
    if (extracted === null) return;
    this.flushPendingBlockUpdates();
    this.postMessage(
      {
        type: "chunk_load",
        worldEpoch: this.worldEpoch,
        column: extracted.column,
      },
      extracted.transferables
    );
  }

  private flushPendingBlockUpdates(): void {
    if (this.pendingBlockUpdates.length === 0 || this.worker === null) return;
    const updates = Int32Array.from(this.pendingBlockUpdates);
    this.pendingBlockUpdates.length = 0;
    this.postMessage(
      {
        type: "block_updates",
        worldEpoch: this.worldEpoch,
        updates,
      },
      [updates.buffer]
    );
  }

  private postMessage(
    message: PerceptionWorkerRequest,
    transferList?: ArrayBuffer[]
  ): void {
    const worker = this.worker;
    if (worker === null || this.disposed || this.failed) return;
    if (transferList !== undefined && transferList.length > 0) {
      worker.postMessage(message, transferList);
    } else {
      worker.postMessage(message);
    }
  }

  private dispatchScan<T>(
    kind: PendingRpc["kind"],
    buildRequest: (
      requestId: number,
      worldEpoch: number
    ) => PerceptionWorkerRequest,
    signal?: AbortSignal
  ): Promise<T> {
    if (this.disposed || this.failed || this.worker === null) {
      return Promise.reject(new Error("perception worker is unavailable"));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error("perception scan aborted"));
    }
    this.flushPendingBlockUpdates();
    const requestId = this.nextRequestId;
    this.nextRequestId += 1;
    const worldEpoch = this.worldEpoch;

    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        const entry = this.pending.get(requestId);
        if (entry === undefined) return;
        this.pending.delete(requestId);
        entry.cleanup();
        reject(new Error("perception scan aborted"));
      };
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
      };
      if (signal !== undefined) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.pending.set(requestId, {
        kind,
        worldEpoch,
        resolve: resolve as (value: unknown) => void,
        reject,
        cleanup,
      });
      this.postMessage(buildRequest(requestId, worldEpoch));
    });
  }

  private onWorkerMessage(msg: PerceptionWorkerResponse): void {
    const entry = this.pending.get(msg.requestId);
    if (entry === undefined) return;
    this.pending.delete(msg.requestId);
    entry.cleanup();

    if (msg.worldEpoch !== this.worldEpoch || msg.worldEpoch !== entry.worldEpoch) {
      entry.reject(new Error("perception scan superseded by world reset"));
      return;
    }
    if (msg.type === "scan_error") {
      entry.reject(new Error(msg.message));
      return;
    }
    entry.resolve(msg.result);
  }

  private rejectAllPending(reason: string): void {
    if (this.pending.size === 0) return;
    const error = new Error(reason);
    for (const entry of this.pending.values()) {
      entry.cleanup();
      entry.reject(error);
    }
    this.pending.clear();
  }

  private hydrateSurface(
    surface: MinecraftVisibilitySurface
  ): MinecraftVisibilitySurface {
    if (surface.stateId === null || this.activeRegistryRef === null) {
      return surface;
    }
    const properties = resolveRegistryStateProperties(
      this.activeRegistryRef,
      surface.stateId,
      this.propertiesCache
    );
    return {
      ...surface,
      properties,
      stateComplete: properties !== null,
    };
  }

  private hydrateVisibilityResult(
    result: MinecraftVisibilityScanResult
  ): MinecraftVisibilityScanResult {
    if (result.surfaces.length === 0) return result;
    return Object.freeze({
      ...result,
      surfaces: Object.freeze(
        result.surfaces.map((surface) => this.hydrateSurface(surface))
      ),
    });
  }

  private hydrateHorizonResult(
    result: MinecraftHorizonScanResult
  ): MinecraftHorizonScanResult {
    if (result.anchorSurfaces.length === 0) return result;
    return Object.freeze({
      ...result,
      anchorSurfaces: Object.freeze(
        result.anchorSurfaces.map((surface) => this.hydrateSurface(surface))
      ),
    });
  }
}
