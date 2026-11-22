/**
 * Per-action write permits for the connection write seam.
 *
 * The locked SDK can resume an aborted call after the Adapter already
 * reported cancellation. Mineflayer's `activateEntity`, for example, awaits
 * `lookAt` and only then writes `use_entity`. A plain abort therefore does
 * not prove that the old action stopped writing.
 *
 * Each admitted action gets a permit. Side-effecting SDK calls run inside an
 * AsyncLocalStorage context carrying that permit, so the write guard can
 * identify the action that initiated a packet even after arbitrary awaits.
 * Revoking the permit before the receipt is returned blocks late writes from
 * the old action; a new action gets its own permit and is never borrowed.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import type { MinecraftActionType } from "./types.ts";

export interface MinecraftActionWriteContext {
  readonly actionId: string;
  readonly actionType: MinecraftActionType;
  /**
   * Packet names a bounded cleanup may still write. `null` means this is not
   * a cleanup context.
   */
  readonly cleanupPackets: ReadonlySet<string> | null;
  isRevoked(): boolean;
}

export interface MinecraftActionWritePermit {
  readonly actionId: string;
  readonly actionType: MinecraftActionType;
  revoke(): void;
  /** Runs one SDK call (sync or async) in this action's permit context. */
  run<T>(task: () => T): T;
  /**
   * Runs bounded cleanup in this action's context. Only the listed packet
   * names may pass even when the permit was revoked by cancellation.
   */
  runCleanup<T>(packets: readonly string[], task: () => T): T;
}

export interface MinecraftActionWritePermitScope {
  create(
    actionId: string,
    actionType: MinecraftActionType
  ): MinecraftActionWritePermit;
  /** The permit for the SDK continuation currently running, if any. */
  current(): MinecraftActionWriteContext | null;
}

export function createActionWritePermitScope(): MinecraftActionWritePermitScope {
  const storage = new AsyncLocalStorage<MinecraftActionWriteContext>();
  return {
    create(
      actionId: string,
      actionType: MinecraftActionType
    ): MinecraftActionWritePermit {
      let revoked = false;
      const isRevoked = (): boolean => revoked;
      const permit: MinecraftActionWritePermit = {
        actionId,
        actionType,
        revoke(): void {
          revoked = true;
        },
        run<T>(task: () => T): T {
          return storage.run(
            { actionId, actionType, cleanupPackets: null, isRevoked },
            task
          );
        },
        runCleanup<T>(packets: readonly string[], task: () => T): T {
          return storage.run(
            { actionId, actionType, cleanupPackets: new Set(packets), isRevoked },
            task
          );
        },
      };
      return Object.freeze(permit);
    },
    current(): MinecraftActionWriteContext | null {
      return storage.getStore() ?? null;
    },
  };
}
