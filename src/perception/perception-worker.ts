/**
 * Independent `worker_threads` consumer for off-thread Minecraft perception.
 *
 * Owns a compact `CompactWorldMirror` updated incrementally from the main
 * thread (`chunk_load`, `chunk_unload`, `block_updates`, `reset`) and executes
 * Layer 1 visibility DDA, Layer 2 360-degree horizon DDA, and entity LOS
 * verification off the main Node.js event loop.
 */

import { parentPort } from "node:worker_threads";

import {
  scanMinecraftEntities,
  type MinecraftEntityCandidate,
  type MinecraftEntityVisibilityConfig,
  type MinecraftEntityVisibilityResult,
} from "./entity-visibility.ts";
import {
  scanMinecraftHorizon,
  type MinecraftHorizonScanConfig,
  type MinecraftHorizonScanResult,
} from "./horizon.ts";
import type {
  MinecraftVisibilityBounds,
  MinecraftVisibilityLimits,
  MinecraftVisibilityPose,
  MinecraftVisibilityScanResult,
  MinecraftVisibilityScope,
} from "./visibility.ts";
import {
  CompactWorldMirror,
  castMirrorVisibilityRay,
  createMirrorVisibilityRayCaster,
  scanMirrorVisibility,
  type CompactChunkColumn,
  type SerializedRegistryTable,
} from "./world-mirror.ts";

export type PerceptionWorkerRequest =
  | {
      readonly type: "init";
      readonly registry: SerializedRegistryTable;
    }
  | {
      readonly type: "reset";
      readonly worldEpoch: number;
    }
  | {
      readonly type: "chunk_load";
      readonly worldEpoch: number;
      readonly column: CompactChunkColumn;
    }
  | {
      readonly type: "chunk_unload";
      readonly worldEpoch: number;
      readonly cx: number;
      readonly cz: number;
    }
  | {
      readonly type: "block_updates";
      readonly worldEpoch: number;
      /** Packed quadruples: [x0, y0, z0, stateId0, ...]. */
      readonly updates: Int32Array;
    }
  | {
      readonly type: "scan_visibility";
      readonly requestId: number;
      readonly worldEpoch: number;
      readonly pose: MinecraftVisibilityPose;
      readonly bounds: MinecraftVisibilityBounds;
      readonly scope: MinecraftVisibilityScope;
      readonly config: MinecraftVisibilityLimits;
      readonly observedAt: number;
    }
  | {
      readonly type: "scan_horizon";
      readonly requestId: number;
      readonly worldEpoch: number;
      readonly pose: MinecraftVisibilityPose;
      readonly bounds: MinecraftVisibilityBounds;
      readonly scope: MinecraftVisibilityScope;
      readonly config: MinecraftHorizonScanConfig;
      readonly observedAt: number;
    }
  | {
      readonly type: "scan_entities";
      readonly requestId: number;
      readonly worldEpoch: number;
      readonly pose: MinecraftVisibilityPose;
      readonly bounds: MinecraftVisibilityBounds;
      readonly scope: MinecraftVisibilityScope;
      readonly config: MinecraftEntityVisibilityConfig;
      readonly candidates: readonly MinecraftEntityCandidate[];
      readonly candidatesTruncated: boolean;
      readonly observedAt: number;
    };

export type PerceptionWorkerResponse =
  | {
      readonly type: "visibility_result";
      readonly requestId: number;
      readonly worldEpoch: number;
      readonly result: MinecraftVisibilityScanResult;
    }
  | {
      readonly type: "horizon_result";
      readonly requestId: number;
      readonly worldEpoch: number;
      readonly result: MinecraftHorizonScanResult;
    }
  | {
      readonly type: "entities_result";
      readonly requestId: number;
      readonly worldEpoch: number;
      readonly result: MinecraftEntityVisibilityResult;
    }
  | {
      readonly type: "scan_error";
      readonly requestId: number;
      readonly worldEpoch: number;
      readonly message: string;
    };

const port = parentPort;
if (port !== null) {
  const mirror = new CompactWorldMirror();
  let currentEpoch = 0;

  const post = (message: PerceptionWorkerResponse): void => {
    port.postMessage(message);
  };

  port.on("message", (message: PerceptionWorkerRequest) => {
    void handleMessage(message);
  });

  async function handleMessage(message: PerceptionWorkerRequest): Promise<void> {
    switch (message.type) {
      case "init": {
        mirror.setRegistry(message.registry);
        return;
      }
      case "reset": {
        if (message.worldEpoch >= currentEpoch) {
          currentEpoch = message.worldEpoch;
          mirror.clear();
        }
        return;
      }
      case "chunk_load": {
        if (message.worldEpoch !== currentEpoch) return;
        mirror.setColumn(message.column);
        return;
      }
      case "chunk_unload": {
        if (message.worldEpoch !== currentEpoch) return;
        mirror.deleteColumn(message.cx, message.cz);
        return;
      }
      case "block_updates": {
        if (message.worldEpoch !== currentEpoch) return;
        const arr = message.updates;
        for (let i = 0; i + 3 < arr.length; i += 4) {
          mirror.updateBlock(arr[i]!, arr[i + 1]!, arr[i + 2]!, arr[i + 3]!);
        }
        return;
      }
      case "scan_visibility": {
        const registry = mirror.getRegistry();
        if (registry === null || message.worldEpoch !== currentEpoch) {
          post({
            type: "scan_error",
            requestId: message.requestId,
            worldEpoch: message.worldEpoch,
            message:
              registry === null
                ? "perception worker registry not initialized"
                : "perception worker epoch superseded",
          });
          return;
        }
        try {
          const result = scanMirrorVisibility({
            mirror,
            registry,
            pose: message.pose,
            bounds: message.bounds,
            scope: message.scope,
            config: message.config,
            observedAt: message.observedAt,
            now: () => performance.now(),
          });
          post({
            type: "visibility_result",
            requestId: message.requestId,
            worldEpoch: message.worldEpoch,
            result,
          });
        } catch (error) {
          post({
            type: "scan_error",
            requestId: message.requestId,
            worldEpoch: message.worldEpoch,
            message: error instanceof Error ? error.message : String(error),
          });
        }
        return;
      }
      case "scan_horizon": {
        const registry = mirror.getRegistry();
        if (registry === null || message.worldEpoch !== currentEpoch) {
          post({
            type: "scan_error",
            requestId: message.requestId,
            worldEpoch: message.worldEpoch,
            message:
              registry === null
                ? "perception worker registry not initialized"
                : "perception worker epoch superseded",
          });
          return;
        }
        try {
          const caster = createMirrorVisibilityRayCaster({
            mirror,
            registry,
            bounds: message.bounds,
            maxDistance: message.config.maxDistance,
            maxDdaSteps: message.config.maxDdaSteps,
            observedAt: message.observedAt,
          });
          const result = await scanMinecraftHorizon({
            pose: message.pose,
            bounds: message.bounds,
            scope: message.scope,
            config: {
              ...message.config,
              // Off-thread consumer does not contend with the main event loop.
              sliceBudgetMs: message.config.softDeadlineMs,
            },
            caster,
            now: () => performance.now(),
            yieldControl: async () => undefined,
            isScopeCurrent: () => message.worldEpoch === currentEpoch,
          });
          post({
            type: "horizon_result",
            requestId: message.requestId,
            worldEpoch: message.worldEpoch,
            result,
          });
        } catch (error) {
          post({
            type: "scan_error",
            requestId: message.requestId,
            worldEpoch: message.worldEpoch,
            message: error instanceof Error ? error.message : String(error),
          });
        }
        return;
      }
      case "scan_entities": {
        const registry = mirror.getRegistry();
        if (registry === null || message.worldEpoch !== currentEpoch) {
          post({
            type: "scan_error",
            requestId: message.requestId,
            worldEpoch: message.worldEpoch,
            message:
              registry === null
                ? "perception worker registry not initialized"
                : "perception worker epoch superseded",
          });
          return;
        }
        try {
          const result = await scanMinecraftEntities({
            pose: message.pose,
            scope: message.scope,
            config: {
              ...message.config,
              sliceBudgetMs: message.config.softDeadlineMs,
            },
            candidates: message.candidates,
            candidatesTruncated: message.candidatesTruncated,
            castRay: (direction, maxDistance, maxSteps) =>
              castMirrorVisibilityRay({
                mirror,
                registry,
                pose: message.pose,
                bounds: message.bounds,
                direction,
                maxDistance,
                maxSteps,
                observedAt: message.observedAt,
              }),
            now: () => performance.now(),
            yieldControl: async () => undefined,
            isScopeCurrent: () => message.worldEpoch === currentEpoch,
          });
          post({
            type: "entities_result",
            requestId: message.requestId,
            worldEpoch: message.worldEpoch,
            result,
          });
        } catch (error) {
          post({
            type: "scan_error",
            requestId: message.requestId,
            worldEpoch: message.worldEpoch,
            message: error instanceof Error ? error.message : String(error),
          });
        }
        return;
      }
    }
  }
}
