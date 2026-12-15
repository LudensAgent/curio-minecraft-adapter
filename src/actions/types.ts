/**
 * B05 action requests and receipts.
 *
 * These types are Adapter-private: they describe one bounded Minecraft
 * operation and its short-lived evidence. They are not the L4 operation
 * contract, do not carry an `operationId`, and are never persisted. B06 may
 * map an action receipt to a durable operation; B15 may register them as Base
 * implementations.
 */

import type { MinecraftBlockPosition } from "../perception/snapshot.ts";
import type { MinecraftActionVec3 } from "./bot.ts";
import type {
  MinecraftContainerTarget,
  MinecraftItemConstraint,
  MinecraftWindowEvidence,
  MinecraftWindowSlotRef,
} from "../inventory/types.ts";

export type MinecraftActionType =
  | "look"
  | "press_keys"
  | "move_step"
  | "retreat_stride"
  | "jump_to"
  | "climb_segment"
  | "walk_waypoints"
  | "mine_cell"
  | "place_cell"
  | "pillar_step"
  | "interact"
  | "use_item"
  | "use_item_hold"
  | "fish_cast"
  | "shield_guard"
  | "float_guard"
  | "deflect_guard"
  | "hit_entity"
  | "equip"
  | "steer_vehicle"
  | "dismount"
  | "respawn"
  | "chat_send"
  | "window_click"
  | "inventory_transfer"
  | "inventory_toss"
  | "inventory_merge"
  | "inventory_repair"
  | "craft_recipe"
  | "furnace_operate"
  | "brewing_operate"
  | "trade_offer"
  | "anvil_operate"
  | "enchant_operate"
  /** A B09/B10 capability operation projected into a B05-shaped receipt. */
  | "capability";

export type MinecraftActionStatus =
  | "completed"
  | "partial"
  | "rejected"
  | "failed"
  | "cancelled"
  | "unknown";

/** What the SDK call itself reported. Never a world-effect claim. */
export type MinecraftActionSdkOutcome = "not_invoked" | "returned" | "threw" | "unknown";

/** What the adapter could observe about the requested target effect. */
export type MinecraftActionObservedOutcome = "confirmed" | "not_observed" | "unknown";

/**
 * `exact_target_effect` means the SDK call was bound to the exact requested
 * target and the target was read back before and after while no other action
 * was in flight. It is an evidence chain, not a server-side causality proof.
 */
export type MinecraftActionAttribution =
  | "exact_target_effect"
  | "observed_but_unattributed"
  | "not_observed"
  | "unknown";

export type MinecraftControlKey =
  | "forward"
  | "back"
  | "left"
  | "right"
  | "jump"
  | "sprint"
  | "sneak";

export type MinecraftControlKeys = Partial<Record<MinecraftControlKey, boolean>>;

export type MinecraftMoveDirection = "N" | "NE" | "E" | "SE" | "S" | "SW" | "W" | "NW";

export type MinecraftBlockFace = "up" | "down" | "north" | "south" | "east" | "west";

export type MinecraftEquipmentDestination =
  | "hand"
  | "off-hand"
  | "head"
  | "torso"
  | "legs"
  | "feet";

export interface MinecraftActionRequestBase {
  /**
   * Bound on the whole operation. Each action validates its own upper bound.
   * Absent means the action's default bound.
   */
  readonly timeoutMs?: number;
  /** Request cancellation. It does not prove that the game action stopped. */
  readonly signal?: AbortSignal;
}

export interface MinecraftLookActionRequest extends MinecraftActionRequestBase {
  /** Mineflayer yaw in radians (0=N/-Z, +PI/2=W/-X, +-PI=S/+Z, -PI/2=E/+X). Supply exactly one of yaw, direction, or target. */
  readonly yaw?: number;
  /** Compass heading converted to Mineflayer yaw (N=-Z, E=+X, S=+Z, W=-X). Mutually exclusive with yaw and target. */
  readonly direction?: MinecraftMoveDirection;
  /** World point to aim at from current eye position; derives both yaw and pitch. Mutually exclusive with yaw, direction, and pitch. */
  readonly target?: MinecraftActionVec3;
  /** Mineflayer pitch in radians within [-PI/2, PI/2] (negative down, positive up). Defaults to 0 with yaw or direction; disallowed with target. */
  readonly pitch?: number;
}

export interface MinecraftPressKeysActionRequest extends MinecraftActionRequestBase {
  /** Only the fixed control allowlist. At least one key must be true. */
  readonly keys: MinecraftControlKeys;
  /** Hold duration in milliseconds, 50-10000. */
  readonly durationMs: number;
}

export interface MinecraftJumpToActionRequest extends MinecraftActionRequestBase {
  /** Feet position for the single, already selected landing. */
  readonly target: MinecraftActionVec3;
  readonly kind: "jump" | "step" | "drop";
}

export interface MinecraftClimbSegmentActionRequest extends MinecraftActionRequestBase {
  /** Feet position at the end of the delegated climbable segment. */
  readonly target: MinecraftActionVec3;
  /** Optional ordered climbable waypoints along a vertical segment. */
  readonly waypoints?: readonly MinecraftWalkWaypoint[];
}

export interface MinecraftMoveStepActionRequest extends MinecraftActionRequestBase {
  readonly direction: MinecraftMoveDirection;
  /** Horizontal distance in blocks, 0.25-8. */
  readonly distance: number;
  /** Permit jumps onto observed one-block steps. Defaults to false. */
  readonly allowStepUp?: boolean;
  /** Maximum control time, 100-5000 ms. Defaults to 3000. */
  readonly maxDurationMs?: number;
}

/**
 * Bounded continuous horizontal retreat away from a caller-supplied entity id
 * or position. Holds forward across smooth yaw steering and real 1.20.1
 * collision-shape terrain checks until target distance, time bound, stall,
 * blockage, death, or cancellation.
 */
export interface MinecraftRetreatStrideActionRequest extends MinecraftActionRequestBase {
  readonly fromEntityId?: number;
  readonly fromPosition?: MinecraftActionVec3;
  /** Target horizontal separation from origin in blocks, 2-24. */
  readonly distance: number;
  /** Maximum control time, 400-15000 ms. */
  readonly maxDurationMs: number;
  /** Whether to sprint on safe flat ground. Defaults to true. */
  readonly sprint?: boolean;
}

export interface MinecraftWalkWaypoint {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface MinecraftWaypointProgress {
  readonly reached: number;
  readonly total: number;
}

/**
 * A bounded walk through absolute feet waypoints. The body keeps
 * forward held across waypoints, re-aims at each one, and reports how many
 * measured checkpoints it actually reached.
 */
export interface MinecraftWalkWaypointsActionRequest extends MinecraftActionRequestBase {
  /** Absolute feet waypoints, 1-16. Each segment is level unless its elevation change is enabled. */
  readonly waypoints: readonly MinecraftWalkWaypoint[];
  /** Permit one-block elevation changes in the selected direction. Both default to false. */
  readonly allowStepUp?: boolean;
  readonly allowStepDown?: boolean;
  /** Maximum control time, 100-5000 ms. Defaults to 5000. */
  readonly maxDurationMs?: number;
}

/**
 * Internal rolling-window variant used by the navigation coordinator. Base
 * skills always send the base request.
 *
 * The provider may be called at action start and again while unread waypoints
 * remain; only one request is pending at a time. It returns the next
 * already-verified, same-height window, contiguous with the current endpoint,
 * 0.05-2 blocks per step and at most 16 waypoints. `null` (or a rejected call)
 * means no further verified window: the action completes the supplied list. A
 * malformed window stops the action with `next_window_invalid`; a window that
 * is not ready by the bounded wait stops with `next_window_not_ready` at the
 * last verified waypoint, with input stopped before the wait.
 */
export interface MinecraftWalkContinuationRequest extends MinecraftWalkWaypointsActionRequest {
  /**
   * When true, permits bounded 1-block step-down transitions along verified
   * solid supports without stopping forward momentum.
   */
  readonly allowStepDown?: boolean;
  /**
   * When true, permits bounded 1-block step-up transitions by pulsing `jump`
   * while keeping `forward` held along verified terrain stairs/slopes.
   */
  readonly allowStepUp?: boolean;
  readonly nextWindow?: () =>
    | Promise<readonly MinecraftWalkWaypoint[] | null>
    | readonly MinecraftWalkWaypoint[]
    | null;
}

export interface MinecraftToolSelection {
  readonly item: string;
  /** Exact inventory slot; when present the slot must contain the item. */
  readonly inventorySlot?: number;
}

export interface MinecraftMineCellActionRequest extends MinecraftActionRequestBase {
  /** Exact integer block position. */
  readonly position: MinecraftBlockPosition;
  /** When present the observed block must match this name before digging. */
  readonly expectedBlock?: string;
  /** When present the observed state id must match before digging. */
  readonly expectedStateId?: number;
  /**
   * Optional explicit tool. The adapter equips exactly this item; it never
   * chooses a tool. Without it the currently held item is used as-is.
   */
  readonly tool?: MinecraftToolSelection;
}

export interface MinecraftPlaceCellActionRequest extends MinecraftActionRequestBase {
  /** Exact destination cell (integer coordinates). */
  readonly position: MinecraftBlockPosition;
  readonly item: string;
  /** Exact inventory slot containing `item`; required to disambiguate stacks. */
  readonly inventorySlot?: number;
  /** Exact reference block the placed block is attached to; omit with `face` to use an observed adjacent solid face. */
  readonly support?: MinecraftBlockPosition;
  /** Face of `support` that touches `position`; omit with `support` to use an observed adjacent solid face. */
  readonly face?: MinecraftBlockFace;
  /** Allow a visible alternate attachment for face-invariant items if the supplied attachment fails precheck. */
  readonly allowAlternateSupportFace?: boolean;
  /** When present the readback must match this block name. */
  readonly expectedPlacedBlock?: string;
  /** When true, hold sneak for the duration of placement (released safely in finally) to prevent slipping off an edge. */
  readonly sneak?: boolean;
}

export interface MinecraftPillarStepActionRequest extends MinecraftActionRequestBase {
  /** Exact placeable block item name to place beneath the player's feet after jumping. */
  readonly item: string;
  /** Exact inventory slot containing `item`; optional unless disambiguating stacks. */
  readonly inventorySlot?: number;
}

export type MinecraftInteractTarget =
  | {
      readonly kind: "block";
      readonly position: MinecraftBlockPosition;
      readonly expectedBlock?: string;
    }
  | {
      readonly kind: "entity";
      readonly entityId: number;
      readonly expectedName?: string;
    };

export interface MinecraftInteractActionRequest extends MinecraftActionRequestBase {
  readonly target: MinecraftInteractTarget;
  /**
   * Explicit held item for the interaction. `null` requests an empty hand;
   * no implicit unequip or hotbar choice is performed outside this contract.
   */
  readonly item: string | null;
  /** Exact inventory slot containing `item`; required when `item` is set. */
  readonly inventorySlot?: number;
}

export type MinecraftUseItemTarget =
  | { readonly kind: "self" }
  | {
      readonly kind: "block";
      readonly position: MinecraftBlockPosition;
      readonly expectedBlock?: string;
      /** Optional block face to click when activating the block (defaults to transport default). */
      readonly face?: MinecraftBlockFace;
    };

export interface MinecraftUseItemActionRequest extends MinecraftActionRequestBase {
  readonly item: string;
  /** Exact inventory slot containing `item`; required to disambiguate stacks. */
  readonly inventorySlot?: number;
  readonly target: MinecraftUseItemTarget;
}

export type MinecraftUseHand = "main" | "off-hand";

export interface MinecraftUseItemHoldActionRequest extends MinecraftActionRequestBase {
  readonly item: string;
  /** Exact inventory slot containing `item`; required to disambiguate stacks. */
  readonly inventorySlot?: number;
  /**
   * Hand to activate (`"main"` or `"off-hand"`). When omitted, uses `"off-hand"`
   * if `inventorySlot === 45` or if `item` is currently in the off-hand slot and
   * not in the main hand; otherwise uses `"main"`.
   */
  readonly hand?: MinecraftUseHand;
  /** Continuous-use hold time in milliseconds, 50-30000. */
  readonly durationMs: number;
  /**
   * Adapter-internal re-aim hook invoked immediately before releasing a held
   * item (e.g. bow draw tracking). Internal to in-repo capabilities; never
   * exposed through public JSON schemas or base action templates.
   */
  readonly aimBeforeRelease?: () => { readonly yaw: number; readonly pitch: number } | null;
}

export interface MinecraftFishCastActionRequest extends MinecraftActionRequestBase {
  /** Maximum time to wait for an observed bite before reeling in (1000-60000 ms). */
  readonly maxWaitMs: number;
  /** Exact inventory slot containing `fishing_rod`, when specified. */
  readonly inventorySlot?: number;
}

export interface MinecraftShieldGuardActionRequest extends MinecraftActionRequestBase {
  readonly state: "raise" | "lower";
  readonly hand?: MinecraftUseHand;
  readonly inventorySlot?: number;
  readonly maxDurationMs?: number;
}

export interface MinecraftFloatGuardActionRequest {
  readonly state: "hold" | "release";
  readonly maxDurationMs?: number;
  readonly signal?: AbortSignal;
}

export interface MinecraftDeflectGuardActionRequest {
  readonly state: "hold" | "release";
  readonly maxDurationMs?: number;
  readonly aimMode?: "return_to_sender" | "away";
  readonly returnTargetEntityId?: number;
  readonly maxDeflections?: number;
  readonly minHealth?: number;
  readonly maxInterceptDistance?: number;
  readonly signal?: AbortSignal;
}

export interface MinecraftHitEntityActionRequest extends MinecraftActionRequestBase {
  readonly entityId: number;
  readonly expectedName?: string;
  /** Keep the current look vector when striking the entity. Defaults to false. */
  readonly preserveLook?: boolean;
}

export interface MinecraftEquipActionRequest extends MinecraftActionRequestBase {
  readonly item: string;
  readonly destination: MinecraftEquipmentDestination;
  readonly inventorySlot?: number;
}

export interface MinecraftSteerVehicleActionRequest extends MinecraftActionRequestBase {
  /** Target heading in Mineflayer radians. */
  readonly targetYaw: number;
  readonly forward: boolean;
  readonly durationMs: number;
}

export interface MinecraftDismountActionRequest extends MinecraftActionRequestBase {}

export interface MinecraftWindowClickActionRequest extends MinecraftActionRequestBase {
  readonly slot: MinecraftWindowSlotRef;
  readonly button: 0 | 1;
  readonly mode: 0 | 1 | 2 | 3 | 4;
  /** When present the slot must hold this identity before the click. */
  readonly expectedItem?: MinecraftItemConstraint;
}

export interface MinecraftTransferActionRequest extends MinecraftActionRequestBase {
  readonly source: MinecraftWindowSlotRef;
  readonly destination: MinecraftWindowSlotRef;
  /** Exact number of items to move; never "as many as possible". */
  readonly count: number;
  readonly item?: MinecraftItemConstraint;
  /** Open this exact container first as part of the transaction. */
  readonly container?: MinecraftContainerTarget;
  /** Where to return an unfinished cursor; defaults to the source slot. */
  readonly cursorReturnSlot?: MinecraftWindowSlotRef;
  /** Request closing the container at the end; the residue is reported. */
  readonly closeContainer?: boolean;
}

export interface MinecraftTossActionRequest extends MinecraftActionRequestBase {
  readonly slot: MinecraftWindowSlotRef;
  readonly count: number;
  readonly item?: MinecraftItemConstraint;
}

export interface MinecraftMergeActionRequest extends MinecraftActionRequestBase {
  /** Explicit source slots; the adapter never scans the whole inventory. */
  readonly sources: readonly MinecraftWindowSlotRef[];
  readonly destination: MinecraftWindowSlotRef;
  readonly item: MinecraftItemConstraint;
  readonly container?: MinecraftContainerTarget;
  readonly closeContainer?: boolean;
}

export interface MinecraftRepairItemsActionRequest extends MinecraftActionRequestBase {
  /** Exact damageable item name held in both input slots (e.g. stone_pickaxe). */
  readonly item: string;
  /** First player inventory slot (9..45). */
  readonly firstSlot: MinecraftWindowSlotRef;
  /** Second distinct player inventory slot (9..45). */
  readonly secondSlot: MinecraftWindowSlotRef;
  /** Optional player inventory destination slot (9..44); defaults to firstSlot (or secondSlot if firstSlot is 45). */
  readonly destination?: MinecraftWindowSlotRef;
  /** Must be explicitly true to allow 2x2 crafting repair when either item has enchantments (which are stripped). */
  readonly allowStripEnchantments?: boolean;
}

export type MinecraftFurnaceStep =
  | {
      readonly kind: "put_input" | "put_fuel";
      /** Exact source slot; omitted selects the first player inventory slot (9..44) matching `item`. */
      readonly source?: MinecraftWindowSlotRef;
      readonly count: number;
      readonly item: MinecraftItemConstraint;
    }
  | {
      readonly kind: "wait_output";
      /** Optional expected output item; omitted waits for any item in the output slot. */
      readonly item?: MinecraftItemConstraint;
      readonly count?: number;
      readonly timeoutMs?: number;
    }
  | {
      readonly kind: "take_output" | "take_input" | "take_fuel";
      /** Destination slot; omitted selects the first stackable or empty player inventory slot (9..44). */
      readonly destination?: MinecraftWindowSlotRef;
      /** Exact count to take; omitted takes the full currently observed stack. */
      readonly count?: number;
      readonly item?: MinecraftItemConstraint;
    };

export interface MinecraftFurnaceActionRequest extends MinecraftActionRequestBase {
  readonly position: MinecraftBlockPosition;
  readonly expectedBlock?: "furnace" | "blast_furnace" | "smoker";
  readonly steps: readonly MinecraftFurnaceStep[];
  readonly closeContainer?: boolean;
}

export type MinecraftBrewingStep =
  | {
      readonly kind: "inspect";
    }
  | {
      readonly kind: "put_fuel" | "put_ingredient";
      /** Exact source slot; omitted selects the first player inventory slot (9..44) matching `item`. */
      readonly source?: MinecraftWindowSlotRef;
      readonly count: number;
      readonly item: MinecraftItemConstraint;
    }
  | {
      readonly kind: "put_bottle";
      /** Exact bottle slot (0, 1, or 2); omitted selects the first empty bottle slot. */
      readonly slot?: 0 | 1 | 2;
      /** Exact source slot; omitted selects the first player inventory slot (9..44) matching `item`. */
      readonly source?: MinecraftWindowSlotRef;
      readonly item: MinecraftItemConstraint;
    }
  | {
      readonly kind: "wait_brew";
      /** Optional expected resulting potion constraint (e.g. `{ name: "potion", potion: "awkward" }`). */
      readonly item?: MinecraftItemConstraint;
      /** Optional bottle slot (0, 1, or 2) to observe; omitted observes all occupied bottle slots. */
      readonly slot?: 0 | 1 | 2;
      /** Maximum wait time in ms (1..60000); defaults to 25000. */
      readonly timeoutMs?: number;
    }
  | {
      readonly kind: "take_bottle";
      /** Bottle slot (0, 1, or 2); omitted takes the first occupied slot matching `item` (if given). */
      readonly slot?: 0 | 1 | 2;
      /** Destination player slot (9..44); omitted selects an empty (or stackable for glass_bottle) slot. */
      readonly destination?: MinecraftWindowSlotRef;
      readonly item?: MinecraftItemConstraint;
    }
  | {
      readonly kind: "take_ingredient" | "take_fuel";
      /** Destination player slot (9..44); omitted selects the first stackable or empty player slot. */
      readonly destination?: MinecraftWindowSlotRef;
      /** Exact count to take; omitted takes the full currently observed stack. */
      readonly count?: number;
      readonly item?: MinecraftItemConstraint;
    };

export interface MinecraftBrewingActionRequest extends MinecraftActionRequestBase {
  readonly position: MinecraftBlockPosition;
  readonly expectedBlock?: "brewing_stand";
  readonly steps: readonly MinecraftBrewingStep[];
  readonly closeContainer?: boolean;
}

export interface MinecraftTradeOfferExpectation {
  readonly input: MinecraftItemConstraint;
  readonly second?: MinecraftItemConstraint;
  readonly output: MinecraftItemConstraint;
  /** Count of the first input the server charges per trade. */
  readonly price?: number;
}

export interface MinecraftTradeActionRequest extends MinecraftActionRequestBase {
  readonly entityId: number;
  readonly expectedName?: string;
  readonly offerIndex: number;
  readonly times: number;
  /** The offer observed by the caller; the live offer must still match. */
  readonly expectedOffer: MinecraftTradeOfferExpectation;
  readonly timeoutMs?: number;
}

export interface MinecraftAnvilActionRequest extends MinecraftActionRequestBase {
  readonly position: MinecraftBlockPosition;
  readonly expectedBlock: "anvil" | "chipped_anvil" | "damaged_anvil";
  readonly input: MinecraftWindowSlotRef;
  /** Second input for a repair/combine; omitted for a pure rename. */
  readonly second?: MinecraftWindowSlotRef;
  readonly rename?: string;
  /** Target slot for the resulting item; required unless `previewOnly` is true. */
  readonly destination?: MinecraftWindowSlotRef;
  readonly expectedResult?: MinecraftItemConstraint;
  /** Declared maximum XP levels the caller authorizes to spend. */
  readonly maxXpLevels?: number;
  /** When true, inspect the preview output and XP cost without spending XP, then return items and close. */
  readonly previewOnly?: boolean;
}

export interface MinecraftEnchantActionRequest extends MinecraftActionRequestBase {
  readonly position: MinecraftBlockPosition;
  readonly expectedBlock: "enchanting_table";
  readonly item: MinecraftWindowSlotRef;
  /** Lapis slot; required unless `previewOnly` is true. */
  readonly lapis?: MinecraftWindowSlotRef;
  /** Selected table option (0, 1, or 2); required unless `previewOnly` is true. */
  readonly option?: 0 | 1 | 2;
  /** Target slot for the enchanted item; required unless `previewOnly` is true. */
  readonly destination?: MinecraftWindowSlotRef;
  readonly expectedEnchantment?: string;
  /** Declared maximum XP levels the caller authorizes to spend. */
  readonly maxXpLevels?: number;
  /** When true, inspect the 3 table options (required levels and clue enchantments) without spending XP or lapis. */
  readonly previewOnly?: boolean;
}

export interface MinecraftCraftActionRequest extends MinecraftActionRequestBase {
  readonly result: MinecraftItemConstraint;
  /** Number of recipe executions, not the number of output items. */
  readonly executions: number;
  /** Exact crafting table block; omitted means the player 2x2 grid. */
  readonly table?: MinecraftContainerTarget;
  /** Explicitly allowed material identities; omitted means recipe-declared. */
  readonly materials?: readonly MinecraftItemConstraint[];
  /** Explicit source slots for materials; omitted means the player inventory. */
  readonly sourceSlots?: readonly MinecraftWindowSlotRef[];
  /** Destination slot; omitted selects the first stackable or empty player inventory slot (9..44). */
  readonly destination?: MinecraftWindowSlotRef;
  /** Required when several recipes produce the same result identity. */
  readonly recipeFingerprint?: string;
  readonly closeContainer?: boolean;
}

export interface MinecraftExpectedEffect {
  readonly kind: string;
  readonly target: string;
  readonly expected: unknown;
}

export interface MinecraftObservedEffect {
  readonly kind: string;
  readonly target: string;
  readonly observed: unknown;
  readonly source: "sdk" | "readback" | "snapshot" | "event" | "control_state";
  readonly observedAt: number;
}

export interface MinecraftActionResourceChange {
  readonly item: string;
  readonly before: number | null;
  readonly after: number | null;
  readonly delta: number | null;
}

/**
 * What kind of item change a B07 transaction observed. The ledger only maps
 * `consumed` to `item:<name>` effects; a container transfer is `moved`, not a
 * consumption, and a workstation input is `residual` until it is taken.
 */
export interface MinecraftActionEffectAccounting {
  readonly consumed: readonly MinecraftActionResourceChange[];
  readonly produced: readonly MinecraftActionResourceChange[];
  readonly moved: readonly MinecraftActionResourceChange[];
  readonly transformed: readonly MinecraftActionResourceChange[];
  readonly residual: readonly MinecraftActionResourceChange[];
}

export interface MinecraftControlLeaseReport {
  readonly keys: readonly MinecraftControlKey[];
  readonly released: boolean;
  readonly releaseConfirmed: boolean;
  readonly unconfirmedKeys: readonly MinecraftControlKey[];
}

/**
 * Short-lived receipt for one B05 call. `actionId` is unique only inside this
 * adapter runtime; it is not an L4 operationId and promises no persistence.
 */
export interface MinecraftActionResult {
  readonly actionId: string;
  readonly actionType: MinecraftActionType;
  readonly status: MinecraftActionStatus;
  /** Set when admission accepted the request. */
  readonly acceptedAt: number | null;
  /** Set immediately before the first side-effecting SDK call. */
  readonly startedAt: number | null;
  readonly returnedAt: number;
  readonly sourceEpoch: number;
  readonly environmentRevision: string;
  /** Trusted adapter world identity; evidence from another world is rejected. */
  readonly worldIdentity: string;
  /** Trusted composition generation; empty when not configured. */
  readonly worldGeneration: string;
  /** Adapter owner instance token; never a model-supplied value. */
  readonly ownerId: string;
  readonly dimension: string;
  readonly target: Readonly<Record<string, unknown>> | null;
  /** Safe, validated input summary without signals or SDK objects. */
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly sdkOutcome: MinecraftActionSdkOutcome;
  readonly observedOutcome: MinecraftActionObservedOutcome;
  readonly stopReason: string | null;
  readonly expectedEffects: readonly MinecraftExpectedEffect[];
  readonly observedEffects: readonly MinecraftObservedEffect[];
  /** False when a side effect may have happened but could not be read back. */
  readonly effectsKnown: boolean;
  readonly attribution: MinecraftActionAttribution;
  readonly beforeCaptureId: string | null;
  readonly afterCaptureId: string | null;
  readonly sourceEventIds: readonly string[];
  readonly eventSequences: readonly number[];
  readonly evidenceRefs: readonly string[];
  readonly resourceChanges: readonly MinecraftActionResourceChange[];
  readonly controlState: MinecraftControlLeaseReport | null;
  /** Window/slot/cursor evidence for B07 transactions. */
  readonly window?: MinecraftWindowEvidence | null;
  readonly effectAccounting?: MinecraftActionEffectAccounting;
  /** Measured waypoint progress for `walk_waypoints`; absent for other actions. */
  readonly waypointProgress?: MinecraftWaypointProgress;
  /** Public chat text submitted to the transport, when dispatch completed. */
  readonly sentMessage?: string;
  readonly diagnostics: readonly string[];
  readonly summary: string;
}

export type MinecraftActionDiagnosticKind =
  | "write_blocked_not_ready"
  | "write_blocked_stale_connection"
  | "write_blocked_revoked_action"
  | "implicit_respawn_blocked"
  | "control_release_unconfirmed"
  | "deflect_guard_error"
  | "concurrent_action_rejected"
  | "environment_changed_during_action";

export interface MinecraftActionDiagnostic {
  readonly at: number;
  readonly kind: MinecraftActionDiagnosticKind;
  readonly detail: string;
  readonly packet?: string;
  readonly actionId?: string;
  readonly actionType?: MinecraftActionType;
}

export type MinecraftRespawnActionRequest = MinecraftActionRequestBase;

export interface MinecraftChatSendActionRequest {
  readonly message: string;
  readonly signal?: AbortSignal;
  readonly actionId?: string;
}

export interface MinecraftActionPort {
  /** Current owner-tracked sustained shield posture, or null if release could not be confirmed. */
  readonly blocking?: boolean | null;
  shieldGuard(request: MinecraftShieldGuardActionRequest): Promise<MinecraftActionResult>;
  /** Whether the background deflection guard is armed. */
  readonly deflecting?: boolean | null;
  deflectGuard?(request: MinecraftDeflectGuardActionRequest): Promise<MinecraftActionResult>;
  /** Current sustained jump posture, or null if release could not be confirmed. */
  readonly floating?: boolean | null;
  floatGuard?(request: MinecraftFloatGuardActionRequest): Promise<MinecraftActionResult>;
  look(request: MinecraftLookActionRequest): Promise<MinecraftActionResult>;
  pressKeys(request: MinecraftPressKeysActionRequest): Promise<MinecraftActionResult>;
  moveStep(request: MinecraftMoveStepActionRequest): Promise<MinecraftActionResult>;
  retreatStride?(request: MinecraftRetreatStrideActionRequest): Promise<MinecraftActionResult>;
  jumpTo?(request: MinecraftJumpToActionRequest): Promise<MinecraftActionResult>;
  climbSegment?(request: MinecraftClimbSegmentActionRequest): Promise<MinecraftActionResult>;
  walkWaypoints(
    request: MinecraftWalkWaypointsActionRequest
  ): Promise<MinecraftActionResult>;
  mineCell(request: MinecraftMineCellActionRequest): Promise<MinecraftActionResult>;
  placeCell(request: MinecraftPlaceCellActionRequest): Promise<MinecraftActionResult>;
  pillarStep?(request: MinecraftPillarStepActionRequest): Promise<MinecraftActionResult>;
  interact(request: MinecraftInteractActionRequest): Promise<MinecraftActionResult>;
  useItem(request: MinecraftUseItemActionRequest): Promise<MinecraftActionResult>;
  /** One bounded continuous use (shield/bow/fishing cast), never a policy loop. */
  useItemHold(request: MinecraftUseItemHoldActionRequest): Promise<MinecraftActionResult>;
  /** One bounded fishing cast with bite observation and reel-in, never a loop. */
  fishCast?(request: MinecraftFishCastActionRequest): Promise<MinecraftActionResult>;
  hitEntity(request: MinecraftHitEntityActionRequest): Promise<MinecraftActionResult>;
  equip(request: MinecraftEquipActionRequest): Promise<MinecraftActionResult>;
  dismount(request: MinecraftDismountActionRequest): Promise<MinecraftActionResult>;
  steerVehicle?(request: MinecraftSteerVehicleActionRequest): Promise<MinecraftActionResult>;
  respawn?(request: MinecraftRespawnActionRequest): Promise<MinecraftActionResult>;
  chatSend?(request: MinecraftChatSendActionRequest): Promise<MinecraftActionResult>;
  windowClick(request: MinecraftWindowClickActionRequest): Promise<MinecraftActionResult>;
  transfer(request: MinecraftTransferActionRequest): Promise<MinecraftActionResult>;
  toss(request: MinecraftTossActionRequest): Promise<MinecraftActionResult>;
  merge(request: MinecraftMergeActionRequest): Promise<MinecraftActionResult>;
  repair?(request: MinecraftRepairItemsActionRequest): Promise<MinecraftActionResult>;
  craft(request: MinecraftCraftActionRequest): Promise<MinecraftActionResult>;
  furnace(request: MinecraftFurnaceActionRequest): Promise<MinecraftActionResult>;
  brewing?(request: MinecraftBrewingActionRequest): Promise<MinecraftActionResult>;
  trade(request: MinecraftTradeActionRequest): Promise<MinecraftActionResult>;
  anvil(request: MinecraftAnvilActionRequest): Promise<MinecraftActionResult>;
  enchant(request: MinecraftEnchantActionRequest): Promise<MinecraftActionResult>;
}
