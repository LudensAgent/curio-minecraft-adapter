/**
 * B05 action runtime: admission, one-at-a-time ownership, bounded
 * cancellation, control leases, evidence assembly and diagnostics.
 *
 * The runtime never exposes the SDK bot. It is the single place that decides
 * whether a requested operation may start, and the single place that turns a
 * primitive's observations into a short-lived action receipt.
 */

import type { MinecraftObservationSnapshot } from "../perception/snapshot.ts";
import type { MinecraftRawEvent } from "../events/source.ts";
import type { MinecraftActionBotView } from "./bot.ts";
import { createShieldGuard } from "./shield-guard.ts";
import { createDeflectGuard } from "./deflect-guard.ts";
import { createFloatGuard } from "./float-guard.ts";
import { executeFishCast } from "./fishing.ts";
import { executeRetreatStride } from "./retreat-stride.ts";
import { executeSteerVehicle } from "./vehicle-drive.ts";
import {
  executeChatSend,
  executeClimbSegment,
  executeDismount,
  executeEquip,
  executeHitEntity,
  executeInteract,
  executeJumpTo,
  executeLook,
  executeMineCell,
  executeMoveStep,
  executePillarStep,
  executePlaceCell,
  executePressKeys,
  executeRespawn,
  executeUseItem,
  executeUseItemHold,
  executeWalkWaypoints,
} from "./primitives.ts";
import { describeError } from "./targets.ts";
import type { MinecraftWindowContext } from "../inventory/window.ts";
import type { MinecraftContainerFactSink } from "../inventory/operations.ts";
import {
  defaultBrewingActionTimeoutMs,
  defaultFurnaceActionTimeoutMs,
  executeAnvil,
  executeBrewing,
  executeCraft,
  executeEnchant,
  executeFurnace,
  executeMerge,
  executeRepairItems,
  executeToss,
  executeTrade,
  executeTransfer,
  executeWindowClick,
} from "../inventory/operations.ts";
import {
  createActionWritePermitScope,
  type MinecraftActionWriteContext,
  type MinecraftActionWritePermit,
} from "./permits.ts";
import {
  MinecraftActionInterruption,
  MinecraftActionRejection,
  type MinecraftActionAbortCause,
  type MinecraftActionExecution,
  type MinecraftActionExecutor,
  type MinecraftActionOutcome,
  type MinecraftControlLease,
} from "./execution.ts";
import type {
  MinecraftActionDiagnostic,
  MinecraftActionPort,
  MinecraftActionResult,
  MinecraftActionStatus,
  MinecraftActionType,
  MinecraftAnvilActionRequest,
  MinecraftBrewingActionRequest,
  MinecraftChatSendActionRequest,
  MinecraftClimbSegmentActionRequest,
  MinecraftControlKey,
  MinecraftControlLeaseReport,
  MinecraftCraftActionRequest,
  MinecraftEnchantActionRequest,
  MinecraftFurnaceActionRequest,
  MinecraftJumpToActionRequest,
  MinecraftMergeActionRequest,
  MinecraftRepairItemsActionRequest,
  MinecraftRespawnActionRequest,
  MinecraftTossActionRequest,
  MinecraftTradeActionRequest,
  MinecraftTransferActionRequest,
  MinecraftWindowClickActionRequest,
} from "./types.ts";

export type MinecraftOwnerState = "idle" | "starting" | "ready" | "closing" | "ended";

export interface MinecraftActionContext {
  readonly state: MinecraftOwnerState;
  readonly connectionToken: object | null;
  readonly bot: MinecraftActionBotView | null;
  readonly sourceEpoch: number;
  readonly environmentRevision: string;
  readonly dimension: string;
  readonly worldIdentity: string;
  readonly worldGeneration: string;
}

export interface MinecraftActionRunRequest {
  readonly actionType: MinecraftActionType;
  readonly target: Readonly<Record<string, unknown>> | null;
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface MinecraftActionRuntimeOptions {
  readonly adapterId: string;
  readonly ownerId: string;
  readonly now: () => number;
  readonly readContext: () => MinecraftActionContext;
  readonly isCurrent: (
    context: MinecraftActionContext,
    actionType?: MinecraftActionType
  ) => boolean;
  readonly captureSnapshot: () => MinecraftObservationSnapshot;
  readonly subscribeEvents: (
    listener: (event: MinecraftRawEvent) => void
  ) => Promise<() => void>;
  /** B07: records the container contents observed by a window transaction. */
  readonly recordContainerFact?: MinecraftContainerFactSink;
  /**
   * Automatically close an open container window with an empty cursor after
   * this many milliseconds of idle time (no active action). Set to `0` to
   * disable idle auto-close. Defaults to 4000ms.
   */
  readonly idleWindowCloseMs?: number;
}

export interface MinecraftActionRuntime {
  readonly port: MinecraftActionPort;
  jumpTo?(request: MinecraftJumpToActionRequest): Promise<MinecraftActionResult>;
  climbSegment?(request: MinecraftClimbSegmentActionRequest): Promise<MinecraftActionResult>;
  run(
    request: MinecraftActionRunRequest,
    execute: MinecraftActionExecutor
  ): Promise<MinecraftActionResult>;
  /** Stops an in-flight action and releases its controls synchronously. */
  abortActive(
    cause: MinecraftActionAbortCause,
    detail: string,
    options?: { readonly dimensionChanged?: boolean; readonly playerDied?: boolean }
  ): void;
  /** Rejects new actions and stops the current one. */
  stop(detail: string): void;
  diagnostics(): readonly MinecraftActionDiagnostic[];
  /** Includes server readbacks that run outside the action's SDK continuation. */
  isInventoryActionInFlight(): boolean;
  recordDiagnostic(diagnostic: Omit<MinecraftActionDiagnostic, "at">): void;
  /**
   * The write-permit context of the SDK continuation currently running, if
   * any. The connection write guard uses it to attribute a packet to the
   * action that initiated it.
   */
  writeContext(): MinecraftActionWriteContext | null;
}

const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_WINDOW_CLOSE_MS = 4_000;
const MAX_DIAGNOSTICS = 32;
const MAX_EVENT_REFS = 32;
const MAX_DIAGNOSTIC_TEXT = 512;

const INVENTORY_ACTIONS: ReadonlySet<MinecraftActionType> = new Set([
  "equip", "window_click", "inventory_transfer", "inventory_toss", "inventory_merge", "inventory_repair",
  "craft_recipe", "furnace_operate", "brewing_operate", "trade_offer", "anvil_operate", "enchant_operate",
]);

const HAND_ACTIONS: ReadonlySet<MinecraftActionType> = new Set([
  "hit_entity", "use_item", "use_item_hold", "mine_cell", "place_cell", "pillar_step", "interact",
  "inventory_toss", "respawn", "craft_recipe", "window_click",
]);

const LOCOMOTION_ACTIONS: ReadonlySet<MinecraftActionType> = new Set([
  "move_step", "retreat_stride", "jump_to", "climb_segment", "walk_waypoints", "pillar_step", "press_keys", "steer_vehicle", "dismount", "respawn",
]);

/**
 * Non-window actions that should automatically close a lingering container
 * window (when the cursor is empty) before executing so the player and any
 * observer HUD do not remain stuck inside a chest after organizing items.
 */
const AUTO_CLOSE_BEFORE_ACTIONS: ReadonlySet<MinecraftActionType> = new Set([
  "look",
  "press_keys",
  "move_step",
  "retreat_stride",
  "jump_to",
  "climb_segment",
  "walk_waypoints",
  "pillar_step",
  "hit_entity",
  "dismount",
  "respawn",
]);

function isWindowCursorEmpty(window: unknown): boolean {
  if (typeof window !== "object" || window === null) return true;
  const selected = (window as { readonly selectedItem?: unknown }).selectedItem;
  return selected === null || selected === undefined;
}

async function tryCloseIdleContainerWindow(
  bot: MinecraftActionBotView
): Promise<void> {
  const open = bot.currentWindow;
  if (open === null || open === undefined || !isWindowCursorEmpty(open)) return;
  try {
    if (typeof bot.closeWindow === "function") {
      await Promise.resolve(bot.closeWindow(open));
      if (
        typeof open === "object" &&
        open !== null &&
        "emit" in open &&
        typeof (open as { emit?: unknown }).emit === "function"
      ) {
        (open as { emit: (event: string) => unknown }).emit("close");
      }
    } else if (
      typeof open === "object" &&
      open !== null &&
      "close" in open &&
      typeof (open as { close?: unknown }).close === "function"
    ) {
      await Promise.resolve((open as { close: () => unknown }).close());
    }
  } catch {
    // Best-effort cleanup of an idle container window; never disrupt gameplay.
  }
}

function truncateText(value: string, max = MAX_DIAGNOSTIC_TEXT): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function resolveTimeout(requested: number | undefined): number | null {
  if (requested === undefined) return DEFAULT_TIMEOUT_MS;
  if (
    typeof requested !== "number" ||
    !Number.isFinite(requested) ||
    requested < 1 ||
    requested > MAX_TIMEOUT_MS
  ) {
    return null;
  }
  return Math.round(requested);
}

interface ActiveAction {
  readonly actionId: string;
  readonly actionType: MinecraftActionType;
  readonly controller: AbortController;
  readonly permit: MinecraftActionWritePermit;
  cause: MinecraftActionAbortCause | null;
  lease: MinecraftControlLease | null;
  environmentDiagnosticRecorded: boolean;
}

function createControlLease(
  bot: MinecraftActionBotView,
  keys: readonly MinecraftControlKey[],
  onDiagnostic: (key: MinecraftControlKey, error: unknown) => void
): MinecraftControlLease {
  let report: MinecraftControlLeaseReport | null = null;
  return Object.freeze({
    keys: Object.freeze([...keys]),
    release(): MinecraftControlLeaseReport {
      if (report !== null) return report;
      const unconfirmedKeys: MinecraftControlKey[] = [];
      for (const key of keys) {
        try {
          bot.setControlState?.(key, false);
          if (typeof bot.getControlState !== "function") {
            unconfirmedKeys.push(key);
            onDiagnostic(key, "control state has no readback");
          } else if (bot.getControlState(key) !== false) {
            unconfirmedKeys.push(key);
            onDiagnostic(key, "control state is still true after release");
          }
        } catch (error) {
          unconfirmedKeys.push(key);
          onDiagnostic(key, error);
        }
      }
      report = Object.freeze({
        keys: Object.freeze([...keys]),
        released: true,
        releaseConfirmed: unconfirmedKeys.length === 0,
        unconfirmedKeys: Object.freeze([...unconfirmedKeys]),
      });
      return report;
    },
  });
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new MinecraftActionInterruption("aborted", "the action was interrupted"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new MinecraftActionInterruption("aborted", "the action was interrupted"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

type RawOutcome =
  | { readonly kind: "rejected"; readonly error: MinecraftActionRejection }
  | { readonly kind: "interrupted"; readonly error: MinecraftActionInterruption }
  | { readonly kind: "failed"; readonly error: unknown }
  | { readonly kind: "outcome"; readonly outcome: MinecraftActionOutcome };

export function createMinecraftActionRuntime(
  options: MinecraftActionRuntimeOptions
): MinecraftActionRuntime {
  const diagnostics: MinecraftActionDiagnostic[] = [];
  const abortListeners = new Set<(cause: MinecraftActionAbortCause, detail: string) => void>();
  const permitScope = createActionWritePermitScope();
  const shield = createShieldGuard((actionId, error) => recordDiagnostic({
    kind: "control_release_unconfirmed", actionType: "shield_guard", actionId,
    detail: truncateText(`Failed to release sustained shield use: ${describeError(error)}`),
  }));
  const float = createFloatGuard((actionId, error) => recordDiagnostic({
    kind: "control_release_unconfirmed", actionType: "float_guard", actionId,
    detail: truncateText(`Failed to release sustained jump: ${describeError(error)}`),
  }));
  const deflect = createDeflectGuard((actionId, error) => recordDiagnostic({
    kind: "deflect_guard_error", actionType: "deflect_guard", actionId,
    detail: truncateText(`Deflection guard stopped on transport error: ${describeError(error)}`),
  }));
  const idleWindowCloseMs =
    options.idleWindowCloseMs ?? DEFAULT_IDLE_WINDOW_CLOSE_MS;
  let active: ActiveAction | null = null;
  const chatState: { lastSent: { message: string; at: number } | null } = { lastSent: null };
  let idleWindowTimer: NodeJS.Timeout | null = null;
  let stopping = false;
  let sequence = 0;

  function clearIdleWindowTimer(): void {
    if (idleWindowTimer !== null) {
      clearTimeout(idleWindowTimer);
      idleWindowTimer = null;
    }
  }

  function scheduleIdleWindowClose(): void {
    clearIdleWindowTimer();
    if (stopping || idleWindowCloseMs <= 0) return;
    const current = options.readContext();
    if (
      current.state !== "ready" ||
      current.bot === null ||
      current.bot.currentWindow === null ||
      current.bot.currentWindow === undefined ||
      !isWindowCursorEmpty(current.bot.currentWindow)
    ) {
      return;
    }
    idleWindowTimer = setTimeout(() => {
      idleWindowTimer = null;
      if (stopping || active !== null) return;
      const live = options.readContext();
      if (live.state !== "ready" || live.bot === null) return;
      void tryCloseIdleContainerWindow(live.bot);
    }, idleWindowCloseMs);
    idleWindowTimer.unref?.();
  }

  function recordDiagnostic(entry: Omit<MinecraftActionDiagnostic, "at">): void {
    diagnostics.push(Object.freeze({ at: options.now(), ...entry }));
    if (diagnostics.length > MAX_DIAGNOSTICS) {
      diagnostics.splice(0, diagnostics.length - MAX_DIAGNOSTICS);
    }
  }

  function nextActionId(context: MinecraftActionContext): string {
    sequence += 1;
    return `${options.adapterId}:${options.ownerId}:${context.sourceEpoch}:action:${sequence}`;
  }

  function baseReceipt(
    actionId: string,
    request: MinecraftActionRunRequest,
    context: MinecraftActionContext,
    status: MinecraftActionStatus,
    stopReason: string | null,
    summary: string
  ): MinecraftActionResult {
    return Object.freeze({
      actionId,
      actionType: request.actionType,
      status,
      acceptedAt: null,
      startedAt: null,
      returnedAt: options.now(),
      sourceEpoch: context.sourceEpoch,
      environmentRevision: context.environmentRevision,
      worldIdentity: context.worldIdentity,
      worldGeneration: context.worldGeneration,
      ownerId: options.ownerId,
      dimension: context.dimension,
      target: request.target === null ? null : Object.freeze({ ...request.target }),
      inputs: Object.freeze({ ...request.inputs }),
      sdkOutcome: "not_invoked",
      observedOutcome: "not_observed",
      stopReason,
      expectedEffects: Object.freeze([]),
      observedEffects: Object.freeze([]),
      effectsKnown: true,
      attribution: "not_observed",
      beforeCaptureId: null,
      afterCaptureId: null,
      sourceEventIds: Object.freeze([]),
      eventSequences: Object.freeze([]),
      evidenceRefs: Object.freeze([]),
      resourceChanges: Object.freeze([]),
      controlState: null,
      diagnostics: Object.freeze([]),
      summary,
    });
  }

  async function run(
    request: MinecraftActionRunRequest,
    execute: MinecraftActionExecutor
  ): Promise<MinecraftActionResult> {
    const contextAtCall = options.readContext();
    const actionId = nextActionId(contextAtCall);

    if (request.signal?.aborted) {
      return baseReceipt(
        actionId,
        request,
        contextAtCall,
        "cancelled",
        "aborted",
        `${request.actionType} was not started: the request was already aborted`
      );
    }

    const timeoutMs = resolveTimeout(request.timeoutMs);
    if (timeoutMs === null) {
      return baseReceipt(
        actionId,
        request,
        contextAtCall,
        "rejected",
        "invalid_input",
        `${request.actionType} rejected: timeoutMs must be between 1 and ${MAX_TIMEOUT_MS}`
      );
    }

    if (stopping) {
      return baseReceipt(
        actionId,
        request,
        contextAtCall,
        "rejected",
        "not_ready",
        `${request.actionType} rejected: the adapter is shutting down`
      );
    }

    const context = contextAtCall;
    const bot = context.bot;
    if (
      context.state !== "ready" ||
      bot === null ||
      context.connectionToken === null
    ) {
      return baseReceipt(
        actionId,
        request,
        contextAtCall,
        "rejected",
        "not_ready",
        `${request.actionType} rejected: the adapter is not ready`
      );
    }

    if (active !== null) {
      recordDiagnostic({
        kind: "concurrent_action_rejected",
        detail: truncateText(
          `${request.actionType} rejected while ${active.actionType} (${active.actionId}) was in flight`
        ),
        actionId,
        actionType: request.actionType,
      });
      return baseReceipt(
        actionId,
        request,
        contextAtCall,
        "rejected",
        "action_in_progress",
        `${request.actionType} rejected: another action is in progress`
      );
    }

    if (
      request.actionType !== "respawn" &&
      !(request.actionType === "deflect_guard" && request.inputs.state === "release") &&
      (bot.isAlive === false ||
        (typeof bot.health === "number" &&
          Number.isFinite(bot.health) &&
          bot.health <= 0))
    ) {
      return baseReceipt(
        actionId,
        request,
        contextAtCall,
        "rejected",
        "player_dead",
        `${request.actionType} rejected: player is dead (health=0); call player.respawn first`
      );
    }

    const acceptedAt = options.now();
    const controller = new AbortController();
    const action: ActiveAction = {
      actionId,
      actionType: request.actionType,
      controller,
      permit: permitScope.create(actionId, request.actionType),
      cause: null,
      lease: null,
      environmentDiagnosticRecorded: false,
    };
    active = action;
    clearIdleWindowTimer();

    let startedAt: number | null = null;
    let sdkInvoked = false;
    let beforeCapture: MinecraftObservationSnapshot | null = null;
    let afterCapture: MinecraftObservationSnapshot | null = null;
    let eventUnsubscribe: (() => void) | null = null;
    let timeoutTimer: NodeJS.Timeout | null = null;
    const events: MinecraftRawEvent[] = [];
    let raw: RawOutcome;

    function abort(cause: MinecraftActionAbortCause, detail: string): void {
      if (controller.signal.aborted) return;
      action.cause = cause;
      // Revoke before releasing controls or resolving the caller's promise:
      // an SDK continuation resumed after this point may no longer write.
      action.permit.revoke();
      action.lease?.release();
      controller.abort(new Error(detail));
    }

    const requestAbort = (): void => abort("aborted", "request signal aborted");
    const ownerAbort = (cause: MinecraftActionAbortCause, detail: string): void =>
      abort(cause, detail);
    abortListeners.add(ownerAbort);

    try {
      beforeCapture = options.captureSnapshot();
      eventUnsubscribe = await options.subscribeEvents((event) => {
        if (events.length < MAX_EVENT_REFS) events.push(event);
      });
      if (request.signal?.aborted) requestAbort();
      request.signal?.addEventListener("abort", requestAbort, { once: true });
      timeoutTimer = setTimeout(() => abort("timeout", "action timeout"), timeoutMs);

      const deadline = options.now() + timeoutMs;
      const execution: MinecraftActionExecution = Object.freeze({
        actionId,
        actionType: request.actionType,
        bot,
        signal: controller.signal,
        deadline,
        now: options.now,
        markStarted(): void {
          if (startedAt === null) startedAt = options.now();
        },
        abortCause: () => action.cause,
        checkContext(): void {
          if (!options.isCurrent(context, request.actionType)) {
            if (!action.environmentDiagnosticRecorded) {
              action.environmentDiagnosticRecorded = true;
              recordDiagnostic({
                kind: "environment_changed_during_action",
                detail: truncateText(
                  "connection or environment changed during the action"
                ),
                actionId,
                actionType: request.actionType,
              });
            }
            abort("environment_changed", "connection or environment changed during the action");
            throw new MinecraftActionInterruption(
              "environment_changed",
              "the connection or environment changed during the action"
            );
          }
        },
        sleep(ms: number): Promise<void> {
          return sleepWithSignal(ms, controller.signal);
        },
        runSdk<T>(task: () => T, operation?: Parameters<MinecraftActionExecution["runSdk"]>[1]): T {
          sdkInvoked = true;
          if (LOCOMOTION_ACTIONS.has(request.actionType) ||
              (request.actionType === "float_guard" && request.inputs.state === "hold")) {
            float.supersede();
          }
          const releasesForEquip = request.actionType === "equip" &&
            (request.inputs.destination === "off-hand" ||
              (request.inputs.destination === "hand" &&
                !(operation === "hotbar_select" && shield.hand === "off-hand")));
          // Release on the first actual hand operation. Input refusals and movement retain the posture.
          if (operation !== "look" && (
            HAND_ACTIONS.has(request.actionType) || operation === "open_window" || releasesForEquip ||
            (request.actionType === "shield_guard" && request.inputs.state === "raise")
          )) {
            shield.release();
          }
          return action.permit.run(task);
        },
        runCleanup<T>(packets: readonly string[], task: () => T): T {
          return action.permit.runCleanup(packets, task);
        },
        acquireControls(keys: readonly MinecraftControlKey[], previous?: MinecraftControlLease): MinecraftControlLease {
          const ownedKeys = previous ? [...previous.keys, ...keys] : keys;
          const lease = createControlLease(bot, ownedKeys, (key, error) => {
            recordDiagnostic({
              kind: "control_release_unconfirmed",
              detail: truncateText(`failed to release control ${key}: ${describeError(error)}`),
              actionId,
              actionType: request.actionType,
            });
          });
          if (typeof bot.setControlState !== "function") {
            throw new MinecraftActionRejection(
              "unsupported",
              "the transport does not support control states"
            );
          }
          // pressKeys enters the SDK through the control lease without a runSdk call.
          if (request.actionType === "press_keys") float.supersede();
          // Assign the lease before pressing so a failure part-way through the
          // key list still releases the keys already pressed.
          action.lease = lease;
          try {
            for (const key of keys) bot.setControlState(key, true);
          } catch (error) {
            lease.release();
            throw error;
          }
          return lease;
        },
      });

      try {
        if (
          AUTO_CLOSE_BEFORE_ACTIONS.has(request.actionType) &&
          bot.currentWindow !== null &&
          bot.currentWindow !== undefined &&
          isWindowCursorEmpty(bot.currentWindow)
        ) {
          await action.permit.runCleanup(["close_window"], () =>
            tryCloseIdleContainerWindow(bot)
          );
        }
        raw = { kind: "outcome", outcome: await execute(execution) };
      } catch (error) {
        raw =
          error instanceof MinecraftActionRejection
            ? { kind: "rejected", error }
            : error instanceof MinecraftActionInterruption
              ? { kind: "interrupted", error }
              : { kind: "failed", error };
      }
    } catch (error) {
      raw =
        error instanceof MinecraftActionRejection
          ? { kind: "rejected", error }
          : error instanceof MinecraftActionInterruption
            ? { kind: "interrupted", error }
            : { kind: "failed", error };
    } finally {
      abortListeners.delete(ownerAbort);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      request.signal?.removeEventListener("abort", requestAbort);
      try {
        afterCapture = options.captureSnapshot();
      } catch {
        afterCapture = null;
      }
      try {
        eventUnsubscribe?.();
      } catch {
        // Unsubscribe is idempotent and diagnostic-only here.
      }
      // Revoke before returning the receipt so a late SDK continuation can
      // neither write nor borrow the next action's permission.
      action.permit.revoke();
      action.lease?.release();
      active = null;
      scheduleIdleWindowClose();
    }

    const evidenceRefs = (extra: readonly string[] = []): string[] => {
      const refs: string[] = [];
      if (beforeCapture) refs.push(`capture:${beforeCapture.captureId}`);
      if (afterCapture) refs.push(`capture:${afterCapture.captureId}`);
      for (const event of events) refs.push(`event:${event.sourceEventId}`);
      for (const ref of extra) refs.push(ref);
      return refs;
    };

    const captureIds = {
      beforeCaptureId: beforeCapture?.captureId ?? null,
      afterCaptureId: afterCapture?.captureId ?? null,
    };

    switch (raw.kind) {
      case "rejected": {
        // A rejection after an SDK call was actually invoked is not a pure
        // pre-dispatch refusal: the call may already have written. A
        // validation rejection before any runSdk call is still a definite
        // zero-effect rejection even when markStarted() ran earlier.
        const started = sdkInvoked;
        return Object.freeze({
          ...baseReceipt(
            actionId,
            request,
            context,
            started ? "unknown" : "rejected",
            raw.error.stopReason,
            truncateText(raw.error.message)
          ),
          // Chat refusals before dispatch are reported as unaccepted requests.
          acceptedAt: request.actionType === "chat_send" && !started ? null : acceptedAt,
          startedAt,
          ...(started
            ? {
                sdkOutcome: "unknown" as const,
                observedOutcome: "unknown" as const,
                effectsKnown: false,
                attribution: "unknown" as const,
                diagnostics: Object.freeze([
                  `the action stopped after a side effect had started (${raw.error.stopReason})`,
                ]),
              }
            : {}),
          ...captureIds,
          sourceEventIds: Object.freeze(events.map((event) => event.sourceEventId)),
          eventSequences: Object.freeze(events.map((event) => event.sequence)),
          evidenceRefs: Object.freeze(evidenceRefs()),
        });
      }
      case "interrupted": {
        const started = startedAt !== null;
        return Object.freeze({
          ...baseReceipt(
            actionId,
            request,
            context,
            started ? "unknown" : "cancelled",
            raw.error.cause,
            `${request.actionType} was interrupted (${raw.error.cause}); the game effect can be unconfirmed`
          ),
          acceptedAt,
          startedAt,
          observedOutcome: "unknown",
          sdkOutcome: started ? "unknown" : "not_invoked",
          effectsKnown: !started,
          attribution: "unknown",
          ...captureIds,
          sourceEventIds: Object.freeze(events.map((event) => event.sourceEventId)),
          eventSequences: Object.freeze(events.map((event) => event.sequence)),
          evidenceRefs: Object.freeze(evidenceRefs()),
          controlState: action.lease?.release() ?? null,
        });
      }
      case "failed": {
        const started = startedAt !== null;
        return Object.freeze({
          ...baseReceipt(
            actionId,
            request,
            context,
            started ? "unknown" : "failed",
            "sdk_error",
            truncateText(`${request.actionType} failed: ${describeError(raw.error)}`)
          ),
          acceptedAt,
          startedAt,
          sdkOutcome: started ? "threw" : "not_invoked",
          observedOutcome: "unknown",
          effectsKnown: !started,
          attribution: "unknown",
          ...captureIds,
          sourceEventIds: Object.freeze(events.map((event) => event.sourceEventId)),
          eventSequences: Object.freeze(events.map((event) => event.sequence)),
          evidenceRefs: Object.freeze(evidenceRefs()),
          controlState: action.lease?.release() ?? null,
        });
      }
      case "outcome": {
        const outcome = raw.outcome;
        const release = outcome.controlState ?? action.lease?.release() ?? null;
        const releaseUnconfirmed = release !== null && !release.releaseConfirmed;
        const status: MinecraftActionStatus = releaseUnconfirmed ? "unknown" : outcome.status;
        const stopReason = releaseUnconfirmed
          ? "control_release_unconfirmed"
          : outcome.stopReason;
        const receiptDiagnostics = [...(outcome.diagnostics ?? [])];
        if (releaseUnconfirmed && release) {
          receiptDiagnostics.push(
            `control release unconfirmed: ${release.unconfirmedKeys.join(", ")}`
          );
        }
        return Object.freeze({
          ...baseReceipt(actionId, request, context, status, stopReason, outcome.summary),
          acceptedAt,
          startedAt,
          sdkOutcome: outcome.sdkOutcome,
          observedOutcome: outcome.observedOutcome,
          expectedEffects: outcome.expectedEffects,
          observedEffects: outcome.observedEffects,
          effectsKnown: releaseUnconfirmed ? false : outcome.effectsKnown,
          attribution: outcome.attribution,
          ...captureIds,
          sourceEventIds: Object.freeze(events.map((event) => event.sourceEventId)),
          eventSequences: Object.freeze(events.map((event) => event.sequence)),
          evidenceRefs: Object.freeze(evidenceRefs(outcome.evidenceRefs)),
          resourceChanges: Object.freeze([...(outcome.resourceChanges ?? [])]),
          controlState: release,
          ...(outcome.window === undefined ? {} : { window: outcome.window }),
          ...(outcome.effectAccounting === undefined
            ? {}
            : { effectAccounting: outcome.effectAccounting }),
          ...(outcome.waypointProgress === undefined
            ? {}
            : { waypointProgress: outcome.waypointProgress }),
          ...(outcome.sentMessage === undefined ? {} : { sentMessage: outcome.sentMessage }),
          diagnostics: Object.freeze(receiptDiagnostics),
        });
      }
    }
  }

  function abortActive(
    cause: MinecraftActionAbortCause,
    detail: string,
    abortOptions?: { readonly dimensionChanged?: boolean; readonly playerDied?: boolean }
  ): void {
    shield.cancel();
    float.cancel();
    deflect.reset(abortOptions?.playerDied === true ? "dead" : "scope_changed");
    if (cause === "shutdown" || cause === "environment_changed") {
      clearIdleWindowTimer();
    }
    if (active === null) return;
    if (abortOptions?.dimensionChanged === true && active.actionType === "respawn") {
      return;
    }
    if (cause === "environment_changed" && !active.environmentDiagnosticRecorded) {
      active.environmentDiagnosticRecorded = true;
      recordDiagnostic({
        kind: "environment_changed_during_action",
        detail: truncateText(detail),
        actionId: active.actionId,
        actionType: active.actionType,
      });
    }
    for (const listener of [...abortListeners]) {
      try {
        listener(cause, detail);
      } catch {
        // A diagnostic observer must not break shutdown.
      }
    }
  }

  function stop(detail: string): void {
    stopping = true;
    clearIdleWindowTimer();
    abortActive("shutdown", detail);
  }

  function windowContext(): MinecraftWindowContext {
    const context = options.readContext();
    return {
      ownerId: options.ownerId,
      sourceEpoch: context.sourceEpoch,
      dimension: context.dimension,
      environmentRevision: context.environmentRevision,
      worldIdentity: context.worldIdentity,
      worldGeneration: context.worldGeneration,
    };
  }

  const recordFact = options.recordContainerFact;

  function requestFor(
    actionType: MinecraftActionType,
    target: Readonly<Record<string, unknown>> | null,
    inputs: Readonly<Record<string, unknown>>,
    request: { readonly timeoutMs?: number; readonly signal?: AbortSignal }
  ): MinecraftActionRunRequest {
    return {
      actionType,
      target,
      inputs,
      ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    };
  }

  const jumpTo = (request: MinecraftJumpToActionRequest) =>
    run(
      requestFor(
        "jump_to",
        { position: request.target },
        { kind: request.kind },
        { ...request, timeoutMs: request.timeoutMs ?? 2_500 }
      ),
      (execution) => executeJumpTo(execution, request)
    );
  const climbSegment = (request: MinecraftClimbSegmentActionRequest) =>
    run(
      requestFor(
        "climb_segment",
        { position: request.target },
        {
          ...(request.waypoints === undefined ? {} : { waypoints: request.waypoints }),
        },
        { ...request, timeoutMs: request.timeoutMs ?? 6_000 }
      ),
      (execution) => executeClimbSegment(execution, request)
    );

  const portShape: MinecraftActionPort = {
    jumpTo,
    climbSegment,
    get deflecting() { return deflect.deflecting; },
    deflectGuard: (request) => run(
      requestFor("deflect_guard", { kind: "self" }, {
        state: request.state, maxDurationMs: request.maxDurationMs, aimMode: request.aimMode,
        returnTargetEntityId: request.returnTargetEntityId, maxDeflections: request.maxDeflections,
        minHealth: request.minHealth, maxInterceptDistance: request.maxInterceptDistance,
      }, request),
      (execution) => deflect.execute(execution, request)
    ),
    get floating() { return float.floating; },
    floatGuard: (request) => run(
      requestFor("float_guard", { kind: "self" }, {
        state: request.state, maxDurationMs: request.maxDurationMs,
      }, request),
      (execution) => float.execute(execution, request)
    ),
    get blocking() { return shield.blocking; },
    shieldGuard: (request) => run(
      requestFor("shield_guard", { kind: "self" }, {
        state: request.state, hand: request.hand, inventorySlot: request.inventorySlot, maxDurationMs: request.maxDurationMs,
      }, request),
      (execution) => shield.execute(execution, request)
    ),
    look: (request) =>
      run(
        requestFor(
          "look",
          null,
          {
            ...(request.yaw === undefined ? {} : { yaw: request.yaw }),
            ...(request.direction === undefined ? {} : { direction: request.direction }),
            ...(request.target === undefined ? {} : { target: request.target }),
            ...(request.pitch === undefined ? {} : { pitch: request.pitch }),
          },
          request
        ),
        (execution) => executeLook(execution, request)
      ),
    pressKeys: (request) =>
      run(
        requestFor(
          "press_keys",
          null,
          { keys: request.keys, durationMs: request.durationMs },
          request
        ),
        (execution) => executePressKeys(execution, request)
      ),
    moveStep: (request) =>
      run(
        requestFor(
          "move_step",
          null,
          {
            direction: request.direction,
            distance: request.distance,
            maxDurationMs: request.maxDurationMs,
          },
          request
        ),
        (execution) => executeMoveStep(execution, request)
      ),
    retreatStride: (request) =>
      run(
        requestFor(
          "retreat_stride",
          request.fromEntityId === undefined ? null : { fromEntityId: request.fromEntityId },
          {
            fromEntityId: request.fromEntityId,
            fromPosition: request.fromPosition,
            distance: request.distance,
            maxDurationMs: request.maxDurationMs,
            sprint: request.sprint,
          },
          request.timeoutMs === undefined && Number.isFinite(request.maxDurationMs)
            ? { ...request, timeoutMs: Math.min(20_000, Math.max(1_000, Math.round(request.maxDurationMs) + 3_000)) }
            : request
        ),
        (execution) => executeRetreatStride(execution, request)
      ),
    walkWaypoints: (request) =>
      run(
        requestFor(
          "walk_waypoints",
          null,
          {
            waypoints: request.waypoints,
            maxDurationMs: request.maxDurationMs,
          },
          request
        ),
        (execution) => executeWalkWaypoints(execution, request)
      ),
    mineCell: (request) =>
      run(
        requestFor(
          "mine_cell",
          { position: request.position },
          {
            position: request.position,
            expectedBlock: request.expectedBlock,
            expectedStateId: request.expectedStateId,
            tool: request.tool,
          },
          request
        ),
        (execution) => executeMineCell(execution, request)
      ),
    placeCell: (request) =>
      run(
        requestFor(
          "place_cell",
          { position: request.position, support: request.support, face: request.face },
          {
            position: request.position,
            support: request.support,
            face: request.face,
            item: request.item,
            inventorySlot: request.inventorySlot,
            expectedPlacedBlock: request.expectedPlacedBlock,
          },
          request
        ),
        (execution) => executePlaceCell(execution, request)
      ),
    pillarStep: (request) =>
      run(
        requestFor(
          "pillar_step",
          null,
          {
            item: request.item,
            inventorySlot: request.inventorySlot,
          },
          request
        ),
        (execution) => executePillarStep(execution, request)
      ),
    interact: (request) =>
      run(
        requestFor(
          "interact",
          request.target.kind === "block"
            ? { kind: "block", position: request.target.position }
            : { kind: "entity", entityId: request.target.entityId },
          { target: request.target, item: request.item, inventorySlot: request.inventorySlot },
          request
        ),
        (execution) => executeInteract(execution, request, windowContext(), recordFact)
      ),
    useItem: (request) =>
      run(
        requestFor(
          "use_item",
          request.target.kind === "block"
            ? { kind: "block", position: request.target.position }
            : { kind: "self" },
          { item: request.item, inventorySlot: request.inventorySlot, target: request.target },
          request
        ),
        (execution) => executeUseItem(execution, request)
      ),
    useItemHold: (request) =>
      run(
        requestFor(
          "use_item_hold",
          null,
          {
            item: request.item,
            inventorySlot: request.inventorySlot,
            durationMs: request.durationMs,
          },
          request
        ),
        (execution) => executeUseItemHold(execution, request)
      ),
    fishCast: (request) =>
      run(
        requestFor(
          "fish_cast",
          null,
          {
            maxWaitMs: request.maxWaitMs,
            inventorySlot: request.inventorySlot,
          },
          request
        ),
        (execution) => executeFishCast(execution, request)
      ),
    hitEntity: (request) =>
      run(
        requestFor(
          "hit_entity",
          { entityId: request.entityId },
          {
            entityId: request.entityId,
            expectedName: request.expectedName,
            ...(request.preserveLook === undefined ? {} : { preserveLook: request.preserveLook }),
          },
          request
        ),
        (execution) => executeHitEntity(execution, request)
      ),
    equip: (request) =>
      run(
        requestFor(
          "equip",
          { destination: request.destination },
          {
            item: request.item,
            destination: request.destination,
            inventorySlot: request.inventorySlot,
          },
          request
        ),
        (execution) => executeEquip(execution, request)
      ),
    steerVehicle: (request) =>
      run(
        requestFor("steer_vehicle", null, {
          targetYaw: request.targetYaw,
          forward: request.forward,
          durationMs: request.durationMs,
        }, request),
        (execution) => executeSteerVehicle(execution, request)
      ),
    dismount: (request) =>
      run(
        requestFor("dismount", null, {}, request),
        (execution) => executeDismount(execution)
      ),
    respawn: (request: MinecraftRespawnActionRequest) =>
      run(
        requestFor("respawn", null, {}, request),
        (execution) => executeRespawn(execution)
      ),
    chatSend: ({ message, signal }: MinecraftChatSendActionRequest) =>
      run(
        requestFor("chat_send", null, {}, { signal }),
        (execution) => executeChatSend(execution, message, chatState)
      ),
    windowClick: (request: MinecraftWindowClickActionRequest) =>
      run(
        requestFor(
          "window_click",
          { slot: request.slot, button: request.button, mode: request.mode },
          { slot: request.slot, button: request.button, mode: request.mode },
          request
        ),
        (execution) => executeWindowClick(execution, request, windowContext(), recordFact)
      ),
    transfer: (request: MinecraftTransferActionRequest) =>
      run(
        requestFor(
          "inventory_transfer",
          { source: request.source, destination: request.destination },
          {
            source: request.source,
            destination: request.destination,
            count: request.count,
            item: request.item,
            container: request.container,
          },
          request
        ),
        (execution) =>
          executeTransfer(execution, request, windowContext(), recordFact)
      ),
    toss: (request: MinecraftTossActionRequest) =>
      run(
        requestFor(
          "inventory_toss",
          { slot: request.slot },
          { slot: request.slot, count: request.count, item: request.item },
          request
        ),
        (execution) => executeToss(execution, request, windowContext())
      ),
    merge: (request: MinecraftMergeActionRequest) =>
      run(
        requestFor(
          "inventory_merge",
          { destination: request.destination },
          {
            sources: request.sources,
            destination: request.destination,
            item: request.item,
            container: request.container,
          },
          request
        ),
        (execution) =>
          executeMerge(execution, request, windowContext(), recordFact)
      ),
    repair: (request: MinecraftRepairItemsActionRequest) =>
      run(
        requestFor(
          "inventory_repair",
          { firstSlot: request.firstSlot, secondSlot: request.secondSlot },
          {
            item: request.item,
            firstSlot: request.firstSlot,
            secondSlot: request.secondSlot,
            destination: request.destination,
            allowStripEnchantments: request.allowStripEnchantments,
          },
          request
        ),
        (execution) =>
          executeRepairItems(execution, request, windowContext())
      ),
    craft: (request: MinecraftCraftActionRequest) =>
      run(
        requestFor(
          "craft_recipe",
          request.table === undefined ? null : { position: request.table.position },
          {
            result: request.result,
            executions: request.executions,
            table: request.table,
            materials: request.materials,
            sourceSlots: request.sourceSlots,
            destination: request.destination,
          },
          request
        ),
        (execution) => executeCraft(execution, request, windowContext())
      ),
    furnace: (request: MinecraftFurnaceActionRequest) =>
      run(
        requestFor(
          "furnace_operate",
          { position: request.position },
          {
            position: request.position,
            expectedBlock: request.expectedBlock,
            steps: request.steps,
          },
          request.timeoutMs === undefined
            ? { ...request, timeoutMs: defaultFurnaceActionTimeoutMs(request) }
            : request
        ),
        (execution) =>
          executeFurnace(execution, request, windowContext(), recordFact)
      ),
    brewing: (request: MinecraftBrewingActionRequest) =>
      run(
        requestFor(
          "brewing_operate",
          { position: request.position },
          {
            position: request.position,
            expectedBlock: request.expectedBlock,
            steps: request.steps,
          },
          request.timeoutMs === undefined
            ? { ...request, timeoutMs: defaultBrewingActionTimeoutMs(request) }
            : request
        ),
        (execution) =>
          executeBrewing(execution, request, windowContext(), recordFact)
      ),
    trade: (request: MinecraftTradeActionRequest) =>
      run(
        requestFor(
          "trade_offer",
          { entityId: request.entityId },
          {
            entityId: request.entityId,
            offerIndex: request.offerIndex,
            times: request.times,
            expectedOffer: request.expectedOffer,
          },
          request
        ),
        (execution) => executeTrade(execution, request, windowContext())
      ),
    anvil: (request: MinecraftAnvilActionRequest) =>
      run(
        requestFor(
          "anvil_operate",
          { position: request.position },
          {
            position: request.position,
            expectedBlock: request.expectedBlock,
            input: request.input,
            second: request.second,
            rename: request.rename,
            destination: request.destination,
            previewOnly: request.previewOnly,
          },
          request
        ),
        (execution) => executeAnvil(execution, request, windowContext())
      ),
    enchant: (request: MinecraftEnchantActionRequest) =>
      run(
        requestFor(
          "enchant_operate",
          { position: request.position },
          {
            position: request.position,
            expectedBlock: request.expectedBlock,
            item: request.item,
            lapis: request.lapis,
            option: request.option,
            destination: request.destination,
            previewOnly: request.previewOnly,
          },
          request
        ),
        (execution) => executeEnchant(execution, request, windowContext())
      ),
  };
  const port = Object.freeze(portShape);

  return Object.freeze({
    port,
    jumpTo,
    climbSegment,
    run,
    abortActive,
    stop,
    diagnostics: () => Object.freeze([...diagnostics]),
    isInventoryActionInFlight: () => active !== null && INVENTORY_ACTIONS.has(active.actionType),
    recordDiagnostic,
    writeContext: () => permitScope.current(),
  });
}
