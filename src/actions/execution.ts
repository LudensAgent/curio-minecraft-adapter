/**
 * The execution contract shared by the action runtime and its primitives.
 *
 * This module deliberately has no dependency on the runtime or on any
 * primitive implementation. The runtime owns admission and receipt assembly;
 * primitives only receive the bounded execution view defined here.
 */

import type { MinecraftWindowEvidence } from "../inventory/types.ts";
import type { MinecraftActionBotView } from "./bot.ts";
import type {
  MinecraftActionAttribution,
  MinecraftActionEffectAccounting,
  MinecraftActionObservedOutcome,
  MinecraftActionResourceChange,
  MinecraftActionSdkOutcome,
  MinecraftActionStatus,
  MinecraftActionType,
  MinecraftControlKey,
  MinecraftControlLeaseReport,
  MinecraftExpectedEffect,
  MinecraftObservedEffect,
  MinecraftWaypointProgress,
} from "./types.ts";

export type MinecraftActionAbortCause =
  | "aborted"
  | "timeout"
  | "shutdown"
  | "connection_lost"
  | "environment_changed";

export class MinecraftActionRejection extends Error {
  readonly stopReason: string;

  constructor(stopReason: string, message: string) {
    super(message);
    this.name = "MinecraftActionRejection";
    this.stopReason = stopReason;
  }
}

export class MinecraftActionInterruption extends Error {
  readonly cause: MinecraftActionAbortCause;

  constructor(cause: MinecraftActionAbortCause, message: string) {
    super(message);
    this.name = "MinecraftActionInterruption";
    this.cause = cause;
  }
}

export interface MinecraftControlLease {
  readonly keys: readonly MinecraftControlKey[];
  release(): MinecraftControlLeaseReport;
}

export interface MinecraftActionExecution {
  readonly actionId: string;
  readonly actionType: MinecraftActionType;
  readonly bot: MinecraftActionBotView;
  readonly signal: AbortSignal;
  readonly deadline: number;
  now(): number;
  markStarted(): void;
  abortCause(): MinecraftActionAbortCause | null;
  checkContext(): void;
  sleep(ms: number): Promise<void>;
  /** Presses the new keys and takes over cleanup of any keys in the previous lease. */
  acquireControls(keys: readonly MinecraftControlKey[], previous?: MinecraftControlLease): MinecraftControlLease;
  /**
   * Runs a side-effecting SDK call in this action's write-permit context.
   * The write seam drops packets from a permit revoked by cancellation.
   */
  runSdk<T>(task: () => T, operation?: "open_window" | "look" | "hotbar_select"): T;
  /**
   * Runs bounded cancellation cleanup that may still need to write. Only the
   * listed packet names are admitted, only for this action and connection.
   */
  runCleanup<T>(packets: readonly string[], task: () => T): T;
}

export interface MinecraftActionOutcome {
  readonly status: Exclude<MinecraftActionStatus, "rejected">;
  readonly sdkOutcome: MinecraftActionSdkOutcome;
  readonly observedOutcome: MinecraftActionObservedOutcome;
  readonly stopReason: string | null;
  readonly expectedEffects: readonly MinecraftExpectedEffect[];
  readonly observedEffects: readonly MinecraftObservedEffect[];
  readonly effectsKnown: boolean;
  readonly attribution: MinecraftActionAttribution;
  readonly evidenceRefs: readonly string[];
  readonly resourceChanges?: readonly MinecraftActionResourceChange[];
  readonly controlState?: MinecraftControlLeaseReport | null;
  readonly window?: MinecraftWindowEvidence | null;
  readonly effectAccounting?: MinecraftActionEffectAccounting;
  readonly waypointProgress?: MinecraftWaypointProgress;
  readonly sentMessage?: string;
  readonly diagnostics?: readonly string[];
  readonly summary: string;
}

export type MinecraftActionExecutor = (
  execution: MinecraftActionExecution
) => Promise<MinecraftActionOutcome>;
