import { randomUUID } from "node:crypto";

import { createBot as createMineflayerBot, type Bot } from "mineflayer";
import { Vec3 } from "vec3";

import type {
  GameEventNormalizer,
  GameEventSource,
} from "@ludensagent/core/events";
import type { GameAdapterManifest, GameAdapterPort } from "@ludensagent/core/extensions";
import type {
  AdapterEffectDeclaration,
  AdapterEnvironmentSnapshot,
  BaseImplementationIdentity,
  BaseSkillImplementation,
  ExecutionBindingRef,
  SkillAdapterPort,
} from "@ludensagent/execution/contracts";

import { createFileOperationStore } from "./operations/file-store.ts";
import { createMinecraftOperationLedger } from "./operations/ledger.ts";
import { sameImplementationIdentity } from "./operations/identity.ts";
import {
  createMinecraftOperationPort,
  type MinecraftBaseActionImplementation,
} from "./operations/port.ts";
import type { MinecraftOperationWorld } from "./operations/types.ts";

import {
  buildMinecraftResourceMetrics,
  type AdapterResourceMetricCatalog,
} from "./perception/food.ts";
import {
  captureMinecraftSnapshot,
  createBlockEnclosureCheck,
  formatInventorySummaryList,
  readCarriedInventoryCounts,
  readMountedVehicle,
  readOverworldFeetLightSummary,
  readOwnOxygenLevel,
  type CaptureMinecraftSnapshotInput,
  type MinecraftBlockPosition,
  type MinecraftLastDeathFact,
  type MinecraftLastDeathInventoryState,
  type MinecraftLastDeathItem,
  type MinecraftObservationSnapshot,
  type MinecraftSnapshotBotView,
  type MinecraftSnapshotOnlineState,
  type MinecraftSnapshotOptions,
  type MinecraftVec3,
} from "./perception/snapshot.ts";
import {
  findDirectPathBarrier,
  isBlockVisuallyObserved,
  isEntityOccludedByTerrain,
  readMinecraftBlocks,
  type MinecraftBlockReadResult,
} from "./perception/blocks.ts";
import {
  createMinecraftLeashTracker,
  formatLeashHolderTarget,
} from "./perception/leash.ts";
import { parseSelfAdvancementMessage } from "./perception/progression.ts";
import type {
  MinecraftSoundSignal,
  MinecraftSoundWorldEvent,
} from "./perception/sound.ts";
import {
  attachMinecraftVisibilitySeam,
  getBotPerceptionWorldSource,
  readMinecraftVisibilityBlock,
  readMinecraftVisibilityEntities,
  readMinecraftVisibilityPose,
  type MinecraftVisibilityOwnerSeam,
} from "./perception/visibility-seam.ts";
import {
  createMinecraftGameClock,
  type MinecraftClockOnlineState,
  type MinecraftClockReading,
  type MinecraftGameClockSample,
} from "./time/clock.ts";

export type {
  MinecraftClockContinuity,
  MinecraftClockOnlineState,
  MinecraftGameClockSample,
} from "./time/clock.ts";

import {
  createMinecraftEventNormalizer,
  createMinecraftEventSource,
  createMinecraftEventSourceView,
  isAggressiveMobMetadata,
  isDurability,
  isMinecraftRawEvent,
  minecraftEntityFact,
  MAX_CHAT_CHARS,
  MAX_EXPLOSION_BLOCKS,
  MAX_EXPLOSION_DESTROYED_BLOCKS,
  MINECRAFT_EVENT_TYPES,
  type MinecraftEntityFact,
  type MinecraftEquipmentSlot,
  type MinecraftEventSourceView,
} from "./events/source.ts";
import { isOpenCraterBlock } from "./spatial/explosion-craters.ts";
import { cellKey, distance, readBlock } from "./actions/targets.ts";
import {
  createMinecraftActionRuntime,
  type MinecraftActionContext,
  type MinecraftActionRuntime,
} from "./actions/runtime.ts";
import { MAX_CHAT_SEND_CHARS } from "./actions/primitives.ts";
import { installSprintSwimPhysics } from "./actions/swim-physics.ts";
import type { MinecraftActionBotView } from "./actions/bot.ts";
import type {
  MinecraftActionDiagnostic,
  MinecraftActionDiagnosticKind,
  MinecraftActionPort,
  MinecraftActionType,
} from "./actions/types.ts";
import {
  captureWindow as captureWindowState,
  containerFactOf,
  enchantmentNamesOf,
  type MinecraftWindowContext,
} from "./inventory/window.ts";
import {
  createMinecraftContainerLedger,
  reconcileLoadedContainers,
} from "./inventory/ledger.ts";
import {
  createMinecraftFootprintLedger,
  type MinecraftFootprintFact,
} from "./spatial/footprints.ts";
import {
  findSafeSurfaceSpot,
  type MinecraftBotLifecycleEvent,
  type MinecraftSurfaceSpot,
} from "./observer.ts";
import type {
  MinecraftContainerFact,
  MinecraftContainerTarget,
  MinecraftObservedItem,
  MinecraftWindowSnapshot,
} from "./inventory/types.ts";

export type {
  MinecraftBotLifecycleEvent,
  MinecraftObserverBridge,
  MinecraftObserverBridgeContext,
  MinecraftObserverBridgeFactory,
  MinecraftObserverConfig,
  MinecraftSurfaceSpot,
} from "./observer.ts";

export type {
  MinecraftBaseActionImplementation,
  MinecraftBaseActionOutcome,
  MinecraftBaseActionRequest,
  MinecraftBaseInputValidation,
  MinecraftBaseInvocationResult,
} from "./operations/port.ts";

export type {
  MinecraftActionDiagnostic,
  MinecraftActionDiagnosticKind,
  MinecraftActionEffectAccounting,
  MinecraftActionPort,
  MinecraftActionResult,
  MinecraftActionStatus,
  MinecraftActionType,
  MinecraftAnvilActionRequest,
  MinecraftBlockFace,
  MinecraftBrewingActionRequest,
  MinecraftBrewingStep,
  MinecraftChatSendActionRequest,
  MinecraftClimbSegmentActionRequest,
  MinecraftCraftActionRequest,
  MinecraftEnchantActionRequest,
  MinecraftFurnaceActionRequest,
  MinecraftFurnaceStep,
  MinecraftMergeActionRequest,
  MinecraftTossActionRequest,
  MinecraftTradeActionRequest,
  MinecraftTradeOfferExpectation,
  MinecraftTransferActionRequest,
  MinecraftWindowClickActionRequest,
  MinecraftControlKey,
  MinecraftControlKeys,
  MinecraftDismountActionRequest,
  MinecraftEquipActionRequest,
  MinecraftEquipmentDestination,
  MinecraftExpectedEffect,
  MinecraftHitEntityActionRequest,
  MinecraftInteractActionRequest,
  MinecraftInteractTarget,
  MinecraftLookActionRequest,
  MinecraftMoveDirection,
  MinecraftMoveStepActionRequest,
  MinecraftRetreatStrideActionRequest,
  MinecraftMineCellActionRequest,
  MinecraftObservedEffect,
  MinecraftPlaceCellActionRequest,
  MinecraftPressKeysActionRequest,
  MinecraftUseItemActionRequest,
  MinecraftUseItemHoldActionRequest,
  MinecraftShieldGuardActionRequest,
  MinecraftFloatGuardActionRequest,
  MinecraftDeflectGuardActionRequest,
  MinecraftSteerVehicleActionRequest,
  MinecraftUseItemTarget,
  MinecraftWalkWaypoint,
  MinecraftWalkWaypointsActionRequest,
  MinecraftWaypointProgress,
} from "./actions/types.ts";

export type {
  MinecraftContainerFact,
  MinecraftContainerTarget,
  MinecraftItemConstraint,
  MinecraftObservedItem,
  MinecraftWindowClickObservation,
  MinecraftWindowEvidence,
  MinecraftWindowSlotObservation,
  MinecraftWindowSlotRef,
  MinecraftWindowSnapshot,
} from "./inventory/types.ts";

export type {
  MinecraftEquipmentSlot,
  MinecraftEventFacts,
  MinecraftEventType,
  MinecraftRawEvent,
} from "./events/source.ts";
export { MINECRAFT_EVENT_TYPES } from "./events/source.ts";

export type { MinecraftPlantRequest, MinecraftPlantResult } from "./capabilities/types.ts";

export type {
  MinecraftBlockReadFact,
  MinecraftBlockReadResult,
  MinecraftBlockReadStatus,
} from "./perception/blocks.ts";

export type {
  MinecraftBlockPosition,
  MinecraftObservation,
  MinecraftObservationDerivation,
  MinecraftObservationDomain,
  MinecraftObservationOrigin,
  MinecraftObservationSnapshot,
  MinecraftObservationStatus,
  MinecraftObservationSubject,
  MinecraftObservationValue,
  MinecraftSnapshotCompleteness,
  MinecraftSnapshotOnlineState,
  MinecraftSnapshotOptions,
  MinecraftSnapshotScope,
  MinecraftVec3,
} from "./perception/snapshot.ts";

export const MAX_ONLINE_PLAYER_NAMES = 12;

const ADAPTER_ID = "minecraft-mineflayer";
const GAME_ID = "minecraft";
const EXTENSION_VERSION = "0.1.0";
const GAME_VERSION_SCHEME = "minecraft-java";
const SUPPORTED_GAME_VERSION = "1.20.1";
const DEFAULT_INITIALIZE_TIMEOUT_MS = 30_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 10_000;
const UNKNOWN_DIMENSION = "unknown";
const ENTITY_EVENT_RADIUS = 16;
const EMPTY_CAPABILITIES: readonly string[] = Object.freeze([]);

/**
 * Client packet names that carry application gameplay writes. Protocol
 * handshake, keep-alive and lifecycle packets are deliberately absent.
 */
const GAMEPLAY_WRITE_PACKETS: ReadonlySet<string> = new Set([
  "position",
  "look",
  "position_look",
  "flying",
  "block_dig",
  "block_place",
  "use_item",
  "use_entity",
  "arm_animation",
  "entity_action",
  "held_item_slot",
  "steer_vehicle",
  "steer_boat",
  "vehicle_move",
  "player_input",
  "window_click",
  "close_window",
  "set_creative_slot",
  "name_item",
  "enchant_item",
  "select_trade",
  "chat_message",
]);

/**
 * The locked SDK answers the clientbound login `position` packet with
 * `position_look`, and may emit `position`/`flying` while the login world is
 * being established. These are handshake writes, not application actions.
 */
const LOGIN_PHYSICS_WRITES: ReadonlySet<string> = new Set([
  "position",
  "position_look",
  "flying",
]);

/**
 * Core view of this adapter. Capabilities and event types describe the B04
 * observation surface actually implemented by this package.
 */
export const minecraftAdapterManifest: GameAdapterManifest = Object.freeze({
  adapterId: ADAPTER_ID,
  gameId: GAME_ID,
  extensionVersion: EXTENSION_VERSION,
  capabilities: [
    "observation.snapshot",
    "observation.event_source",
    "observation.game_clock",
    "observation.blocks",
    "action.look",
    "action.press_keys",
    "action.move_step",
    "action.walk_waypoints",
    "action.mine_cell",
    "action.place_cell",
    "action.interact",
    "action.use_item",
    "action.use_item_hold",
    "action.hit_entity",
    "action.equip",
    "action.dismount",
    "action.steer_vehicle",
    "action.respawn",
    "action.chat_send",
    "action.window_click",
    "action.inventory_transfer",
    "action.inventory_toss",
    "action.inventory_merge",
    "action.craft_recipe",
    "action.furnace_operate",
    "action.brewing_operate",
    "action.trade_offer",
    "action.anvil_operate",
    "action.enchant_operate",
    "observation.window_inventory",
  ],
  eventTypes: [...MINECRAFT_EVENT_TYPES],
});

export interface MinecraftAdapterConfig {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly version: string;
}

export interface MinecraftCreateBotOptions extends MinecraftAdapterConfig {
  readonly auth: "offline";
  readonly viewDistance: 32;
  readonly respawn: false;
}

/**
 * The narrow SDK surface used by the lifecycle, environment, snapshot and
 * clock projections. The SDK client and the full bot object are never exposed
 * by this package.
 */
export interface MinecraftBot {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  end(reason?: string): void;
  quit?(reason?: string): void;
  chat?(message: string): void;
  /** Observed by Mineflayer after the protocol handshake. */
  readonly version?: string;
  /** Mineflayer's login/respawn world view. */
  readonly game?: { readonly dimension?: unknown };
  readonly players?: unknown;
}

export type MinecraftBotFactory = (options: MinecraftCreateBotOptions) => MinecraftBot;

type MinecraftOwnedBot = MinecraftBot &
  MinecraftSnapshotBotView &
  MinecraftActionBotView & {
    readonly time?: unknown;
    vehicle?: unknown;
    readonly inventory?: Partial<Pick<Bot["inventory"], "on" | "removeListener" | "selectedItem" | "slots">>;
  };

interface MinecraftClientWrite {
  write?: (name: string, params?: unknown) => unknown;
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  prependListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  readonly socket?: { destroy?: () => void };
}

type MinecraftBotWithClient = MinecraftBot & {
  readonly _client?: MinecraftClientWrite;
  readonly registry?: {
    readonly sounds?: Readonly<Record<number, { readonly name?: unknown } | undefined>>;
  };
};

export interface MinecraftOperationLedgerConfig {
  /**
   * Directory owned by the composition for the durable operation records.
   * Nothing is created until the first ledger use.
   */
  readonly directory: string;
  /** Stable persistent namespace prefix. Defaults to the adapter id. */
  readonly namespace?: string;
  /**
   * Effect keys the adapter can strictly reserve and settle. Reservation is
   * a binding-scoped dispatch budget, not an inventory lock. Omitting this
   * makes every declared effect `unsupported` (L4 records `estimated`).
   */
  readonly effectLimits?: readonly AdapterEffectDeclaration[];
  /** Per-operation bounded progress history. Defaults to 32 events. */
  readonly progressHistoryLimit?: number;
  /** Per-progress summary cap in UTF-8 bytes. Defaults to 512. */
  readonly maxProgressSummaryBytes?: number;
}

export interface MinecraftAdapterOptions {
  /**
   * Transport seam. Production uses the locked Mineflayer SDK; tests may
   * replace only the connection factory.
   */
  readonly createBot?: MinecraftBotFactory;
  /** Bound on waiting for the first spawn. Defaults to 30 seconds. */
  readonly initializeTimeoutMs?: number;
  /** Bound on waiting for the SDK to confirm disconnect. Defaults to 10 seconds. */
  readonly closeTimeoutMs?: number;
  /**
   * Trusted world identity from the composition layer. L3-D separates server,
   * world and dimension identity; when absent this falls back to the legacy
   * `host:port` value rather than inventing a server UUID.
   */
  readonly worldIdentity?: string;
  /**
   * Trusted world generation from the composition layer. It distinguishes a
   * reset or rollback from a reconnect; it is not the per-connection epoch.
   * Persistent L4 dispatch requires both this and `worldIdentity`.
   */
  readonly worldGeneration?: string;
  /**
   * Durable operation ledger. Enables the real L4 recovery, reservation and
   * settlement methods. Without it the L4 port keeps the B03 shape (environment
   * and empty Base lookup only).
   */
  readonly operationLedger?: MinecraftOperationLedgerConfig;
  /**
   * Trusted B06 base implementations injected for verification and early
   * composition. B15 owns the formal Base catalog. Unregistered identities
   * still return `null`.
   */
  readonly baseImplementations?: readonly MinecraftBaseActionImplementation[];
  /**
   * B07: age after which a container contents observation is reported stale.
   * The fact keeps its real observation time; this only changes the flag.
   */
  readonly containerFactStaleMs?: number;
  /**
   * Optional JSON file path used to persist observed container contents across
   * reconnects and restarts. Reloaded entries remain `stale: true` until
   * re-observed in the current session.
   */
  readonly containerLedgerPath?: string;
  /**
   * Optional JSON file path for persisting grounded visited footprints across
   * process restarts (used by `spatial.query` `deepest` and `farthest` modes).
   */
  readonly footprintLedgerPath?: string;
  /**
   * Optional observer invoked when an online, grounded, support-loaded stance
   * is measured outside internal navigation/edit-assist loops (used to feed
   * free-walk transitions into the spatial backend's CorridorLattice).
   */
  readonly onMeasuredFootprint?: (event: {
    readonly dimension: string;
    readonly position: MinecraftBlockPosition;
    readonly capturedAt: number;
    readonly isDoorway?: boolean;
  }) => void;
  /**
   * Test/composition wall clock for observation capture time and game-clock
   * sampling. It never fabricates game ticks.
   */
  readonly now?: () => number;
  /**
   * Optional read-only Mineflayer bot lifecycle hook for external observers
   * (such as CurioObserver). Invoked inside try/catch so observer errors never
   * affect gameplay or connection lifecycle.
   */
  readonly onBotLifecycle?: (event: MinecraftBotLifecycleEvent) => void;
}

export type MinecraftAdapterErrorCode =
  | "invalid_config"
  | "create_failed"
  | "kicked"
  | "ended_before_spawn"
  | "initialize_timeout"
  | "closed_during_initialize"
  | "closed"
  | "close_unconfirmed";

export class MinecraftAdapterError extends Error {
  readonly code: MinecraftAdapterErrorCode;
  override readonly cause?: unknown;

  constructor(
    code: MinecraftAdapterErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message);
    this.name = "MinecraftAdapterError";
    this.code = code;
    this.cause = options?.cause;
  }
}

/** Minecraft-specific identity. It is not the game-agnostic L4 snapshot. */
export interface MinecraftEnvironmentIdentity {
  readonly gameVersion: {
    readonly scheme: typeof GAME_VERSION_SCHEME;
    readonly value: string;
  };
  readonly serverIdentity: string;
  readonly worldIdentity: string;
  /** Per-owner instance token; composition may bind it to spatial evidence. */
  readonly ownerId: string;
  readonly dimension: string;
  readonly sourceEpoch: number;
  readonly environmentRevision: string;
}

export interface MinecraftOnlinePlayersFact {
  readonly status: "online" | "offline" | "unavailable";
  readonly otherPlayers: readonly string[];
  readonly totalOtherCount: number;
  readonly observedAt: number;
}

export interface MinecraftAdapter extends GameAdapterPort {
  readonly manifest: GameAdapterManifest;
  /** Narrow Core view backed by the same owner state. */
  readonly coreView: GameAdapterPort;
  initialize(): Promise<void>;
  shutdown(): Promise<void>;
  /** Adapter-specific environment facts; not an L4 public contract. */
  readEnvironmentIdentity(): MinecraftEnvironmentIdentity;
  /** Game-agnostic scalar resource metrics (hunger/saturation) merged with live registry data when online. */
  readResourceMetrics(): AdapterResourceMetricCatalog;
  /**
   * Stable owner event source. Composition should bind it per Session with a
   * normalizer created by `createEventNormalizer` and an environmentBindingId
   * it owns.
   */
  readonly eventSource: MinecraftEventSourceView;
  /**
   * Binds the Minecraft normalizer to a trusted Session id. The adapter never
   * reads a Session id from a game payload.
   */
  createEventNormalizer(sessionId: string): GameEventNormalizer;
  /**
   * Captures one bounded, read-only observation snapshot from the current
   * connection. It performs no game action and does not write any store.
   */
  captureSnapshot(options?: MinecraftSnapshotOptions): MinecraftObservationSnapshot;
  /**
   * B10: bounded exact-position block readback for caller-supplied cells.
   * At most 32 cells; unloaded cells are `not_loaded` and unreadable ones are
   * `unknown`. This is a read-only local sensor sample, not visibility.
   */
  readBlocks(positions: readonly MinecraftBlockPosition[]): MinecraftBlockReadResult;
  /**
   * Bounded read-only scan of already-loaded blocks matching an exact block
   * name within `maxRadius` (capped at 16) around `center`, sorted nearest first.
   */
  findObservedBlocks(request: {
    readonly block: string;
    readonly center: MinecraftBlockPosition;
    readonly maxRadius: number;
    readonly maxResults: number;
  }): readonly MinecraftBlockPosition[];
  /**
   * Samples wall time, world age, day time and online state as separate facts.
   * It never converts wall-clock duration or a pause into game ticks.
   */
  sampleGameClock(): MinecraftGameClockSample;
  /** Samples the connected SDK roster, excluding self, with a bounded list of names. */
  readOnlinePlayers(): MinecraftOnlinePlayersFact;
  /**
   * Bounded single operations. Each call supplies an exact target and
   * parameters; the adapter never chooses a target, tool, item or route.
   */
  readonly actions: MinecraftActionPort;
  /**
   * B07: one read-only window/slot/cursor observation. A missing slot entry
   * means unknown; `null` is a confirmed empty slot.
   */
  readWindow(): MinecraftWindowSnapshot;
  /**
   * B07 container contents facts observed by this owner. They carry the real
   * world/dimension/observation time; no WorldMemory is written.
   */
  readContainerFacts(): readonly MinecraftContainerFact[];
  /**
   * Visited grounded stances observed by this owner (deduplicated into 4x4x4
   * spatial buckets; never fabricates unvisited cells).
   */
  readFootprints(): readonly MinecraftFootprintFact[];
  /**
   * Bounded diagnostics for dropped writes, rejected concurrent actions,
   * unconfirmed control releases and environment changes during an action.
   */
  readActionDiagnostics(): readonly MinecraftActionDiagnostic[];
  /**
   * Bounded read-only scan of already-loaded chunks around the bot for the
   * nearest open-sky surface position (overworld only). Returns null when
   * offline, outside the overworld, or no safe surface spot is loaded.
   */
  readSurfaceSpot(options?: {
    readonly maxRadius?: number;
  }): MinecraftSurfaceSpot | null;
  /**
   * Builds the L4 view for composition-supplied `portId`/`scopeId`. The view
   * reads the same connection and environment state as the Core view.
   */
  getSkillAdapterPort(binding: ExecutionBindingRef): SkillAdapterPort;
}

const defaultCreateBot: MinecraftBotFactory = (options) =>
  createMineflayerBot({
    ...options,
    // Mineflayer splits on UTF-16 units. Keep every validated message in one
    // packet, including messages containing supplementary Unicode characters.
    chatLengthLimit: MAX_CHAT_SEND_CHARS * 2,
  }) as unknown as MinecraftBot;

const IDENTITY_FIELDS = [
  "registrationId",
  "providerRegistrationRevision",
  "bindingKey",
  "implementationId",
  "implementationVersion",
] as const;

function assertUniqueBaseImplementations(
  implementations: readonly MinecraftBaseActionImplementation[]
): void {
  if (!Array.isArray(implementations)) {
    throw new MinecraftAdapterError(
      "invalid_config",
      "baseImplementations must be an array"
    );
  }
  const identities: BaseImplementationIdentity[] = [];
  for (const implementation of implementations) {
    const identity = (
      implementation as { readonly identity?: unknown } | null | undefined
    )?.identity;
    if (identity === null || typeof identity !== "object") {
      throw new MinecraftAdapterError(
        "invalid_config",
        "every base implementation requires a five-field identity"
      );
    }
    const record = identity as Record<string, unknown>;
    for (const field of IDENTITY_FIELDS) {
      if (typeof record[field] !== "string" || record[field].length === 0) {
        throw new MinecraftAdapterError(
          "invalid_config",
          `base implementation identity.${field} must be a non-empty string`
        );
      }
    }
    if (
      typeof (implementation as { readonly invoke?: unknown }).invoke !==
      "function"
    ) {
      throw new MinecraftAdapterError(
        "invalid_config",
        "every base implementation requires an invoke function"
      );
    }
    if (
      identities.some((existing) =>
        sameImplementationIdentity(existing, identity as BaseImplementationIdentity)
      )
    ) {
      throw new MinecraftAdapterError(
        "invalid_config",
        "baseImplementations must not contain duplicate five-field identities"
      );
    }
    identities.push(identity as BaseImplementationIdentity);
  }
}

type ConnectionState = "idle" | "starting" | "ready" | "closing" | "ended";
type ClosedBy = "owner" | "connection" | "initialize";

interface ConnectionHandlers {
  readonly spawn: () => void;
  readonly game: () => void;
  readonly kicked: (reason?: unknown) => void;
  readonly error: (error?: unknown) => void;
  readonly end: (reason?: unknown) => void;
  readonly death: () => void;
  readonly respawn: () => void;
  readonly health: () => void;
  readonly breath: () => void;
  readonly entityHurt: (entity?: unknown, source?: unknown) => void;
  readonly entitySpawn: (entity?: unknown) => void;
  readonly entityMoved: (entity?: unknown) => void;
  readonly entityUpdate: (entity?: unknown) => void;
  readonly entityGone: (entity?: unknown) => void;
  readonly attachEntityPacket: (packet?: unknown) => void;
  readonly passengersPacket: (packet?: unknown) => void;
  readonly chat: (username?: unknown, message?: unknown) => void;
  readonly messagestr: (message?: unknown) => void;
  readonly forcedMove: () => void;
  readonly move: () => void;
  readonly blockUpdate: (oldBlock?: unknown, newBlock?: unknown) => void;
  readonly soundEffect: (
    name?: unknown,
    position?: unknown,
    volume?: unknown,
    pitch?: unknown
  ) => void;
  readonly soundEffectPacket: (packet?: unknown) => void;
  readonly explosionPacket: (packet?: unknown) => void;
  readonly worldEvent: (packet?: unknown) => void;
  readonly windowItemsPacket: (packet?: unknown) => void;
}

interface Connection {
  readonly token: object;
  readonly bot: MinecraftOwnedBot;
  readonly handlers: ConnectionHandlers;
  detachEquipment?: () => void;
  dimensionPoseSettled: boolean;
  dimensionTransitionPendingPose: boolean;
}

function normalizedOxygenOf(bot: unknown): number | null {
  return readOwnOxygenLevel(bot);
}

/**
 * Resets Mineflayer's retained oxygen state on respawn.
 *
 * Upstream `mineflayer/lib/plugins/entities.js` reuses the same `bot.entity`
 * instance across death/respawn without clearing `entity.metadata[1]`
 * (`air_supply`), while the Minecraft server's respawned `ServerPlayer` starts
 * at the clean default `airSupply = 300` and omits unchanged default metadata
 * entries until the player's eyes submerge again. Without resetting slot 1,
 * drowning once permanently locks post-respawn oxygen readings at `0/20`.
 */
function resetRespawnOxygen(bot: unknown): void {
  const botRecord = recordOrNull(bot);
  if (botRecord === null) return;
  if (typeof botRecord.oxygenLevel === "number") {
    botRecord.oxygenLevel = 20;
  }
  const entity = recordOrNull(botRecord.entity);
  if (
    entity !== null &&
    Array.isArray(entity.metadata) &&
    entity.metadata[1] !== undefined
  ) {
    entity.metadata[1] = 300;
  }
}

function describeReason(reason: unknown): string {
  if (typeof reason === "string") return reason;
  if (reason instanceof Error) return `${reason.name}: ${reason.message}`;
  try {
    return JSON.stringify(reason) ?? String(reason);
  } catch {
    return String(reason);
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function sanitizeMinecraftText(value: string, maxCodePoints: number): string {
  const cleaned = value
    .replace(/\u00a7.|\u00a7/gu, "")
    .replace(/[\t\n\v\f\r]+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(cleaned).slice(0, maxCodePoints).join("").trim();
}

function recordOrNull(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function entityPositionOf(bot: MinecraftSnapshotBotView): MinecraftVec3 | null {
  const mountedPosition = readMountedVehicle(bot)?.position ?? null;
  if (mountedPosition !== null) return mountedPosition;
  const position = recordOrNull(recordOrNull(bot.entity)?.position);
  if (
    position === null ||
    typeof position.x !== "number" ||
    !Number.isFinite(position.x) ||
    typeof position.y !== "number" ||
    !Number.isFinite(position.y) ||
    typeof position.z !== "number" ||
    !Number.isFinite(position.z)
  ) {
    return null;
  }
  return { x: position.x, y: position.y, z: position.z };
}

function selfEntityIdOf(bot: MinecraftSnapshotBotView): number | null {
  const id = finiteOrNull(recordOrNull(bot.entity)?.id);
  return id !== null && Number.isInteger(id) ? id : null;
}

const ENTITY_APPROACH_ENTER_RADIUS = 6;
const ENTITY_APPROACH_EXIT_RADIUS = 8;
const ENTITY_APPROACH_COOLDOWN_MS = 4_000;
const HOSTILE_APPROACH_ENTER_RADIUS = 10;
const HOSTILE_APPROACH_EXIT_RADIUS = 13;
const HOSTILE_APPROACH_COOLDOWN_MS = 15_000;
const HOSTILE_APPROACH_URGENT_THRESHOLDS: readonly number[] = Object.freeze([8, 5.5, 3.5]);
const ENTITY_APPROACH_CLOSER_DELTA = 2.0;
const GHAST_APPROACH_ENTER_RADIUS = 64;
const GHAST_APPROACH_EXIT_RADIUS = 72;
const GHAST_APPROACH_COOLDOWN_MS = 10_000;
const ENTITY_APPROACH_OCCLUSION_RETRY_MS = 200;
const ENTITY_APPROACH_TRACKER_MAX = 64;
const ENTITY_APPROACH_MOVE_SCAN_MS = 250;
const CREEPER_FUSE_VISUAL_MAX_DISTANCE = 12;
const CREEPER_FUSE_SOUND_MAX_DISTANCE = 10;
const CREEPER_FUSE_COOLDOWN_MS = 1_500;
const CREEPER_FUSE_METADATA_INDEX = 16;
const FIXED_EQUIPMENT_SLOTS = new Map<number, MinecraftEquipmentSlot>([
  [5, "helmet"], [6, "chestplate"], [7, "leggings"], [8, "boots"], [45, "off_hand"],
]);
const PLAYER_EYE_HEIGHT = 1.62;
const HAZARD_BREACH_MAX_DISTANCE = 5;
const HAZARD_EXPOSED_COOLDOWN_MS = 1_500;
const HAZARD_EXPOSED_TRACKER_MAX = 64;
const HAZARD_FLUID_NAMES: ReadonlySet<string> = new Set(["lava", "water"]);
const PASSABLE_BREACH_BLOCKS: ReadonlySet<string> = new Set([
  "air",
  "cave_air",
  "void_air",
]);
const CARDINAL_FACE_OFFSETS: readonly (readonly [number, number, number])[] =
  Object.freeze([
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
  ]);
const FLUID_POOL_NEIGHBOR_OFFSETS: readonly (readonly [number, number, number])[] =
  Object.freeze([
    [1, 0, 0],
    [-1, 0, 0],
    [0, 0, 1],
    [0, 0, -1],
    [0, 1, 0],
  ]);

function normalizeBlockName(value: unknown): string | null {
  return typeof value === "string" ? value.replace(/^minecraft:/, "") : null;
}

function readBlockIntPosition(block: unknown): MinecraftBlockPosition | null {
  const rec = recordOrNull(block);
  const pos = recordOrNull(rec?.position);
  const x = finiteOrNull(pos?.x);
  const y = finiteOrNull(pos?.y);
  const z = finiteOrNull(pos?.z);
  if (x === null || y === null || z === null) return null;
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

function readFluidIsSource(block: unknown): boolean {
  const rec = recordOrNull(block);
  if (rec === null || typeof rec.getProperties !== "function") return false;
  try {
    const props = recordOrNull((rec.getProperties as () => unknown)());
    const level = props?.level;
    if (typeof level === "number" && Number.isFinite(level)) {
      return level === 0;
    }
    if (typeof level === "string" && level.length > 0) {
      return level === "0";
    }
  } catch {
    return false;
  }
  return false;
}

function quarterBlockKey({ x, y, z }: MinecraftVec3): string {
  return `${Math.round(x * 4)},${Math.round(y * 4)},${Math.round(z * 4)}`;
}

function readBlockNameAt(
  bot: MinecraftSnapshotBotView,
  x: number,
  y: number,
  z: number
): string | null {
  if (typeof bot.blockAt !== "function") return null;
  try {
    const block = recordOrNull(bot.blockAt(new Vec3(x, y, z)));
    return typeof block?.name === "string" && block.name.length > 0 ? block.name : null;
  } catch {
    return null;
  }
}

function isEntityVisuallyUnoccluded(
  bot: MinecraftSnapshotBotView,
  entity: unknown,
  entityPosition: MinecraftVec3,
  selfPos = entityPositionOf(bot)
): boolean {
  if (typeof bot.blockAt !== "function") return false;
  if (selfPos === null) return false;
  const eye = {
    x: selfPos.x,
    y: selfPos.y + PLAYER_EYE_HEIGHT,
    z: selfPos.z,
  };
  const entityRecord = recordOrNull(entity);
  const height = finiteOrNull(entityRecord?.height);
  return !isEntityOccludedByTerrain(
    (x, y, z) => readBlockNameAt(bot, x, y, z),
    eye,
    entityPosition,
    height
  );
}

function creeperFuseStateOf(entity: unknown): number | null {
  const rec = recordOrNull(entity);
  if (rec === null || rec.name !== "creeper") return null;
  const metadata = rec.metadata;
  if (!Array.isArray(metadata)) return null;
  return finiteOrNull(metadata[CREEPER_FUSE_METADATA_INDEX]);
}

function isSpectatorEntity(
  bot: MinecraftSnapshotBotView,
  entity: unknown
): boolean {
  const rec = recordOrNull(entity);
  if (rec === null) return false;
  if (rec.gamemode === 3) return true;
  const username = isNonEmptyString(rec.username)
    ? sanitizeMinecraftText(rec.username, 48).toLowerCase()
    : null;
  if (username === null || username.length === 0) return false;
  const players = recordOrNull((bot as { readonly players?: unknown }).players);
  if (players === null) return false;
  for (const [key, rawEntry] of Object.entries(players)) {
    const entry = recordOrNull(rawEntry);
    if (entry?.gamemode !== 3) continue;
    const rawName = isNonEmptyString(entry.username) ? entry.username : key;
    if (sanitizeMinecraftText(rawName, 48).toLowerCase() === username) {
      return true;
    }
  }
  return false;
}

/** Bounded entity fact for events; excludes self, spectators, objects and distant entities. */
function eventEntityFact(
  bot: MinecraftSnapshotBotView,
  entity: unknown,
  selfPos = entityPositionOf(bot),
  maxDistance = ENTITY_EVENT_RADIUS
): MinecraftEntityFact | null {
  const fact = minecraftEntityFact(entity, selfPos);
  if (fact === null) return null;
  const selfId = selfEntityIdOf(bot);
  if (selfId !== null && fact.entityId === String(selfId)) return null;
  if (isSpectatorEntity(bot, entity)) return null;
  if (
    fact.type === "object" ||
    fact.name === "item" ||
    fact.name === "experience_orb" ||
    fact.name === "falling_block"
  ) {
    return null;
  }
  if (fact.distance === null || fact.distance > maxDistance) return null;
  return fact;
}

function configError(config: MinecraftAdapterConfig): MinecraftAdapterError | null {
  if (!isNonEmptyString(config.host)) {
    return new MinecraftAdapterError("invalid_config", "host must be a non-empty string");
  }
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
    return new MinecraftAdapterError(
      "invalid_config",
      `port must be an integer between 1 and 65535, got ${String(config.port)}`
    );
  }
  if (!isNonEmptyString(config.username)) {
    return new MinecraftAdapterError("invalid_config", "username must be a non-empty string");
  }
  if (config.version !== SUPPORTED_GAME_VERSION) {
    return new MinecraftAdapterError(
      "invalid_config",
      `unsupported game version ${String(config.version)}; this package supports ${SUPPORTED_GAME_VERSION}`
    );
  }
  return null;
}

function observedDimensionOf(bot: MinecraftBot): string {
  const raw = bot.game?.dimension;
  if (typeof raw !== "string") return UNKNOWN_DIMENSION;
  const value = raw.replace(/^minecraft:/, "").trim();
  return value.length > 0 ? value : UNKNOWN_DIMENSION;
}

function isImplicitRespawnWrite(name: string, params: unknown): boolean {
  if (name !== "client_command") return false;
  if (typeof params !== "object" || params === null) return false;
  const record = params as {
    readonly actionId?: unknown;
    readonly payload?: unknown;
    readonly action?: unknown;
  };
  // Mineflayer 4.39.0 writes `{ action: 0 }` for the creative win_game
  // notification. The 1.20.1 protocol serializer only reads `actionId`
  // (or `payload` on older paths), so an unknown `action` field — or an
  // empty object — still serializes as actionId 0, i.e. a respawn request.
  if (record.actionId === undefined && record.payload === undefined) return true;
  return (record.actionId ?? record.payload) === 0;
}

type WriteGuardDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly detail: string;
      readonly kind: MinecraftActionDiagnosticKind;
    };

/**
 * Installs the per-connection write seam.
 *
 * B03 drops the SDK's creative win_game respawn command. B05 additionally
 * fails closed for application gameplay packets unless the connection is
 * current and ready (login physics writes are the narrow handshake
 * exception). Every drop is recorded with a diagnostic reason.
 */
function installConnectionWriteGuard(
  bot: MinecraftBot,
  decide: (packet: string) => WriteGuardDecision,
  allowExplicitRespawn: () => boolean,
  onDrop: (
    packet: string,
    decision: Extract<WriteGuardDecision, { readonly allowed: false }>
  ) => void
): void {
  const client = (bot as MinecraftBotWithClient)._client;
  if (!client || typeof client.write !== "function") return;
  const write = client.write.bind(client);
  client.write = (name: string, params?: unknown) => {
    if (isImplicitRespawnWrite(name, params)) {
      if (allowExplicitRespawn()) return write(name, params);
      onDrop(name, {
        allowed: false,
        kind: "implicit_respawn_blocked",
        detail: "dropped implicit client_command respawn",
      });
      return false;
    }
    if (!GAMEPLAY_WRITE_PACKETS.has(name)) return write(name, params);
    const decision = decide(name);
    if (!decision.allowed) {
      onDrop(name, decision);
      return false;
    }
    return write(name, params);
  };
}


/**
 * Mineflayer's protocol client schedules its own 30s socket destroy after
 * `end()`, which can exceed this adapter's close bound and leave a stalled
 * login socket open. The adapter owns the connection, so a failed or
 * unconfirmed close destroys the socket directly.
 */
function forceCloseTransport(bot: MinecraftBot | null): void {
  const socket = (bot as MinecraftBotWithClient | null)?._client?.socket;
  if (socket && typeof socket.destroy === "function") socket.destroy();
}

/**
 * Creates one owner with at most one live connection. Construction performs no
 * I/O: the connection is opened only by an explicit `initialize()` call. The
 * same owner backs the Core and L4 views and owns the current environment
 * identity and source epoch.
 */
export function createMinecraftAdapter(
  config: MinecraftAdapterConfig,
  options: MinecraftAdapterOptions = {}
): MinecraftAdapter {
  const settings: MinecraftAdapterConfig = {
    host: config.host,
    port: config.port,
    username: config.username,
    version: config.version,
  };
  if (options.baseImplementations !== undefined) {
    assertUniqueBaseImplementations(options.baseImplementations);
  }
  const createBot = options.createBot ?? defaultCreateBot;
  const now = options.now ?? Date.now;
  const initializeTimeoutMs = options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS;
  const closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
  const serverIdentity = `${settings.host}:${settings.port}`;
  const worldIdentity = options.worldIdentity ?? serverIdentity;
  const ownerToken = randomUUID();
  const gameClock = createMinecraftGameClock();
  const leashTracker = createMinecraftLeashTracker();
  const ownerEventSource = createMinecraftEventSource({
    sourceId: ADAPTER_ID,
    sourceInstanceId: ownerToken,
    readEpoch: () => sourceEpoch,
    now,
  });
  const eventSource = createMinecraftEventSourceView(ownerEventSource);
  const operationStore =
    options.operationLedger === undefined
      ? null
      : createFileOperationStore({ directory: options.operationLedger.directory });
  const operationPorts = new Map<string, SkillAdapterPort>();
  const containerFactStaleMs = options.containerFactStaleMs ?? 300_000;
  const containerLedger = createMinecraftContainerLedger({
    ...(options.containerLedgerPath === undefined
      ? {}
      : { filePath: options.containerLedgerPath }),
    staleAfterMs: containerFactStaleMs,
    worldIdentity,
    worldGeneration: options.worldGeneration ?? "",
  });
  const onMeasuredFootprint = options.onMeasuredFootprint;
  const footprintLedger = createMinecraftFootprintLedger({
    ...(options.footprintLedgerPath === undefined
      ? {}
      : { filePath: options.footprintLedgerPath }),
    staleAfterMs: containerFactStaleMs,
    worldIdentity,
    worldGeneration: options.worldGeneration ?? "",
  });
  const actionRuntime: MinecraftActionRuntime = createMinecraftActionRuntime({
    adapterId: ADAPTER_ID,
    ownerId: ownerToken,
    now,
    readContext: () => actionContext(),
    isCurrent: (context, actionType) => actionContextIsCurrent(context, actionType),
    captureSnapshot: () => captureSnapshot({ includeNotableBlocks: false }),
    subscribeEvents: (listener) =>
      ownerEventSource.subscribe((raw) => {
        if (isMinecraftRawEvent(raw, ADAPTER_ID)) listener(raw);
      }),
    recordContainerFact: (input) => {
      if (input.partnerPosition !== undefined) {
        containerLedger.removeAt(input.context.dimension, input.partnerPosition);
      }
      const fact = containerFactOf(
        input.snapshot,
        input.target,
        input.blockName,
        input.context
      );
      containerLedger.record(fact);
    },
  });

  function actionContext(): MinecraftActionContext {
    return {
      state,
      connectionToken: active?.token ?? null,
      bot: state === "ready" && active !== null ? active.bot : null,
      sourceEpoch,
      environmentRevision: environmentRevision(),
      dimension: environmentDimension(),
      worldIdentity,
      worldGeneration: options.worldGeneration ?? "",
    };
  }

  function actionContextIsCurrent(
    context: MinecraftActionContext,
    actionType?: MinecraftActionType
  ): boolean {
    if (
      state !== "ready" ||
      active === null ||
      active.token !== context.connectionToken
    ) {
      return false;
    }
    // Cross-dimension respawn (e.g. Nether/End -> Overworld bed) legitimately
    // rotates dimension, sourceEpoch, and environmentRevision on the same live
    // connection before updated health arrives.
    if (actionType === "respawn") {
      return true;
    }
    return (
      sourceEpoch === context.sourceEpoch &&
      environmentDimension() === context.dimension &&
      environmentRevision() === context.environmentRevision
    );
  }

  let state: ConnectionState = "idle";
  let active: Connection | null = null;
  let retiredToken: object | null = null;
  let ownedBot: MinecraftOwnedBot | null = null;
  let notifiedBot: MinecraftOwnedBot | null = null;
  let readyNotifiedBot: MinecraftOwnedBot | null = null;
  let eventsClosing = false;
  let terminationRequested = false;
  let terminationError: unknown = null;
  let connectionEnded = false;
  let closedBy: ClosedBy | null = null;
  let terminalReason: string | null = null;
  let lastTerminationReason: string | null = null;
  let lastError: unknown = null;
  let initializeAttempt: Promise<void> | null = null;
  let initializeTimer: NodeJS.Timeout | null = null;
  let settleInitialize: ((error: MinecraftAdapterError | null) => void) | null = null;
  let shutdownAttempt: Promise<void> | null = null;
  let sourceEpoch = 0;
  let observedDimension = UNKNOWN_DIMENSION;
  let observedVersion: string | null = null;
  interface InternalLastDeathState {
    readonly position: MinecraftBlockPosition;
    readonly dimension: string;
    readonly diedAt: number;
    readonly preDeathInventory?: string;
    readonly preDeathItems: ReadonlyMap<string, MinecraftLastDeathItem>;
    respawnedAt: number | null;
    inventorySyncedAfterRespawn: boolean;
    inventoryState: MinecraftLastDeathInventoryState;
  }

  let personalRespawn: { readonly position: MinecraftBlockPosition; readonly dimension: string } | null = null;
  let lastDeath: InternalLastDeathState | null = null;

  const LAST_DEATH_RETAIN_GRACE_MS = 1_000;

  function reconcileLastDeathInventory(bot: MinecraftOwnedBot, at: number): void {
    if (lastDeath === null || lastDeath.inventoryState !== "pending") return;
    if (lastDeath.respawnedAt === null) return;
    const health = finiteOrNull(bot.health);
    if (health !== null && health <= 0) return;
    const currentItems = readCarriedInventoryCounts(
      bot as unknown as MinecraftSnapshotBotView
    );
    if (currentItems === null) return;
    for (const [name, info] of lastDeath.preDeathItems) {
      if ((currentItems.get(name)?.count ?? 0) < info.count) {
        lastDeath.inventoryState = "dropped";
        return;
      }
    }
    const hasClientListener =
      typeof (bot as MinecraftBotWithClient)._client?.on === "function";
    if (
      lastDeath.inventorySyncedAfterRespawn ||
      !hasClientListener ||
      at - lastDeath.respawnedAt >= LAST_DEATH_RETAIN_GRACE_MS
    ) {
      lastDeath.inventoryState = "retained";
    }
  }
  let lastHealth: number | null = null;
  let lastFood: number | null = null;
  let lastOxygen: number | null = null;
  let lastHurtSource: string | null = null;
  let lastHurtAt = 0;
  let lastApproachMoveScanAt = 0;
  const approachedEntities = new Map<
    string,
    { inside: boolean; lastEmittedAt: number; lastEmittedDistance: number }
  >();
  const approachOcclusionChecks = new Map<string, { poses: string; checkedAt: number }>();
  const ignitedCreepers = new Map<string, number>();
  const lastCreeperSwellState = new Map<string, number>();
  const hazardExposedCooldowns = new Map<string, number>();
  // Captures pre-explosion block solidity from synchronous Mineflayer `blockUpdate`
  // events fired by `blocks.js` right before our `explosion` packet listener runs.
  const recentExplosionBlockUpdates = new Map<string, { readonly wasSolid: boolean; readonly at: number }>();
  const RECENT_EXPLOSION_BLOCK_TTL_MS = 250;
  const MAX_RECENT_EXPLOSION_BLOCK_UPDATES = 1_024;
  let snapshotSeq = 0;
  const endWaiters = new Set<() => void>();
  // Package-internal wakeups for the Host visibility sampler. The callback
  // only signals a possible pose change; it never carries SDK state.
  const visibilityPoseListeners = new Set<() => void>();
  const soundListeners = new Set<(signal: MinecraftSoundSignal) => void>();

  function clearInitializeTimer(): void {
    if (initializeTimer) {
      clearTimeout(initializeTimer);
      initializeTimer = null;
    }
  }

  function settle(error: MinecraftAdapterError | null): void {
    const pending = settleInitialize;
    settleInitialize = null;
    clearInitializeTimer();
    pending?.(error);
  }

  function failInitialize(error: MinecraftAdapterError): void {
    state = "ended";
    closedBy = "initialize";
    terminalReason = error.message;
    settle(error);
  }

  function notifyBotLifecycle(
    kind: "attached" | "ready" | "detached",
    bot: MinecraftOwnedBot
  ): void {
    if (kind === "attached") {
      notifiedBot = bot;
      readyNotifiedBot = null;
    } else if (kind === "ready") {
      if (notifiedBot !== bot || readyNotifiedBot === bot) return;
      readyNotifiedBot = bot;
    } else {
      if (notifiedBot !== bot) return;
      notifiedBot = null;
      readyNotifiedBot = null;
    }
    if (options.onBotLifecycle === undefined) return;
    try {
      options.onBotLifecycle({
        kind,
        bot,
        connection: { ...settings },
        ownerId: ownerToken,
        sourceEpoch,
      });
    } catch {
      // Observer lifecycle errors must never disrupt connection management.
    }
  }

  function clearProximityTracking(): void {
    approachedEntities.clear();
    approachOcclusionChecks.clear();
    ignitedCreepers.clear();
    lastCreeperSwellState.clear();
    hazardExposedCooldowns.clear();
    recentExplosionBlockUpdates.clear();
    lastApproachMoveScanAt = 0;
  }

  function detachObservationListeners(connection: Connection | null): void {
    if (connection !== null) {
      connection.detachEquipment?.();
      const client = (connection.bot as MinecraftBotWithClient)._client;
      connection.bot.removeListener?.("move", connection.handlers.move);
      connection.bot.removeListener?.("forcedMove", connection.handlers.forcedMove);
      connection.bot.removeListener?.("blockUpdate", connection.handlers.blockUpdate);
      connection.bot.removeListener?.("soundEffectHeard", connection.handlers.soundEffect);
      client?.removeListener?.("sound_effect", connection.handlers.soundEffectPacket);
      client?.removeListener?.("attach_entity", connection.handlers.attachEntityPacket);
      client?.removeListener?.("set_passengers", connection.handlers.passengersPacket);
      client?.removeListener?.("explosion", connection.handlers.explosionPacket);
      client?.removeListener?.("window_items", connection.handlers.windowItemsPacket);
    }
    leashTracker.clear();
  }

  function retireConnection(connection: Connection): void {
    detachObservationListeners(connection);
    notifyBotLifecycle("detached", connection.bot);
    clearProximityTracking();
    personalRespawn = null;
    lastDeath = null;
    active = null;
    retiredToken = connection.token;
    sourceEpoch += 1;
  }

  function isActive(connection: Connection): boolean {
    return active === connection;
  }

  function markTerminalFromConnection(message?: string): void {
    if (state !== "ready" && state !== "closing") return;
    state = "ended";
    if (closedBy === null) closedBy = "connection";
    if (message !== undefined) lastTerminationReason ??= message;
  }

  function refreshObservedDimension(connection: Connection, rotateOnChange: boolean): void {
    const dimension = observedDimensionOf(connection.bot);
    if (dimension === UNKNOWN_DIMENSION) return;
    if (observedDimension === UNKNOWN_DIMENSION) {
      observedDimension = dimension;
      return;
    }
    if (dimension !== observedDimension) {
      leashTracker.clear();
      observedDimension = dimension;
      if (rotateOnChange) sourceEpoch += 1;
    }
  }

  function resolveEndWaiters(): void {
    const waiters = [...endWaiters];
    endWaiters.clear();
    for (const waiter of waiters) waiter();
  }

  function handleEnd(connection: Connection, reason?: unknown): void {
    const wasActive = isActive(connection);
    if (!wasActive && retiredToken !== connection.token) return;

    connectionEnded = true;

    if (wasActive) {
      actionRuntime.abortActive("connection_lost", "the connection ended during an action");
      lastTerminationReason ??= describeReason(reason);
      ownerEventSource.record({
        type: "connection.ended",
        reason: lastTerminationReason,
      });
      retireConnection(connection);
      if (state === "starting") {
        const message = `connection ended before the first spawn: ${lastTerminationReason}`;
        failInitialize(
          new MinecraftAdapterError("ended_before_spawn", message, { cause: lastError })
        );
      } else {
        markTerminalFromConnection();
      }
    } else {
      retiredToken = null;
      // A late end confirms cleanup only. It never reclassifies the first
      // termination fact or revives the owner.
    }

    // Lifecycle listeners stay attached and are guarded by connection identity. A late
    // error therefore cannot crash the host and a late spawn/kick/end cannot
    // mutate the owner; removal alone would be a weaker proof.
    if (ownedBot === connection.bot) ownedBot = null;
    resolveEndWaiters();
  }

  function pruneBoundedMap<K, V>(map: Map<K, V>, maxSize: number): void {
    while (map.size >= maxSize) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  function maybeRecordHazardExposed(
    bot: MinecraftSnapshotBotView,
    oldBlock: unknown,
    newBlock: unknown
  ): void {
    const oldRec = recordOrNull(oldBlock);
    const newRec = recordOrNull(newBlock);
    const oldName = normalizeBlockName(oldRec?.name);
    const newName = normalizeBlockName(newRec?.name);
    if (
      oldName === null ||
      PASSABLE_BREACH_BLOCKS.has(oldName) ||
      HAZARD_FLUID_NAMES.has(oldName)
    ) {
      return;
    }
    if (newName === null || !PASSABLE_BREACH_BLOCKS.has(newName)) {
      return;
    }
    const breachPos =
      readBlockIntPosition(newRec) ?? readBlockIntPosition(oldRec);
    if (breachPos === null) return;
    const selfPos = entityPositionOf(bot);
    if (selfPos === null) return;
    const breachDistance = Math.hypot(
      breachPos.x + 0.5 - selfPos.x,
      breachPos.y + 0.5 - selfPos.y,
      breachPos.z + 0.5 - selfPos.z
    );
    if (breachDistance > HAZARD_BREACH_MAX_DISTANCE) return;

    const eye: MinecraftVec3 = {
      x: selfPos.x,
      y: selfPos.y + PLAYER_EYE_HEIGHT,
      z: selfPos.z,
    };
    const feetY = Math.floor(selfPos.y);
    const readNameForVisibility = (
      x: number,
      y: number,
      z: number
    ): string | null =>
      x === breachPos.x && y === breachPos.y && z === breachPos.z
        ? newName
        : readBlockNameAt(bot, x, y, z);
    const ts = now();

    for (const [ox, oy, oz] of CARDINAL_FACE_OFFSETS) {
      const fluidPos: MinecraftBlockPosition = {
        x: breachPos.x + ox,
        y: breachPos.y + oy,
        z: breachPos.z + oz,
      };
      let fluidBlock: unknown;
      try {
        fluidBlock = bot.blockAt?.(new Vec3(fluidPos.x, fluidPos.y, fluidPos.z));
      } catch {
        continue;
      }
      const fluidRec = recordOrNull(fluidBlock);
      const fluidName = normalizeBlockName(fluidRec?.name);
      if (fluidName !== "lava" && fluidName !== "water") continue;

      // Zero-X-Ray guard: never emit for a fluid block occluded behind solid terrain.
      if (!isBlockVisuallyObserved(readNameForVisibility, eye, fluidPos)) {
        continue;
      }

      const cooldownKey = `${breachPos.x},${breachPos.y},${breachPos.z}:${fluidPos.x},${fluidPos.y},${fluidPos.z}`;
      const lastEmitted = hazardExposedCooldowns.get(cooldownKey);
      if (lastEmitted !== undefined && ts - lastEmitted < HAZARD_EXPOSED_COOLDOWN_MS) {
        continue;
      }

      const isSource = readFluidIsSource(fluidBlock);
      const dy = fluidPos.y - feetY;
      // Only fluids at/above the breach (side breach or overhead leak) whose
      // breach opening is at least at feetY - 1 can flow toward the player.
      const canFlowTowardPlayer =
        fluidPos.y >= breachPos.y && breachPos.y >= feetY - 1;

      let adjacentSameFluidCount = 0;
      for (const [nx, ny, nz] of FLUID_POOL_NEIGHBOR_OFFSETS) {
        const ax = fluidPos.x + nx;
        const ay = fluidPos.y + ny;
        const az = fluidPos.z + nz;
        if (ax === breachPos.x && ay === breachPos.y && az === breachPos.z) {
          continue;
        }
        const adjName = normalizeBlockName(readBlockNameAt(bot, ax, ay, az));
        if (
          adjName === fluidName &&
          isBlockVisuallyObserved(readNameForVisibility, eye, { x: ax, y: ay, z: az })
        ) {
          adjacentSameFluidCount += 1;
        }
      }

      const dist =
        Math.round(
          Math.hypot(
            fluidPos.x + 0.5 - selfPos.x,
            fluidPos.y + 0.5 - selfPos.y,
            fluidPos.z + 0.5 - selfPos.z
          ) * 100
        ) / 100;

      if (lastEmitted === undefined) {
        pruneBoundedMap(hazardExposedCooldowns, HAZARD_EXPOSED_TRACKER_MAX);
      }
      hazardExposedCooldowns.set(cooldownKey, ts);

      ownerEventSource.record({
        type: "world.hazard_exposed",
        blockName: fluidName,
        isSource,
        position: fluidPos,
        breachPosition: breachPos,
        dy,
        canFlowTowardPlayer,
        adjacentSameFluidCount,
        distance: dist,
      });
    }
  }

  function maybeRecordEntityApproached(bot: MinecraftSnapshotBotView, entity: unknown): void {
    const selfPos = entityPositionOf(bot);
    if (selfPos === null) return;
    // Let exit-radius cleanup run even when a tracked entity moves beyond
    // ENTITY_EVENT_RADIUS or GHAST_APPROACH_EXIT_RADIUS.
    const fact = eventEntityFact(bot, entity, selfPos, Number.POSITIVE_INFINITY);
    if (fact === null || fact.position === null || fact.distance === null) return;
    const distance = fact.distance;
    if (fact.type === "projectile") return;
    const prev = approachedEntities.get(fact.entityId);
    const isGhast = fact.name?.replace(/^minecraft:/, "") === "ghast";
    const isHostile = fact.type === "hostile";
    const { enterRadius, exitRadius, cooldownMs } = isGhast
      ? {
          enterRadius: GHAST_APPROACH_ENTER_RADIUS,
          exitRadius: GHAST_APPROACH_EXIT_RADIUS,
          cooldownMs: GHAST_APPROACH_COOLDOWN_MS,
        }
      : isHostile
        ? {
            enterRadius: HOSTILE_APPROACH_ENTER_RADIUS,
            exitRadius: HOSTILE_APPROACH_EXIT_RADIUS,
            cooldownMs: HOSTILE_APPROACH_COOLDOWN_MS,
          }
        : {
            enterRadius: ENTITY_APPROACH_ENTER_RADIUS,
            exitRadius: ENTITY_APPROACH_EXIT_RADIUS,
            cooldownMs: ENTITY_APPROACH_COOLDOWN_MS,
          };
    if (fact.distance > exitRadius) {
      if (prev !== undefined) {
        approachedEntities.delete(fact.entityId);
      }
      approachOcclusionChecks.delete(fact.entityId);
      return;
    }
    if (fact.distance > enterRadius) return;
    const ts = now();
    if (prev !== undefined && prev.inside) {
      const crossedIntoCloseUrgent =
        isHostile &&
        HOSTILE_APPROACH_URGENT_THRESHOLDS.some(
          (radius) => prev.lastEmittedDistance > radius && distance <= radius
        );
      const closedMeaningfully =
        distance <= prev.lastEmittedDistance - ENTITY_APPROACH_CLOSER_DELTA;
      if (
        !crossedIntoCloseUrgent &&
        (!closedMeaningfully || ts - prev.lastEmittedAt < cooldownMs)
      ) {
        return;
      }
    }
    const poses = `${quarterBlockKey(fact.position)}:${quarterBlockKey({
      ...selfPos,
      y: selfPos.y + PLAYER_EYE_HEIGHT,
    })}`;
    const check = approachOcclusionChecks.get(fact.entityId);
    if (check?.poses === poses && ts - check.checkedAt < ENTITY_APPROACH_OCCLUSION_RETRY_MS) {
      return;
    }
    if (check === undefined) {
      pruneBoundedMap(approachOcclusionChecks, ENTITY_APPROACH_TRACKER_MAX);
    }
    approachOcclusionChecks.set(fact.entityId, { poses, checkedAt: ts });
    if (!isEntityVisuallyUnoccluded(bot, entity, fact.position, selfPos)) return;
    const barrier = findDirectPathBarrier(
      (x, y, z) => readBlockNameAt(bot, x, y, z),
      selfPos,
      fact.position,
      (x, y, z) => {
        try {
          const block = recordOrNull(bot.blockAt?.(new Vec3(x, y, z)));
          return typeof block?.getProperties === "function" ? recordOrNull(block.getProperties()) : null;
        } catch {
          return null;
        }
      }
    );
    approachOcclusionChecks.delete(fact.entityId);
    if (prev === undefined) {
      pruneBoundedMap(approachedEntities, ENTITY_APPROACH_TRACKER_MAX);
    }
    approachedEntities.set(fact.entityId, {
      inside: true,
      lastEmittedAt: ts,
      lastEmittedDistance: fact.distance,
    });
    const aggressive =
      fact.name?.replace(/^minecraft:/, "") === "zombified_piglin"
        ? isAggressiveMobMetadata(entity)
        : undefined;
    ownerEventSource.record({
      type: "entity.approached",
      entity: fact,
      entityId: fact.entityId,
      entityName: fact.name,
      entityType: fact.type,
      distance: fact.distance,
      position: fact.position,
      ...(barrier === null ? {} : { barrier }),
      ...(aggressive === undefined ? {} : { aggressive }),
    });
  }

  function maybeRecordVisualCreeperFuse(bot: MinecraftSnapshotBotView, entity: unknown): void {
    const fuseState = creeperFuseStateOf(entity);
    if (fuseState === null) return;
    const fact = eventEntityFact(bot, entity);
    if (fact === null) return;
    const prevState = lastCreeperSwellState.get(fact.entityId);
    if (prevState === undefined) {
      pruneBoundedMap(lastCreeperSwellState, ENTITY_APPROACH_TRACKER_MAX);
    }
    lastCreeperSwellState.set(fact.entityId, fuseState);
    if (fuseState <= 0) return;
    if (
      fact.position === null ||
      fact.distance === null ||
      fact.distance > CREEPER_FUSE_VISUAL_MAX_DISTANCE
    ) {
      return;
    }
    if (!isEntityVisuallyUnoccluded(bot, entity, fact.position)) return;
    const ts = now();
    const lastEmitted = ignitedCreepers.get(fact.entityId);
    if (lastEmitted !== undefined && ts - lastEmitted < CREEPER_FUSE_COOLDOWN_MS) {
      return;
    }
    if (lastEmitted === undefined) {
      pruneBoundedMap(ignitedCreepers, ENTITY_APPROACH_TRACKER_MAX);
    }
    ignitedCreepers.set(fact.entityId, ts);
    ownerEventSource.record({
      type: "entity.fuse",
      source: "visual",
      entityId: fact.entityId,
      entityName: fact.name,
      position: fact.position,
      distance: fact.distance,
    });
  }

  function maybeRecordSoundCreeperFuse(
    bot: MinecraftSnapshotBotView,
    soundName: string,
    soundPos: MinecraftVec3 | null
  ): void {
    if (soundName.replace(/^minecraft:/, "") !== "entity.creeper.primed") return;
    const selfPos = entityPositionOf(bot);
    const soundDistance =
      soundPos !== null && selfPos !== null
        ? Math.hypot(soundPos.x - selfPos.x, soundPos.y - selfPos.y, soundPos.z - selfPos.z)
        : null;
    if (soundDistance !== null && soundDistance > CREEPER_FUSE_SOUND_MAX_DISTANCE) return;

    let matchedId: string | null = null;
    let matchedPos: MinecraftVec3 | null = soundPos;
    let matchedDist: number | null = soundDistance;
    const entities = recordOrNull(bot.entities);
    if (entities !== null && soundPos !== null) {
      let bestDelta = 2.5;
      for (const candidate of Object.values(entities)) {
        const rec = recordOrNull(candidate);
        if (rec === null || rec.name !== "creeper") continue;
        const fact = eventEntityFact(bot, rec);
        if (fact === null || fact.position === null) continue;
        // Zero x-ray: only attribute entityId/exact entity coordinates when the creeper is visually unoccluded.
        if (!isEntityVisuallyUnoccluded(bot, rec, fact.position)) continue;
        const delta = Math.hypot(
          fact.position.x - soundPos.x,
          fact.position.y - soundPos.y,
          fact.position.z - soundPos.z
        );
        if (delta <= bestDelta) {
          bestDelta = delta;
          matchedId = fact.entityId;
          matchedPos = fact.position;
          matchedDist = fact.distance;
        }
      }
    }

    const ts = now();
    const dedupeKey = matchedId ?? "sound";
    const lastEmitted = ignitedCreepers.get(dedupeKey);
    if (lastEmitted !== undefined && ts - lastEmitted < CREEPER_FUSE_COOLDOWN_MS) return;
    if (matchedId === null) {
      for (const emittedAt of ignitedCreepers.values()) {
        if (ts - emittedAt < CREEPER_FUSE_COOLDOWN_MS) return;
      }
    }
    if (lastEmitted === undefined) {
      pruneBoundedMap(ignitedCreepers, ENTITY_APPROACH_TRACKER_MAX);
    }
    ignitedCreepers.set(dedupeKey, ts);
    ownerEventSource.record({
      type: "entity.fuse",
      source: "sound",
      entityId: matchedId,
      entityName: "creeper",
      position: matchedPos,
      distance: matchedDist,
    });
  }

  function createConnection(bot: MinecraftOwnedBot): Connection {
    const token = {};
    let lastItemBreakSoundAt = -Infinity;
    let previousLifeItems = new WeakSet<object>();
    function resetEquipment(): void {
      connection.detachEquipment?.();
      // The SDK retains the same inventory across respawn until the server resynchronizes it.
      const slots = bot.inventory?.slots;
      previousLifeItems = new WeakSet(Array.isArray(slots) ? slots.filter((item) => item !== null && typeof item === "object") : []);
    }

    function observeEquipment(): void {
      const inventory = bot.inventory;
      if (!inventory?.on || !inventory.removeListener || connection.detachEquipment) return;
      const canObserve = () =>
        isActive(connection) && state === "ready" && !eventsClosing && connection.detachEquipment === detach &&
        bot.isAlive !== false && (finiteOrNull(bot.health) ?? 1) > 0 &&
        bot.currentWindow == null && inventory.selectedItem == null;
      const onSlot = (index: number, oldItem: unknown, newItem: object | null) => {
        if (newItem !== null) {
          previousLifeItems.delete(newItem);
          return;
        }
        // A slot changed by an SDK call (including nested equips) is a local inventory prediction.
        if (!canObserve() || actionRuntime.writeContext() !== null) return;
        const slot = index >= 36 && index <= 44 && bot.quickBarSlot === index - 36
          ? "main_hand" : FIXED_EQUIPMENT_SLOTS.get(index);
        if (slot === undefined) return;
        const item = recordOrNull(oldItem);
        if (!item || previousLifeItems.has(item) || !isNonEmptyString(item.name)) return;
        const { name: itemName, maxDurability, durabilityUsed } = item;
        if (!isDurability(maxDurability) || maxDurability === 0) return;
        const remaining = isDurability(durabilityUsed) ? Math.max(0, maxDurability - durabilityUsed) : null;
        const soundAge = now() - lastItemBreakSoundAt;
        const heardBreak = soundAge >= 0 && soundAge <= 1_000;
        const lowDurability = remaining !== null && remaining <= Math.max(20, Math.ceil(maxDurability * 0.15));
        if (!heardBreak && (!lowDurability || actionRuntime.isInventoryActionInFlight())) return;
        const epoch = sourceEpoch;
        const enchants = enchantmentNamesOf(item.enchants);
        // Prismarine's cursor swap and Mineflayer's window_items both set the cursor after updateSlot.
        queueMicrotask(() => {
          if (sourceEpoch !== epoch || !canObserve()) return;
          ownerEventSource.record({
            type: "player.equipment_broken", slot, itemName, maxDurability,
            lastObservedRemainingDurability: remaining,
            ...(enchants?.length ? { enchants } : {}),
          });
        });
      };
      const detach = () => {
        inventory.removeListener?.("updateSlot", onSlot);
        connection.detachEquipment = undefined;
        lastItemBreakSoundAt = -Infinity;
      };
      connection.detachEquipment = detach;
      inventory.on("updateSlot", onSlot);
    }
    // Mineflayer 1.20.1 looks up 0-based `sound_effect` registry IDs directly
    // in `minecraft-data("1.20.1").sounds` (which is 1-based: sounds[0] is
    // undefined, sounds[1] is ID 0), shifting every numeric sound name by -1.
    // A `sound_effect` pre-listener captures the corrected registry name
    // synchronously before Mineflayer emits `soundEffectHeard`.
    let pendingSoundCorrection: {
      readonly wrongName: string;
      readonly correctedName: string;
    } | null = null;
    const dispatchNamedSound = (
      name: string,
      position: unknown,
      volume: unknown,
      pitch: unknown
    ): void => {
      const point = recordOrNull(position);
      const located =
        point !== null &&
        finiteOrNull(point.x) !== null &&
        finiteOrNull(point.y) !== null &&
        finiteOrNull(point.z) !== null;
      const signal: MinecraftSoundSignal = {
        kind: "named_sound",
        name,
        // A missing or unreadable position keeps the clue but not a
        // direction; it is never guessed from another field.
        position: located
          ? {
              x: point.x as number,
              y: point.y as number,
              z: point.z as number,
            }
          : null,
        volume: finiteOrNull(volume),
        pitch: finiteOrNull(pitch),
        receivedAt: now(),
      };
      if (connection.detachEquipment && name.replace(/^minecraft:/, "") === "entity.item.break") {
        const self = entityPositionOf(bot);
        if (position == null || (self !== null && signal.position !== null && distance(self, signal.position) <= 3)) {
          lastItemBreakSoundAt = signal.receivedAt;
        }
      }
      for (const listener of soundListeners) {
        try {
          listener(signal);
        } catch {
          // A protocol sound must not break the SDK event path.
        }
      }
      maybeRecordSoundCreeperFuse(bot, name, signal.position);
    };
    const settleDimensionPose = () => {
      if (!isActive(connection) || state !== "ready") return;
      connection.dimensionTransitionPendingPose = false;
      connection.dimensionPoseSettled =
        observedDimension !== UNKNOWN_DIMENSION && (finiteOrNull(bot.health) ?? 20) > 0;
    };
    const connection: Connection = {
      token,
      bot,
      dimensionPoseSettled: false,
      dimensionTransitionPendingPose: false,
      handlers: {
        spawn: () => {
          if (!isActive(connection) || eventsClosing) return;
          observeEquipment();
          if (state !== "starting") return settleDimensionPose();
          refreshObservedDimension(connection, false);
          if (isNonEmptyString(bot.version)) observedVersion = bot.version;
          state = "ready";
          settleDimensionPose();
          lastHealth = finiteOrNull(bot.health);
          lastFood = finiteOrNull(bot.food);
          lastOxygen = normalizedOxygenOf(bot);
          ownerEventSource.record({
            type: "connection.spawned",
            username: isNonEmptyString(bot.username) ? bot.username : settings.username,
            dimension: observedDimension,
            gameVersion: observedVersion,
          });
          notifyBotLifecycle("ready", bot);
          settle(null);
        },
        game: () => {
          if (!isActive(connection)) return;
          if (state !== "starting" && state !== "ready") return;
          const previous = observedDimension;
          refreshObservedDimension(connection, state === "ready");
          if (
            state === "ready" &&
            previous !== UNKNOWN_DIMENSION &&
            observedDimension !== previous
          ) {
            // Mineflayer keeps the old grounded pose until the destination position arrives.
            connection.dimensionPoseSettled = false;
            connection.dimensionTransitionPendingPose = true;
            lastItemBreakSoundAt = -Infinity;
            clearProximityTracking();
            actionRuntime.abortActive(
              "environment_changed",
              "the dimension changed during an action",
              { dimensionChanged: true }
            );
            ownerEventSource.record({
              type: "connection.dimension_changed",
              from: previous,
              to: observedDimension,
            });
          }
        },
        kicked: (reason?: unknown) => {
          if (!isActive(connection)) return;
          actionRuntime.abortActive("connection_lost", "the connection was kicked during an action");
          const reasonText = describeReason(reason);
          const message = `connection was kicked: ${reasonText}`;
          ownerEventSource.record({ type: "connection.kicked", reason: reasonText });
          if (state === "starting") {
            failInitialize(new MinecraftAdapterError("kicked", message));
            retireConnection(connection);
            requestTermination("ludens.kicked");
            forceCloseTransport(connection.bot);
            return;
          }
          markTerminalFromConnection(message);
          retireConnection(connection);
          forceCloseTransport(connection.bot);
        },
        error: (error?: unknown) => {
          if (!isActive(connection)) return;
          lastError = error;
        },
        end: (reason?: unknown) => handleEnd(connection, reason),
        death: () => {
          if (!isActive(connection) || eventsClosing) return;
          const preDeathItems =
            readCarriedInventoryCounts(bot as unknown as MinecraftSnapshotBotView) ??
            new Map<string, MinecraftLastDeathItem>();
          const preDeathInventory = formatInventorySummaryList(preDeathItems);
          resetEquipment();
          connection.dimensionPoseSettled = false;
          leashTracker.handleEntityGone(selfEntityIdOf(bot));
          const buildDeathFacts = () => {
            const diedAt = now();
            const entity = recordOrNull(bot.entity);
            const pos = recordOrNull(entity?.position);
            const px = finiteOrNull(pos?.x);
            const py = finiteOrNull(pos?.y);
            const pz = finiteOrNull(pos?.z);
            const blockPos =
              px !== null && py !== null && pz !== null
                ? { x: Math.floor(px), y: Math.floor(py), z: Math.floor(pz) }
                : null;
            const position =
              blockPos !== null
                ? `(${blockPos.x},${blockPos.y},${blockPos.z})`
                : undefined;
            lastDeath =
              blockPos === null
                ? null
                : {
                    position: blockPos,
                    dimension: observedDimension,
                    diedAt,
                    ...(preDeathInventory === undefined ? {} : { preDeathInventory }),
                    preDeathItems,
                    respawnedAt: null,
                    inventorySyncedAfterRespawn: false,
                    inventoryState: preDeathItems.size > 0 ? "pending" : "empty",
                  };
            const recentHurt =
              lastHurtSource !== null && diedAt - lastHurtAt <= 15_000
                ? lastHurtSource
                : undefined;
            const light =
              px !== null && py !== null && pz !== null
                ? readOverworldFeetLightSummary(
                    bot as unknown as MinecraftSnapshotBotView,
                    observedDimension,
                    { x: Math.floor(px), y: Math.floor(py + 0.15), z: Math.floor(pz) }
                  ) ?? undefined
                : undefined;
            const oxygen = normalizedOxygenOf(bot) ?? lastOxygen;
            const food = finiteOrNull(bot.food);
            return {
              type: "player.death" as const,
              ...(position === undefined ? {} : { position }),
              ...(recentHurt === undefined ? {} : { lastHurtSource: recentHurt }),
              ...(light === undefined ? {} : { light }),
              ...(oxygen !== null && oxygen <= 10 ? { oxygen } : {}),
              ...(food !== null && food <= 0 ? { food } : {}),
              ...(preDeathInventory === undefined ? {} : { preDeathInventory }),
            };
          };
          if (state === "starting") {
            // Logging in while already dead (health === 0) with respawn:false
            // never emits `spawn` until the Agent explicitly calls player.respawn.
            // Transition to ready honestly so the Agent observes health=0 and
            // can invoke player.respawn instead of timing out at initialize().
            refreshObservedDimension(connection, false);
            if (isNonEmptyString(bot.version)) observedVersion = bot.version;
            state = "ready";
            lastHealth = finiteOrNull(bot.health) ?? 0;
            ownerEventSource.record({
              type: "connection.spawned",
              username: isNonEmptyString(bot.username) ? bot.username : settings.username,
              dimension: observedDimension,
              gameVersion: observedVersion,
            });
            ownerEventSource.record(buildDeathFacts());
            notifyBotLifecycle("ready", bot);
            settle(null);
            return;
          }
          if (state !== "ready") return;
          actionRuntime.abortActive(
            "environment_changed",
            "player died during an action",
            { playerDied: true }
          );
          ownerEventSource.record(buildDeathFacts());
        },
        respawn: () => {
          if (!isActive(connection)) return;
          resetEquipment();
          resetRespawnOxygen(bot);
          if (state !== "ready") return;
          if (lastDeath !== null) {
            lastDeath.respawnedAt = now();
            lastDeath.inventorySyncedAfterRespawn = false;
          }
          lastOxygen = normalizedOxygenOf(bot);
          lastHurtSource = null;
          lastHurtAt = 0;
          clearProximityTracking();
          ownerEventSource.record({
            type: "player.respawned",
            dimension: observedDimension,
          });
        },
        health: () => {
          if (!isActive(connection) || eventsClosing) return;
          const health = finiteOrNull(bot.health);
          if (health !== null && health <= 0) connection.dimensionPoseSettled = false;
          if (health !== null && health > 0) reconcileLastDeathInventory(bot, now());
          if (state === "starting" && health !== null && health <= 0) {
            refreshObservedDimension(connection, false);
            if (isNonEmptyString(bot.version)) observedVersion = bot.version;
            state = "ready";
            lastHealth = health;
            lastFood = finiteOrNull(bot.food);
            ownerEventSource.record({
              type: "connection.spawned",
              username: isNonEmptyString(bot.username) ? bot.username : settings.username,
              dimension: observedDimension,
              gameVersion: observedVersion,
            });
            ownerEventSource.record({ type: "player.death" });
            notifyBotLifecycle("ready", bot);
            settle(null);
            return;
          }
          if (state !== "ready") return;
          const food = finiteOrNull(bot.food);
          const oxygen = normalizedOxygenOf(bot);
          ownerEventSource.record({
            type: "player.health_changed",
            health,
            food,
            previousHealth: lastHealth,
            previousFood: lastFood,
            ...(oxygen !== null && oxygen <= 10
              ? { oxygen, previousOxygen: lastOxygen }
              : {}),
          });
          lastHealth = health;
          lastFood = food;
          if (oxygen !== null) lastOxygen = oxygen;
        },
        breath: () => {
          if (!isActive(connection) || state !== "ready" || eventsClosing) return;
          const oxygen = normalizedOxygenOf(bot);
          const prevOxy = lastOxygen;
          lastOxygen = oxygen;
          if (
            oxygen !== null &&
            oxygen <= 10 &&
            (prevOxy === null || oxygen < prevOxy)
          ) {
            const health = finiteOrNull(bot.health);
            const food = finiteOrNull(bot.food);
            ownerEventSource.record({
              type: "player.health_changed",
              health,
              food,
              previousHealth: health,
              previousFood: food,
              oxygen,
              previousOxygen: prevOxy,
            });
          }
        },
        entityHurt: (entity?: unknown, source?: unknown) => {
          if (!isActive(connection) || state !== "ready") return;
          const selfId = selfEntityIdOf(bot);
          const candidate = recordOrNull(entity);
          const candidateId = finiteOrNull(candidate?.id);
          const isSelf =
            entity === bot.entity ||
            (selfId !== null && candidateId !== null && candidateId === selfId);
          if (!isSelf) return;
          const sourceRecord = recordOrNull(source);
          const sourceId = finiteOrNull(sourceRecord?.id);
          const sourceName = isNonEmptyString(sourceRecord?.name)
            ? sourceRecord.name
            : null;
          if (sourceName !== null) {
            lastHurtSource = sourceName;
            lastHurtAt = now();
          }
          ownerEventSource.record({
            type: "player.hurt",
            health: finiteOrNull(bot.health),
            sourceEntityId:
              sourceId !== null && Number.isInteger(sourceId) ? String(sourceId) : null,
            sourceName,
          });
        },
        entitySpawn: (entity?: unknown) => {
          if (!isActive(connection) || state !== "ready") return;
          const fact = eventEntityFact(bot, entity);
          if (fact !== null && fact.type !== "projectile") {
            ownerEventSource.record({ type: "entity.spawned", entity: fact });
          }
          maybeRecordEntityApproached(bot, entity);
        },
        entityMoved: (entity?: unknown) => {
          if (!isActive(connection) || state !== "ready") return;
          if (entity !== undefined && entity === bot.vehicle) {
            const ts = now();
            if (ts - lastApproachMoveScanAt >= ENTITY_APPROACH_MOVE_SCAN_MS) {
              lastApproachMoveScanAt = ts;
              const entities = recordOrNull(bot.entities);
              if (entities !== null) {
                for (const candidate of Object.values(entities)) {
                  maybeRecordEntityApproached(bot, candidate);
                }
              }
            }
            for (const listener of visibilityPoseListeners) {
              try {
                listener();
              } catch {
                // A sampler wakeup must not break the SDK event path.
              }
            }
            return;
          }
          maybeRecordEntityApproached(bot, entity);
        },
        entityUpdate: (entity?: unknown) => {
          if (!isActive(connection) || state !== "ready") return;
          maybeRecordVisualCreeperFuse(bot, entity);
        },
        entityGone: (entity?: unknown) => {
          if (!isActive(connection)) return;
          if (entity !== undefined && bot.vehicle === entity) {
            bot.vehicle = null;
            const rider = recordOrNull(bot.entity);
            if (rider !== null && rider.vehicle === entity) rider.vehicle = null;
          }
          const rawId = recordOrNull(entity)?.id;
          leashTracker.handleEntityGone(rawId);
          if (state !== "ready") return;
          if (typeof rawId === "number" && Number.isInteger(rawId)) {
            const key = String(rawId);
            approachedEntities.delete(key);
            approachOcclusionChecks.delete(key);
            ignitedCreepers.delete(key);
            lastCreeperSwellState.delete(key);
          }
          const fact = eventEntityFact(bot, entity);
          if (fact !== null && fact.type !== "projectile") {
            ownerEventSource.record({ type: "entity.removed", entity: fact });
          }
        },
        chat: (username?: unknown, message?: unknown) => {
          if (!isActive(connection) || state !== "ready") return;
          if (typeof username !== "string" || typeof message !== "string") return;
          const sender = sanitizeMinecraftText(username, 48);
          if (sender.length === 0) return;
          const selfName = sanitizeMinecraftText(
            isNonEmptyString(bot.username) ? bot.username : settings.username,
            48
          );
          if (sender.toLowerCase() === selfName.toLowerCase()) return;
          const cleaned = sanitizeMinecraftText(message, MAX_CHAT_CHARS);
          if (cleaned.length === 0) return;
          ownerEventSource.record({ type: "chat.message", username: sender, text: cleaned });
        },
        messagestr: (message?: unknown) => {
          if (!isActive(connection) || state !== "ready") return;
          const text = String(message ?? "").trim();
          if (/^Respawn point set$/i.test(text)) {
            const pos = entityPositionOf(bot);
            if (pos !== null && observedDimension !== UNKNOWN_DIMENSION) {
              personalRespawn = {
                position: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
                dimension: observedDimension,
              };
            }
            return;
          }
          if (/^(?:You have no home bed or charged respawn anchor|Your home bed was missing or obstructed)/i.test(text)) {
            personalRespawn = null;
            return;
          }
          const selfName = isNonEmptyString(bot.username)
            ? bot.username
            : settings.username;
          if (parseSelfAdvancementMessage(text, selfName) !== null) {
            ownerEventSource.record({
              type: "chat.message",
              username: null,
              text: text.slice(0, MAX_CHAT_CHARS),
            });
          }
        },
        forcedMove: settleDimensionPose,
        blockUpdate: (oldBlock?: unknown, newBlock?: unknown) => {
          if (!isActive(connection) || state !== "ready" || eventsClosing) return;
          maybeRecordHazardExposed(bot, oldBlock, newBlock);
          const newRec = recordOrNull(newBlock);
          const newName = normalizeBlockName(newRec?.name);
          if (newName !== null && isOpenCraterBlock(newName)) {
            const oldRec = recordOrNull(oldBlock);
            const pos = readBlockIntPosition(newRec) ?? readBlockIntPosition(oldRec);
            if (pos !== null) {
              const oldName = normalizeBlockName(oldRec?.name);
              const ts = now();
              if (recentExplosionBlockUpdates.size >= MAX_RECENT_EXPLOSION_BLOCK_UPDATES) {
                for (const [k, entry] of recentExplosionBlockUpdates) {
                  if (ts - entry.at > RECENT_EXPLOSION_BLOCK_TTL_MS) {
                    recentExplosionBlockUpdates.delete(k);
                  }
                }
                if (recentExplosionBlockUpdates.size >= MAX_RECENT_EXPLOSION_BLOCK_UPDATES) {
                  const oldest = recentExplosionBlockUpdates.keys().next().value;
                  if (oldest !== undefined) recentExplosionBlockUpdates.delete(oldest);
                }
              }
              recentExplosionBlockUpdates.set(cellKey(pos), {
                wasSolid: oldName !== null && !isOpenCraterBlock(oldName),
                at: ts,
              });
            }
          }
        },
        move: () => {
          if (!isActive(connection) || state !== "ready") return;
          settleDimensionPose();
          const ts = now();
          if (ts - lastApproachMoveScanAt >= ENTITY_APPROACH_MOVE_SCAN_MS) {
            lastApproachMoveScanAt = ts;
            const entities = recordOrNull(bot.entities);
            if (entities !== null) {
              for (const candidate of Object.values(entities)) {
                maybeRecordEntityApproached(bot, candidate);
              }
            }
          }
          for (const listener of visibilityPoseListeners) {
            try {
              listener();
            } catch {
              // A sampler wakeup must not break the SDK event path. The Host
              // records scan errors on its own scheduling path.
            }
          }
        },
        soundEffectPacket: (packet) => {
          pendingSoundCorrection = null;
          if (!isActive(connection) || state !== "ready") return;
          const sounds = (bot as MinecraftBotWithClient).registry?.sounds;
          if (!sounds || sounds[0] !== undefined || typeof sounds[1]?.name !== "string") return;
          const record = recordOrNull(packet);
          if (record === null) return;
          const holder = recordOrNull(record.sound);
          let rawId: number | null;
          if (holder !== null) {
            if (holder.data !== undefined && holder.data !== null) return;
            rawId = finiteOrNull(holder.soundId);
          } else {
            rawId = finiteOrNull(record.soundId);
          }
          if (rawId === null || !Number.isInteger(rawId) || rawId < 0) return;
          const wrongName = sounds[rawId]?.name;
          const correctedName = sounds[rawId + 1]?.name;
          if (typeof correctedName !== "string" || correctedName.length === 0) return;
          if (typeof wrongName === "string" && wrongName.length > 0) {
            pendingSoundCorrection = { wrongName, correctedName };
            return;
          }
          // When rawId === 0, Mineflayer finds sounds[0] === undefined and only
          // emits `hardcodedSoundEffectHeard`; dispatch the 1-based entry directly.
          const px = finiteOrNull(record.x);
          const py = finiteOrNull(record.y);
          const pz = finiteOrNull(record.z);
          const position =
            px !== null && py !== null && pz !== null
              ? { x: px / 8, y: py / 8, z: pz / 8 }
              : null;
          dispatchNamedSound(correctedName, position, record.volume, record.pitch);
        },
        explosionPacket: (packet) => {
          if (!isActive(connection) || state !== "ready" || eventsClosing) return;
          const record = recordOrNull(packet);
          if (record === null) return;
          const x = finiteOrNull(record.x);
          const y = finiteOrNull(record.y);
          const z = finiteOrNull(record.z);
          if (x === null || y === null || z === null) return;

          const self = entityPositionOf(bot);
          const distance = self === null ? null : Math.hypot(x - self.x, y - self.y, z - self.z);
          if (distance !== null && distance > 48) return;
          const radius = finiteOrNull(record.radius);
          const offsets: readonly unknown[] = Array.isArray(record.affectedBlockOffsets)
            ? record.affectedBlockOffsets
            : Array.isArray(record.records) ? record.records : [];
          const affectedBlocks: MinecraftBlockPosition[] = [];
          const destroyedBlocks: MinecraftBlockPosition[] = [];
          let preExplosionObserved = false;
          const seen = new Set<string>();
          const ts = now();
          const hasBlockAt = typeof bot.blockAt === "function";
          // Mineflayer adds signed offsets before the world store floors the coordinates.
          const baseX = Math.floor(x);
          const baseY = Math.floor(y);
          const baseZ = Math.floor(z);
          for (const entry of offsets) {
            const offset = recordOrNull(entry);
            if (offset === null) continue;
            const { x: dx, y: dy, z: dz } = offset;
            if (
              typeof dx !== "number" || !Number.isSafeInteger(dx) ||
              typeof dy !== "number" || !Number.isSafeInteger(dy) ||
              typeof dz !== "number" || !Number.isSafeInteger(dz)
            ) continue;
            const cell = { x: baseX + dx, y: baseY + dy, z: baseZ + dz };
            if (!Number.isSafeInteger(cell.x) || !Number.isSafeInteger(cell.y) || !Number.isSafeInteger(cell.z)) {
              continue;
            }
            const key = cellKey(cell);
            if (seen.has(key)) continue;
            seen.add(key);
            if (affectedBlocks.length < MAX_EXPLOSION_BLOCKS) affectedBlocks.push(cell);
            const recentUpdate = recentExplosionBlockUpdates.get(key);
            if (recentUpdate !== undefined && ts - recentUpdate.at <= RECENT_EXPLOSION_BLOCK_TTL_MS) {
              recentExplosionBlockUpdates.delete(key);
              preExplosionObserved = true;
              if (recentUpdate.wasSolid && destroyedBlocks.length < MAX_EXPLOSION_DESTROYED_BLOCKS) {
                destroyedBlocks.push(cell);
              }
            } else if (hasBlockAt) {
              try {
                const liveBlock = recordOrNull(bot.blockAt!(new Vec3(cell.x, cell.y, cell.z)));
                const liveName = normalizeBlockName(liveBlock?.name);
                if (liveName !== null) {
                  preExplosionObserved = true;
                  if (!isOpenCraterBlock(liveName) && destroyedBlocks.length < MAX_EXPLOSION_DESTROYED_BLOCKS) {
                    destroyedBlocks.push(cell);
                  }
                }
              } catch {
                // Ignore transient unloaded chunk read errors; crater recording falls back safely.
              }
            }
          }

          ownerEventSource.record({
            type: "world.explosion",
            position: { x, y, z },
            distance,
            radius: radius !== null && radius >= 0 ? radius : null,
            affectedBlockCount: seen.size,
            ...(affectedBlocks.length > 0 ? { affectedBlocks } : {}),
            ...(preExplosionObserved ? { destroyedBlocks } : {}),
          });
        },
        soundEffect: (name, position, volume, pitch) => {
          const correction = pendingSoundCorrection;
          pendingSoundCorrection = null;
          if (!isActive(connection) || state !== "ready") return;
          if (typeof name !== "string" || name.length === 0) return;
          const resolvedName =
            correction !== null && name === correction.wrongName
              ? correction.correctedName
              : name;
          dispatchNamedSound(resolvedName, position, volume, pitch);
        },
        attachEntityPacket: (packet) => {
          if (!isActive(connection)) return;
          leashTracker.handleAttachEntityPacket(packet);
        },
        windowItemsPacket: (packet) => {
          if (!isActive(connection) || state !== "ready" || eventsClosing) return;
          if (recordOrNull(packet)?.windowId !== 0) return;
          if (lastDeath !== null && lastDeath.respawnedAt !== null) {
            lastDeath.inventorySyncedAfterRespawn = true;
            reconcileLastDeathInventory(bot, now());
          }
        },
        passengersPacket: (packet) => {
          if (!isActive(connection)) return;
          const update = recordOrNull(packet);
          const rider = recordOrNull(bot.entity);
          const vehicle = recordOrNull(bot.vehicle);
          // Mineflayer's 1.20.1 handler updates listed passengers only.
          if (vehicle !== null && rider !== null && update !== null && update.entityId === vehicle.id &&
            Array.isArray(update.passengers) && !update.passengers.includes(rider.id)) {
            bot.vehicle = null;
            if (rider.vehicle === vehicle) rider.vehicle = null;
          }
        },
        worldEvent: (packet) => {
          if (!isActive(connection) || state !== "ready") return;
          const record = recordOrNull(packet);
          if (record === null) return;
          const effectId = finiteOrNull(record.effectId);
          if (effectId !== 1015 && effectId !== 1016) return;
          const location = recordOrNull(record.location);
          const located =
            location !== null &&
            finiteOrNull(location.x) !== null &&
            finiteOrNull(location.y) !== null &&
            finiteOrNull(location.z) !== null;
          const event: MinecraftSoundWorldEvent =
            effectId === 1015 ? "ghast_warns" : "ghast_shoots";
          const signal: MinecraftSoundSignal = {
            kind: "world_event",
            event,
            // The verified event id remains attributable even if the packet's
            // location is unusable; direction stays unknown.
            position: located
              ? {
                  x: location.x as number,
                  y: location.y as number,
                  z: location.z as number,
                }
              : null,
            receivedAt: now(),
          };
          for (const listener of soundListeners) {
            try {
              listener(signal);
            } catch {
              // A protocol sound must not break the SDK event path.
            }
          }
        },
      },
    };
    return connection;
  }

  function attach(connection: Connection): void {
    connection.bot.on("spawn", connection.handlers.spawn);
    connection.bot.on("game", connection.handlers.game);
    connection.bot.on("kicked", connection.handlers.kicked);
    connection.bot.on("error", connection.handlers.error);
    connection.bot.on("end", connection.handlers.end);
    connection.bot.on("death", connection.handlers.death);
    connection.bot.on("respawn", connection.handlers.respawn);
    connection.bot.on("health", connection.handlers.health);
    connection.bot.on("breath", connection.handlers.breath);
    connection.bot.on("entityHurt", connection.handlers.entityHurt);
    connection.bot.on("entitySpawn", connection.handlers.entitySpawn);
    connection.bot.on("entityMoved", connection.handlers.entityMoved);
    connection.bot.on("entityUpdate", connection.handlers.entityUpdate);
    connection.bot.on("entityGone", connection.handlers.entityGone);
    connection.bot.on("chat", connection.handlers.chat);
    connection.bot.on("messagestr", connection.handlers.messagestr);
    connection.bot.on("forcedMove", connection.handlers.forcedMove);
    connection.bot.on("blockUpdate", connection.handlers.blockUpdate);
    connection.bot.on("move", connection.handlers.move);
    connection.bot.on("soundEffectHeard", connection.handlers.soundEffect);
    const client = (connection.bot as MinecraftBotWithClient)._client;
    if (typeof client?.prependListener === "function") {
      client.prependListener("sound_effect", connection.handlers.soundEffectPacket);
    }
    if (typeof client?.on === "function") {
      client.on("explosion", connection.handlers.explosionPacket);
      client.on("world_event", connection.handlers.worldEvent);
      client.on("attach_entity", connection.handlers.attachEntityPacket);
      client.on("set_passengers", connection.handlers.passengersPacket);
      client.on("window_items", connection.handlers.windowItemsPacket);
    }
  }

  function requestTermination(reason: string): void {
    if (terminationRequested) return;
    const target = ownedBot;
    if (!target) return;
    terminationRequested = true;
    try {
      if (typeof target.quit === "function") target.quit(reason);
      else target.end(reason);
    } catch (error) {
      terminationError = error;
    }
  }

  function waitForEnd(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      const waiter = () => {
        if (timer) clearTimeout(timer);
        resolve();
      };
      // Deliberately ref'd: the bounded failure must still be delivered when
      // the SDK has no remaining handles.
      timer = setTimeout(() => {
        endWaiters.delete(waiter);
        forceCloseTransport(ownedBot);
        reject(
          new MinecraftAdapterError(
            "close_unconfirmed",
            `close was not confirmed within ${closeTimeoutMs}ms`,
            { cause: terminationError ?? lastError }
          )
        );
      }, closeTimeoutMs);
      endWaiters.add(waiter);
    });
  }

  function closedDetail(): string {
    // Every terminal path sets a cause before the state becomes closing/ended.
    const cause = closedBy as ClosedBy;
    if (cause === "owner") return "this adapter owner was closed by shutdown";
    if (cause === "connection") {
      return `the connection ended: ${lastTerminationReason as string}`;
    }
    return `initialization failed: ${terminalReason as string}`;
  }

  function environmentDimension(): string {
    if (state === "starting" || state === "ready") return observedDimension;
    return UNKNOWN_DIMENSION;
  }

  function environmentRevision(): string {
    return `minecraft-env:${sourceEpoch}:${state}:${environmentDimension()}:${worldIdentity}`;
  }

  function readEnvironmentIdentity(): MinecraftEnvironmentIdentity {
    return Object.freeze({
      gameVersion: Object.freeze({
        scheme: GAME_VERSION_SCHEME,
        value: observedVersion ?? settings.version,
      }),
      serverIdentity,
      worldIdentity,
      ownerId: ownerToken,
      dimension: environmentDimension(),
      sourceEpoch,
      environmentRevision: environmentRevision(),
    });
  }

  function readResourceMetrics(): AdapterResourceMetricCatalog {
    const registry = active?.bot?.registry;
    const rawFoods =
      typeof registry === "object" && registry !== null && "foodsByName" in registry
        ? (registry as { readonly foodsByName?: unknown }).foodsByName
        : undefined;
    const foodsByName =
      typeof rawFoods === "object" && rawFoods !== null && !Array.isArray(rawFoods)
        ? (rawFoods as Readonly<Record<string, unknown>>)
        : undefined;
    return buildMinecraftResourceMetrics(foodsByName);
  }

  function snapshotOnlineState(): MinecraftSnapshotOnlineState {
    if (state === "ready") return "online";
    if (state === "starting" || state === "closing") return "unknown";
    return "offline";
  }

  function captureSnapshot(options?: MinecraftSnapshotOptions): MinecraftObservationSnapshot {
    const onlineState = snapshotOnlineState();
    snapshotSeq += 1;
    const capturedAt = now();
    const bot = onlineState === "online" && active !== null ? active.bot : null;
    if (bot !== null) {
      reconcileLastDeathInventory(bot, capturedAt);
    }
    const lastDeathFact: MinecraftLastDeathFact | null =
      lastDeath === null
        ? null
        : {
            position: lastDeath.position,
            dimension: lastDeath.dimension,
            diedAt: lastDeath.diedAt,
            ...(lastDeath.preDeathInventory === undefined
              ? {}
              : { preDeathInventory: lastDeath.preDeathInventory }),
            preDeathItems: lastDeath.preDeathItems,
            inventoryState: lastDeath.inventoryState,
          };
    const unavailableReason =
      state === "starting" ? "starting" : state === "closing" ? "closing" : "offline";
    const input: CaptureMinecraftSnapshotInput = {
      bot,
      onlineState,
      capturedAt,
      captureId: `${ADAPTER_ID}:${ownerToken}:${sourceEpoch}:${capturedAt}:${snapshotSeq}`,
      snapshotSeq,
      sourceId: ADAPTER_ID,
      sourceEpoch,
      environmentRevision: environmentRevision(),
      worldIdentity,
      dimension: onlineState === "online" ? observedDimension : UNKNOWN_DIMENSION,
      observedGameVersion: observedVersion,
      configuredGameVersion: settings.version,
      selfEntityId: null,
      ...(bot === null ? {} : { shieldBlocking: actionRuntime.port.blocking }),
      ...(bot === null ? {} : { floating: actionRuntime.port.floating, deflecting: actionRuntime.port.deflecting }),
      ...(bot === null ? {} : { leashHolders: leashTracker.snapshot() }),
      ...(bot === null ? {} : { personalRespawn, lastDeath: lastDeathFact }),
      ...(active?.dimensionTransitionPendingPose === true
        ? { posePendingDimensionSync: true }
        : {}),
      ...(onlineState === "online" ? {} : { unavailableReason }),
      ...(options === undefined ? {} : { options }),
    };
    const snapshot = captureMinecraftSnapshot(input);
    if (bot === null || !active?.dimensionPoseSettled || snapshot.dimension === UNKNOWN_DIMENSION) return snapshot;
    const ground = snapshot.observations.find((o) => o.key === "self.on_ground" && o.status === "observed")?.value;
    if (ground?.type !== "boolean" || !ground.value) return snapshot;
    const pose = snapshot.observations.find((o) => o.key === "self.position" && o.status === "observed")?.value;
    const pos = pose?.type === "json" ? recordOrNull(pose.value) : null;
    if (typeof pos?.x !== "number" || typeof pos.y !== "number" || typeof pos.z !== "number") return snapshot;

    if (typeof bot.blockAt === "function") {
      const overlappingCells = (center: number) => {
        const first = Math.floor(center - 0.3);
        return first + 1 < center + 0.3 ? [first, first + 1] : [first];
      };
      const y = Math.floor(pos.y - 0.05);
      const zs = overlappingCells(pos.z);
      const loaded = overlappingCells(pos.x).some((x) =>
        zs.some((z) => readBlock(bot, { x, y, z }).status === "observed")
      );
      if (!loaded) return snapshot;
    }
    const biomeObs = snapshot.observations.find((o) => o.key === "self.biome" && o.status === "observed")?.value;
    const biome = biomeObs?.type === "string" && biomeObs.value.length > 0 ? biomeObs.value : undefined;
    const cell = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
    footprintLedger.record(
      snapshot.dimension,
      cell,
      snapshot.capturedAt,
      biome
    );
    if (onMeasuredFootprint !== undefined && options?.includeNotableBlocks !== false) {
      let isDoorway: boolean | undefined;
      if (typeof bot.blockAt === "function") {
        const feetName = readBlockNameAt(bot, cell.x, cell.y, cell.z);
        const headName = readBlockNameAt(bot, cell.x, cell.y + 1, cell.z);
        const observed = [feetName, headName].filter(
          (name): name is string => name !== null
        );
        if (observed.length > 0) {
          isDoorway = observed.some((name) => /_(?:door|fence_gate|trapdoor)$/.test(name));
        }
      }
      try {
        onMeasuredFootprint({
          dimension: snapshot.dimension,
          position: cell,
          capturedAt: snapshot.capturedAt,
          ...(isDoorway === undefined ? {} : { isDoorway }),
        });
      } catch {
        // Derived corridor indexing must never disrupt snapshot capture.
      }
    }
    return snapshot;
  }

  function readBlocks(positions: readonly MinecraftBlockPosition[]): MinecraftBlockReadResult {
    const onlineState = snapshotOnlineState();
    const bot = onlineState === "online" && active !== null ? active.bot : null;
    return readMinecraftBlocks({
      bot,
      positions,
      onlineState,
      capturedAt: now(),
      sourceEpoch,
      environmentRevision: environmentRevision(),
      worldIdentity,
      dimension: onlineState === "online" ? observedDimension : UNKNOWN_DIMENSION,
    });
  }

  function findObservedBlocks(request: {
    readonly block: string;
    readonly center: MinecraftBlockPosition;
    readonly maxRadius: number;
    readonly maxResults: number;
  }): readonly MinecraftBlockPosition[] {
    const onlineState = snapshotOnlineState();
    const bot = onlineState === "online" && active !== null ? active.bot : null;
    if (bot === null || typeof bot.blockAt !== "function") return Object.freeze([]);
    const radius = Math.max(1, Math.min(16, Math.floor(request.maxRadius)));
    const maxResults = Math.max(1, Math.min(64, Math.floor(request.maxResults)));
    const cx = Math.floor(request.center.x);
    const cy = Math.floor(request.center.y);
    const cz = Math.floor(request.center.z);
    const entityPos = entityPositionOf(bot);
    const eyeHeight = finiteOrNull(recordOrNull(bot.entity)?.eyeHeight) ?? 1.62;
    const eye =
      entityPos === null
        ? { x: cx + 0.5, y: cy + eyeHeight, z: cz + 0.5 }
        : { x: entityPos.x, y: entityPos.y + eyeHeight, z: entityPos.z };
    // Flat integer-indexed cache covering the search sphere and eye position
    // to avoid tens of thousands of template-string allocations on radius-16 scans.
    const minX = Math.min(cx - radius - 1, Math.floor(eye.x) - 1);
    const maxX = Math.max(cx + radius + 1, Math.floor(eye.x) + 1);
    const minY = Math.min(cy - radius - 1, Math.floor(eye.y) - 1);
    const maxY = Math.max(cy + radius + 1, Math.floor(eye.y) + 1);
    const minZ = Math.min(cz - radius - 1, Math.floor(eye.z) - 1);
    const maxZ = Math.max(cz + radius + 1, Math.floor(eye.z) + 1);
    const spanX = maxX - minX + 1;
    const spanY = maxY - minY + 1;
    const spanZ = maxZ - minZ + 1;
    const useFlatCache = spanX * spanY * spanZ <= 65_536;
    const flatCache = useFlatCache
      ? new Array<string | null | undefined>(spanX * spanY * spanZ)
      : null;
    const strideY = spanX * spanZ;
    const overflowCache = useFlatCache ? null : new Map<string, string | null>();
    const readCachedName = (x: number, y: number, z: number): string | null => {
      if (flatCache !== null) {
        const ix = x - minX;
        const iy = y - minY;
        const iz = z - minZ;
        if (ix >= 0 && ix < spanX && iy >= 0 && iy < spanY && iz >= 0 && iz < spanZ) {
          const idx = ix + iz * spanX + iy * strideY;
          const cached = flatCache[idx];
          if (cached !== undefined) return cached;
          let name: string | null = null;
          try {
            const block: unknown = bot.blockAt?.(new Vec3(x, y, z), false);
            if (
              typeof block === "object" &&
              block !== null &&
              "name" in block &&
              typeof (block as { name?: unknown }).name === "string"
            ) {
              name = (block as { name: string }).name;
            }
          } catch {
            name = null;
          }
          flatCache[idx] = name;
          return name;
        }
      }
      const key = `${x},${y},${z}`;
      if (overflowCache !== null && overflowCache.has(key)) {
        return overflowCache.get(key) ?? null;
      }
      let name: string | null = null;
      try {
        const block: unknown = bot.blockAt?.(new Vec3(x, y, z), false);
        if (
          typeof block === "object" &&
          block !== null &&
          "name" in block &&
          typeof (block as { name?: unknown }).name === "string"
        ) {
          name = (block as { name: string }).name;
        }
      } catch {
        name = null;
      }
      overflowCache?.set(key, name);
      return name;
    };
    const candidates: (MinecraftBlockPosition & { distSq: number })[] = [];
    for (let dy = -radius; dy <= radius; dy += 1) {
      const y = cy + dy;
      for (let dx = -radius; dx <= radius; dx += 1) {
        for (let dz = -radius; dz <= radius; dz += 1) {
          const distSq = dx * dx + dy * dy + dz * dz;
          if (distSq > radius * radius) continue;
          const tx = cx + dx;
          const tz = cz + dz;
          if (readCachedName(tx, y, tz) !== request.block) continue;
          candidates.push({ x: tx, y, z: tz, distSq });
        }
      }
    }
    // Stable sort preserves the scan order (y, x, z) for equidistant cells.
    candidates.sort((left, right) => left.distSq - right.distSq);
    const isEnclosed = createBlockEnclosureCheck(readCachedName, eye);
    const matches: MinecraftBlockPosition[] = [];
    for (let i = 0; i < candidates.length && matches.length < maxResults; i++) {
      const candidate = candidates[i]!;
      if (isEnclosed(candidate) || !isBlockVisuallyObserved(readCachedName, eye, candidate)) continue;
      matches.push(Object.freeze({ x: candidate.x, y: candidate.y, z: candidate.z }));
    }
    return Object.freeze(matches);
  }

  function readWindow(): MinecraftWindowSnapshot {
    const context = actionContext();
    const windowContext: MinecraftWindowContext = {
      ownerId: ownerToken,
      sourceEpoch: context.sourceEpoch,
      dimension: context.dimension,
      environmentRevision: context.environmentRevision,
      worldIdentity: context.worldIdentity,
      worldGeneration: context.worldGeneration,
    };
    return captureWindowState(
      context.bot ?? ({} as MinecraftActionBotView),
      windowContext,
      now()
    );
  }

  function readContainerFacts(): readonly MinecraftContainerFact[] {
    const current = containerLedger.readAll(now());
    if (
      current.length === 0 ||
      snapshotOnlineState() !== "online" ||
      active === null
    ) {
      return current;
    }
    const dim = observedDimension;
    if (dim === UNKNOWN_DIMENSION) {
      return current;
    }
    const removed = reconcileLoadedContainers(
      containerLedger,
      current,
      dim,
      readBlocks
    );
    return removed > 0 ? containerLedger.readAll(now()) : current;
  }

  function readFootprints(): readonly MinecraftFootprintFact[] {
    return footprintLedger.readAll(now());
  }

  function environmentSnapshot(): AdapterEnvironmentSnapshot {
    const identity = readEnvironmentIdentity();
    return Object.freeze({
      adapterId: ADAPTER_ID,
      gameId: GAME_ID,
      gameVersion: identity.gameVersion,
      environmentRevision: identity.environmentRevision,
      capabilities: EMPTY_CAPABILITIES,
    });
  }

  function operationWorld(): MinecraftOperationWorld | null {
    if (
      !isNonEmptyString(options.worldIdentity) ||
      !isNonEmptyString(options.worldGeneration)
    ) {
      return null;
    }
    return {
      worldIdentity,
      worldGeneration: options.worldGeneration,
      characterId: settings.username,
      dimension: environmentDimension(),
      sourceEpoch,
      environmentRevision: environmentRevision(),
      ownerId: ownerToken,
    };
  }

  async function environmentForPort(
    signal?: AbortSignal
  ): Promise<AdapterEnvironmentSnapshot> {
    signal?.throwIfAborted();
    return environmentSnapshot();
  }

  function getSkillAdapterPort(binding: ExecutionBindingRef): SkillAdapterPort {
    if (!isNonEmptyString(binding.portId) || !isNonEmptyString(binding.scopeId)) {
      throw new TypeError("binding.portId and binding.scopeId must be non-empty strings");
    }
    const frozenBinding = Object.freeze({
      portId: binding.portId,
      scopeId: binding.scopeId,
    });
    const cacheKey = `${binding.portId}\u0000${binding.scopeId}`;
    const cached = operationPorts.get(cacheKey);
    if (cached !== undefined) return cached;

    let port: SkillAdapterPort;
    if (operationStore === null || options.operationLedger === undefined) {
      // Without a durable ledger the port keeps the B03 shape: environment
      // plus an empty Base lookup that never fabricates a Skill.
      port = Object.freeze({
        binding: frozenBinding,
        getEnvironment: environmentForPort,
        getBaseImplementation: async (
          _identity: BaseImplementationIdentity
        ): Promise<BaseSkillImplementation | null> => null,
      });
    } else {
      const namespacePrefix = options.operationLedger.namespace ?? ADAPTER_ID;
      // Structured tuple encoding: `a:b` + `c` and `a` + `b:c` can never
      // produce the same persistent namespace.
      const namespace = JSON.stringify([
        "ludens.minecraft-operation",
        namespacePrefix,
        binding.portId,
        binding.scopeId,
      ]);
      // B06 concatenated the fields with `:`. It stays readable only through
      // records whose stored binding verifies; the ledger never discloses a
      // record that belonged to the collided binding.
      const legacyNamespace = `${namespacePrefix}:${binding.portId}:${binding.scopeId}`;
      const ledger = createMinecraftOperationLedger({
        store: operationStore,
        namespace,
        legacyNamespaces: [legacyNamespace],
        binding: frozenBinding,
        readWorld: operationWorld,
        now,
        ...(options.operationLedger.effectLimits === undefined
          ? {}
          : { effectLimits: options.operationLedger.effectLimits }),
        ...(options.operationLedger.progressHistoryLimit === undefined
          ? {}
          : {
              progressHistoryLimit:
                options.operationLedger.progressHistoryLimit,
            }),
        ...(options.operationLedger.maxProgressSummaryBytes === undefined
          ? {}
          : {
              maxProgressSummaryBytes:
                options.operationLedger.maxProgressSummaryBytes,
            }),
      });
      port = createMinecraftOperationPort({
        binding: frozenBinding,
        ledger,
        implementations: options.baseImplementations ?? [],
        getEnvironment: environmentForPort,
        now,
      });
    }
    operationPorts.set(cacheKey, port);
    return port;
  }

  function initialize(): Promise<void> {
    if (state === "ready") return Promise.resolve();
    if (state === "starting" && initializeAttempt) return initializeAttempt;
    if (state === "closing" || state === "ended") {
      return Promise.reject(new MinecraftAdapterError("closed", closedDetail()));
    }

    const invalid = configError(settings);
    if (invalid) {
      failInitialize(invalid);
      return Promise.reject(invalid);
    }

    state = "starting";
    initializeAttempt = new Promise<void>((resolve, reject) => {
      settleInitialize = (error) => {
        if (error) reject(error);
        else resolve();
      };

      let created: MinecraftOwnedBot;
      try {
        created = createBot({
          host: settings.host,
          port: settings.port,
          username: settings.username,
          version: settings.version,
          auth: "offline",
          viewDistance: 32,
          respawn: false,
        }) as MinecraftOwnedBot;
      } catch (error) {
        const message = `createBot failed: ${describeReason(error)}`;
        failInitialize(new MinecraftAdapterError("create_failed", message, { cause: error }));
        return;
      }

      sourceEpoch += 1;
      observedDimension = UNKNOWN_DIMENSION;
      observedVersion = null;
      personalRespawn = null;
      lastDeath = null;
      lastHealth = null;
      lastFood = null;
      // Mineflayer exposes `_syncWindow` and `_client.write`; the B07 window
      // layer consumes the narrow `syncWindow`/`write` names. Attach adapters
      // here so the rest of the package never reaches into SDK internals.
      const sdkInternals = created as unknown as {
        _syncWindow?: (window: unknown) => Promise<void>;
        _client?: { write?: (name: string, params?: unknown) => unknown };
        syncWindow?: (window: unknown) => Promise<void>;
        write?: (name: string, params?: unknown) => unknown;
        physics?: { yawSpeed?: number; pitchSpeed?: number };
      };
      // Tune smooth look speed to natural human mouse-flick pace (~90° in
      // 160ms / 3 ticks) so vanilla clients interpolate bodyYaw naturally with
      // headYaw instead of snapping head and torso out of alignment.
      if (sdkInternals.physics && typeof sdkInternals.physics === "object") {
        sdkInternals.physics.yawSpeed = 10;
        sdkInternals.physics.pitchSpeed = 8;
      }
      installSprintSwimPhysics(created);
      if (
        sdkInternals.syncWindow === undefined &&
        typeof sdkInternals._syncWindow === "function"
      ) {
        sdkInternals.syncWindow = (window) =>
          sdkInternals._syncWindow?.(window) ?? Promise.resolve();
      }
      if (
        sdkInternals.write === undefined &&
        typeof sdkInternals._client?.write === "function"
      ) {
        sdkInternals.write = (name, params) =>
          sdkInternals._client?.write?.(name, params);
      }
      ownedBot = created;
      const connection = createConnection(created);
      active = connection;
      const allowReadyOrLogin = (packet: string): WriteGuardDecision | null => {
        if (state === "ready") return { allowed: true };
        if (state === "starting" && LOGIN_PHYSICS_WRITES.has(packet)) {
          return { allowed: true };
        }
        return null;
      };
      const notReady = (packet: string): WriteGuardDecision => ({
        allowed: false,
        kind: "write_blocked_not_ready",
        detail: `dropped ${packet} while the connection is ${state}`,
      });
      installConnectionWriteGuard(
        created,
        (packet) => {
          if (!isActive(connection)) {
            return {
              allowed: false,
              kind: "write_blocked_stale_connection",
              detail: `dropped ${packet} from a retired connection`,
            };
          }
          const writeContext = actionRuntime.writeContext();
          if (writeContext !== null) {
            if (writeContext.cleanupPackets !== null) {
              if (!writeContext.cleanupPackets.has(packet)) {
                return {
                  allowed: false,
                  kind: "write_blocked_revoked_action",
                  detail: `dropped ${packet} from a cleanup outside its bound packets`,
                };
              }
              if (state !== "ready") {
                return {
                  allowed: false,
                  kind: "write_blocked_not_ready",
                  detail: `dropped ${packet} cleanup while the connection is ${state}`,
                };
              }
              return { allowed: true };
            }
            if (writeContext.isRevoked()) {
              return {
                allowed: false,
                kind: "write_blocked_revoked_action",
                detail: `dropped ${packet} from revoked action ${writeContext.actionId}`,
              };
            }
            return allowReadyOrLogin(packet) ?? notReady(packet);
          }
          return allowReadyOrLogin(packet) ?? notReady(packet);
        },
        () => {
          if (!isActive(connection) || state !== "ready") return false;
          const writeContext = actionRuntime.writeContext();
          return (
            writeContext !== null &&
            !writeContext.isRevoked() &&
            writeContext.cleanupPackets === null &&
            writeContext.actionType === "respawn"
          );
        },
        (packet, decision) => {
          actionRuntime.recordDiagnostic({
            kind: decision.kind,
            packet,
            detail: decision.detail,
          });
        }
      );
      attach(connection);
      notifyBotLifecycle("attached", created);

      // A transport that spawns synchronously during attach may have settled
      // this attempt already; do not leave a ref'd timer behind in that case.
      if (state === "starting" && active === connection) {
        initializeTimer = setTimeout(() => {
          initializeTimer = null;
          if (state !== "starting" || active !== connection) return;
          const message = `the first spawn was not observed within ${initializeTimeoutMs}ms`;
          failInitialize(
            new MinecraftAdapterError("initialize_timeout", message, { cause: lastError })
          );
          retireConnection(connection);
          requestTermination("ludens.initialize_timeout");
          forceCloseTransport(connection.bot);
        }, initializeTimeoutMs);
      }
    });
    return initializeAttempt;
  }

  function shutdown(): Promise<void> {
    containerLedger.flush();
    footprintLedger.flush();
    if (shutdownAttempt) return shutdownAttempt;
    eventsClosing = true;
    detachObservationListeners(active);
    actionRuntime.stop("the adapter owner is shutting down");
    if (closedBy === null) closedBy = "owner";
    if (state === "idle") {
      state = "ended";
      ownerEventSource.shutdown();
      return Promise.resolve();
    }
    if (connectionEnded || !ownedBot) {
      if (notifiedBot !== null) notifyBotLifecycle("detached", notifiedBot);
      state = "ended";
      ownerEventSource.shutdown();
      return Promise.resolve();
    }

    if (state === "starting") {
      state = "closing";
      settle(
        new MinecraftAdapterError(
          "closed_during_initialize",
          "shutdown was requested before the first spawn"
        )
      );
    } else if (state === "ready") {
      state = "closing";
    }

    const wait = waitForEnd();
    requestTermination("disconnect.quitting");
    shutdownAttempt = wait.finally(() => {
      if (notifiedBot !== null) notifyBotLifecycle("detached", notifiedBot);
      ownerEventSource.shutdown();
      shutdownAttempt = null;
    });
    return shutdownAttempt;
  }

  function clockOnlineState(): MinecraftClockOnlineState {
    if (state === "ready") return "online";
    if (state === "starting" || state === "closing") return "unknown";
    return "offline";
  }

  function sampleGameClock(): MinecraftGameClockSample {
    const onlineState = clockOnlineState();
    const bot = onlineState === "online" && active !== null ? active.bot : null;
    const time = recordOrNull(bot?.time);
    const reading: MinecraftClockReading = {
      onlineState,
      sourceEpoch,
      dimension: onlineState === "online" ? observedDimension : UNKNOWN_DIMENSION,
      worldAgeTicks: time?.age ?? null,
      dayTime: time?.timeOfDay ?? null,
      worldDay: time?.day ?? null,
      isDay: time?.isDay ?? null,
      doDaylightCycle: time?.doDaylightCycle ?? null,
    };
    return gameClock.sample(reading, now());
  }

  function readOnlinePlayers(): MinecraftOnlinePlayersFact {
    const observedAt = now();
    if (state !== "ready" || active === null) {
      return Object.freeze({
        status: "offline",
        otherPlayers: Object.freeze([]),
        totalOtherCount: 0,
        observedAt,
      });
    }
    const players = recordOrNull(active.bot.players);
    if (players === null) {
      return Object.freeze({
        status: "unavailable",
        otherPlayers: Object.freeze([]),
        totalOtherCount: 0,
        observedAt,
      });
    }

    const username = active.bot.username;
    const selfLower = sanitizeMinecraftText(
      isNonEmptyString(username) ? username : settings.username,
      48
    ).toLowerCase();
    const names = new Map<string, string>();
    for (const [key, rawEntry] of Object.entries(players)) {
      const entry = recordOrNull(rawEntry);
      if (entry?.gamemode === 3) continue;
      const entryUsername = entry?.username;
      const rawName = isNonEmptyString(entryUsername) ? entryUsername : key;
      const name = sanitizeMinecraftText(rawName, 48);
      const lower = name.toLowerCase();
      if (name.length === 0 || lower === selfLower || names.has(lower)) continue;
      names.set(lower, name);
    }

    const sorted = [...names.values()].sort((a, b) => a.localeCompare(b, "en"));
    return Object.freeze({
      status: "online",
      otherPlayers: Object.freeze(sorted.slice(0, MAX_ONLINE_PLAYER_NAMES)),
      totalOtherCount: sorted.length,
      observedAt,
    });
  }

  function createEventNormalizer(sessionId: string): GameEventNormalizer {
    return createMinecraftEventNormalizer({
      sourceId: ADAPTER_ID,
      gameId: GAME_ID,
      sessionId,
    });
  }

  const visibilitySeam: MinecraftVisibilityOwnerSeam = {
    readPose() {
      if (state !== "ready" || active === null) return null;
      // A scan without the trusted world generation or a known dimension
      // cannot produce a batch the spatial owner would accept; fail closed
      // instead of fabricating an empty generation or an unknown space.
      if (!isNonEmptyString(options.worldGeneration)) return null;
      if (observedDimension === UNKNOWN_DIMENSION) return null;
      const pose = readMinecraftVisibilityPose(active.bot);
      if (pose === null) return null;
      return {
        eye: pose.eye,
        yaw: pose.yaw,
        pitch: pose.pitch,
        bounds: pose.bounds,
        capturedAt: now(),
        scope: {
          ownerId: ownerToken,
          worldIdentity,
          worldGeneration: options.worldGeneration,
          dimension: observedDimension,
          sourceEpoch,
          environmentRevision: environmentRevision(),
        },
      };
    },
    readEntities() {
      if (state !== "ready" || active === null) {
        return { candidates: [], truncated: false };
      }
      return readMinecraftVisibilityEntities(active.bot, now());
    },
    readLeashState() {
      const bot = state === "ready" ? active?.bot : undefined;
      const selfEntityId = bot === undefined ? null : selfEntityIdOf(bot);
      const entities = recordOrNull(bot?.entities);
      return {
        selfEntityId,
        holders: bot === undefined ? new Map<number, number>() : leashTracker.snapshot(),
        holderTarget(holderEntityId) {
          return formatLeashHolderTarget(holderEntityId, selfEntityId, (entityId) => {
            const name = recordOrNull(entities?.[entityId])?.name;
            return typeof name === "string" ? { name } : null;
          });
        },
      };
    },
    readBlock(position) {
      if (state !== "ready" || active === null) {
        return { status: "unknown", diagnostic: `the connection is ${state}` };
      }
      return readMinecraftVisibilityBlock(active.bot, position, now());
    },
    readWorldSource() {
      if (state !== "ready" || active === null) return null;
      return getBotPerceptionWorldSource(active.bot);
    },
    subscribePose(listener) {
      visibilityPoseListeners.add(listener);
      return () => {
        visibilityPoseListeners.delete(listener);
      };
    },
    subscribeSound(listener) {
      soundListeners.add(listener);
      return () => {
        soundListeners.delete(listener);
      };
    },
  };

  const coreView: GameAdapterPort = Object.freeze({
    manifest: minecraftAdapterManifest,
    initialize,
    shutdown,
  });

  const adapter: MinecraftAdapter = {
    manifest: minecraftAdapterManifest,
    coreView,
    initialize,
    shutdown,
    readEnvironmentIdentity,
    readResourceMetrics,
    captureSnapshot,
    readBlocks,
    findObservedBlocks,
    sampleGameClock,
    readOnlinePlayers,
    actions: actionRuntime.port,
    readWindow,
    readContainerFacts,
    readFootprints,
    readActionDiagnostics: () => actionRuntime.diagnostics(),
    readSurfaceSpot: (spotOptions) =>
      state === "ready" && active !== null
        ? findSafeSurfaceSpot(active.bot, spotOptions)
        : null,
    eventSource,
    createEventNormalizer,
    getSkillAdapterPort,
  };
  attachMinecraftVisibilitySeam(adapter, visibilitySeam);
  return adapter;
}
