/**
 * B07 bounded window transactions.
 *
 * Every operation fixes its window session, exact slots, item identity and
 * click budget before its first write. Clicks are serialized through the
 * action runtime's write permit, the transaction records before/after slot
 * state and any residue, and a lost window or a spent deadline stops further
 * clicks. Nothing here chooses an alternative container, recipe, trade or
 * repair target.
 */

import { createHash } from "node:crypto";

import type {
  MinecraftActionExecution,
  MinecraftActionOutcome,
} from "../actions/execution.ts";
import {
  MinecraftActionInterruption,
  MinecraftActionRejection,
} from "../actions/execution.ts";
import type { MinecraftActionBotView } from "../actions/bot.ts";
import {
  AIR_BLOCKS,
  blockNameOf,
  distance,
  findEntity,
  finiteNumber,
  isRecord,
  normalizeYaw,
  readBlock,
  selfEyePosition,
  selfPosition,
  selfRotation,
} from "../actions/targets.ts";
import type {
  MinecraftActionEffectAccounting,
  MinecraftActionResourceChange,
  MinecraftAnvilActionRequest,
  MinecraftBrewingActionRequest,
  MinecraftCraftActionRequest,
  MinecraftEnchantActionRequest,
  MinecraftExpectedEffect,
  MinecraftFurnaceActionRequest,
  MinecraftMergeActionRequest,
  MinecraftObservedEffect,
  MinecraftRepairItemsActionRequest,
  MinecraftTossActionRequest,
  MinecraftTradeActionRequest,
  MinecraftTransferActionRequest,
  MinecraftWindowClickActionRequest,
} from "../actions/types.ts";
import type {
  MinecraftContainerTarget,
  MinecraftItemConstraint,
  MinecraftObservedItem,
  MinecraftWindowSlotObservation,
  MinecraftWindowSlotRef,
  MinecraftWindowSnapshot,
} from "./types.ts";
import { openMerchantWindow, readMerchantOffers, summarizeMerchantOffers } from "./merchant.ts";
import {
  ANVIL_SURVIVAL_EXPENSIVE_LEVELS,
  attachAnvilCostTracker,
  attachBrewingStandTracker,
  attachEnchantingTableTracker,
  attachFurnaceTracker,
  buildAnvilNameItemPacket,
  buildEnchantItemPacket,
  formatEnchantingOptionsSummary,
  formatEnchantmentBracket,
  type FurnacePropertyTracker,
} from "./workstation-protocol.ts";
import {
  CRAFTING_WINDOW_TYPES,
  PLAYER_EQUIPMENT_DESTINATIONS,
  armorSlotIndexForItem,
  closeIfActive,
  emitWindowClose,
  CONTAINER_WINDOW_TYPES,
  cursorOccupiedMessage,
  describeUnaddressablePlayerSlot,
  findEmptyPlayerStorageSlots,
  findNearestObservedStationBlock,
  isEquipmentPlayerSlot,
  itemMatchesConstraint,
  type MinecraftWindowContext,
  observedItemOf,
  type OpenContainerBinding,
  openContainer,
  readOpenContainerBinding,
  requireEmptyCursor,
  requireWindowTransaction,
  sameItemState,
  stationMismatchHint,
  validateContainerOpenPreflight,
  type WindowTransaction,
} from "./window.ts";
import type { MinecraftBlockPosition } from "../perception/snapshot.ts";

export type MinecraftContainerFactSink = (
  input: {
    readonly snapshot: MinecraftWindowSnapshot;
    readonly target: MinecraftContainerTarget;
    readonly blockName: string;
    readonly partnerPosition?: MinecraftBlockPosition;
    readonly context: MinecraftWindowContext;
  }
) => void;

function recordBoundContainerFact(
  recordFact: MinecraftContainerFactSink | undefined,
  binding: OpenContainerBinding | null | undefined,
  snapshot: MinecraftWindowSnapshot,
  context: MinecraftWindowContext
): void {
  if (recordFact === undefined || binding == null || snapshot.inventoryStart <= 0) return;
  recordFact({
    snapshot,
    target: binding.target,
    blockName: binding.blockName,
    ...(binding.partnerPosition === undefined ? {} : { partnerPosition: binding.partnerPosition }),
    context,
  });
}

const MAX_TRANSFER_COUNT = 64;
const DEFAULT_FURNACE_WAIT_MS = 30_000;
const MAX_FURNACE_WAIT_MS = 120_000;
// Wait long enough for initial server craft_progress_bar packets (~50-200ms)
// while failing fast when smelting is stalled (no input/fuel, blocked output,
// or invalid recipe/station) instead of hanging up to MAX_FURNACE_WAIT_MS.
const FURNACE_STALL_DETECT_MS = 2_500;
const MINECRAFT_TICK_MS = 50;
const MAX_TRADE_TIMES = 64;
const MAX_CRAFT_EXECUTIONS = 16;

function reject(stopReason: string, message: string): never {
  throw new MinecraftActionRejection(stopReason, message);
}

function outcome(
  input: Partial<MinecraftActionOutcome> &
    Pick<MinecraftActionOutcome, "status" | "summary">
): MinecraftActionOutcome {
  return Object.freeze({
    sdkOutcome: input.sdkOutcome ?? "returned",
    observedOutcome: input.observedOutcome ?? "unknown",
    stopReason: input.stopReason ?? null,
    expectedEffects: input.expectedEffects ?? Object.freeze([]),
    observedEffects: input.observedEffects ?? Object.freeze([]),
    effectsKnown: input.effectsKnown ?? false,
    attribution: input.attribution ?? "unknown",
    evidenceRefs: input.evidenceRefs ?? Object.freeze([]),
    ...(input.resourceChanges === undefined
      ? {}
      : { resourceChanges: input.resourceChanges }),
    ...(input.window === undefined ? {} : { window: input.window }),
    ...(input.effectAccounting === undefined
      ? {}
      : { effectAccounting: input.effectAccounting }),
    ...(input.diagnostics === undefined
      ? {}
      : { diagnostics: input.diagnostics }),
    status: input.status,
    summary: input.summary,
  });
}

function slotRefKey(ref: MinecraftWindowSlotRef): string {
  return `${ref.namespace}:${ref.slot}`;
}

function expectedSlotEffect(
  ref: MinecraftWindowSlotRef,
  expected: unknown
): MinecraftExpectedEffect {
  return Object.freeze({
    kind: "window.slot",
    target: slotRefKey(ref),
    expected,
  });
}

function observedSlotEffect(
  ref: MinecraftWindowSlotRef,
  item: MinecraftObservedItem | null | undefined,
  at: number
): MinecraftObservedEffect {
  return Object.freeze({
    kind: "window.slot",
    target: slotRefKey(ref),
    observed: item === undefined ? "unknown" : item,
    source: "readback" as const,
    observedAt: at,
  });
}

function resourceDelta(
  before: number | null,
  after: number | null
): number | null {
  return before === null || after === null ? null : after - before;
}

function change(
  item: string,
  before: number | null,
  after: number | null
): MinecraftActionResourceChange {
  return Object.freeze({
    item,
    before,
    after,
    delta: resourceDelta(before, after),
  });
}

function playerTotals(
  snapshot: MinecraftWindowSnapshot
): Map<string, number> {
  const totals = new Map<string, number>();
  for (const slot of snapshot.playerSlots) {
    if (slot.item === null) continue;
    totals.set(slot.item.name, (totals.get(slot.item.name) ?? 0) + slot.item.count);
  }
  return totals;
}

function describeCursor(item: MinecraftObservedItem | null): string {
  return item === null ? "empty" : `${item.name} x${item.count}`;
}

function slotCountExact(
  item: MinecraftObservedItem | null,
  expected: number,
  template: MinecraftObservedItem
): boolean {
  return expected === 0
    ? item === null
    : item !== null && sameItemState(item, template) && item.count === expected;
}

function totalDeltas(
  before: MinecraftWindowSnapshot,
  after: MinecraftWindowSnapshot
): MinecraftActionResourceChange[] {
  const left = playerTotals(before);
  const right = playerTotals(after);
  const names = new Set([...left.keys(), ...right.keys()]);
  const changes: MinecraftActionResourceChange[] = [];
  for (const name of [...names].sort()) {
    const a = left.get(name) ?? 0;
    const b = right.get(name) ?? 0;
    if (a !== b) changes.push(change(name, a, b));
  }
  return changes;
}

async function waitForState(
  execution: MinecraftActionExecution,
  predicate: () => boolean,
  timeoutMs = 400
): Promise<boolean> {
  const until = execution.now() + timeoutMs;
  while (execution.now() < until) {
    if (predicate()) return true;
    try {
      await execution.sleep(20);
    } catch (error) {
      if (!(error instanceof MinecraftActionInterruption)) throw error;
      return predicate();
    }
  }
  return predicate();
}

interface CursorReturn {
  readonly attempted: boolean;
  readonly returned: boolean;
}

function canSafelyPlaceCursorInSlot(
  slotItem: MinecraftObservedItem | null | undefined,
  cursor: MinecraftObservedItem
): boolean {
  if (slotItem === undefined) return false;
  if (slotItem === null) return true;
  return sameItemState(slotItem, cursor);
}

async function clickAndWaitCursorClear(
  transaction: WindowTransaction,
  execution: MinecraftActionExecution,
  slotIndex: number
): Promise<boolean> {
  try {
    await transaction.click(slotIndex, 0, 0);
  } catch {
    return false;
  }
  return waitForState(execution, () => transaction.cursor() === null, 300);
}

async function returnCursor(
  transaction: WindowTransaction,
  execution: MinecraftActionExecution,
  returnIndex: number | null
): Promise<CursorReturn> {
  // Cleanup is bound to the original window session; another window is never
  // touched even when the cursor slot index happens to be valid there.
  if (!transaction.isActive()) return { attempted: false, returned: false };
  const cursor = transaction.cursor();
  if (cursor === null) return { attempted: false, returned: true };
  if (cursor === undefined) return { attempted: false, returned: false };
  if (returnIndex === null) return { attempted: false, returned: false };
  if (execution.signal.aborted) {
    try {
      execution.runCleanup(["window_click"], () =>
        execution.bot.clickWindow?.(returnIndex, 0, 0)
      );
    } catch {
      return { attempted: true, returned: false };
    }
    return { attempted: true, returned: transaction.cursor() === null };
  }
  let attempted = false;
  if (canSafelyPlaceCursorInSlot(transaction.itemAt(returnIndex), cursor)) {
    attempted = true;
    const cleared = await clickAndWaitCursorClear(transaction, execution, returnIndex);
    if (cleared) return { attempted: true, returned: true };
  }
  // If the original slot was refilled by another item or could not absorb the
  // full cursor stack, park the residue in an empty player slot so subsequent
  // window actions are not wedged by cursor_occupied.
  const remaining = transaction.cursor();
  if (remaining !== null && remaining !== undefined) {
    const snapshot = transaction.observe();
    for (const entry of snapshot.playerSlots) {
      if (entry.slot < 9 || entry.slot > 44 || entry.item !== null) continue;
      const fallbackIndex = transaction.resolve({
        namespace: "player",
        slot: entry.slot,
      });
      if (fallbackIndex === null || fallbackIndex === returnIndex) continue;
      attempted = true;
      const cleared = await clickAndWaitCursorClear(
        transaction,
        execution,
        fallbackIndex
      );
      if (cleared) return { attempted: true, returned: true };
      break;
    }
  }
  return { attempted, returned: transaction.cursor() === null };
}

interface MoveResult {
  readonly moved: number;
  readonly verified: boolean;
  readonly interrupted: boolean;
  readonly diagnostics: readonly string[];
}

/**
 * Moves exactly `count` items from one slot to another with an empty cursor.
 * The caller has already validated identity and capacity.
 */
async function moveExact(
  transaction: WindowTransaction,
  execution: MinecraftActionExecution,
  sourceIndex: number,
  destinationIndex: number,
  count: number,
  sourceItem: MinecraftObservedItem,
  returnIndex: number | null
): Promise<MoveResult> {
  const diagnostics: string[] = [];
  let interrupted = false;
  try {
    await transaction.click(sourceIndex, 0, 0);
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) {
      return {
        moved: 0,
        verified: false,
        interrupted: true,
        diagnostics: Object.freeze(["the source pickup was interrupted"]),
      };
    }
    throw error;
  }
  const picked = await waitForState(
    execution,
    () => {
      const cursor = transaction.cursor();
      return (
        cursor !== undefined &&
        cursor !== null &&
        sameItemState(cursor, sourceItem) &&
        cursor.count === sourceItem.count
      );
    },
    400
  );
  if (!picked) {
    const cleanup = await returnCursor(transaction, execution, returnIndex);
    diagnostics.push(
      cleanup.attempted
        ? "the source pickup was not confirmed; the cursor was returned or its residue is reported"
        : "the source pickup was not confirmed and no cursor return was authorized"
    );
    return { moved: 0, verified: false, interrupted: false, diagnostics };
  }

  if (count === sourceItem.count) {
    await transaction.click(destinationIndex, 0, 0);
  } else {
    for (let placed = 0; placed < count; placed += 1) {
      await transaction.click(destinationIndex, 1, 0);
    }
  }

  const residue = transaction.cursor();
  if (residue !== undefined && residue !== null) {
    const returned = await returnCursor(transaction, execution, returnIndex);
    if (!returned.returned) {
      diagnostics.push(
        "the cursor still holds items after the transfer; the residue is reported and was not dropped"
      );
    }
  }

  const sourceAfter = transaction.itemAt(sourceIndex);
  const destinationAfter = transaction.itemAt(destinationIndex);
  const cursorAfter = transaction.cursor();
  const expectedDestination = sourceAfter;
  const verified =
    sourceAfter !== undefined &&
    destinationAfter !== undefined &&
    cursorAfter !== undefined &&
    (sourceAfter === null ||
      (sameItemState(sourceAfter, sourceItem) &&
        sourceAfter.count === sourceItem.count - count)) &&
    destinationAfter !== null &&
    cursorAfter === null &&
    (expectedDestination === null ||
      sameItemState(destinationAfter, sourceItem));
  if (!verified) {
    diagnostics.push(
      "the observed source/destination/cursor state does not match the requested exact transfer"
    );
  }
  return { moved: count, verified, interrupted, diagnostics };
}

const SMELTING_STATION_HINT =
  "is a smelting station, not a storage container; use furnace.operate for loading fuel/input (put_input, put_fuel) or withdrawing slots (take_input, take_fuel, take_output)";

const NON_CONTAINER_STATION_HINTS: Readonly<Record<string, string>> = Object.freeze({
  furnace: SMELTING_STATION_HINT,
  blast_furnace: SMELTING_STATION_HINT,
  smoker: SMELTING_STATION_HINT,
  crafting_table: "is a crafting station, not a storage container; use craft.recipe",
  anvil: "is a repair/rename station, not a storage container; use anvil.operate",
  chipped_anvil: "is a repair/rename station, not a storage container; use anvil.operate",
  damaged_anvil: "is a repair/rename station, not a storage container; use anvil.operate",
  enchanting_table: "is an enchanting station, not a storage container; use enchant.operate",
  brewing_stand: "is a brewing station, not a storage container; use brewing.operate for inspecting, loading fuel/bottles/ingredients, waiting for brewing, or taking slots",
  grindstone: "is a workstation, not a storage container",
  loom: "is a workstation, not a storage container",
  smithing_table: "is a workstation, not a storage container",
  stonecutter: "is a workstation, not a storage container",
  cartography_table: "is a workstation, not a storage container",
  beacon: "is a workstation, not a storage container",
});

function validateStorageContainerTarget(target: MinecraftContainerTarget): void {
  const hint = NON_CONTAINER_STATION_HINTS[target.expectedBlock];
  if (hint !== undefined) {
    reject("unexpected_window", `${target.expectedBlock} ${hint}`);
  }
}

function postOpenZeroClickFailure(
  stopReason: string,
  message: string
): MinecraftActionOutcome {
  return outcome({
    status: "failed",
    sdkOutcome: "returned",
    observedOutcome: "not_observed",
    stopReason,
    expectedEffects: Object.freeze([]),
    observedEffects: Object.freeze([]),
    effectsKnown: true,
    attribution: "not_observed",
    evidenceRefs: Object.freeze([]),
    diagnostics: Object.freeze([message]),
    summary: message,
  });
}

function containerAccepts(type: string): boolean {
  return CONTAINER_WINDOW_TYPES.has(type);
}

function validateContainerWindowNeeded(
  execution: MinecraftActionExecution,
  hasContainerArg: boolean,
  refs: readonly MinecraftWindowSlotRef[]
): void {
  if (
    !hasContainerArg &&
    (execution.bot.currentWindow === null || execution.bot.currentWindow === undefined) &&
    refs.some((ref) => ref.namespace === "window")
  ) {
    reject(
      "no_container_open",
      'no container window is currently open for namespace "window" slots; pass top-level container: { position, expectedBlock } (sibling of source/destination, not inside source or destination) to open a storage container (chest/barrel/shulker_box/hopper/dispenser/dropper; for furnaces use furnace.operate, for crafting tables use craft.recipe), or use namespace "player" for player inventory slots'
    );
  }
}

function validateTransferDestination(
  execution: MinecraftActionExecution,
  transaction: WindowTransaction,
  resolvedDestination: number
): void {
  if (
    transaction.initial.craftingResultSlot >= 0 &&
    resolvedDestination === transaction.initial.craftingResultSlot
  ) {
    reject(
      "output_only_slot",
      "the destination slot is an output-only crafting/result slot and cannot accept items"
    );
  }
  if (
    transaction.window === execution.bot.inventory &&
    resolvedDestination < transaction.initial.inventoryStart
  ) {
    const end = Math.max(transaction.initial.inventoryStart, transaction.initial.inventoryEnd - 1);
    reject(
      "invalid_destination_slot",
      `destination slot ${resolvedDestination} is a crafting or armor slot on the player inventory; use player slots ${transaction.initial.inventoryStart}-${end} for storage, item.equip for armor, or pass container: { position, expectedBlock } for a container`
    );
  }
}

const MAX_CONTAINER_SUMMARY_SLOTS = 54;
const MAX_EMPTY_SUMMARY_SLOTS = 8;

function formatEmptySlotList(emptySlots: readonly string[]): string {
  const shownEmpty = emptySlots.slice(0, MAX_EMPTY_SUMMARY_SLOTS);
  const moreEmpty = emptySlots.length - shownEmpty.length;
  return moreEmpty > 0
    ? `${shownEmpty.join(", ")} (+${moreEmpty} more)`
    : shownEmpty.join(", ");
}

export function summarizeContainerSlots(
  snapshot: MinecraftWindowSnapshot
): string | null {
  if (snapshot.inventoryStart <= 0) return null;
  const containerSlots = snapshot.slots.filter(
    (slot) => slot.slot < snapshot.inventoryStart
  );
  if (containerSlots.length === 0) return null;
  const nonEmpty = containerSlots.filter(
    (slot): slot is typeof slot & { readonly item: MinecraftObservedItem } =>
      slot.item !== null
  );
  if (nonEmpty.length === 0) {
    const first = containerSlots[0]!.slot;
    const last = containerSlots[containerSlots.length - 1]!.slot;
    if (containerSlots.length === 1) {
      return `container slots: empty (free: w${first})`;
    }
    const contiguous = containerSlots.every(
      (slot, index) => slot.slot === first + index
    );
    const freeSummary = contiguous
      ? `w${first}..w${last}`
      : formatEmptySlotList(containerSlots.map((slot) => `w${slot.slot}`));
    return `container slots: empty (free: ${freeSummary})`;
  }
  const emptySlots = containerSlots
    .filter((slot) => slot.item === null)
    .map((slot) => `w${slot.slot}`);
  const shown = nonEmpty
    .slice(0, MAX_CONTAINER_SUMMARY_SLOTS)
    .map((slot) => {
      const potionTag =
        typeof slot.item.potion === "string" && slot.item.potion.length > 0
          ? `(${slot.item.potion})`
          : "";
      return `w${slot.slot}:${slot.item.name}${potionTag} x${slot.item.count}`;
    });
  const remaining = nonEmpty.length - shown.length;
  const occupiedList =
    remaining > 0
      ? `${shown.join(", ")}, +${remaining} more`
      : shown.join(", ");
  const emptyPart =
    emptySlots.length === 0 ? "empty: none" : `empty: ${formatEmptySlotList(emptySlots)}`;
  return `container slots: ${emptyPart}; ${occupiedList}`;
}

// ------------------------------------------------------------------ transfer

export async function executeWindowClick(
  execution: MinecraftActionExecution,
  request: MinecraftWindowClickActionRequest,
  context: MinecraftWindowContext,
  recordFact?: MinecraftContainerFactSink
): Promise<MinecraftActionOutcome> {
  if (request.mode === 3) {
    reject(
      "unsupported_click_mode",
      "window.click mode 3 (middle-click clone) is not supported with button 0/1 in survival mode; use mode 0 (pickup/place), 1 (shift-click), 2 (hotbar swap), or 4 (drop with empty cursor: button 0=one, button 1=stack, or use item.toss)"
    );
  }
  if (request.mode !== 0 && request.mode !== 1 && request.mode !== 2 && request.mode !== 4) {
    reject("invalid_input", "window.click mode must be 0, 1, 2, or 4");
  }
  if (request.button !== 0 && request.button !== 1) {
    reject("invalid_input", "window.click button must be 0 or 1");
  }
  const transaction = requireWindowTransaction(execution, context);
  const index = transaction.resolve(request.slot);
  if (index === null) {
    reject(
      "slot_unavailable",
      describeUnaddressablePlayerSlot(
        execution.bot,
        request.slot,
        "the clicked slot",
        "source",
        transaction.initial.state === "open"
          ? `an open ${transaction.initial.windowType} window`
          : "this window"
      )
    );
  }
  const before = transaction.itemAt(index);
  if (before === undefined) reject("slot_unreadable", "the slot cannot be read");
  if (request.expectedItem !== undefined && !itemMatchesConstraint(before, request.expectedItem)) {
    reject("slot_item_mismatch", "the slot does not hold the expected item identity");
  }
  if (transaction.cursor() === undefined) {
    reject("cursor_unreadable", "the window cursor cannot be read");
  }
  execution.markStarted();
  try {
    await transaction.click(index, request.button, request.mode);
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) {
      return outcome({
        status: "unknown",
        sdkOutcome: "unknown",
        stopReason: execution.abortCause() ?? "aborted",
        effectsKnown: false,
        window: transaction.evidence(false),
        summary: "the window click was interrupted; the cursor and slot state are unconfirmed",
      });
    }
    throw error;
  }
  const synced = await transaction.sync().catch(() => false);
  const after = transaction.itemAt(index);
  const cursor = transaction.cursor();
  const known = synced && after !== undefined && cursor !== undefined;
  if (known) {
    recordBoundContainerFact(
      recordFact,
      readOpenContainerBinding(transaction.window),
      transaction.observe(),
      context
    );
  }
  const cursorSummary =
    request.mode === 4 && cursor !== undefined && cursor !== null
      ? `mode 4 drop does not act while cursor is occupied. ${cursorOccupiedMessage(execution.bot, cursor, "after the click")}`
      : `cursor: ${cursor === undefined ? "unknown" : describeCursor(cursor)}`;
  return outcome({
    status: known ? "completed" : "unknown",
    sdkOutcome: "returned",
    observedOutcome: known ? "confirmed" : "unknown",
    stopReason: known ? null : synced ? "click_readback_unconfirmed" : "click_sync_unconfirmed",
    effectsKnown: known,
    attribution: known ? "exact_target_effect" : "unknown",
    expectedEffects: Object.freeze([expectedSlotEffect(request.slot, request.expectedItem ?? "click")]),
    observedEffects: Object.freeze([
      observedSlotEffect(request.slot, after, execution.now()),
    ]),
    evidenceRefs: Object.freeze([`window:${transaction.initial.sessionId}:click`]),
    window: transaction.evidence(synced),
    summary: `clicked ${slotRefKey(request.slot)} with button ${request.button} mode ${request.mode} (${cursorSummary})`,
  });
}

export async function executeTransfer(
  execution: MinecraftActionExecution,
  request: MinecraftTransferActionRequest,
  context: MinecraftWindowContext,
  recordFact?: MinecraftContainerFactSink
): Promise<MinecraftActionOutcome> {
  if (
    !Number.isInteger(request.count) ||
    request.count < 1 ||
    request.count > MAX_TRANSFER_COUNT
  ) {
    reject("invalid_input", `count must be an integer between 1 and ${MAX_TRANSFER_COUNT}`);
  }
  if (request.item !== undefined && (typeof request.item.name !== "string" || request.item.name.length === 0)) {
    reject("invalid_input", "item.name must be a non-empty string");
  }
  validateContainerWindowNeeded(execution, request.container !== undefined, [
    request.source,
    request.destination,
  ]);
  if (request.container !== undefined) {
    validateStorageContainerTarget(request.container);
    if (
      request.source.namespace === "player" &&
      (request.source.slot < 9 || request.source.slot > 44)
    ) {
      reject(
        "source_slot_unavailable",
        describeUnaddressablePlayerSlot(
          execution.bot,
          request.source,
          "the source",
          "source",
          `a ${request.container.expectedBlock} window`
        )
      );
    }
    if (
      request.destination.namespace === "player" &&
      (request.destination.slot < 9 || request.destination.slot > 44)
    ) {
      reject(
        "destination_slot_unavailable",
        describeUnaddressablePlayerSlot(
          execution.bot,
          request.destination,
          "the destination",
          "destination",
          `a ${request.container.expectedBlock} window`
        )
      );
    }
    // Validate player-side source slot identity and count before opening the
    // container so mismatches reject with zero writes instead of leaking an
    // ambiguous post-open `unknown` outcome.
    if (
      request.source.namespace === "player" &&
      execution.bot.currentWindow == null &&
      isRecord(execution.bot.inventory) &&
      Array.isArray(execution.bot.inventory.slots)
    ) {
      const preSourceItem = observedItemOf(execution.bot.inventory.slots[request.source.slot]);
      if (preSourceItem === null) {
        reject("source_slot_empty", "the source slot is empty");
      }
      if (request.item !== undefined && !itemMatchesConstraint(preSourceItem, request.item)) {
        reject("source_item_mismatch", "the source slot does not hold the requested item identity");
      }
      if (request.count > preSourceItem.count) {
        reject("insufficient_item", `the source holds ${preSourceItem.count}, not ${request.count}`);
      }
    }
  }
  let opened: Awaited<ReturnType<typeof openContainer>> | null = null;
  let openedSnapshot: MinecraftWindowSnapshot | null = null;
  if (request.container !== undefined) {
    try {
      opened = await openContainer(execution, context, request.container, containerAccepts);
    } catch (error) {
      if (
        error instanceof MinecraftActionRejection &&
        (error.stopReason === "unexpected_window" || error.stopReason === "window_unavailable")
      ) {
        return postOpenZeroClickFailure(error.stopReason, error.message);
      }
      throw error;
    }
    openedSnapshot = opened.transaction.observe();
    recordBoundContainerFact(recordFact, opened.binding, openedSnapshot, context);
  }
  const transaction = opened?.transaction ?? requireWindowTransaction(execution, context);
  const isContainerWindow =
    opened !== null || transaction.window !== execution.bot.inventory;
  if (openedSnapshot === null && isContainerWindow) {
    openedSnapshot = transaction.observe();
  }
  let sourceIndex: number;
  let destinationIndex: number;
  let sourceItem: MinecraftObservedItem;
  let destinationBefore: MinecraftObservedItem | null;
  try {
    const resolvedSource = transaction.resolve(request.source);
    const resolvedDestination = transaction.resolve(request.destination);
    const windowLabel = isContainerWindow ? `an open ${transaction.initial.windowType} window` : "this window";
    if (resolvedSource === null) {
      reject(
        "source_slot_unavailable",
        describeUnaddressablePlayerSlot(execution.bot, request.source, "the source", "source", windowLabel)
      );
    }
    if (resolvedDestination === null) {
      reject(
        "destination_slot_unavailable",
        describeUnaddressablePlayerSlot(
          execution.bot,
          request.destination,
          "the destination",
          "destination",
          windowLabel
        )
      );
    }
    if (resolvedSource === resolvedDestination) reject("invalid_input", "source and destination are the same slot");
    validateTransferDestination(execution, transaction, resolvedDestination);
    const cursor = transaction.cursor();
    if (cursor === undefined) reject("cursor_unreadable", "the window cursor cannot be read");
    requireEmptyCursor(execution.bot, "a transfer", cursor);
    const resolvedSourceItem = transaction.itemAt(resolvedSource);
    if (resolvedSourceItem === undefined) reject("source_slot_unreadable", "the source slot cannot be read");
    if (resolvedSourceItem === null) reject("source_slot_empty", "the source slot is empty");
    if (request.item !== undefined && !itemMatchesConstraint(resolvedSourceItem, request.item)) {
      reject("source_item_mismatch", "the source slot does not hold the requested item identity");
    }
    if (request.count > resolvedSourceItem.count) {
      reject("insufficient_item", `the source holds ${resolvedSourceItem.count}, not ${request.count}`);
    }
    const resolvedDestinationBefore = transaction.itemAt(resolvedDestination);
    if (resolvedDestinationBefore === undefined) {
      reject("destination_slot_unreadable", "the destination slot cannot be read");
    }
    if (resolvedDestinationBefore !== null && !sameItemState(resolvedDestinationBefore, resolvedSourceItem)) {
      const storageSlotCount = openedSnapshot?.inventoryStart ?? 0;
      const fullContainer =
        request.destination.namespace === "window" &&
        resolvedDestination < storageSlotCount &&
        openedSnapshot?.slots.filter(
          ({ slot, item }) => slot < storageSlotCount && item !== null && item.count > 0
        ).length === storageSlotCount;
      reject(
        "destination_mismatch",
        `the destination holds a different item identity${fullContainer ? " and the container has no empty slots (full)" : ""}`
      );
    }
    const capacity = 64 - (resolvedDestinationBefore?.count ?? 0);
    if (request.count > capacity) {
      reject("destination_capacity", `the destination can accept at most ${capacity} items`);
    }
    if (request.cursorReturnSlot !== undefined) {
      if (transaction.resolve(request.cursorReturnSlot) === null) {
        reject("cursor_return_slot_unavailable", "the cursor return slot is not addressable");
      }
    }
    sourceIndex = resolvedSource;
    destinationIndex = resolvedDestination;
    sourceItem = resolvedSourceItem;
    destinationBefore = resolvedDestinationBefore;
  } catch (error) {
    if (opened !== null && request.closeContainer !== false && transaction.cursor() === null) {
      await closeIfActive(execution, transaction.window).catch(() => false);
    }
    if (error instanceof MinecraftActionRejection) {
      const containerSummary =
        openedSnapshot !== null ? summarizeContainerSlots(openedSnapshot) : null;
      const itemName = request.item?.name;
      const matchingSlots = error.stopReason === "source_item_mismatch" && request.source.namespace === "window" && itemName && openedSnapshot !== null && openedSnapshot.inventoryStart > 0
        ? openedSnapshot.slots.filter((slot) => slot.slot < openedSnapshot!.inventoryStart && slot.item?.name.replace(/^minecraft:/, "") === itemName.replace(/^minecraft:/, "")).map((slot) => `w${slot.slot}`)
        : null;
      const hint = matchingSlots !== null
        ? matchingSlots.length > 0 ? `matching "${itemName}" at ${matchingSlots.join(", ")}` : `"${itemName}" not in container`
        : null;
      const details = [hint, containerSummary].filter((value) => value !== null).join("; ");
      const message = details ? `${error.message} (${details})` : error.message;
      if (opened !== null) {
        // No slot click occurred; return a clean terminal failed outcome instead
        // of letting runtime.ts turn a post-open rejection into an unresolved
        // unknown execution.
        return postOpenZeroClickFailure(error.stopReason, message);
      }
      if (details.length > 0) {
        throw new MinecraftActionRejection(error.stopReason, message);
      }
    }
    throw error;
  }

  execution.markStarted();
  const before = transaction.observe();
  let moved = 0;
  let verified = false;
  let interrupted = false;
  let postWriteReason: string | null = null;
  const diagnostics: string[] = [];
  try {
    const result = await moveExact(
      transaction,
      execution,
      sourceIndex,
      destinationIndex,
      request.count,
      sourceItem,
      transaction.resolve(request.cursorReturnSlot ?? request.source)
    );
    moved = result.moved;
    verified = result.verified;
    interrupted = result.interrupted;
    diagnostics.push(...result.diagnostics);
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) {
      interrupted = true;
      diagnostics.push("the transfer was interrupted; the cursor and slots are reported as observed");
    } else if (
      error instanceof MinecraftActionRejection &&
      transaction.clicks.length > 0
    ) {
      // A click already reached the wire; a later refusal cannot be reported
      // as a zero-effect pre-dispatch rejection.
      interrupted = true;
      postWriteReason = error.stopReason;
      diagnostics.push(`the transfer stopped after a write: ${error.stopReason}`);
      await returnCursor(
        transaction,
        execution,
        transaction.resolve(request.cursorReturnSlot ?? request.source)
      );
    } else {
      throw error;
    }
  }
  const synced = interrupted ? false : await transaction.sync().catch(() => false);
  const after = transaction.observe();
  const afterSource = transaction.itemAt(sourceIndex);
  const afterDestination = transaction.itemAt(destinationIndex);
  const afterCursor = transaction.cursor();
  const expectedSourceCount = sourceItem.count - request.count;
  const sourceExact =
    afterSource !== undefined &&
    slotCountExact(afterSource, expectedSourceCount, sourceItem);
  const observedExact =
    synced &&
    sourceExact &&
    destinationBefore !== undefined &&
    afterDestination !== undefined &&
    afterCursor !== undefined &&
    afterCursor === null &&
    afterDestination !== null &&
    sameItemState(afterDestination, sourceItem) &&
    afterDestination.count === (destinationBefore?.count ?? 0) + request.count;
  const effectsKnown = observedExact && !interrupted;
  const deltas = totalDeltas(before, after);
  const accounting: MinecraftActionEffectAccounting = Object.freeze({
    consumed: Object.freeze([]),
    produced: Object.freeze([]),
    moved: Object.freeze(deltas),
    transformed: Object.freeze([]),
    residual: Object.freeze([]),
  });
  if (!interrupted && synced) {
    recordBoundContainerFact(
      recordFact,
      opened?.binding ?? readOpenContainerBinding(transaction.window),
      after,
      context
    );
  }
  // Capture the evidence before closing; closing replaces the active window
  // and would otherwise turn the transaction evidence into the player window.
  const windowEvidence = transaction.evidence(synced);

  const canCloseWindow = isContainerWindow;
  if (canCloseWindow && request.closeContainer === true && afterCursor === null) {
    const closed = await closeIfActive(execution, transaction.window);
    if (!closed) diagnostics.push("the container close was requested but not confirmed");
  } else if (canCloseWindow && request.closeContainer === true) {
    diagnostics.push("the container was left open because the cursor still holds items");
  }

  const afterContainerSummary =
    isContainerWindow && synced && !interrupted
      ? summarizeContainerSlots(after)
      : null;

  const status =
    interrupted || !synced
      ? "unknown"
      : observedExact
        ? "completed"
        : moved > 0
          ? "partial"
          : "failed";
  const baseSummary = `transfer ${request.count} x ${sourceItem.name} from ${slotRefKey(request.source)} to ${slotRefKey(request.destination)}`;
  return outcome({
    status,
    sdkOutcome: interrupted ? "unknown" : "returned",
    observedOutcome: effectsKnown ? "confirmed" : "unknown",
    stopReason:
      status === "completed"
        ? null
        : interrupted
          ? postWriteReason ?? execution.abortCause() ?? "aborted"
          : !synced
            ? "transfer_sync_unconfirmed"
            : "transfer_unconfirmed",
    expectedEffects: Object.freeze([
      expectedSlotEffect(request.source, {
        item: sourceItem.name,
        delta: -request.count,
      }),
      expectedSlotEffect(request.destination, {
        item: sourceItem.name,
        delta: request.count,
      }),
    ]),
    observedEffects: Object.freeze([
      observedSlotEffect(request.source, afterSource, execution.now()),
      observedSlotEffect(request.destination, afterDestination, execution.now()),
    ]),
    effectsKnown,
    attribution: effectsKnown ? "exact_target_effect" : "unknown",
    evidenceRefs: Object.freeze([`window:${before.sessionId}:transfer`]),
    window: windowEvidence,
    effectAccounting: accounting,
    diagnostics: diagnostics.length === 0 ? undefined : Object.freeze(diagnostics),
    summary:
      afterContainerSummary === null
        ? baseSummary
        : `${baseSummary}; ${afterContainerSummary}`,
  });
}

function tossGaze(bot: MinecraftActionBotView): number | "enclosed" | null {
  if (typeof bot.blockAt !== "function") return null;
  const position = selfPosition(bot);
  const rotation = selfRotation(bot);
  if (position === null || rotation === null) return null;

  const eyeY = Math.floor(position.y + 1.62);
  const headY = Math.floor(position.y) + 1;
  const clearAt = (dx: number, dz: number, step: number, y = eyeY) => {
    const read = readBlock(bot, {
      x: Math.floor(position.x + dx * step),
      y,
      z: Math.floor(position.z + dz * step),
    });
    if (read.status !== "observed" || !isRecord(read.block)) return null;
    const { name, boundingBox } = read.block;
    return boundingBox === "empty" || (typeof name === "string" && AIR_BLOCKS.has(name));
  };
  const cardinals = [
    { dx: 0, dz: -1, yaw: 0 },
    { dx: 0, dz: 1, yaw: Math.PI },
    { dx: 1, dz: 0, yaw: -Math.PI / 2 },
    { dx: -1, dz: 0, yaw: Math.PI / 2 },
  ];
  // Exact cardinal offsets also keep a player on a cell boundary in the correct row.
  const { dx, dz } = cardinals.find(({ yaw }) => normalizeYaw(yaw - rotation.yaw) === 0)
    ?? { dx: -Math.sin(rotation.yaw), dz: -Math.cos(rotation.yaw) };
  if (
    Math.abs(rotation.pitch) <= 0.45 &&
    clearAt(dx, dz, 1) &&
    clearAt(dx, dz, 2) &&
    (eyeY === headY || clearAt(dx, dz, 1, headY))
  ) {
    return null;
  }

  const choices = cardinals.map(({ dx, dz, yaw }) => {
    const turn = Math.abs(normalizeYaw(yaw - rotation.yaw));
    for (let step = 1; step <= 3; step++) {
      const eyeClear = clearAt(dx, dz, step);
      const headClear = step === 1 && eyeY !== headY ? clearAt(dx, dz, 1, headY) : true;
      if (eyeClear !== true || headClear !== true) {
        return { yaw, turn, clear: step - 1, blocked: eyeClear === false || headClear === false };
      }
    }
    return { yaw, turn, clear: 3, blocked: false };
  });
  const [best] = choices.sort((a, b) => b.clear - a.clear || a.turn - b.turn);
  if (best.clear >= 2) return best.yaw;
  return choices.every(({ blocked }) => blocked) ? "enclosed" : null;
}

const THROWABLE_PROJECTILE_ITEMS: ReadonlySet<string> = new Set([
  "ender_eye",
  "ender_pearl",
  "snowball",
  "egg",
  "experience_bottle",
  "splash_potion",
  "lingering_potion",
  "trident",
]);

export async function executeToss(
  execution: MinecraftActionExecution,
  request: MinecraftTossActionRequest,
  context: MinecraftWindowContext
): Promise<MinecraftActionOutcome> {
  if (!Number.isInteger(request.count) || request.count < 1 || request.count > MAX_TRANSFER_COUNT) {
    reject("invalid_input", `count must be an integer between 1 and ${MAX_TRANSFER_COUNT}`);
  }
  // When tossing from the player inventory while a stale container/merchant
  // window is open with an empty cursor, close that window first so the toss
  // runs on window 0 instead of crashing inside a merchant/container window's
  // clickWindow handler.
  const bot = execution.bot;
  if (
    request.slot.namespace === "player" &&
    bot.currentWindow !== null &&
    bot.currentWindow !== undefined
  ) {
    const open = bot.currentWindow;
    requireEmptyCursor(bot, "a toss");
    const closed = await closeIfActive(execution, open);
    if (!closed && bot.currentWindow !== null && bot.currentWindow !== undefined) {
      reject(
        "window_already_open",
        "a window is already open and could not be closed before tossing from player inventory"
      );
    }
  }
  const transaction = requireWindowTransaction(execution, context);
  const index = transaction.resolve(request.slot);
  if (index === null) reject("slot_unavailable", "the slot is not addressable");
  const readSource = () => {
    const cursor = transaction.cursor();
    if (cursor === undefined) reject("cursor_unreadable", "the window cursor cannot be read");
    requireEmptyCursor(bot, "a toss", cursor);
    const item = transaction.itemAt(index);
    if (item === undefined) reject("slot_unreadable", "the slot cannot be read");
    if (item === null) reject("slot_empty", "the slot is empty");
    if (request.item !== undefined && !itemMatchesConstraint(item, request.item)) {
      reject("item_mismatch", "the slot does not hold the requested item identity");
    }
    if (request.count > item.count) {
      reject("insufficient_item", `the slot holds ${item.count}, not ${request.count}`);
    }
    return item;
  };
  let item = readSource();

  execution.markStarted();
  const gaze = request.slot.namespace === "player" ? tossGaze(bot) : null;
  if (typeof gaze === "number" && typeof bot.look === "function") {
    try {
      // Register the abort listener before look can synchronously cancel or throw.
      const turn = Promise.resolve().then(async () => {
        if (execution.signal.aborted) return;
        execution.checkContext();
        await execution.runSdk(() => bot.look?.(gaze, 0, true));
        // A forced look is sent to the server on the next Mineflayer physics tick.
        if (!execution.signal.aborted) await bot.waitForTicks?.(1);
      });
      await awaitWithSignal(execution, turn);
    } catch (error) {
      if (error instanceof MinecraftActionInterruption) throw error;
    }
    execution.checkContext();
    const current = readSource();
    if (!sameItemState(item, current)) {
      reject("item_mismatch", "the source item changed while turning for the toss");
    }
    item = current;
  }
  const before = transaction.observe();
  const dropFromSlot = request.count === 1 && item.count > 1;
  let interrupted = false;
  try {
    if (dropFromSlot) {
      await transaction.click(index, 0, 4);
    } else {
      await transaction.click(index, 0, 0);
      const picked = await waitForState(
        execution,
        () => {
          const held = transaction.cursor();
          return held !== undefined && held !== null && sameItemState(held, item) && held.count === item.count;
        },
        400
      );
      if (!picked) {
        await returnCursor(transaction, execution, index);
        return outcome({
          status: "unknown",
          sdkOutcome: "returned",
          stopReason: "toss_pickup_unconfirmed",
          effectsKnown: false,
          window: transaction.evidence(false),
          summary: "toss did not confirm the source pickup",
        });
      }
      const expectedResidue = item.count - request.count;
      if (expectedResidue === 0) {
        await transaction.click(-999, 0, 0);
      } else {
        for (let dropped = 0; dropped < request.count; dropped += 1) {
          await transaction.click(-999, 1, 0);
        }
      }
      await waitForState(
        execution,
        () => {
          const held = transaction.cursor();
          return expectedResidue === 0
            ? held === null
            : held !== undefined && held !== null && sameItemState(held, item) && held.count === expectedResidue;
        },
        400
      );
    }
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) {
      interrupted = true;
      if (!dropFromSlot) await returnCursor(transaction, execution, index);
    } else {
      throw error;
    }
  }
  // Reconcile the outside clicks before placing the remainder. Placing it on
  // the optimistic model first can turn a late cursor update into a second pickup.
  let synced = !interrupted && await transaction.sync().catch(() => false);
  let postSyncCursorReturned = false;
  if (!interrupted && !dropFromSlot) {
    const syncedCursor = transaction.cursor();
    if (syncedCursor && sameItemState(syncedCursor, item)) {
      const recovered = await returnCursor(transaction, execution, index);
      if (recovered.attempted) {
        synced = await transaction.sync().catch(() => false);
        postSyncCursorReturned = synced && transaction.cursor() === null;
      }
    }
  }
  synced = synced && transaction.isActive();
  const after = transaction.observe();
  const afterItem = transaction.itemAt(index);
  const afterCursor = transaction.cursor();
  const confirmed =
    synced &&
    afterItem !== undefined &&
    afterCursor === null &&
    (afterItem === null
      ? request.count === item.count
      : sameItemState(afterItem, item) && afterItem.count === item.count - request.count);
  const observedUnchangedOrRefilled =
    !interrupted &&
    !confirmed &&
    synced &&
    afterItem !== undefined &&
    afterCursor === null;
  const slotRefilled =
    observedUnchangedOrRefilled &&
    !postSyncCursorReturned &&
    afterItem !== null &&
    (request.count === item.count ||
      !sameItemState(afterItem, item) ||
      afterItem.count > item.count - request.count);
  const measuredConsumed = totalDeltas(before, after)
    .filter((entry) => (entry.delta ?? 0) < 0)
    .map((entry) => Object.freeze({ ...entry }));
  const accounting: MinecraftActionEffectAccounting = Object.freeze({
    consumed: Object.freeze(
      confirmed
        ? [change(item.name, item.count, item.count - request.count)]
        : observedUnchangedOrRefilled
          ? measuredConsumed
          : []
    ),
    produced: Object.freeze([]),
    moved: Object.freeze([]),
    transformed: Object.freeze([]),
    residual: Object.freeze(
      afterCursor === null || afterCursor === undefined
        ? []
        : [change(afterCursor.name, 0, afterCursor.count)]
    ),
  });
  const status = confirmed
    ? "completed"
    : interrupted
      ? "unknown"
      : observedUnchangedOrRefilled
        ? "failed"
        : "unknown";
  const stopReason = confirmed
    ? null
    : interrupted
      ? execution.abortCause() ?? "aborted"
      : slotRefilled
        ? "slot_refilled"
        : "toss_unconfirmed";
  const observedSlotText =
    afterItem === undefined
      ? "unreadable"
      : afterItem === null
        ? "empty"
        : `${afterItem.name} x${afterItem.count}`;
  const bareItemName = item.name.replace(/^minecraft:/, "");
  const projectileTossNote = THROWABLE_PROJECTILE_ITEMS.has(bareItemName)
    ? `; note: item.toss only drops an inactive item stack onto the ground (Q-drop) and does not launch a projectile; use item.use({ item: "${bareItemName}", target: { kind: "self" } }) to throw it`
    : "";
  const summary = confirmed
    ? `tossed ${request.count} x ${item.name} from ${slotRefKey(request.slot)} (dropped in front of player; stepping toward the drop may re-collect it, and drops within ~1.5m auto-pickup after 0.5s${projectileTossNote})`
    : postSyncCursorReturned && observedUnchangedOrRefilled
      ? `toss ${request.count} x ${item.name} from ${slotRefKey(request.slot)} was not confirmed on server readback; cursor residue was returned to inventory (${slotRefKey(request.slot)} now holds ${observedSlotText})`
      : slotRefilled && request.count === item.count && afterItem !== null
        ? `toss ${request.count} x ${item.name} from ${slotRefKey(request.slot)} did not free the slot: ${slotRefKey(request.slot)} now holds ${afterItem.name} x${afterItem.count} (a nearby ground drop may have auto-collected into the freed slot; step away from item drops before tossing)`
        : observedUnchangedOrRefilled
          ? `toss ${request.count} x ${item.name} from ${slotRefKey(request.slot)} did not match expected remainder (${slotRefKey(request.slot)} is now ${observedSlotText})`
          : `toss ${request.count} x ${item.name} from ${slotRefKey(request.slot)} is unconfirmed (${
              interrupted
                ? "interrupted"
                : afterCursor !== null && afterCursor !== undefined
                  ? `cursor still holds ${describeCursor(afterCursor)}`
                  : !synced
                    ? "window sync did not complete"
                    : "slot or cursor unreadable"
            })`;
  const diagnostic = confirmed
    ? "the inventory decrease is confirmed; the dropped ground entity was not observed"
    : observedUnchangedOrRefilled
      ? `post-toss server readback observed ${slotRefKey(request.slot)} holding ${observedSlotText} with an empty cursor`
      : "post-toss inventory state could not be confirmed";
  return outcome({
    status,
    sdkOutcome: interrupted ? "unknown" : "returned",
    observedOutcome: confirmed
      ? "confirmed"
      : observedUnchangedOrRefilled
        ? "not_observed"
        : "unknown",
    stopReason,
    expectedEffects: Object.freeze([
      expectedSlotEffect(request.slot, { item: item.name, delta: -request.count }),
    ]),
    observedEffects: Object.freeze([observedSlotEffect(request.slot, afterItem, execution.now())]),
    effectsKnown: confirmed || observedUnchangedOrRefilled,
    attribution: confirmed ? "exact_target_effect" : "unknown",
    evidenceRefs: Object.freeze([`window:${before.sessionId}:toss`]),
    window: transaction.evidence(synced),
    effectAccounting: accounting,
    diagnostics: Object.freeze([diagnostic]),
    summary: confirmed && gaze === "enclosed"
      ? `${summary}; warning: enclosed space (<2m air clearance in all horizontal directions), drop likely landed near feet and may auto-pickup after ~0.5s`
      : summary,
  });
}

export async function executeMerge(
  execution: MinecraftActionExecution,
  request: MinecraftMergeActionRequest,
  context: MinecraftWindowContext,
  recordFact?: MinecraftContainerFactSink
): Promise<MinecraftActionOutcome> {
  if (request.sources.length === 0) reject("invalid_input", "at least one source slot is required");
  validateContainerWindowNeeded(execution, request.container !== undefined, [
    request.destination,
    ...request.sources,
  ]);
  let opened: Awaited<ReturnType<typeof openContainer>> | null = null;
  if (request.container !== undefined) {
    validateStorageContainerTarget(request.container);
    try {
      opened = await openContainer(execution, context, request.container, containerAccepts);
    } catch (error) {
      if (
        error instanceof MinecraftActionRejection &&
        (error.stopReason === "unexpected_window" || error.stopReason === "window_unavailable")
      ) {
        return postOpenZeroClickFailure(error.stopReason, error.message);
      }
      throw error;
    }
    recordBoundContainerFact(recordFact, opened.binding, opened.transaction.observe(), context);
  }
  const { count: _ignoredMergeCount, ...mergeIdentity } = request.item;
  const transaction = opened?.transaction ?? requireWindowTransaction(execution, context);
  let destinationIndex: number;
  let destination: MinecraftObservedItem | null;
  try {
    const resolvedDestination = transaction.resolve(request.destination);
    const mergeWindowLabel =
      opened !== null || transaction.window !== execution.bot.inventory
        ? `an open ${transaction.initial.windowType} window`
        : "this window";
    if (resolvedDestination === null) {
      reject(
        "destination_slot_unavailable",
        describeUnaddressablePlayerSlot(
          execution.bot,
          request.destination,
          "the merge destination",
          "destination",
          mergeWindowLabel
        )
      );
    }
    validateTransferDestination(execution, transaction, resolvedDestination);
    const resolvedDestItem = transaction.itemAt(resolvedDestination);
    if (resolvedDestItem === undefined) {
      reject("destination_slot_unreadable", "the destination cannot be read");
    }
    if (resolvedDestItem !== null && !itemMatchesConstraint(resolvedDestItem, mergeIdentity)) {
      reject("destination_mismatch", "the destination does not hold the requested identity");
    }
    const cursor = transaction.cursor();
    if (cursor === undefined) reject("cursor_unreadable", "the window cursor cannot be read");
    requireEmptyCursor(execution.bot, "merging", cursor);
    if (resolvedDestItem !== null && resolvedDestItem.count >= 64) {
      reject(
        "destination_full",
        `destination slot ${slotRefKey(request.destination)} is already full (${resolvedDestItem.name} x${resolvedDestItem.count})`
      );
    }
    const hasMatchingSource = request.sources.some((sourceRef) => {
      const idx = transaction.resolve(sourceRef);
      if (idx === null || idx === resolvedDestination) return false;
      const item = transaction.itemAt(idx);
      return item !== undefined && item !== null && itemMatchesConstraint(item, mergeIdentity);
    });
    if (!hasMatchingSource) {
      const unaddressableSource = request.sources.find(
        (sourceRef) => transaction.resolve(sourceRef) === null
      );
      if (unaddressableSource !== undefined) {
        reject(
          "source_slot_unavailable",
          describeUnaddressablePlayerSlot(
            execution.bot,
            unaddressableSource,
            "the merge source",
            "source",
            mergeWindowLabel
          )
        );
      }
      reject(
        "no_matching_sources",
        `none of the requested source slots hold ${request.item.name} to merge into ${slotRefKey(request.destination)}`
      );
    }
    destinationIndex = resolvedDestination;
    destination = resolvedDestItem;
  } catch (error) {
    if (opened !== null && request.closeContainer !== false && transaction.cursor() === null) {
      await closeIfActive(execution, transaction.window).catch(() => false);
    }
    if (opened !== null && error instanceof MinecraftActionRejection) {
      // No merge click occurred; return a clean terminal failed outcome instead
      // of letting runtime.ts turn a post-open rejection into unknown.
      return postOpenZeroClickFailure(error.stopReason, error.message);
    }
    throw error;
  }

  execution.markStarted();
  const before = transaction.observe();
  const moves: { ref: MinecraftWindowSlotRef; moved: number }[] = [];
  let capacity = 64 - (destination?.count ?? 0);
  let interrupted = false;
  try {
    for (const sourceRef of request.sources) {
      if (capacity <= 0) break;
      const sourceIndex = transaction.resolve(sourceRef);
      if (sourceIndex === null || sourceIndex === destinationIndex) continue;
      const source = transaction.itemAt(sourceIndex);
      if (source === undefined || source === null) continue;
      if (!itemMatchesConstraint(source, mergeIdentity)) continue;
      const count = Math.min(source.count, capacity);
      const result = await moveExact(
        transaction,
        execution,
        sourceIndex,
        destinationIndex,
        count,
        source,
        sourceIndex
      );
      if (result.interrupted) {
        interrupted = true;
        break;
      }
      if (result.moved > 0 && result.verified) {
        moves.push({ ref: sourceRef, moved: count });
        capacity -= count;
      }
    }
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) {
      interrupted = true;
    } else {
      if (opened !== null && request.closeContainer !== false && transaction.cursor() === null) {
        await closeIfActive(execution, transaction.window).catch(() => false);
      }
      throw error;
    }
  }
  const synced = interrupted ? false : await transaction.sync().catch(() => false);
  const after = transaction.observe();
  if (!interrupted && synced) {
    recordBoundContainerFact(
      recordFact,
      opened?.binding ?? readOpenContainerBinding(transaction.window),
      after,
      context
    );
  }
  const afterDestination = transaction.itemAt(destinationIndex);
  const movedTotal = moves.reduce((sum, entry) => sum + entry.moved, 0);
  const confirmed =
    !interrupted &&
    afterDestination !== undefined &&
    afterDestination !== null &&
    movedTotal > 0;
  const deltas = totalDeltas(before, after);
  const windowEvidence = transaction.evidence(synced);
  if (opened !== null && request.closeContainer === true && transaction.cursor() === null) {
    await closeIfActive(execution, transaction.window);
  }
  return outcome({
    status: interrupted ? "unknown" : confirmed ? "completed" : "failed",
    sdkOutcome: interrupted ? "unknown" : "returned",
    observedOutcome: confirmed ? "confirmed" : "unknown",
    stopReason: confirmed ? null : interrupted ? execution.abortCause() ?? "aborted" : "merge_unconfirmed",
    expectedEffects: Object.freeze([
      expectedSlotEffect(request.destination, { item: request.item.name, merged: true }),
    ]),
    observedEffects: Object.freeze([
      observedSlotEffect(request.destination, afterDestination, execution.now()),
    ]),
    effectsKnown: confirmed,
    attribution: confirmed ? "exact_target_effect" : "unknown",
    evidenceRefs: Object.freeze([`window:${before.sessionId}:merge`]),
    window: windowEvidence,
    effectAccounting: Object.freeze({
      consumed: Object.freeze([]),
      produced: Object.freeze([]),
      moved: Object.freeze(deltas),
      transformed: Object.freeze([]),
      residual: Object.freeze([]),
    }),
    summary: `merged ${movedTotal} matching items into ${slotRefKey(request.destination)} (${request.item.name})`,
  });
}

// ------------------------------------------------------------ 2x2 tool repair

/**
 * Bounded two-item durability repair in the player's 2x2 inventory crafting
 * grid (slots 1 & 2 -> result slot 0).
 *
 * The caller chooses the exact item name and both player inventory slots.
 * Refuses non-damageable items, undamaged pairs, occupied crafting grids, or
 * enchanted items unless `allowStripEnchantments: true` is explicitly passed.
 */
export async function executeRepairItems(
  execution: MinecraftActionExecution,
  request: MinecraftRepairItemsActionRequest,
  context: MinecraftWindowContext
): Promise<MinecraftActionOutcome> {
  if (typeof request.item !== "string" || request.item.trim().length === 0) {
    reject("invalid_input", "item must be a non-empty item name");
  }
  const itemName = request.item.trim();
  const validatePlayerSlot = (
    ref: MinecraftWindowSlotRef,
    label: string,
    minSlot: number,
    maxSlot: number
  ): void => {
    if (ref.namespace !== "player") {
      reject("invalid_input", `${label} must use the "player" namespace`);
    }
    if (!Number.isInteger(ref.slot) || ref.slot < minSlot || ref.slot > maxSlot) {
      reject("invalid_input", `${label}.slot must be an integer between ${minSlot} and ${maxSlot}`);
    }
  };
  validatePlayerSlot(request.firstSlot, "firstSlot", 5, 45);
  validatePlayerSlot(request.secondSlot, "secondSlot", 5, 45);
  if (request.firstSlot.slot === request.secondSlot.slot) {
    reject("invalid_input", "firstSlot and secondSlot must be two distinct slots");
  }
  if (request.destination !== undefined) {
    validatePlayerSlot(request.destination, "destination", 5, 45);
  }
  if (
    request.timeoutMs !== undefined &&
    (!Number.isInteger(request.timeoutMs) ||
      request.timeoutMs < 1 ||
      request.timeoutMs > 15_000)
  ) {
    reject("invalid_input", "timeoutMs must be an integer between 1 and 15000");
  }
  if (execution.bot.currentWindow !== null && execution.bot.currentWindow !== undefined) {
    reject(
      "container_open",
      "close the open container window before running 2x2 inventory repair"
    );
  }

  const transaction = requireWindowTransaction(execution, context);
  const firstIdx = transaction.resolve(request.firstSlot);
  const secondIdx = transaction.resolve(request.secondSlot);
  if (firstIdx === null || secondIdx === null) {
    reject("source_slot_unavailable", "one or both source slots are not addressable");
  }
  const cursorBefore = transaction.cursor();
  if (cursorBefore === undefined) {
    reject("cursor_unreadable", "the window cursor cannot be read");
  }
  requireEmptyCursor(execution.bot, "repairing", cursorBefore);
  for (let gridSlot = 1; gridSlot <= 4; gridSlot += 1) {
    const occupant = transaction.itemAt(gridSlot);
    if (occupant === undefined) {
      reject("grid_unreadable", `2x2 crafting slot ${gridSlot} cannot be read`);
    }
    if (occupant !== null) {
      reject(
        "grid_occupied",
        `2x2 crafting slot ${gridSlot} already holds ${occupant.name} x${occupant.count}`
      );
    }
  }

  const firstItem = transaction.itemAt(firstIdx);
  const secondItem = transaction.itemAt(secondIdx);
  if (firstItem === undefined || secondItem === undefined) {
    reject("source_slot_unreadable", "one or both source slots cannot be read");
  }
  if (firstItem === null || secondItem === null) {
    reject("source_slot_empty", "both firstSlot and secondSlot must contain an item");
  }
  if (firstItem.name !== itemName || secondItem.name !== itemName) {
    reject(
      "item_mismatch",
      `expected ${itemName} in both slots; observed ${firstItem.name} in ${slotRefKey(request.firstSlot)} and ${secondItem.name} in ${slotRefKey(request.secondSlot)}`
    );
  }
  if (firstItem.count !== 1 || secondItem.count !== 1) {
    reject("item_not_single_tool", "both slots must hold single non-stacked items (count=1)");
  }
  const maxDurability = firstItem.maxDurability ?? secondItem.maxDurability;
  if (maxDurability === null || maxDurability <= 0) {
    reject("item_not_repairable", `${itemName} does not have durability and cannot be repaired`);
  }
  const used1 = firstItem.durabilityUsed ?? 0;
  const used2 = secondItem.durabilityUsed ?? 0;
  if (used1 <= 0 && used2 <= 0) {
    reject(
      "items_not_damaged",
      `both ${itemName} items are already at full durability (${maxDurability}/${maxDurability})`
    );
  }
  if (used1 <= 0 || used2 <= 0) {
    const fullRef = used1 <= 0 ? request.firstSlot : request.secondSlot;
    reject(
      "items_not_damaged",
      `${slotRefKey(fullRef)} already holds a full-durability ${itemName} (${maxDurability}/${maxDurability}); combining it wastes the other copy's durability — pair two damaged copies instead`
    );
  }
  const enchants1 = firstItem.enchants ?? [];
  const enchants2 = secondItem.enchants ?? [];
  const hasEnchantments = enchants1.length > 0 || enchants2.length > 0;
  if (hasEnchantments && request.allowStripEnchantments !== true) {
    reject(
      "enchantments_would_be_stripped",
      `2x2 crafting repair strips enchantments from ${itemName}; pass allowStripEnchantments: true to confirm or use an anvil`
    );
  }

  const destinationRef: MinecraftWindowSlotRef =
    request.destination ??
    (request.firstSlot.slot <= 44 ? request.firstSlot : request.secondSlot);
  if (destinationRef.slot >= 5 && destinationRef.slot <= 8) {
    const validArmorSlot = armorSlotIndexForItem(itemName);
    const cameFromSameArmorSlot =
      destinationRef.slot === request.firstSlot.slot ||
      destinationRef.slot === request.secondSlot.slot;
    if (validArmorSlot !== destinationRef.slot && !cameFromSameArmorSlot) {
      const destLabel = PLAYER_EQUIPMENT_DESTINATIONS[destinationRef.slot] ?? "armor";
      const suggestion =
        validArmorSlot !== null
          ? `use player:${validArmorSlot} (${PLAYER_EQUIPMENT_DESTINATIONS[validArmorSlot]}) or an inventory slot (9..44)`
          : "use a player inventory slot (9..44) or off-hand (45)";
      reject(
        "destination_slot_unavailable",
        `destination player:${destinationRef.slot} (${destLabel} armor slot) cannot hold ${itemName}; ${suggestion}`
      );
    }
  }
  const destIdx = transaction.resolve(destinationRef);
  if (destIdx === null) {
    reject("destination_slot_unavailable", "the destination slot is not addressable");
  }
  const destOccupant = transaction.itemAt(destIdx);
  if (destOccupant === undefined) {
    reject("destination_slot_unreadable", "the destination slot cannot be read");
  }
  if (destOccupant !== null && destIdx !== firstIdx && destIdx !== secondIdx) {
    reject(
      "destination_occupied",
      `destination ${slotRefKey(destinationRef)} already holds ${destOccupant.name} x${destOccupant.count}`
    );
  }

  const rem1 = Math.max(0, maxDurability - used1);
  const rem2 = Math.max(0, maxDurability - used2);
  const before = transaction.observe();
  execution.markStarted();
  execution.checkContext();

  let interrupted = false;
  let repairFailedReason: string | null = null;
  const diagnostics: string[] = [];

  const returnGridResidue = async (): Promise<void> => {
    if (transaction.cursor() !== null || !transaction.isActive()) return;
    const directTargets: readonly (readonly [number, number])[] = [
      [1, firstIdx],
      [2, secondIdx],
    ];
    for (const [gridSlot, originIdx] of directTargets) {
      const occupant = transaction.itemAt(gridSlot);
      if (occupant === undefined || occupant === null) continue;
      if (transaction.itemAt(originIdx) === null) {
        await transaction.click(gridSlot, 0, 0).catch(() => undefined);
        if (transaction.cursor() !== null) {
          await transaction.click(originIdx, 0, 0).catch(() => undefined);
        }
        if (transaction.cursor() !== null) {
          await returnCursor(transaction, execution, gridSlot);
        }
      }
    }
    for (let gridSlot = 1; gridSlot <= 4; gridSlot += 1) {
      const occupant = transaction.itemAt(gridSlot);
      if (occupant !== undefined && occupant !== null) {
        await transaction.click(gridSlot, 0, 1).catch(() => undefined);
      }
    }
  };

  try {
    await transaction.click(firstIdx, 0, 0);
    await transaction.click(1, 0, 0);
    await transaction.click(secondIdx, 0, 0);
    await transaction.click(2, 0, 0);

    const appeared = await waitForState(
      execution,
      () => {
        const resultItem = transaction.itemAt(0);
        return (
          resultItem !== undefined &&
          resultItem !== null &&
          resultItem.name === itemName &&
          resultItem.count === 1
        );
      },
      1_000
    );
    if (!appeared) {
      repairFailedReason = "repair_result_missing";
      diagnostics.push("2x2 repair result did not appear in output slot 0; returned grid inputs");
      await returnGridResidue();
    } else {
      await transaction.click(0, 0, 0);
      await transaction.click(destIdx, 0, 0);
      if (transaction.cursor() !== null) {
        repairFailedReason = "destination_rejected_result";
        diagnostics.push("repaired item remained on cursor after clicking destination");
        await returnCursor(transaction, execution, destIdx);
      }
    }
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) {
      interrupted = true;
      await returnCursor(transaction, execution, destIdx);
      if (transaction.cursor() === null && transaction.isActive()) {
        for (let gridSlot = 1; gridSlot <= 4; gridSlot += 1) {
          const occupant = transaction.itemAt(gridSlot);
          if (occupant !== undefined && occupant !== null) {
            await Promise.resolve(
              execution.runCleanup(["window_click"], () =>
                execution.bot.clickWindow?.(gridSlot, 0, 1)
              )
            ).catch(() => undefined);
          }
        }
      }
    } else if (error instanceof MinecraftActionRejection) {
      repairFailedReason = error.stopReason;
      diagnostics.push(error.message);
      await returnCursor(transaction, execution, destIdx);
      await returnGridResidue();
    } else {
      throw error;
    }
  }

  const synced = interrupted ? false : await transaction.sync().catch(() => false);
  const after = transaction.observe();
  const afterItem = transaction.itemAt(destIdx);
  const cursorAfter = transaction.cursor();
  const residue: MinecraftWindowSlotObservation[] = [];
  let gridClear = true;
  for (let gridSlot = 1; gridSlot <= 4; gridSlot += 1) {
    const occupant = transaction.itemAt(gridSlot);
    if (occupant === undefined) {
      gridClear = false;
    } else if (occupant !== null) {
      gridClear = false;
      residue.push(
        Object.freeze({ namespace: "window", slot: gridSlot, item: occupant })
      );
    }
  }
  const destConfirmed =
    repairFailedReason === null &&
    afterItem !== undefined &&
    afterItem !== null &&
    afterItem.name === itemName &&
    afterItem.count === 1;
  const cursorOk = cursorAfter === null;
  const confirmed = destConfirmed && cursorOk && gridClear && !interrupted;
  const afterUsed = afterItem?.durabilityUsed ?? null;
  const afterRem =
    afterUsed !== null ? Math.max(0, maxDurability - afterUsed) : null;

  const windowEvidence = transaction.evidence(synced);
  const status: MinecraftActionOutcome["status"] = interrupted
    ? "cancelled"
    : confirmed
      ? "completed"
      : repairFailedReason !== null
        ? "failed"
        : "unknown";
  const stopReason = interrupted
    ? "cancelled"
    : confirmed
      ? null
      : (repairFailedReason ??
        (!cursorOk ? "cursor_residue" : !gridClear ? "grid_residue" : "repair_unconfirmed"));

  return outcome({
    status,
    observedOutcome: confirmed ? "confirmed" : "not_observed",
    stopReason,
    expectedEffects: Object.freeze([
      expectedSlotEffect(destinationRef, { item: itemName, count: 1 }),
    ]),
    observedEffects: Object.freeze([
      observedSlotEffect(destinationRef, afterItem ?? null, execution.now()),
      Object.freeze({
        kind: "item.repair_durability",
        target: slotRefKey(destinationRef),
        observed: Object.freeze({
          item: itemName,
          durabilityBefore: Object.freeze([rem1, rem2]),
          durabilityAfter: afterRem,
          maxDurability,
          enchantmentsCleared: confirmed && hasEnchantments,
        }),
        source: "readback" as const,
        observedAt: execution.now(),
      }),
    ]),
    effectsKnown: afterItem !== undefined && cursorAfter !== undefined,
    attribution: confirmed ? "exact_target_effect" : "unknown",
    evidenceRefs: Object.freeze([`window:${before.sessionId}:repair`]),
    window: windowEvidence,
    ...(diagnostics.length === 0 ? {} : { diagnostics: Object.freeze(diagnostics) }),
    summary: confirmed
      ? `repaired two ${itemName} (${rem1}/${maxDurability} + ${rem2}/${maxDurability} -> ${afterRem ?? "?"}/${maxDurability}) into ${slotRefKey(destinationRef)}${hasEnchantments ? " (enchantments cleared)" : ""}`
      : `repair ${itemName} ${status} (${stopReason ?? "unknown"})`,
  });
}

// ------------------------------------------------------------------ crafting

interface RecipeItemShape {
  readonly id: number;
  readonly metadata: number | null;
  readonly count: number;
}

interface RecipeShape {
  readonly shaped: boolean;
  readonly grid: readonly (RecipeItemShape | null)[];
  readonly width: number;
  readonly height: number;
  readonly required: readonly RecipeItemShape[];
  readonly result: RecipeItemShape;
  readonly fingerprint: string;
  readonly requiresTable: boolean;
}

function recipeShapeOf(recipe: unknown): RecipeShape | null {
  if (!isRecord(recipe) || !isRecord(recipe.result)) return null;
  const result = {
    id: finiteNumber(recipe.result.id),
    metadata: finiteNumber(recipe.result.metadata),
    count: finiteNumber(recipe.result.count),
  };
  if (result.id === null || result.count === null) return null;
  if (Array.isArray(recipe.inShape)) {
    const rows = recipe.inShape;
    const height = rows.length;
    const width = Math.max(0, ...rows.map((row) => (Array.isArray(row) ? row.length : 0)));
    const grid: (RecipeItemShape | null)[] = [];
    const required: RecipeItemShape[] = [];
    for (let y = 0; y < height; y += 1) {
      const row = Array.isArray(rows[y]) ? rows[y] : [];
      for (let x = 0; x < width; x += 1) {
        const cell = isRecord(row[x]) ? row[x] : null;
        const id = cell ? finiteNumber(cell.id) : null;
        if (id === null || id === -1) {
          grid.push(null);
          continue;
        }
        const item = {
          id,
          metadata: finiteNumber(cell?.metadata),
          count: finiteNumber(cell?.count) ?? 1,
        };
        grid.push(item);
        required.push(item);
      }
    }
    const shape = {
      shaped: true,
      grid,
      width,
      height,
      required,
      result: { id: result.id, metadata: result.metadata, count: result.count },
      fingerprint: fingerprintOf({ grid, result }),
      requiresTable: recipe.requiresTable === true || width > 2 || height > 2,
    };
    return shape;
  }
  if (Array.isArray(recipe.ingredients)) {
    const grid: (RecipeItemShape | null)[] = [];
    const required: RecipeItemShape[] = [];
    for (const ingredient of recipe.ingredients) {
      if (!isRecord(ingredient)) return null;
      const id = finiteNumber(ingredient.id);
      if (id === null) return null;
      const item = {
        id,
        metadata: finiteNumber(ingredient.metadata),
        count: Math.max(1, -1 * (finiteNumber(ingredient.count) ?? -1)),
      };
      required.push(item);
      for (let placeholder = 0; placeholder < item.count; placeholder += 1) {
        grid.push(item);
      }
    }
    return {
      shaped: false,
      grid,
      width: 3,
      height: 3,
      required,
      result: { id: result.id, metadata: result.metadata, count: result.count },
      fingerprint: fingerprintOf({ grid, result }),
      requiresTable: recipe.requiresTable === true || grid.length > 4,
    };
  }
  return null;
}

function fingerprintOf(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function itemIdsOf(bot: MinecraftActionBotView, name: string): { id: number; name: string } | null {
  const registry = isRecord(bot.registry) ? bot.registry : null;
  const named = registry && isRecord(registry.itemsByName) ? registry.itemsByName : null;
  const entry = named && isRecord(named[name]) ? named[name] : null;
  const id = entry ? finiteNumber(entry.id) : null;
  return id === null ? null : { id, name };
}

function itemNameOfId(bot: MinecraftActionBotView, id: number): string | null {
  const registry = isRecord(bot.registry) ? bot.registry : null;
  const items = registry && isRecord(registry.items) ? registry.items : null;
  const entry = items && isRecord(items[id]) ? items[id] : null;
  return entry && typeof entry.name === "string" ? entry.name : null;
}

function itemMaxStackSize(bot: MinecraftActionBotView, id: number): number {
  const registry = isRecord(bot.registry) ? bot.registry : null;
  const items = registry && isRecord(registry.items) ? registry.items : null;
  const entry = items && isRecord(items[id]) ? items[id] : null;
  const stackSize = entry ? finiteNumber(entry.stackSize) : null;
  return stackSize !== null && Number.isInteger(stackSize) && stackSize >= 1 && stackSize <= 64
    ? stackSize
    : 64;
}

function mergeablePartialStacksHint(
  bot: MinecraftActionBotView,
  playerSlots: readonly MinecraftWindowSlotObservation[]
): string {
  const groups: { readonly sample: MinecraftObservedItem; readonly maxStack: number; readonly slots: number[]; total: number }[] = [];
  for (const entry of playerSlots) {
    if (entry.slot < 9 || entry.slot > 44 || entry.item === null) continue;
    const itemEntry = itemIdsOf(bot, entry.item.name);
    const maxStack = itemEntry === null ? 64 : itemMaxStackSize(bot, itemEntry.id);
    if (maxStack <= 1 || entry.item.count >= maxStack) continue;
    const existing = groups.find((group) => sameItemState(group.sample, entry.item!));
    if (existing !== undefined) {
      existing.slots.push(entry.slot);
      existing.total += entry.item.count;
    } else {
      groups.push({ sample: entry.item, maxStack, slots: [entry.slot], total: entry.item.count });
    }
  }
  const mergeable = groups
    .filter((group) => group.slots.length >= 2 && Math.ceil(group.total / group.maxStack) < group.slots.length)
    .slice(0, 3)
    .map((group) => `${group.sample.name} (slots ${group.slots.join(", ")})`);
  return mergeable.length > 0
    ? `; mergeable partial stacks in inventory: ${mergeable.join(", ")}`
    : "";
}

function filterRecipeShapes(
  bot: MinecraftActionBotView,
  request: MinecraftCraftActionRequest,
  itemId: number,
  raw: readonly unknown[]
): RecipeShape[] {
  const shapes: RecipeShape[] = [];
  for (const recipe of raw) {
    const shape = recipeShapeOf(recipe);
    if (shape === null || shape.result.id !== itemId) continue;
    if (
      request.result.metadata !== undefined &&
      shape.result.metadata !== request.result.metadata
    ) {
      continue;
    }
    if (request.materials !== undefined) {
      const allowed = new Set(request.materials.map((entry) => entry.name));
      const recipeNames = shape.required.map((entry) => itemNameOfId(bot, entry.id));
      if (recipeNames.some((name) => name === null || !allowed.has(name))) continue;
    }
    shapes.push(shape);
  }
  return shapes;
}

function candidateRecipes(
  bot: MinecraftActionBotView,
  request: MinecraftCraftActionRequest,
  itemId: number,
  tableBlock: unknown
): RecipeShape[] {
  if (typeof bot.recipesFor !== "function") {
    reject("unsupported", "the transport cannot enumerate recipes");
  }
  const raw = bot.recipesFor(
    itemId,
    request.result.metadata ?? null,
    1,
    tableBlock
  );
  return filterRecipeShapes(bot, request, itemId, raw);
}

function summarizeRecipeIngredients(
  bot: MinecraftActionBotView,
  shape: RecipeShape
) {
  const counts = new Map<string, number>();
  for (const entry of shape.required) {
    const name = itemNameOfId(bot, entry.id) ?? `#${entry.id}`;
    counts.set(name, (counts.get(name) ?? 0) + entry.count);
  }
  const parts = [...counts].map(([name, count]) => `${count}x ${name}`);
  return {
    names: [...counts.keys()],
    summary: parts.join(", "),
    key: parts.sort().join(", "),
  };
}

function chooseRecipe(
  bot: MinecraftActionBotView,
  request: MinecraftCraftActionRequest,
  itemId: number,
  tableBlock: unknown
): RecipeShape {
  const candidates = candidateRecipes(bot, request, itemId, tableBlock);
  if (candidates.length === 0) {
    if (typeof bot.recipesAll === "function") {
      const metadata = request.result.metadata ?? null;
      const inCurrentGrid = filterRecipeShapes(
        bot,
        request,
        itemId,
        bot.recipesAll(itemId, metadata, tableBlock)
      );
      if (inCurrentGrid.length > 0) {
        const family = request.result.name.match(
          /_(?:bed|wool|carpet|banner|terracotta|stained_glass(?:_pane)?|concrete_powder|candle|shulker_box)$/
        )?.[0];
        const primary = new Map<string, string>();
        const recolors = new Map<string, string>();
        for (const shape of inCurrentGrid) {
          const { names, summary, key } = summarizeRecipeIngredients(bot, shape);
          const isRecolor = family !== undefined &&
            names.some((name) => name.endsWith("_dye")) &&
            names.some((name) => name.endsWith(family));
          const alternatives = isRecolor ? recolors : primary;
          if (!alternatives.has(key)) alternatives.set(key, summary);
          if (primary.size === 3) break;
        }
        const requiredSummary = [...primary.values(), ...recolors.values()].slice(0, 3).join(" OR ");
        reject(
          "insufficient_material",
          `missing required materials in player inventory (slots 9..44) for ${request.result.name}; recipe requires ${requiredSummary}`
        );
      }
      if (tableBlock === null) {
        const withTable = filterRecipeShapes(
          bot,
          request,
          itemId,
          bot.recipesAll(itemId, metadata, true)
        );
        if (withTable.length > 0 && withTable.every((shape) => shape.requiresTable)) {
          const near = findNearestObservedStationBlock(bot, "crafting_table");
          const hint = near === null
            ? ""
            : `; nearest observed crafting_table at (${near.x},${near.y},${near.z}), ${near.eyeDistance.toFixed(2)}m from eye`;
          reject(
            "crafting_table_required",
            `${request.result.name} requires a 3x3 crafting_table; supply table: { position, expectedBlock: "crafting_table" }${hint}`
          );
        }
      }
    }
    reject("recipe_not_found", "no recipe matches the requested result and materials");
  }
  if (request.recipeFingerprint !== undefined) {
    const selected = candidates.find((recipe) => recipe.fingerprint === request.recipeFingerprint);
    if (selected === undefined) reject("recipe_mismatch", "the requested recipe fingerprint does not match any candidate");
    return selected;
  }
  if (candidates.length > 1) {
    const preview = candidates
      .slice(0, 4)
      .map(
        (recipe) =>
          `[${summarizeRecipeIngredients(bot, recipe).summary}] fp=${recipe.fingerprint}`
      )
      .join("; ");
    reject(
      "ambiguous_recipe",
      `multiple recipes match; supply materials or recipeFingerprint (${preview})`
    );
  }
  return candidates[0] as RecipeShape;
}

interface CraftMaterialSource {
  readonly index: number;
  readonly ref: MinecraftWindowSlotRef;
  readonly item: MinecraftObservedItem;
}

function materialSources(
  transaction: WindowTransaction,
  request: MinecraftCraftActionRequest,
  snapshot: MinecraftWindowSnapshot,
  preferredIndex?: number
): CraftMaterialSource[] {
  const refs =
    request.sourceSlots ??
    snapshot.playerSlots
      .filter((slot) => slot.item !== null)
      .map((slot) => ({ namespace: "player" as const, slot: slot.slot }));
  const sources: CraftMaterialSource[] = [];
  for (const ref of refs) {
    const index = transaction.resolve(ref);
    if (index === null) continue;
    const item = transaction.itemAt(index);
    if (item === undefined || item === null) continue;
    sources.push({ index, ref, item });
  }
  if (request.sourceSlots === undefined && preferredIndex !== undefined) {
    sources.sort((a, b) => Number(b.index === preferredIndex) - Number(a.index === preferredIndex));
  }
  return sources;
}

function selectNextCraftSource(
  sources: readonly CraftMaterialSource[],
  cell: { readonly id: number; readonly metadata: number | null },
  used: ReadonlyMap<number, number>
): CraftMaterialSource | undefined {
  return sources.find(
    (entry) =>
      entry.item.type === cell.id &&
      (cell.metadata === null || entry.item.metadata === cell.metadata) &&
      (used.get(entry.index) ?? 0) < entry.item.count
  );
}

function firstExecutionConsumedBySlot(
  shape: RecipeShape,
  sources: readonly CraftMaterialSource[]
): Map<number, number> {
  const used = new Map<number, number>();
  for (const cell of shape.grid) {
    if (cell === null) continue;
    for (let unit = 0; unit < cell.count; unit += 1) {
      const source = selectNextCraftSource(sources, cell, used);
      if (source !== undefined) {
        used.set(source.index, (used.get(source.index) ?? 0) + 1);
      }
    }
  }
  return used;
}

function gridSlotFor(shape: RecipeShape, index: number, table: boolean): number {
  // The result slot is 0; the grid starts at 1. Shaped recipes flatten
  // `inShape` with row stride `shape.width`, so preserve each cell's `(row, col)`
  // inside the active window's grid width (2x2 inventory or 3x3 table).
  if (!shape.shaped) return 1 + index;
  const windowWidth = table ? 3 : 2;
  const col = index % shape.width;
  const row = Math.floor(index / shape.width);
  return 1 + col + windowWidth * row;
}

async function placeGrid(
  transaction: WindowTransaction,
  execution: MinecraftActionExecution,
  shape: RecipeShape,
  table: boolean,
  request: MinecraftCraftActionRequest,
  sources: CraftMaterialSource[],
  used: Map<number, number>
): Promise<void> {
  let held: { readonly source: CraftMaterialSource; remaining: number } | null = null;
  const releaseHeld = async (): Promise<void> => {
    if (held !== null && held.remaining > 0) {
      await transaction.click(held.source.index, 0, 0);
    }
    held = null;
  };
  for (let index = 0; index < shape.grid.length; index += 1) {
    const cell = shape.grid[index];
    if (cell === null) continue;
    const targetSlot = gridSlotFor(shape, index, table);
    for (let unit = 0; unit < cell.count; unit += 1) {
      const source = selectNextCraftSource(sources, cell, used);
      if (source === undefined) {
        await releaseHeld();
        reject("insufficient_material", "the authorized source slots cannot satisfy the recipe");
      }
      const already = used.get(source.index) ?? 0;
      const remaining = source.item.count - already;
      // Batch consecutive units from the same source stack so multi-slot recipes
      // (stairs, doors, chests, furnaces) do not pick up and return the stack per cell.
      if (held === null || held.source.index !== source.index) {
        await releaseHeld();
        await transaction.click(source.index, 0, 0);
        const picked = await waitForState(
          execution,
          () => {
            const cursor = transaction.cursor();
            return cursor !== undefined && cursor !== null && sameItemState(cursor, source.item);
          },
          400
        );
        if (!picked) reject("material_pickup_unconfirmed", "the material stack could not be picked up");
        held = { source, remaining };
      }
      await transaction.click(targetSlot, 1, 0);
      used.set(source.index, already + 1);
      held.remaining -= 1;
      if (held.remaining <= 0) {
        held = null;
      }
    }
  }
  await releaseHeld();
}

export async function executeCraft(
  execution: MinecraftActionExecution,
  request: MinecraftCraftActionRequest,
  context: MinecraftWindowContext
): Promise<MinecraftActionOutcome> {
  if (
    !Number.isInteger(request.executions) ||
    request.executions < 1 ||
    request.executions > MAX_CRAFT_EXECUTIONS
  ) {
    reject("invalid_input", `executions must be an integer between 1 and ${MAX_CRAFT_EXECUTIONS}`);
  }
  const bot = execution.bot;
  const itemEntry = itemIdsOf(bot, request.result.name);
  if (itemEntry === null) reject("unknown_item", `unknown item ${request.result.name}`);
  let opened: Awaited<ReturnType<typeof openContainer>> | null = null;
  let tableBlock: unknown = null;
  if (request.table !== undefined) {
    const read = readBlock(bot, request.table.position);
    if (read.status !== "observed" || blockNameOf(read.block) !== request.table.expectedBlock) {
      const actual =
        read.status === "observed" ? (blockNameOf(read.block) ?? "unknown") : read.status;
      reject(
        "target_mismatch",
        `the crafting table block at (${request.table.position.x},${request.table.position.y},${request.table.position.z}) is ${actual}, expected ${request.table.expectedBlock}${stationMismatchHint(bot, request.table)}`
      );
    }
    tableBlock = read.block;
  }
  // Recipe selection is read-only and must precede both opening and closing windows.
  const shape = chooseRecipe(bot, request, itemEntry.id, tableBlock);
  const ingredientUnits = shape.grid.reduce((sum, cell) => sum + (cell === null ? 0 : cell.count), 0);
  const craftMaxClicks = Math.max(128, request.executions * (ingredientUnits * 3 + 4) + 16);
  if (request.table !== undefined) {
    opened = await openContainer(
      execution,
      context,
      request.table,
      (type) => CRAFTING_WINDOW_TYPES.has(type) && type !== "minecraft:inventory",
      undefined,
      craftMaxClicks
    );
  } else {
    requireEmptyCursor(bot, "a 2x2 craft");
    if (bot.currentWindow !== null && bot.currentWindow !== undefined) {
      const closed = await closeIfActive(execution, bot.currentWindow);
      if (!closed && bot.currentWindow !== null && bot.currentWindow !== undefined) {
        reject("window_already_open", "a 2x2 craft requires no open container window");
      }
    }
  }
  const transaction = opened?.transaction ?? requireWindowTransaction(execution, context, craftMaxClicks);
  const table = request.table !== undefined;
  let resultSlot: number;
  let destinationPlan: { readonly ref: MinecraftWindowSlotRef; readonly index: number }[];
  let resultCount: number;
  let sources: CraftMaterialSource[];
  let clearedResidue = false;
  const maxStackSize = itemMaxStackSize(bot, shape.result.id);
  try {
    const initialSnapshot = transaction.observe();
    resultSlot = initialSnapshot.craftingResultSlot;
    if (resultSlot < 0) reject("crafting_window_unavailable", "the active window has no crafting result slot");
    resultCount = shape.result.count * request.executions;
    const gridSlots = table ? 9 : 4;
    let preferredDestinationIndex: number | undefined;
    if (request.destination !== undefined) {
      const destinationRef = request.destination;
      const resolvedDestination = transaction.resolve(destinationRef);
      if (resolvedDestination === null) {
        reject(
          "destination_slot_unavailable",
          describeUnaddressablePlayerSlot(
            execution.bot,
            destinationRef,
            "the craft destination",
            "destination",
            table ? "a crafting_table window" : "this window"
          )
        );
      }
      const destinationIndex = resolvedDestination;
      if (
        destinationIndex === resultSlot ||
        (destinationIndex >= 1 && destinationIndex <= gridSlots) ||
        (!table && ((destinationIndex >= 5 && destinationIndex <= 8) || destinationIndex === 45))
      ) {
        reject(
          "destination_slot_unavailable",
          `destination slot ${destinationRef.slot} is a crafting/armor/offhand slot; choose a player inventory or hotbar slot (9..44)`
        );
      }
      preferredDestinationIndex = destinationIndex;
      const destination = transaction.itemAt(destinationIndex);
      if (destination === undefined) reject("destination_slot_unreadable", "the destination cannot be read");
      const previewFirstExecUsed = firstExecutionConsumedBySlot(
        shape,
        materialSources(transaction, request, initialSnapshot, preferredDestinationIndex)
      );
      const vacatedByIngredients =
        destination !== null &&
        destination.name !== request.result.name &&
        (previewFirstExecUsed.get(destinationIndex) ?? 0) === destination.count;
      if (destination !== null && destination.name !== request.result.name && !vacatedByIngredients) {
        const emptyPlayerSlots = initialSnapshot.playerSlots
          .filter((entry) => entry.slot >= 9 && entry.slot <= 44 && entry.item === null)
          .slice(0, 3)
          .map((entry) => entry.slot);
        const emptyHint =
          emptyPlayerSlots.length > 0
            ? `; empty player slots: ${emptyPlayerSlots.join(", ")}`
            : "; no empty player slots (9..44)";
        reject(
          "destination_mismatch",
          `the destination holds a different item (${destination.name} x${destination.count}); omit destination to auto-select an empty/freed slot${emptyHint}`
        );
      }
      const existingCount =
        destination === null || vacatedByIngredients ? 0 : destination.count;
      const capacity = maxStackSize - existingCount;
      if (resultCount > capacity) {
        reject(
          "destination_capacity",
          `the destination can accept at most ${Math.max(0, capacity)} ${request.result.name} (maxStackSize=${maxStackSize}; omit destination to spread across multiple slots)`
        );
      }
      destinationPlan = Array.from({ length: request.executions }, () => ({
        ref: destinationRef,
        index: destinationIndex,
      }));
    } else {
      const previewFirstExecUsed = firstExecutionConsumedBySlot(
        shape,
        materialSources(transaction, request, initialSnapshot)
      );
      // Deterministic multi-slot allocation when destination is omitted: respect
      // real maxStackSize (e.g. 1 for tools/armor) so crafting 2 pickaxes uses
      // two distinct empty player slots instead of swapping onto the cursor.
      // Slots completely vacated by execution 1's own ingredients are eligible
      // fallback destinations when all 36 slots are otherwise occupied.
      const candidates: {
        readonly ref: MinecraftWindowSlotRef;
        readonly index: number;
        remaining: number;
        readonly priority: number;
      }[] = [];
      for (const entry of initialSnapshot.playerSlots) {
        if (entry.slot < 9 || entry.slot > 44) continue;
        const ref: MinecraftWindowSlotRef = { namespace: "player", slot: entry.slot };
        const idx = transaction.resolve(ref);
        if (idx === null) continue;
        if (entry.item === null) {
          candidates.push({ ref, index: idx, remaining: maxStackSize, priority: 2 });
        } else if (
          entry.item.name === request.result.name &&
          entry.item.count < maxStackSize
        ) {
          candidates.push({
            ref,
            index: idx,
            remaining: maxStackSize - entry.item.count,
            priority: 1,
          });
        } else if ((previewFirstExecUsed.get(idx) ?? 0) === entry.item.count) {
          candidates.push({ ref, index: idx, remaining: maxStackSize, priority: 0 });
        }
      }
      // Prefer empty slots first, then matching stacks, then ingredient-vacated slots.
      candidates.sort((a, b) => b.priority - a.priority);
      const planned: { readonly ref: MinecraftWindowSlotRef; readonly index: number }[] = [];
      for (let executionIndex = 0; executionIndex < request.executions; executionIndex += 1) {
        const slot = candidates.find((entry) => entry.remaining >= shape.result.count);
        if (slot === undefined) {
          reject(
            "destination_capacity",
            `no empty or stackable player inventory slots (9..44) can accept ${resultCount}x ${request.result.name} (maxStackSize=${maxStackSize})${mergeablePartialStacksHint(bot, initialSnapshot.playerSlots)}`
          );
        }
        slot.remaining -= shape.result.count;
        planned.push({ ref: slot.ref, index: slot.index });
      }
      destinationPlan = planned;
    }

    // Clear any stale 2x2 player-inventory crafting grid residue back to the
    // player's inventory (only when the cursor is empty). Unlike a 3x3 crafting
    // table window, the 2x2 player inventory is never closed server-side, so
    // residue from a prior interrupted craft would otherwise wedge all future
    // 2x2 crafts with `grid_occupied`. Only call `transaction.sync()` when a
    // grid slot actually had residue so a clean pre-craft rejection never marks
    // `sdkInvoked = true` and turns into an unresolved `unknown` execution.
    if (!table && transaction.cursor() === null) {
      for (let index = 0; index < 4; index += 1) {
        const occupant = transaction.itemAt(1 + index);
        if (occupant !== undefined && occupant !== null) {
          clearedResidue = true;
          await transaction.click(1 + index, 0, 1).catch(() => undefined);
        }
      }
      if (clearedResidue) {
        await transaction.sync().catch(() => false);
      }
    }

    // Every grid slot must start empty; if residue could not be returned (e.g.
    // full inventory), reject honestly instead of dropping items.
    for (let index = 0; index < (table ? 9 : 4); index += 1) {
      const occupant = transaction.itemAt(1 + index);
      if (occupant === undefined) reject("grid_unreadable", "the crafting grid cannot be read");
      if (occupant !== null) reject("grid_occupied", "the crafting grid is not empty");
    }
    const snapshot = clearedResidue ? transaction.observe() : initialSnapshot;
    sources = materialSources(transaction, request, snapshot, preferredDestinationIndex);
    const neededById = new Map<number, number>();
    for (const ingredient of shape.required) {
      neededById.set(
        ingredient.id,
        (neededById.get(ingredient.id) ?? 0) + ingredient.count * request.executions
      );
    }
    const missing = [...neededById].flatMap(([ingredientId, needed]) => {
      const available = sources
        .filter((entry) => entry.item.type === ingredientId)
        .reduce((sum, entry) => sum + entry.item.count, 0);
      if (available >= needed) return [];
      const name = itemNameOfId(bot, ingredientId) ?? `item#${ingredientId}`;
      return [`${needed - available}x ${name} (have ${available}, need ${needed})`];
    });
    if (missing.length > 0) {
      reject("insufficient_material", `missing ${missing.join(", ")} for ${request.result.name}`);
    }
  } catch (error) {
    if (opened !== null && request.closeContainer !== false && transaction.cursor() === null) {
      await closeIfActive(execution, transaction.window).catch(() => false);
    }
    if ((opened !== null || clearedResidue) && error instanceof MinecraftActionRejection) {
      // No craft grid click occurred; return a clean terminal failed outcome
      // instead of letting runtime.ts turn a post-open or post-residue-sync
      // rejection into an unresolved unknown execution.
      return outcome({
        status: "failed",
        sdkOutcome: "returned",
        observedOutcome: "not_observed",
        stopReason: error.stopReason,
        expectedEffects: Object.freeze([]),
        observedEffects: Object.freeze([]),
        effectsKnown: true,
        attribution: "not_observed",
        evidenceRefs: Object.freeze([]),
        diagnostics: Object.freeze([error.message]),
        summary: error.message,
      });
    }
    throw error;
  }

  execution.markStarted();
  const before = transaction.observe();
  const expectedPerSlot = new Map<
    number,
    {
      readonly ref: MinecraftWindowSlotRef;
      readonly before: MinecraftObservedItem | null | undefined;
      added: number;
    }
  >();
  for (const stepDest of destinationPlan) {
    const existing = expectedPerSlot.get(stepDest.index);
    if (existing === undefined) {
      const rawBefore = transaction.itemAt(stepDest.index);
      const beforeItem =
        rawBefore !== undefined &&
        rawBefore !== null &&
        rawBefore.name !== request.result.name
          ? null
          : rawBefore;
      expectedPerSlot.set(stepDest.index, {
        ref: stepDest.ref,
        before: beforeItem,
        added: shape.result.count,
      });
    } else {
      existing.added += shape.result.count;
    }
  }
  const primaryDestination = destinationPlan[0]!;
  const usedTotal = new Map<number, number>();
  let crafted = 0;
  let interrupted = false;
  let interruptionCause: string | null = null;
  let midCraftRejectionReason: string | null = null;
  const diagnostics: string[] = [];
  let activeDestinationIndex = primaryDestination.index;
  try {
    for (let executionIndex = 0; executionIndex < request.executions; executionIndex += 1) {
      const stepDest = destinationPlan[executionIndex]!;
      activeDestinationIndex = stepDest.index;
      // Track cumulative usage across executions so split material stacks
      // exhausted in earlier iterations are not clicked again on later ones.
      await placeGrid(transaction, execution, shape, table, request, sources, usedTotal);
      const result = await waitForState(
        execution,
        () => {
          const item = transaction.itemAt(resultSlot);
          return item !== undefined && item !== null && item.type === shape.result.id && item.count === shape.result.count;
        },
        1000
      );
      if (!result) {
        diagnostics.push("the crafting result did not appear; the grid contents are reported as residue");
        if (!table && transaction.cursor() === null) {
          for (let index = 0; index < 4; index += 1) {
            const occupant = transaction.itemAt(1 + index);
            if (occupant !== undefined && occupant !== null) {
              await transaction.click(1 + index, 0, 1).catch(() => undefined);
            }
          }
        }
        break;
      }
      await transaction.click(resultSlot, 0, 0);
      await transaction.click(stepDest.index, 0, 0);
      const cursor = transaction.cursor();
      if (cursor !== undefined && cursor !== null) {
        diagnostics.push("the crafted result did not fit the destination; the cursor residue is reported");
        break;
      }
      crafted += 1;
    }
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) {
      interrupted = true;
      interruptionCause = execution.abortCause() ?? error.cause;
      diagnostics.push(error.message);
      await returnCursor(transaction, execution, activeDestinationIndex);
      if (!table && transaction.cursor() === null && transaction.isActive()) {
        for (let index = 0; index < 4; index += 1) {
          const occupant = transaction.itemAt(1 + index);
          if (occupant !== undefined && occupant !== null) {
            try {
              execution.runCleanup(["window_click"], () =>
                execution.bot.clickWindow?.(1 + index, 0, 1)
              );
            } catch {
              // Best-effort residue return; readback still reports remaining items honestly.
            }
          }
        }
      }
    } else if (error instanceof MinecraftActionRejection) {
      midCraftRejectionReason = error.stopReason;
      diagnostics.push(error.message);
      await returnCursor(transaction, execution, activeDestinationIndex);
      if (!table && transaction.cursor() === null && transaction.isActive()) {
        for (let index = 0; index < 4; index += 1) {
          const occupant = transaction.itemAt(1 + index);
          if (occupant !== undefined && occupant !== null) {
            await transaction.click(1 + index, 0, 1).catch(() => undefined);
          }
        }
      }
    } else {
      throw error;
    }
  }
  const synced = interrupted ? false : await transaction.sync().catch(() => false);
  const after = transaction.observe();
  let destinationOk = true;
  let destinationBeforeTotal: number | null = 0;
  let destinationAfterTotal: number | null = 0;
  const expectedSlotEffects: MinecraftExpectedEffect[] = [];
  const observedSlotEffects: MinecraftObservedEffect[] = [];
  for (const [slotIndex, info] of expectedPerSlot) {
    const afterSlot = transaction.itemAt(slotIndex);
    const slotOk =
      info.before !== undefined &&
      afterSlot !== undefined &&
      afterSlot !== null &&
      afterSlot.name === request.result.name &&
      afterSlot.count === (info.before?.count ?? 0) + info.added;
    if (!slotOk) destinationOk = false;
    if (info.before === undefined) destinationBeforeTotal = null;
    else if (destinationBeforeTotal !== null) destinationBeforeTotal += info.before?.count ?? 0;
    if (afterSlot === undefined) destinationAfterTotal = null;
    else if (destinationAfterTotal !== null) destinationAfterTotal += afterSlot === null ? 0 : afterSlot.count;
    expectedSlotEffects.push(
      expectedSlotEffect(info.ref, {
        item: request.result.name,
        count: info.added,
      })
    );
    observedSlotEffects.push(
      observedSlotEffect(info.ref, afterSlot, execution.now())
    );
  }
  const cursorOk = transaction.cursor() === null;
  const gridWidth = table ? 3 : 2;
  const gridResidualByName = new Map<string, number>();
  let gridOk = true;
  for (let index = 0; index < gridWidth * gridWidth; index += 1) {
    const item = transaction.itemAt(1 + index);
    if (item === undefined) {
      gridOk = false;
      continue;
    }
    if (item !== null) {
      gridOk = false;
      gridResidualByName.set(
        item.name,
        (gridResidualByName.get(item.name) ?? 0) + item.count
      );
    }
  }

  // Verify only the material slots actually used by this craft. A server
  // readback that restored them is a mismatch, not a confirmed consumption.
  let materialsOk = true;
  for (const [index, usedCount] of usedTotal) {
    const source = sources.find((entry) => entry.index === index);
    if (source === undefined) {
      materialsOk = false;
      break;
    }
    const expected = source.item.count - usedCount;
    const afterItem = transaction.itemAt(index);
    if (afterItem === undefined) {
      materialsOk = false;
      break;
    }
    const reusedForCraftResult =
      expected === 0 &&
      expectedPerSlot.has(index) &&
      afterItem !== null &&
      afterItem.name === request.result.name;
    if (!reusedForCraftResult && !slotCountExact(afterItem, expected, source.item)) {
      materialsOk = false;
      break;
    }
  }
  const completed =
    crafted === request.executions &&
    !interrupted &&
    synced &&
    destinationOk &&
    cursorOk &&
    gridOk &&
    materialsOk;

  // Effect accounting follows the readback, not local click counts. A server
  // rollback therefore reports the restored materials and empty output.
  const ingredientNames = new Set(
    shape.required.map(
      (ingredient) =>
        itemNameOfId(bot, ingredient.id) ?? `item:${ingredient.id}`
    )
  );
  const consumed = [...ingredientNames].map((name) => {
    const matching = sources.filter((entry) => entry.item.name === name);
    const before = matching.reduce((sum, entry) => sum + entry.item.count, 0);
    let after: number | null = 0;
    for (const entry of matching) {
      const item = transaction.itemAt(entry.index);
      if (item === undefined) {
        after = null;
        break;
      }
      after += item === null || item.name !== name ? 0 : item.count;
    }
    if (after === null) return Object.freeze(change(name, before, null));
    const net = Math.max(
      0,
      before - after - (gridResidualByName.get(name) ?? 0)
    );
    return Object.freeze(change(name, before, before - net));
  });
  const residual = [...gridResidualByName.entries()].map(([name, count]) =>
    Object.freeze(change(name, 0, count))
  );
  const produced = Object.freeze([
    Object.freeze(
      change(
        request.result.name,
        destinationBeforeTotal,
        destinationAfterTotal
      )
    ),
  ]);
  const windowEvidenceCraft = transaction.evidence(synced);
  if (opened !== null && request.closeContainer !== false && completed) {
    if (transaction.cursor() === null) {
      const closed = await closeIfActive(execution, transaction.window);
      if (!closed) diagnostics.push("the crafting table close was requested but not confirmed");
    }
  } else if (opened !== null) {
    diagnostics.push("the crafting table was left open because the transaction has residue or did not complete");
  }
  return outcome({
    status:
      interrupted || !synced
        ? "unknown"
        : completed
          ? "completed"
          : crafted > 0
            ? "partial"
            : "failed",
    sdkOutcome: interrupted ? "unknown" : "returned",
    observedOutcome: completed ? "confirmed" : "unknown",
    stopReason: completed
      ? null
      : interrupted
        ? interruptionCause ?? execution.abortCause() ?? "aborted"
        : !synced
          ? "craft_sync_unconfirmed"
          : midCraftRejectionReason !== null
            ? midCraftRejectionReason
            : crafted === 0
              ? "craft_result_unconfirmed"
              : !gridOk
                ? "craft_grid_residue"
                : !destinationOk
                  ? "craft_readback_mismatch"
                  : !materialsOk
                    ? "craft_materials_mismatch"
                    : !cursorOk
                      ? "craft_cursor_unconfirmed"
                      : "craft_unconfirmed",
    expectedEffects: Object.freeze(expectedSlotEffects),
    observedEffects: Object.freeze(observedSlotEffects),
    effectsKnown: completed,
    attribution: completed ? "exact_target_effect" : "unknown",
    evidenceRefs: Object.freeze([`window:${before.sessionId}:craft`]),
    window: windowEvidenceCraft,
    effectAccounting: Object.freeze({
      consumed: Object.freeze(consumed),
      produced: Object.freeze(produced),
      moved: Object.freeze([]),
      transformed: Object.freeze([]),
      residual: Object.freeze(residual),
    }),
    diagnostics: diagnostics.length === 0 ? undefined : Object.freeze(diagnostics),
    summary: `crafted ${crafted} of ${request.executions} ${request.result.name} recipe executions`,
  });
}

// ------------------------------------------------------------------ furnace

const FURNACE_TYPES: ReadonlySet<string> = new Set([
  "minecraft:furnace",
  "minecraft:blast_furnace",
  "minecraft:smoker",
]);

type FurnaceStep = MinecraftFurnaceActionRequest["steps"][number];

function furnaceWaitTiming(
  step: Extract<FurnaceStep, { kind: "wait_output" }>,
  nextStep: FurnaceStep | undefined,
  expectedBlock = "furnace"
): {
  readonly waitCount: number;
  readonly smeltMs: number;
  readonly defaultWaitTimeoutMs: number;
  readonly waitTimeout: number;
} {
  const normalizedBlock = expectedBlock.replace(/^minecraft:/, "");
  const nextCount =
    nextStep?.kind === "take_output" &&
    (step.item === undefined || nextStep.item === undefined || step.item.name === nextStep.item.name)
      ? nextStep.count
      : undefined;
  const waitCount = step.count ?? nextCount ?? 1;
  const smeltMs =
    normalizedBlock === "blast_furnace" || normalizedBlock === "smoker" ? 5_000 : 10_000;
  const defaultWaitTimeoutMs = Math.min(
    MAX_FURNACE_WAIT_MS,
    Math.max(DEFAULT_FURNACE_WAIT_MS, waitCount * (smeltMs + 500) + 5_000)
  );
  return { waitCount, smeltMs, defaultWaitTimeoutMs, waitTimeout: step.timeoutMs ?? defaultWaitTimeoutMs };
}

interface FurnaceTelemetry {
  readonly hasTelemetry: boolean;
  readonly fuel: number | null;
  readonly progress: number | null;
}

function readFurnaceTelemetry(
  window: unknown,
  tracker?: FurnacePropertyTracker
): FurnaceTelemetry {
  if (tracker !== undefined) return tracker.readTelemetry();
  if (!isRecord(window)) return { hasTelemetry: false, fuel: null, progress: null };
  // Real Mineflayer furnace windows expose both burn (`fuel`) and smelt (`progress`)
  // telemetry; requiring both ensures we can distinguish an active burn from an unlit station.
  const hasTelemetry = "fuel" in window && "progress" in window;
  const fuel = typeof window.fuel === "number" && Number.isFinite(window.fuel) ? window.fuel : null;
  const progress =
    typeof window.progress === "number" && Number.isFinite(window.progress) ? window.progress : null;
  return { hasTelemetry, fuel, progress };
}

function formatFurnaceState(
  inputItem: MinecraftObservedItem | null | undefined,
  fuelItem: MinecraftObservedItem | null | undefined,
  outputItem: MinecraftObservedItem | null | undefined,
  telemetry: FurnaceTelemetry
): string {
  const slots = (
    [
      ["input", inputItem],
      ["fuel", fuelItem],
      ["output", outputItem],
    ] as const
  ).map(([slot, item]) => {
    const contents =
      item === undefined ? "unreadable" : item === null ? "empty" : `${item.name} x${item.count}`;
    return `${slot}: ${contents}`;
  });
  if (telemetry.fuel !== null || telemetry.progress !== null) {
    const burn = telemetry.fuel === null ? "unknown" : `${Math.round(telemetry.fuel * 100)}%`;
    const progress =
      telemetry.progress === null ? "unknown" : `${Math.round(telemetry.progress * 100)}%`;
    slots.push(`burn: ${burn}`, `progress: ${progress}`);
  }
  return slots.join(", ");
}

export function defaultFurnaceActionTimeoutMs(request: MinecraftFurnaceActionRequest): number {
  // Allow time to open the window, transfer items and confirm the final state.
  const budget = request.steps.reduce((sum, step, index) => {
    if (step.kind !== "wait_output") return sum;
    return sum + furnaceWaitTiming(step, request.steps[index + 1], request.expectedBlock).waitTimeout;
  }, 5_000);
  return budget > DEFAULT_FURNACE_WAIT_MS ? Math.min(MAX_FURNACE_WAIT_MS, budget) : DEFAULT_FURNACE_WAIT_MS;
}

export async function executeFurnace(
  execution: MinecraftActionExecution,
  request: MinecraftFurnaceActionRequest,
  context: MinecraftWindowContext,
  recordFact?: MinecraftContainerFactSink
): Promise<MinecraftActionOutcome> {
  const expectedBlock = request.expectedBlock ?? "furnace";
  if (
    expectedBlock !== "furnace" &&
    expectedBlock !== "blast_furnace" &&
    expectedBlock !== "smoker"
  ) {
    reject("invalid_input", "expectedBlock must be furnace, blast_furnace or smoker");
  }
  if (request.steps.length === 0) reject("invalid_input", "at least one furnace step is required");
  for (const step of request.steps) {
    if (
      step.kind === "wait_output" &&
      step.timeoutMs !== undefined &&
      (!Number.isInteger(step.timeoutMs) || step.timeoutMs < 1 || step.timeoutMs > MAX_FURNACE_WAIT_MS)
    ) {
      reject("invalid_input", `wait_output timeoutMs must be between 1 and ${MAX_FURNACE_WAIT_MS}`);
    }
  }
  const bot = execution.bot;
  const furnaceTracker = attachFurnaceTracker(bot);
  let opened: Awaited<ReturnType<typeof openContainer>>;
  try {
    opened = await openContainer(
      execution,
      context,
      { position: request.position, expectedBlock },
      (type) => FURNACE_TYPES.has(type),
      typeof bot.openFurnace === "function"
        ? (block) => bot.openFurnace?.(block) ?? Promise.reject(new Error("openFurnace unavailable"))
        : undefined
    );
  } catch (error) {
    furnaceTracker.dispose();
    throw error;
  }
  const transaction = opened.transaction;
  const initial = transaction.observe();
  furnaceTracker.bindWindow(transaction.window, initial.windowId);
  if (initial.inventoryStart < 3) {
    furnaceTracker.dispose();
    if (request.closeContainer !== false && transaction.cursor() === null) {
      await closeIfActive(execution, transaction.window).catch(() => false);
    }
    reject("unexpected_window", "the opened window does not look like a furnace");
  }
  recordBoundContainerFact(recordFact, opened.binding, initial, context);
  const inputRef: MinecraftWindowSlotRef = { namespace: "window", slot: 0 };
  const fuelRef: MinecraftWindowSlotRef = { namespace: "window", slot: 1 };
  const outputRef: MinecraftWindowSlotRef = { namespace: "window", slot: 2 };
  execution.markStarted();
  const before = transaction.observe();
  const diagnostics: string[] = [];
  let interrupted = false;
  let failedStep: string | null = null;
  let failedMessage: string | null = null;
  const stopAtStep = (code: string, message: string): void => {
    failedStep = code;
    failedMessage = message;
    diagnostics.push(message);
  };
  const placed = new Map<string, number>();
  let outputBeforePutInput: MinecraftObservedItem | null | undefined;
  try {
    for (let stepIndex = 0; stepIndex < request.steps.length; stepIndex += 1) {
      const step = request.steps[stepIndex]!;
      if (step.kind === "put_input" || step.kind === "put_fuel") {
        const target = step.kind === "put_input" ? inputRef : fuelRef;
        // When the caller echoes step.count inside step.item.count (e.g.
        // `{ count: 1, item: { name: "coal", count: 1 } }`), match stack
        // identity without requiring the entire player slot to hold exactly
        // step.count items; `step.count <= item.count` is still enforced below.
        const stackConstraint =
          step.item.count !== undefined && step.item.count === step.count
            ? { ...step.item, count: undefined }
            : step.item;
        let sourceIndex: number | null;
        if (step.source !== undefined) {
          sourceIndex = transaction.resolve(step.source);
          if (sourceIndex === null) {
            stopAtStep(
              "source_slot_unavailable",
              describeUnaddressablePlayerSlot(
                execution.bot,
                step.source,
                "the furnace source",
                "source",
                `a ${request.expectedBlock} window`
              )
            );
            break;
          }
        } else {
          // Deterministic slot resolution for the caller's exact item constraint.
          const snap = transaction.observe();
          let bestIndex: number | null = null;
          let fallbackInsufficientIndex: number | null = null;
          for (const entry of snap.playerSlots) {
            if (entry.slot < 9 || entry.slot > 44 || entry.item === null) continue;
            if (!itemMatchesConstraint(entry.item, stackConstraint)) continue;
            const idx = transaction.resolve({ namespace: "player", slot: entry.slot });
            if (idx === null) continue;
            if (entry.item.count >= step.count) {
              bestIndex = idx;
              break;
            }
            if (fallbackInsufficientIndex === null) {
              fallbackInsufficientIndex = idx;
            }
          }
          sourceIndex = bestIndex ?? fallbackInsufficientIndex;
          if (sourceIndex === null) {
            stopAtStep(
              "source_slot_empty",
              `no player inventory slot (9..44) holds ${step.item.name}`
            );
            break;
          }
        }
        const item = transaction.itemAt(sourceIndex);
        if (item === undefined || item === null) {
          stopAtStep("source_slot_empty", "the furnace source is empty");
          break;
        }
        if (!itemMatchesConstraint(item, stackConstraint)) {
          const expectedCountNote =
            stackConstraint.count === undefined ? "" : ` x${stackConstraint.count}`;
          const omitHint =
            step.source === undefined
              ? ""
              : " (omit source to select any matching player slot)";
          stopAtStep(
            "source_item_mismatch",
            `the furnace source slot holds ${item.name} x${item.count}, expected ${step.item.name}${expectedCountNote}${omitHint}`
          );
          break;
        }
        if (step.count > item.count) {
          stopAtStep(
            "insufficient_item",
            `the furnace source holds ${item.count}x ${item.name}, fewer than requested ${step.count}`
          );
          break;
        }
        const destinationIndex = transaction.resolve(target);
        const destination =
          destinationIndex === null ? undefined : transaction.itemAt(destinationIndex);
        if (destination === undefined) {
          stopAtStep("furnace_slot_unreadable", "the furnace input slot cannot be read");
          break;
        }
        if (destination !== null) {
          if (!sameItemState(destination, item)) {
            const slotKind = step.kind === "put_input" ? "input" : "fuel";
            const slotIndex = step.kind === "put_input" ? 0 : 1;
            const takeKind = step.kind === "put_input" ? "take_input" : "take_fuel";
            const recoveryGuidance =
              request.closeContainer === false
                ? `window kept open; clear via { kind: "${takeKind}" } or window.click({ slot: { namespace: "window", slot: ${slotIndex} }, button: 0, mode: 1 }) or item.transfer without container`
                : `clear window:${slotIndex} first with furnace.operate step { kind: "${takeKind}" } before ${step.kind}`;
            stopAtStep(
              "furnace_slot_occupied",
              `the furnace ${slotKind} slot (window:${slotIndex}) already holds ${destination.name} x${destination.count} (${recoveryGuidance})`
            );
            break;
          }
          if (destination.count + step.count > 64) {
            stopAtStep("furnace_slot_full", "the furnace slot cannot fit the requested count");
            break;
          }
        }
        const previousOutput = step.kind === "put_input" ? transaction.itemAt(2) : undefined;
        const moved = await moveExact(
          transaction,
          execution,
          sourceIndex,
          destinationIndex as number,
          step.count,
          item,
          sourceIndex
        );
        if (moved.interrupted) {
          interrupted = true;
          break;
        }
        if (!moved.verified || moved.moved !== step.count) {
          failedStep = "furnace_transfer_unconfirmed";
          break;
        }
        if (step.kind === "put_input") outputBeforePutInput = previousOutput;
        placed.set(item.name, (placed.get(item.name) ?? 0) + step.count);
      } else if (step.kind === "wait_output") {
        const { waitCount, smeltMs, defaultWaitTimeoutMs, waitTimeout } = furnaceWaitTiming(
          step, request.steps[stepIndex + 1], expectedBlock
        );
        const outputIdentity = step.item === undefined ? undefined : { ...step.item, count: undefined };
        const outputIsOccupied = (output: MinecraftObservedItem | null | undefined): boolean => {
          if (output == null || outputIdentity === undefined || itemMatchesConstraint(output, outputIdentity)) {
            return false;
          }
          stopAtStep(
            "furnace_output_occupied",
            `furnace output slot (window:2) already holds ${output.name} x${output.count}, which blocks smelting ${outputIdentity.name}; collect it first with { kind: "take_output" }`
          );
          return true;
        };
        // Without an explicit item, an existing stack alone says nothing
        // about whether the newly loaded input has smelted.
        const isPreexistingOutput = (output: MinecraftObservedItem | null | undefined): boolean =>
          step.item === undefined &&
          outputBeforePutInput != null &&
          output != null &&
          output.name === outputBeforePutInput.name &&
          output.count <= outputBeforePutInput.count;
        const output = transaction.itemAt(2);
        if (outputIsOccupied(output)) break;
        if (output !== undefined) {
          // A smaller matching stack already contributes even when the wait
          // requires an exact final stack count. One smelt may be nearly done.
          const alreadyInOutput = isPreexistingOutput(output) ? 0 : (output?.count ?? 0);
          const needed = Math.max(0, waitCount - alreadyInOutput);
          const minimumMs = (needed - 1) * smeltMs;
          // A sub-tick wait polls for server output already in flight.
          if (waitTimeout >= MINECRAFT_TICK_MS && minimumMs > waitTimeout) {
            stopAtStep(
              "furnace_wait_too_short",
              `${expectedBlock} needs at least ${minimumMs}ms to smelt ${needed} additional items at ${smeltMs}ms/item, exceeding wait_output timeoutMs=${waitTimeout}. Finished output can be collected later with take_output.`
            );
            break;
          }
        }
        const deadline = execution.now() + waitTimeout;
        const waitStartedAt = execution.now();
        let lastActiveAt = waitStartedAt;
        const initialInput = transaction.itemAt(0);
        let lastObservedInputCount = initialInput === undefined ? null : (initialInput?.count ?? 0);
        let lastObservedOutput = transaction.itemAt(2);
        const ready = await waitForState(
          execution,
          () => {
            const currentOutput = transaction.itemAt(2);
            if (outputIsOccupied(currentOutput)) return true;
            const satisfied =
              currentOutput !== undefined &&
              currentOutput !== null &&
              !isPreexistingOutput(currentOutput) &&
              (step.item === undefined || itemMatchesConstraint(currentOutput, step.item)) &&
              currentOutput.count >= waitCount;
            if (satisfied) return true;

            const now = execution.now();
            const currentInput = transaction.itemAt(0);
            const currentFuel = transaction.itemAt(1);
            const telemetry = readFurnaceTelemetry(transaction.window, furnaceTracker);
            const inputCount = currentInput === undefined ? null : (currentInput?.count ?? 0);
            const outputProgressed =
              currentOutput !== undefined &&
              currentOutput !== null &&
              (lastObservedOutput == null ||
                currentOutput.name !== lastObservedOutput.name ||
                currentOutput.count > lastObservedOutput.count);
            const inputConsumed =
              lastObservedInputCount !== null &&
              inputCount !== null &&
              inputCount < lastObservedInputCount;
            if (currentOutput !== undefined && (outputProgressed || currentOutput === null)) {
              lastObservedOutput = currentOutput;
            }
            if (inputCount !== null) lastObservedInputCount = inputCount;

            const activelySmelting =
              telemetry.progress !== null &&
              telemetry.progress > 0 &&
              (telemetry.fuel === null || telemetry.fuel > 0);
            if (outputProgressed || inputConsumed || activelySmelting) {
              lastActiveAt = now;
              return false;
            }

            if (
              telemetry.hasTelemetry &&
              transaction.isActive() &&
              currentInput !== undefined &&
              currentFuel !== undefined &&
              currentOutput !== undefined &&
              waitTimeout > FURNACE_STALL_DETECT_MS &&
              now - lastActiveAt >= FURNACE_STALL_DETECT_MS
            ) {
              const stalledMs = now - lastActiveAt;
              const summaryState = formatFurnaceState(
                currentInput,
                currentFuel,
                currentOutput,
                telemetry
              );
              if (currentInput === null) {
                stopAtStep(
                  "furnace_input_empty",
                  `${expectedBlock} input slot (window:0) is empty — nothing left to smelt after ${stalledMs}ms (${summaryState}).`
                );
                return true;
              }
              if (currentFuel === null && (telemetry.fuel === null || telemetry.fuel <= 0)) {
                stopAtStep(
                  "furnace_no_fuel",
                  `${expectedBlock} is not lit and fuel slot (window:1) is empty after ${stalledMs}ms (${summaryState}); add fuel with { kind: "put_fuel" }.`
                );
                return true;
              }
              if (currentOutput !== null && currentOutput.count >= 64) {
                stopAtStep(
                  "furnace_output_occupied",
                  `${expectedBlock} output slot (window:2) is full (${currentOutput.name} x${currentOutput.count}) and blocks smelting after ${stalledMs}ms (${summaryState}); collect it first with { kind: "take_output" }.`
                );
                return true;
              }
              const compatibleOutput =
                currentOutput !== null &&
                outputIdentity !== undefined &&
                itemMatchesConstraint(currentOutput, outputIdentity);
              const outputNote =
                currentOutput !== null && !compatibleOutput
                  ? `; output slot window:2 holds ${currentOutput.name} x${currentOutput.count} (a different item in window:2 blocks smelting — collect it with { kind: "take_output" })`
                  : "";
              const fuelNote =
                currentFuel !== null && (telemetry.fuel === null || telemetry.fuel <= 0)
                  ? ` or ${currentFuel.name} is not valid fuel`
                  : "";
              stopAtStep(
                "furnace_not_smelting",
                `${expectedBlock} made no smelting progress for ${stalledMs}ms (${summaryState})${outputNote}; ${currentInput.name} may not be smeltable in ${expectedBlock}${fuelNote}.`
              );
              return true;
            }
            return false;
          },
          Math.min(waitTimeout, Math.max(1, deadline - execution.now()))
        );
        if (failedStep !== null) break;
        if (!ready) {
          const inputItem = transaction.itemAt(0);
          const fuelItem = transaction.itemAt(1);
          const outputItem = transaction.itemAt(2);
          const telemetry = readFurnaceTelemetry(transaction.window, furnaceTracker);
          const summaryState = formatFurnaceState(inputItem, fuelItem, outputItem, telemetry);
          const outputBlockerNote =
            outputItem !== undefined && outputItem !== null
              ? outputIdentity !== undefined && itemMatchesConstraint(outputItem, outputIdentity)
                ? outputItem.count >= 64
                  ? `. Output slot window:2 is full (${outputItem.name} x${outputItem.count}; collect it with { kind: "take_output" })`
                  : ""
                : `. Output slot window:2 holds ${outputItem.name} x${outputItem.count} (a different item in window:2 blocks smelting and can be collected with { kind: "take_output" })`
              : "";
          const fuelEmptyNote =
            fuelItem === null &&
            inputItem !== null &&
            inputItem !== undefined &&
            (telemetry.fuel === null || telemetry.fuel <= 0)
              ? "; fuel slot (window:1) is empty (add fuel with put_fuel if the furnace is not already burning)"
              : "";
          const rateGuidance = waitTimeout < defaultWaitTimeoutMs
            ? `pass timeoutMs >= ${defaultWaitTimeoutMs} for count=${waitCount}`
            : `max single wait_output timeoutMs is ${MAX_FURNACE_WAIT_MS}; wait in smaller batches`;
          const rateNote = waitTimeout < waitCount * smeltMs
            ? `; note: ${expectedBlock} smelts ~1 item per ${smeltMs / 1_000}s (${rateGuidance})`
            : "";
          stopAtStep(
            "furnace_output_timeout",
            `timed out waiting for furnace output (${summaryState})${outputBlockerNote}${fuelEmptyNote}${rateNote}.`
          );
          break;
        }
      } else if (
        step.kind === "take_output" ||
        step.kind === "take_input" ||
        step.kind === "take_fuel"
      ) {
        const isOutput = step.kind === "take_output";
        const slotKind = isOutput
          ? "output"
          : step.kind === "take_input"
            ? "input"
            : "fuel";
        const slotRef = isOutput
          ? outputRef
          : step.kind === "take_input"
            ? inputRef
            : fuelRef;
        const emptyCode = isOutput
          ? "furnace_output_empty"
          : step.kind === "take_input"
            ? "furnace_input_empty"
            : "furnace_fuel_empty";
        const mismatchCode = isOutput
          ? "furnace_output_mismatch"
          : step.kind === "take_input"
            ? "furnace_input_mismatch"
            : "furnace_fuel_mismatch";
        const sourceIndex = transaction.resolve(slotRef);
        if (sourceIndex === null) {
          stopAtStep("slot_unavailable", `the furnace ${slotKind} slot is not addressable`);
          break;
        }
        const held = transaction.itemAt(sourceIndex);
        if (held === undefined || held === null) {
          stopAtStep(emptyCode, `the furnace ${slotKind} is empty`);
          break;
        }
        const stackConstraint =
          step.item !== undefined &&
          step.item.count !== undefined &&
          step.count !== undefined &&
          step.item.count === step.count
            ? { ...step.item, count: undefined }
            : step.item;
        if (stackConstraint !== undefined && !itemMatchesConstraint(held, stackConstraint)) {
          stopAtStep(mismatchCode, `the furnace ${slotKind} does not match`);
          break;
        }
        const takeCount = step.count ?? held.count;
        if (takeCount > held.count) {
          stopAtStep(
            "insufficient_item",
            `furnace ${slotKind} slot holds ${held.name} x${held.count}, fewer than requested ${takeCount} (omit count or pass count: ${held.count} to take the full stack)`
          );
          break;
        }
        if (isOutput && takeCount < held.count) {
          // Minecraft furnace output slot 2 is output-only: clicking always picks
          // up the entire stack and remainder items cannot be returned to slot 2.
          // Reject before clicking so the cursor is never stranded with items.
          stopAtStep(
            "partial_output_unsupported",
            `furnace output slot holds ${held.name} x${held.count}; Minecraft furnace output can only be taken as a whole stack (omit count or pass count: ${held.count})`
          );
          break;
        }
        let destinationIndex: number | null;
        if (step.destination !== undefined) {
          destinationIndex = transaction.resolve(step.destination);
          if (destinationIndex === null) {
            stopAtStep(
              "slot_unavailable",
              describeUnaddressablePlayerSlot(
                execution.bot,
                step.destination,
                `the ${slotKind} destination`,
                "destination",
                `a ${request.expectedBlock} window`
              )
            );
            break;
          }
        } else {
          const snap = transaction.observe();
          let chosen: number | null = null;
          for (const entry of snap.playerSlots) {
            if (entry.slot < 9 || entry.slot > 44) continue;
            const idx = transaction.resolve({ namespace: "player", slot: entry.slot });
            if (idx === null) continue;
            if (entry.item !== null && sameItemState(entry.item, held) && entry.item.count + takeCount <= 64) {
              chosen = idx;
              break;
            }
            if (entry.item === null && chosen === null) {
              chosen = idx;
            }
          }
          destinationIndex = chosen;
          if (destinationIndex === null) {
            stopAtStep("destination_capacity", `no empty or stackable player slot (9..44) can hold the furnace ${slotKind}`);
            break;
          }
        }
        const destination = transaction.itemAt(destinationIndex);
        if (destination !== undefined && destination !== null && !sameItemState(destination, held)) {
          stopAtStep("destination_mismatch", `the furnace ${slotKind} destination holds a different item`);
          break;
        }
        if (destination !== undefined && destination !== null && destination.count + takeCount > 64) {
          stopAtStep("destination_capacity", `the furnace ${slotKind} destination is full`);
          break;
        }
        const moved = await moveExact(
          transaction,
          execution,
          sourceIndex,
          destinationIndex,
          takeCount,
          held,
          isOutput ? null : sourceIndex
        );
        if (moved.interrupted) {
          interrupted = true;
          break;
        }
        const cursorResidue = transaction.cursor();
        if (!moved.verified || moved.moved !== takeCount || cursorResidue !== null) {
          const residueText =
            cursorResidue === undefined
              ? "cursor unreadable"
              : cursorResidue === null
                ? `${slotKind} transfer did not match requested count`
                : `cursor still holds ${describeCursor(cursorResidue)}`;
          stopAtStep("furnace_transfer_unconfirmed", `furnace ${step.kind} was not confirmed (${residueText})`);
          break;
        }
        if (isOutput) {
          outputBeforePutInput = undefined;
        }
      }
    }
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) {
      interrupted = true;
    } else {
      if (request.closeContainer !== false && transaction.cursor() === null) {
        await closeIfActive(execution, transaction.window).catch(() => false);
      } else if (bot.currentWindow !== transaction.window) {
        emitWindowClose(transaction.window);
      }
      throw error;
    }
  } finally {
    furnaceTracker.dispose();
  }
  const synced = interrupted ? false : await transaction.sync().catch(() => false);
  const after = transaction.observe();
  const inputAfter = transaction.itemAt(0);
  const fuelAfter = transaction.itemAt(1);
  const outputAfter = transaction.itemAt(2);
  const deltas = totalDeltas(before, after);
  const remaining = new Map<string, number>();
  for (const item of [inputAfter, fuelAfter]) {
    if (item !== null && item !== undefined) {
      remaining.set(item.name, (remaining.get(item.name) ?? 0) + item.count);
    }
  }
  // Only what was placed and then left the furnace slots is consumed; items
  // still in the input/fuel slots are residual workstation contents.
  const consumed = [...placed.entries()]
    .map(([name, count]) => change(name, count, remaining.get(name) ?? 0))
    .filter((entry) => (entry.delta ?? 0) < 0)
    .map((entry) => Object.freeze({ ...entry }));
  const produced = deltas
    .filter((entry) => (entry.delta ?? 0) > 0)
    .map((entry) => Object.freeze({ ...entry }));
  const windowEvidenceFurnace = transaction.evidence(synced);
  const cursorAfter = transaction.cursor();
  if (request.closeContainer !== false && cursorAfter === null) {
    await closeIfActive(execution, transaction.window);
  } else if (bot.currentWindow !== transaction.window) {
    emitWindowClose(transaction.window);
  }
  if (!interrupted && failedStep === null && cursorAfter !== null) {
    stopAtStep(
      cursorAfter === undefined ? "cursor_unreadable" : "cursor_occupied",
      cursorAfter === undefined
        ? "the window cursor state is unreadable after furnace operation"
        : cursorOccupiedMessage(bot, cursorAfter, "after the furnace operation")
    );
  }
  const progress =
    isRecord(transaction.window) ? finiteNumber((transaction.window as { progress?: unknown }).progress) : null;
  const slotsReadable =
    inputAfter !== undefined && fuelAfter !== undefined && outputAfter !== undefined;
  if (!interrupted && synced && slotsReadable) {
    recordBoundContainerFact(recordFact, opened.binding, after, context);
  }
  const completed = !interrupted && failedStep === null && slotsReadable && cursorAfter === null;
  const stateKnown =
    !interrupted && slotsReadable && failedStep !== "furnace_transfer_unconfirmed";
  const stepNames = request.steps.map((step) => step.kind).join(", ");
  const waitHint =
    failedStep === "furnace_output_empty"
      ? "; include a wait_output step before take_output when smelting"
      : "";
  const summaryText =
    failedStep !== null
      ? `furnace ${expectedBlock} stopped at ${failedStep}: ${failedMessage ?? failedStep} (steps: ${stepNames}${waitHint})`
      : `furnace ${expectedBlock} steps: ${stepNames}`;
  return outcome({
    status: interrupted ? "unknown" : completed ? "completed" : "partial",
    sdkOutcome: interrupted ? "unknown" : "returned",
    observedOutcome: completed ? "confirmed" : stateKnown ? "not_observed" : "unknown",
    stopReason: interrupted
      ? execution.abortCause() ?? "aborted"
      : failedStep,
    expectedEffects: Object.freeze([
      expectedSlotEffect(inputRef, "requested input"),
      expectedSlotEffect(fuelRef, "requested fuel"),
      expectedSlotEffect(outputRef, "requested output"),
    ]),
    observedEffects: Object.freeze([
      observedSlotEffect(inputRef, inputAfter, execution.now()),
      observedSlotEffect(fuelRef, fuelAfter, execution.now()),
      observedSlotEffect(outputRef, outputAfter, execution.now()),
      ...(progress === null
        ? []
        : [
            Object.freeze({
              kind: "world.furnace_progress",
              target: `${request.position.x},${request.position.y},${request.position.z}`,
              observed: progress,
              source: "readback" as const,
              observedAt: execution.now(),
            }),
          ]),
    ]),
    effectsKnown: stateKnown,
    attribution: completed ? "exact_target_effect" : "unknown",
    evidenceRefs: Object.freeze([`window:${before.sessionId}:furnace`]),
    window: windowEvidenceFurnace,
    effectAccounting: Object.freeze({
      consumed: Object.freeze(consumed),
      produced: Object.freeze(produced),
      moved: Object.freeze([]),
      transformed: Object.freeze([]),
      residual: Object.freeze(
        transaction.cursor() === null ? [] : [change("cursor", null, transaction.cursor()?.count ?? null)]
      ),
    }),
    diagnostics: Object.freeze([
      ...diagnostics,
      progress === null
        ? "the locked SDK exposed no furnace progress bar; input, fuel and output were read directly"
        : "furnace progress was read from the SDK progress bar",
    ]),
    summary: summaryText,
  });
}


// ------------------------------------------------------------------ trade

interface RawTradeOffer {
  readonly inputItem1?: unknown;
  readonly inputItem2?: unknown;
  readonly outputItem?: unknown;
  readonly hasItem2?: unknown;
  readonly realPrice?: unknown;
  readonly nbTradeUses?: unknown;
  readonly maximumNbTradeUses?: unknown;
  readonly tradeDisabled?: unknown;
}

function tradeOfferAt(window: unknown, index: number): RawTradeOffer | null {
  if (!isRecord(window)) return null;
  const trades = (window as { trades?: unknown }).trades;
  if (!Array.isArray(trades)) return null;
  const offer = trades[index];
  return isRecord(offer) ? (offer as RawTradeOffer) : null;
}

function xpLevelOf(bot: MinecraftActionBotView): number | null {
  const experience = isRecord(bot.experience) ? bot.experience : null;
  return experience ? finiteNumber(experience.level) : null;
}

async function awaitWithSignal(
  execution: MinecraftActionExecution,
  promise: Promise<unknown>
): Promise<void> {
  const signal = execution.signal;
  if (signal.aborted) {
    throw new MinecraftActionInterruption(
      execution.abortCause() ?? "aborted",
      "the action was interrupted"
    );
  }
  await new Promise<void>((resolve, rejectPromise) => {
    const onAbort = (): void =>
      rejectPromise(
        new MinecraftActionInterruption(
          execution.abortCause() ?? "aborted",
          "the action was interrupted"
        )
      );
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        rejectPromise(error);
      }
    );
  });
}

export async function executeTrade(
  execution: MinecraftActionExecution,
  request: MinecraftTradeActionRequest,
  context: MinecraftWindowContext
): Promise<MinecraftActionOutcome> {
  if (!Number.isInteger(request.offerIndex) || request.offerIndex < 0) {
    reject("invalid_input", "offerIndex must be a non-negative integer");
  }
  if (!Number.isInteger(request.times) || request.times < 1 || request.times > MAX_TRADE_TIMES) {
    reject("invalid_input", `times must be an integer between 1 and ${MAX_TRADE_TIMES}`);
  }
  const bot = execution.bot;
  const entity = findEntity(bot, request.entityId);
  if (entity === null || entity.isValid === false) {
    reject("entity_gone", `entity ${request.entityId} is not tracked`);
  }
  const name =
    typeof (entity as { name?: unknown }).name === "string"
      ? (entity as { name: string }).name
      : null;
  if (request.expectedName !== undefined && name !== request.expectedName) {
    reject("target_mismatch", `entity ${request.entityId} is ${name ?? "unknown"}`);
  }
  const eye = selfEyePosition(bot);
  const position = isRecord((entity as { position?: unknown }).position)
    ? (entity as { position: { x: number; y: number; z: number } }).position
    : null;
  if (eye !== null && position !== null && distance(eye, position) > 4.5) {
    reject("out_of_reach", `entity ${request.entityId} is out of interaction reach`);
  }
  if (typeof bot.openVillager !== "function") {
    reject("unsupported", "the transport cannot open a merchant window");
  }
  const trade = bot.trade;
  if (typeof trade !== "function") {
    reject("unsupported", "the transport cannot execute a trade");
  }
  if (bot.currentWindow !== null && bot.currentWindow !== undefined) {
    requireEmptyCursor(bot, "opening a merchant window");
    const closed = await closeIfActive(execution, bot.currentWindow);
    if (!closed && bot.currentWindow !== null && bot.currentWindow !== undefined) {
      reject("window_already_open", "a window is already open");
    }
  }
  const cleanupUnexpectedOrResidualWindow = async (targetWindow: unknown, reason: string, summary: string) => {
    const cursorEmpty = !isRecord(targetWindow) || targetWindow.selectedItem == null;
    const closed = targetWindow != null && cursorEmpty && await closeIfActive(execution, targetWindow);
    if (cursorEmpty && (targetWindow == null || closed || bot.currentWindow !== targetWindow)) {
      return postOpenZeroClickFailure(reason, summary);
    }
    return outcome({
      status: "unknown",
      stopReason: reason,
      diagnostics: Object.freeze([summary]),
      summary,
    });
  };
  const window = await openMerchantWindow(execution, entity);
  if (!isRecord(window)) {
    const summary = "the merchant window did not open (merchant may be unemployed, a nitwit, or a baby)";
    return await cleanupUnexpectedOrResidualWindow(bot.currentWindow, "window_unavailable", summary);
  }
  const { type } = window;
  if (type !== "minecraft:merchant" && type !== "minecraft:villager") {
    const summary = `merchant window type is ${String(type)}`;
    return await cleanupUnexpectedOrResidualWindow(window, "unexpected_window", summary);
  }
  const transaction = requireWindowTransaction(execution, context);
  const failBeforeTrade = async (reason: string, message: string) => {
    const liveOffers = readMerchantOffers(window, { registry: bot.registry });
    const fullMessage = `${message} (${summarizeMerchantOffers(liveOffers)})`;
    const cursorEmpty = transaction.cursor() === null;
    const closed = cursorEmpty ? await closeIfActive(execution, window) : false;
    if (cursorEmpty && (closed || bot.currentWindow !== window)) {
      return postOpenZeroClickFailure(reason, fullMessage);
    }
    return outcome({
      status: "unknown",
      stopReason: reason,
      window: transaction.evidence(false),
      diagnostics: Object.freeze([fullMessage]),
      summary: fullMessage,
    });
  };
  const offer = tradeOfferAt(window, request.offerIndex);
  if (offer === null) {
    return await failBeforeTrade("offer_missing", "the merchant does not expose that offer index");
  }
  const input1 = observedItemOf(offer.inputItem1);
  const input2 = offer.hasItem2 === true || offer.hasItem2 === undefined
    ? observedItemOf(offer.inputItem2)
    : null;
  const output = observedItemOf(offer.outputItem);
  const price = finiteNumber(offer.realPrice) ?? input1?.count ?? null;
  if (input1 === null || output === null) {
    return await failBeforeTrade("offer_unreadable", "the merchant offer inputs or output are unreadable");
  }
  if (offer.hasItem2 === true && input2 === null) {
    return await failBeforeTrade("offer_unreadable", "the second offer input is required but unreadable");
  }
  if (price === null || price <= 0) {
    return await failBeforeTrade("offer_unreadable", "the merchant offer price is unreadable");
  }
  const { count: expectedInputCount, ...inputIdentityConstraint } = request.expectedOffer.input;
  if (!itemMatchesConstraint(input1, inputIdentityConstraint)) {
    return await failBeforeTrade("offer_changed", "the live first input no longer matches the expected offer");
  }
  const expectedPrice = request.expectedOffer.price;
  const priceMatches = expectedPrice === undefined
    ? expectedInputCount === undefined || price === expectedInputCount
    : price === expectedPrice &&
      (expectedInputCount === undefined || expectedInputCount === price || expectedInputCount === input1.count);
  if (!priceMatches) {
    return await failBeforeTrade("offer_changed", "the live price no longer matches the expected offer");
  }
  if (!itemMatchesConstraint(output, request.expectedOffer.output)) {
    return await failBeforeTrade("offer_changed", "the live output no longer matches the expected offer");
  }
  if (request.expectedOffer.second !== undefined) {
    if (input2 === null || !itemMatchesConstraint(input2, request.expectedOffer.second)) {
      return await failBeforeTrade("offer_changed", "the live second input no longer matches the expected offer");
    }
  } else if (input2 !== null) {
    return await failBeforeTrade(
      "offer_changed",
      "the live offer requires a second input that was not authorized in expectedOffer.second"
    );
  }
  if (offer.tradeDisabled === true) {
    return await failBeforeTrade("offer_disabled", "the offer is disabled");
  }
  const uses = finiteNumber(offer.nbTradeUses);
  const maxUses = finiteNumber(offer.maximumNbTradeUses);
  if (uses !== null && maxUses !== null && request.times > maxUses - uses) {
    return await failBeforeTrade("offer_uses_exhausted", "the offer has fewer uses than requested");
  }
  const snapshot = transaction.observe();
  const totals = playerTotals(snapshot);
  const needed1 = price * request.times;
  if ((totals.get(input1.name) ?? 0) < needed1) {
    return await failBeforeTrade("insufficient_item", `the inventory has fewer than ${needed1} ${input1.name}`);
  }
  if (input2 !== null) {
    const needed2 = input2.count * request.times;
    if ((totals.get(input2.name) ?? 0) < needed2) {
      return await failBeforeTrade("insufficient_item", `the inventory has fewer than ${needed2} ${input2.name}`);
    }
  }
  const levelBefore = xpLevelOf(bot);
  execution.markStarted();
  const before = transaction.observe();
  const diagnostics: string[] = [];
  let interrupted = false;
  try {
    await awaitWithSignal(
      execution,
      Promise.resolve(
        execution.runSdk(() => trade.call(bot, window, request.offerIndex, request.times))
      )
    );
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) interrupted = true;
    else throw error;
  }
  const synced = interrupted ? false : await transaction.sync().catch(() => false);
  const after = transaction.observe();
  const deltas = totalDeltas(before, after);
  const outputDelta = deltas.find((entry) => entry.item === output.name)?.delta ?? 0;
  const input1Delta = deltas.find((entry) => entry.item === input1.name)?.delta ?? 0;
  const confirmed =
    !interrupted &&
    outputDelta === output.count * request.times &&
    input1Delta === -needed1 &&
    (input2 === null ||
      (deltas.find((entry) => entry.item === input2.name)?.delta ?? 0) ===
        -input2.count * request.times);
  const levelAfter = xpLevelOf(bot);
  if (levelBefore !== null && levelAfter !== null && levelAfter !== levelBefore) {
    diagnostics.push(`XP level changed from ${levelBefore} to ${levelAfter} during the trade`);
  }
  const windowEvidenceTrade = transaction.evidence(synced);
  if (transaction.cursor() === null) await closeIfActive(execution, window);
  else diagnostics.push("the merchant window was left open because the cursor holds items");
  return outcome({
    status: interrupted ? "unknown" : confirmed ? "completed" : "partial",
    sdkOutcome: interrupted ? "unknown" : "returned",
    observedOutcome: confirmed ? "confirmed" : "unknown",
    stopReason: confirmed ? null : interrupted ? execution.abortCause() ?? "aborted" : "trade_unconfirmed",
    expectedEffects: Object.freeze([
      expectedSlotEffect(
        { namespace: "player", slot: 0 },
        {
          offerIndex: request.offerIndex,
          times: request.times,
          output: output.name,
        }
      ),
    ]),
    observedEffects: Object.freeze([
      Object.freeze({
        kind: "inventory.delta",
        target: output.name,
        observed: deltas,
        source: "readback" as const,
        observedAt: execution.now(),
      }),
    ]),
    effectsKnown: confirmed,
    attribution: confirmed ? "exact_target_effect" : "unknown",
    evidenceRefs: Object.freeze([`window:${before.sessionId}:trade`]),
    window: windowEvidenceTrade,
    effectAccounting: Object.freeze({
      consumed: Object.freeze(
        confirmed
          ? [
              change(input1.name, needed1, 0),
              ...(input2 === null
                ? []
                : [change(input2.name, input2.count * request.times, 0)]),
            ]
          : []
      ),
      produced: Object.freeze(
        confirmed ? [change(output.name, 0, output.count * request.times)] : []
      ),
      moved: Object.freeze([]),
      transformed: Object.freeze([]),
      residual: Object.freeze([]),
    }),
    diagnostics: diagnostics.length === 0 ? undefined : Object.freeze(diagnostics),
    summary: `trade offer ${request.offerIndex} x${request.times}: ${output.name}`,
  });
}

// ---------------------------------------------------- transient workstations

async function closeOpenedZeroClickFailure(
  execution: MinecraftActionExecution,
  window: unknown,
  stopReason: string,
  message: string
): Promise<MinecraftActionOutcome> {
  const bot = execution.bot;
  const cursorEmpty = !isRecord(window) || window.selectedItem == null;
  const closed = cursorEmpty ? await closeIfActive(execution, window) : false;
  if (cursorEmpty && (closed || bot.currentWindow !== window)) {
    return postOpenZeroClickFailure(stopReason, message);
  }
  return outcome({
    status: "unknown",
    sdkOutcome: "returned",
    observedOutcome: "unknown",
    stopReason,
    expectedEffects: Object.freeze([]),
    observedEffects: Object.freeze([]),
    effectsKnown: false,
    attribution: "unknown",
    evidenceRefs: Object.freeze([]),
    diagnostics: Object.freeze([message, "the workstation window could not be closed cleanly"]),
    summary: message,
  });
}

async function returnStagedSlots(
  transaction: WindowTransaction,
  execution: MinecraftActionExecution,
  entries: readonly { readonly stationSlot: number; readonly returnIndex: number | null }[],
  diagnostics: string[]
): Promise<boolean> {
  let interrupted = false;
  for (const { stationSlot, returnIndex } of entries) {
    if (returnIndex === null) continue;
    if (transaction.cursor() !== null) break;
    const staged = transaction.itemAt(stationSlot);
    if (staged === null || staged === undefined) continue;
    const existing = transaction.itemAt(returnIndex);
    if (existing === undefined) continue;
    const canPlace =
      existing === null ||
      (sameItemState(existing, staged) && existing.count + staged.count <= 64);
    if (!canPlace) {
      diagnostics.push(`staged workstation slot ${stationSlot} could not return to slot ${returnIndex}`);
      continue;
    }
    try {
      await transaction.click(stationSlot, 0, 0);
      await transaction.click(returnIndex, 0, 0);
    } catch (error) {
      if (error instanceof MinecraftActionInterruption) {
        interrupted = true;
        await returnCursor(transaction, execution, returnIndex);
        break;
      }
      throw error;
    }
  }
  return interrupted;
}

function readPlayerSlotFallback(
  bot: MinecraftActionBotView,
  ref: MinecraftWindowSlotRef
): MinecraftObservedItem | null | undefined {
  if (ref.namespace !== "player") return undefined;
  const inv = isRecord(bot.inventory) ? bot.inventory : null;
  const slots = inv !== null && Array.isArray(inv.slots) ? inv.slots : null;
  if (slots === null || ref.slot < 0 || ref.slot >= slots.length) return undefined;
  const raw = slots[ref.slot];
  return raw === null || raw === undefined ? null : observedItemOf(raw);
}

function formatObservedItemLabel(item: MinecraftObservedItem): string {
  const enchants = formatEnchantmentBracket(item.enchantLabels ?? item.enchants);
  const nameTag = item.customName ? ` "${item.customName}"` : "";
  return `${item.name}${enchants}${nameTag}`;
}

// ------------------------------------------------------------------ anvil

function anvilAccepts(type: string): boolean {
  return /^minecraft:(?:chipped_|damaged_)?anvil$/.test(type);
}

function validateContainerPlayerSlot(
  bot: MinecraftActionBotView,
  slot: MinecraftWindowSlotRef,
  code: string,
  label: string,
  mode: "source" | "destination",
  windowLabel = "a container window"
): void {
  if (slot.namespace === "player" && (slot.slot < 9 || slot.slot > 44)) {
    reject(code, describeUnaddressablePlayerSlot(bot, slot, label, mode, windowLabel));
  }
}

interface StagedEquipmentEntry {
  readonly role: string;
  readonly equipSlot: number;
  readonly destName: "head" | "torso" | "legs" | "feet" | "off-hand";
  readonly tempSlot: number;
  readonly itemBefore: MinecraftObservedItem;
}

interface WorkstationEquipmentPlan {
  readonly staged: readonly StagedEquipmentEntry[];
  readonly remappedRefs: ReadonlyMap<number, MinecraftWindowSlotRef>;
  readonly equipDestination: {
    readonly equipSlot: number;
    readonly destName: "head" | "torso" | "legs" | "feet" | "off-hand";
    readonly workSlot: number;
  } | null;
}

interface WorkstationEquipmentSourceSpec {
  readonly ref: MinecraftWindowSlotRef;
  readonly role: string;
  readonly emptyCode: string;
  readonly unavailableCode: string;
  readonly checkEnchantable?: boolean;
}

async function moveWindow0SlotCleanup(
  bot: MinecraftActionBotView,
  execution: MinecraftActionExecution,
  fromSlot: number,
  toSlot: number
): Promise<boolean> {
  if (bot.currentWindow !== null && bot.currentWindow !== undefined) return false;
  const inv = isRecord(bot.inventory) ? bot.inventory : null;
  if (inv === null || !Array.isArray(inv.slots)) return false;
  if (inv.selectedItem !== null && inv.selectedItem !== undefined) return false;
  if (inv.slots[fromSlot] === null || inv.slots[fromSlot] === undefined) return false;
  if (inv.slots[toSlot] !== null) return false;
  await Promise.resolve(
    execution.runCleanup(["window_click"], () => bot.clickWindow?.(fromSlot, 0, 0))
  ).catch(() => undefined);
  if (inv.selectedItem !== null && inv.selectedItem !== undefined) {
    await Promise.resolve(
      execution.runCleanup(["window_click"], () => bot.clickWindow?.(toSlot, 0, 0))
    ).catch(() => undefined);
  }
  if (inv.selectedItem !== null && inv.selectedItem !== undefined && inv.slots[fromSlot] === null) {
    await Promise.resolve(
      execution.runCleanup(["window_click"], () => bot.clickWindow?.(fromSlot, 0, 0))
    ).catch(() => undefined);
  }
  return (
    (inv.selectedItem === null || inv.selectedItem === undefined) &&
    inv.slots[toSlot] !== null &&
    inv.slots[toSlot] !== undefined &&
    inv.slots[fromSlot] === null
  );
}

async function stageWorkstationEquipment(options: {
  readonly execution: MinecraftActionExecution;
  readonly context: MinecraftWindowContext;
  readonly stationLabel: string;
  readonly openTarget: MinecraftContainerTarget;
  readonly opener?: (block: unknown) => Promise<unknown>;
  readonly sources: readonly WorkstationEquipmentSourceSpec[];
  readonly destination?: MinecraftWindowSlotRef;
  readonly reservedSlots: readonly number[];
  readonly precheckClosed?: () => void;
}): Promise<
  | { readonly kind: "none" }
  | { readonly kind: "staged"; readonly plan: WorkstationEquipmentPlan }
  | { readonly kind: "failed"; readonly outcome: MinecraftActionOutcome }
> {
  const { execution, context, stationLabel, openTarget, opener, sources, destination, reservedSlots } = options;
  const bot = execution.bot;

  // Non-equipment out-of-range player slots (0..4 crafting grid or >45) always reject immediately.
  for (const source of sources) {
    if (
      source.ref.namespace === "player" &&
      (source.ref.slot < 9 || source.ref.slot > 44) &&
      !isEquipmentPlayerSlot(source.ref)
    ) {
      validateContainerPlayerSlot(bot, source.ref, source.unavailableCode, source.role, "source", stationLabel);
    }
  }
  if (
    destination !== undefined &&
    destination.namespace === "player" &&
    (destination.slot < 9 || destination.slot > 44) &&
    !isEquipmentPlayerSlot(destination)
  ) {
    validateContainerPlayerSlot(bot, destination, "destination_slot_unavailable", "the destination", "destination", stationLabel);
  }

  const equipSources = sources.filter((source) => isEquipmentPlayerSlot(source.ref));
  const destIsEquip = destination !== undefined && isEquipmentPlayerSlot(destination);
  if (equipSources.length === 0 && !destIsEquip) {
    return { kind: "none" };
  }

  // Reject duplicate equipment source slots (e.g. anvil input === second) before any write.
  if (
    sources.length >= 2 &&
    sources[0]!.ref.namespace === "player" &&
    sources[1]!.ref.namespace === "player" &&
    sources[0]!.ref.slot === sources[1]!.ref.slot
  ) {
    reject("invalid_input", "the first and second inputs cannot reference the same slot");
  }

  // Validate reachability, target block, and empty cursor BEFORE touching worn equipment.
  validateContainerOpenPreflight(bot, openTarget, opener);

  const inv = isRecord(bot.inventory) ? bot.inventory : null;
  const playerSlots = inv !== null && Array.isArray(inv.slots) ? inv.slots : null;
  if (playerSlots === null) {
    reject("inventory_unreadable", "the player inventory cannot be read to stage equipped items");
  }

  // Validate every equipment source is occupied (and enchantable when requested).
  const sourceItems = new Map<number, MinecraftObservedItem>();
  for (const source of equipSources) {
    const destName = PLAYER_EQUIPMENT_DESTINATIONS[source.ref.slot]!;
    const held = observedItemOf(playerSlots[source.ref.slot]);
    if (held === undefined || held === null) {
      reject(source.emptyCode, `${source.role} (equipped ${destName} player:${source.ref.slot}) is empty`);
    }
    if (
      source.checkEnchantable === true &&
      ((held.enchants !== null && held.enchants.length > 0) || held.name === "enchanted_book")
    ) {
      reject(
        "item_already_enchanted",
        `${held.name} already has enchantments; an enchanting table only enchants unenchanted items (use anvil.operate to combine)`
      );
    }
    sourceItems.set(source.ref.slot, held);
  }

  // Run caller-specific closed-inventory prechecks (e.g. lapis availability) before unequipping.
  if (bot.currentWindow === null || bot.currentWindow === undefined) {
    options.precheckClosed?.();
  }

  // Validate equipment destination compatibility before unequipping anything.
  const primarySpec = sources[0]!;
  const primaryItem =
    primarySpec.ref.namespace === "player"
      ? (sourceItems.get(primarySpec.ref.slot) ?? observedItemOf(playerSlots[primarySpec.ref.slot]))
      : undefined;
  const stagedEquipSlotSet = new Set(equipSources.map((entry) => entry.ref.slot));

  if (destIsEquip && destination !== undefined) {
    if (primarySpec.ref.namespace === "player" && (primaryItem === undefined || primaryItem === null)) {
      reject(primarySpec.emptyCode, `${primarySpec.role} is empty`);
    }
    if (destination.slot >= 5 && destination.slot <= 8 && primaryItem !== undefined && primaryItem !== null) {
      const validArmorSlot = armorSlotIndexForItem(primaryItem.name);
      const cameFromSameSlot =
        primarySpec.ref.namespace === "player" && primarySpec.ref.slot === destination.slot;
      if (validArmorSlot !== destination.slot && !cameFromSameSlot) {
        const destName = PLAYER_EQUIPMENT_DESTINATIONS[destination.slot]!;
        reject(
          "destination_slot_unavailable",
          `${describeUnaddressablePlayerSlot(bot, destination, "the destination", "destination", stationLabel)} (${primaryItem.name} cannot be equipped in ${destName})`
        );
      }
    }
    if (!stagedEquipSlotSet.has(destination.slot)) {
      const destOccupant = observedItemOf(playerSlots[destination.slot]);
      if (destOccupant !== undefined && destOccupant !== null) {
        reject(
          "destination_mismatch",
          `destination ${slotRefKey(destination)} already holds ${destOccupant.name} x${destOccupant.count}; choose an empty slot or unequip it first`
        );
      }
    } else if (
      primarySpec.ref.namespace !== "player" ||
      primarySpec.ref.slot !== destination.slot
    ) {
      const stagedOccupant = sourceItems.get(destination.slot);
      if (stagedOccupant !== undefined && stagedOccupant.count > 1) {
        reject(
          "destination_mismatch",
          `destination ${slotRefKey(destination)} holds ${stagedOccupant.name} x${stagedOccupant.count} and leftover items may return there; choose an empty destination slot`
        );
      }
    }
  }

  // Allocate temporary player storage slots in 9..44.
  const exclude = new Set<number>(reservedSlots);
  for (const source of sources) {
    if (source.ref.namespace === "player" && source.ref.slot >= 9 && source.ref.slot <= 44) {
      exclude.add(source.ref.slot);
    }
  }
  const destStorageSlot =
    destination !== undefined &&
    destination.namespace === "player" &&
    destination.slot >= 9 &&
    destination.slot <= 44
      ? destination.slot
      : null;
  if (destStorageSlot !== null) {
    exclude.add(destStorageSlot);
  }
  const remappedRefs = new Map<number, MinecraftWindowSlotRef>();
  const staged: StagedEquipmentEntry[] = [];

  for (let i = 0; i < equipSources.length; i += 1) {
    const source = equipSources[i]!;
    const destName = PLAYER_EQUIPMENT_DESTINATIONS[source.ref.slot]!;
    const held = sourceItems.get(source.ref.slot)!;
    // If a single-count primary source is being moved into an empty player:9..44 destination,
    // stage directly into that destination slot so no second storage slot is needed.
    let tempSlot: number | undefined;
    if (
      i === 0 &&
      source === primarySpec &&
      held.count === 1 &&
      destStorageSlot !== null &&
      !reservedSlots.includes(destStorageSlot) &&
      playerSlots[destStorageSlot] === null
    ) {
      tempSlot = destStorageSlot;
    } else {
      const empty = findEmptyPlayerStorageSlots(bot, 1, exclude);
      tempSlot = empty?.[0];
    }
    if (tempSlot === undefined) {
      reject(
        "inventory_full",
        `cannot temporarily unequip ${held.name} from ${destName} (player:${source.ref.slot}) for ${stationLabel}: player inventory slots 9..44 have no empty slot; free 1 slot in 9..44 first`
      );
    }
    exclude.add(tempSlot);
    remappedRefs.set(source.ref.slot, { namespace: "player", slot: tempSlot });
    staged.push({
      role: source.role,
      equipSlot: source.ref.slot,
      destName,
      tempSlot,
      itemBefore: held,
    });
  }

  let equipDestination: WorkstationEquipmentPlan["equipDestination"] = null;
  if (destIsEquip && destination !== undefined) {
    const destName = PLAYER_EQUIPMENT_DESTINATIONS[destination.slot]!;
    const primaryTemp =
      primarySpec.ref.namespace === "player" ? remappedRefs.get(primarySpec.ref.slot)?.slot : undefined;
    let workSlot: number | undefined;
    if (primaryTemp !== undefined) {
      workSlot = primaryTemp;
    } else if (
      primarySpec.ref.namespace === "player" &&
      primarySpec.ref.slot >= 9 &&
      primarySpec.ref.slot <= 44 &&
      primaryItem !== undefined &&
      primaryItem !== null &&
      primaryItem.count === 1
    ) {
      workSlot = primarySpec.ref.slot;
    } else {
      const empty = findEmptyPlayerStorageSlots(bot, 1, exclude);
      workSlot = empty?.[0];
    }
    if (workSlot === undefined) {
      reject(
        "inventory_full",
        `cannot stage output for ${destName} (player:${destination.slot}) in ${stationLabel}: player inventory slots 9..44 have no empty slot; free 1 slot in 9..44 first`
      );
    }
    equipDestination = { equipSlot: destination.slot, destName, workSlot };
  }

  // Close any stale open container window before staging in window 0.
  if (bot.currentWindow !== null && bot.currentWindow !== undefined) {
    const closed = await closeIfActive(execution, bot.currentWindow);
    if (!closed && bot.currentWindow !== null && bot.currentWindow !== undefined) {
      reject("window_already_open", "a window is already open and could not be closed before staging equipped items");
    }
  }

  if (staged.length === 0) {
    return { kind: "staged", plan: { staged, remappedRefs, equipDestination } };
  }

  // Stage each equipment item into its temporary player:9..44 slot in window 0.
  execution.markStarted();
  const win0Tx = requireWindowTransaction(execution, context);
  const completedEntries: StagedEquipmentEntry[] = [];
  const diagnostics: string[] = [];
  let interrupted = false;
  for (const entry of staged) {
    const moved = await moveExact(
      win0Tx,
      execution,
      entry.equipSlot,
      entry.tempSlot,
      entry.itemBefore.count,
      entry.itemBefore,
      entry.equipSlot
    );
    diagnostics.push(...moved.diagnostics);
    if (moved.interrupted || !moved.verified) {
      interrupted = moved.interrupted;
      // Best-effort rollback of any entries already staged before this failure.
      const rollbackEffects: MinecraftObservedEffect[] = [];
      for (const prev of completedEntries) {
        const restored = await moveWindow0SlotCleanup(bot, execution, prev.tempSlot, prev.equipSlot);
        const eqItem = readPlayerSlotFallback(bot, { namespace: "player", slot: prev.equipSlot });
        const tmpItem = readPlayerSlotFallback(bot, { namespace: "player", slot: prev.tempSlot });
        rollbackEffects.push(
          observedSlotEffect({ namespace: "player", slot: prev.equipSlot }, eqItem, execution.now()),
          observedSlotEffect({ namespace: "player", slot: prev.tempSlot }, tmpItem, execution.now())
        );
        diagnostics.push(
          restored
            ? `restored ${prev.itemBefore.name} to ${prev.destName} (player:${prev.equipSlot})`
            : `${prev.itemBefore.name} remains unequipped in player:${prev.tempSlot} (not restored to ${prev.destName} player:${prev.equipSlot})`
        );
      }
      const curEquip = readPlayerSlotFallback(bot, { namespace: "player", slot: entry.equipSlot });
      const curTemp = readPlayerSlotFallback(bot, { namespace: "player", slot: entry.tempSlot });
      rollbackEffects.push(
        observedSlotEffect({ namespace: "player", slot: entry.equipSlot }, curEquip, execution.now()),
        observedSlotEffect({ namespace: "player", slot: entry.tempSlot }, curTemp, execution.now())
      );
      return {
        kind: "failed",
        outcome: outcome({
          status: interrupted ? "unknown" : "failed",
          sdkOutcome: interrupted ? "unknown" : "returned",
          observedOutcome: "unknown",
          stopReason: interrupted ? (execution.abortCause() ?? "aborted") : "equipment_staging_failed",
          expectedEffects: Object.freeze([]),
          observedEffects: Object.freeze(rollbackEffects),
          effectsKnown: curEquip !== undefined && curTemp !== undefined,
          attribution: "unknown",
          evidenceRefs: Object.freeze([`window:${win0Tx.initial.sessionId}:stage_equipment`]),
          window: win0Tx.evidence(false),
          diagnostics: Object.freeze(diagnostics),
          summary: `failed to stage ${entry.itemBefore.name} from ${entry.destName} (player:${entry.equipSlot}) into player:${entry.tempSlot} before opening ${stationLabel}`,
        }),
      };
    }
    completedEntries.push(entry);
  }
  return { kind: "staged", plan: { staged, remappedRefs, equipDestination } };
}

interface EquipmentFinalizeResult {
  readonly allConfirmed: boolean;
  readonly reEquippedLabels: readonly string[];
  readonly unrestoredSummary: string | null;
  readonly diagnostics: readonly string[];
  readonly observedEffects: readonly MinecraftObservedEffect[];
  readonly finalDestinationItem: MinecraftObservedItem | null | undefined;
}

async function finalizeWorkstationEquipment(
  execution: MinecraftActionExecution,
  context: MinecraftWindowContext,
  plan: WorkstationEquipmentPlan,
  state: {
    readonly previewOnly: boolean;
    readonly workstationSucceeded: boolean;
    readonly interrupted: boolean;
    readonly destinationRef?: MinecraftWindowSlotRef;
  }
): Promise<EquipmentFinalizeResult> {
  const bot = execution.bot;
  const diagnostics: string[] = [];
  const observedEffects: MinecraftObservedEffect[] = [];
  const reEquippedLabels: string[] = [];
  const unrestoredNotes: string[] = [];

  // Build ordered list of window-0 moves (fromSlot -> toSlot) required after workstation close.
  const moves: {
    readonly fromSlot: number;
    readonly toSlot: number;
    readonly destName: string;
    readonly fallbackName: string;
    readonly isPrimaryEquip: boolean;
  }[] = [];

  if (!state.previewOnly && state.workstationSucceeded) {
    if (plan.equipDestination !== null) {
      moves.push({
        fromSlot: plan.equipDestination.workSlot,
        toSlot: plan.equipDestination.equipSlot,
        destName: plan.equipDestination.destName,
        fallbackName: "item",
        isPrimaryEquip: true,
      });
    }
    // Restore any other staged source (e.g. unconsumed anvil `second` from off-hand) still in its temp slot.
    for (const entry of plan.staged) {
      if (
        plan.equipDestination !== null &&
        (entry.equipSlot === plan.equipDestination.equipSlot ||
          entry.tempSlot === plan.equipDestination.workSlot)
      ) {
        continue;
      }
      if (
        state.destinationRef?.namespace === "player" &&
        state.destinationRef.slot === entry.tempSlot
      ) {
        continue;
      }
      const rem = readPlayerSlotFallback(bot, { namespace: "player", slot: entry.tempSlot });
      if (rem !== undefined && rem !== null) {
        moves.push({
          fromSlot: entry.tempSlot,
          toSlot: entry.equipSlot,
          destName: entry.destName,
          fallbackName: rem.name,
          isPrimaryEquip: false,
        });
      }
    }
  } else {
    // Preview, failure, refusal, or interruption: restore every staged item back to its equipment slot.
    for (const entry of plan.staged) {
      const rem = readPlayerSlotFallback(bot, { namespace: "player", slot: entry.tempSlot });
      if (rem !== undefined && rem !== null) {
        moves.push({
          fromSlot: entry.tempSlot,
          toSlot: entry.equipSlot,
          destName: entry.destName,
          fallbackName: rem.name,
          isPrimaryEquip: false,
        });
      }
    }
  }

  let allConfirmed = true;
  const canUseNormalTx =
    !state.interrupted &&
    !execution.signal.aborted &&
    (bot.currentWindow === null || bot.currentWindow === undefined);
  let win0Tx: WindowTransaction | null = null;
  if (moves.length > 0 && canUseNormalTx) {
    try {
      win0Tx = requireWindowTransaction(execution, context);
    } catch {
      win0Tx = null;
    }
  }

  for (const move of moves) {
    let confirmed = false;
    const itemInTemp = readPlayerSlotFallback(bot, { namespace: "player", slot: move.fromSlot });
    const itemInEquipBefore = readPlayerSlotFallback(bot, { namespace: "player", slot: move.toSlot });
    if (
      (bot.currentWindow === null || bot.currentWindow === undefined) &&
      itemInTemp !== undefined &&
      itemInTemp !== null &&
      itemInEquipBefore === null
    ) {
      if (win0Tx !== null && !execution.signal.aborted) {
        const res = await moveExact(
          win0Tx,
          execution,
          move.fromSlot,
          move.toSlot,
          itemInTemp.count,
          itemInTemp,
          move.fromSlot
        ).catch(() => ({ moved: 0, verified: false, interrupted: true, diagnostics: [] as string[] }));
        diagnostics.push(...res.diagnostics);
        confirmed = res.verified && !res.interrupted;
      }
      if (!confirmed) {
        confirmed = await moveWindow0SlotCleanup(bot, execution, move.fromSlot, move.toSlot);
      }
    }
    const afterEquip = readPlayerSlotFallback(bot, { namespace: "player", slot: move.toSlot });
    const afterTemp = readPlayerSlotFallback(bot, { namespace: "player", slot: move.fromSlot });
    observedEffects.push(
      observedSlotEffect({ namespace: "player", slot: move.toSlot }, afterEquip, execution.now())
    );
    if (confirmed && afterEquip !== undefined && afterEquip !== null && afterTemp === null) {
      reEquippedLabels.push(move.destName);
      diagnostics.push(
        `temporarily staged via player:${move.fromSlot} and re-equipped ${afterEquip.name} into ${move.destName} (player:${move.toSlot})`
      );
    } else {
      allConfirmed = false;
      observedEffects.push(
        observedSlotEffect({ namespace: "player", slot: move.fromSlot }, afterTemp, execution.now())
      );
      const label = afterTemp?.name ?? itemInTemp?.name ?? move.fallbackName;
      const note = `${label} remains unequipped in player:${move.fromSlot} (not re-equipped to ${move.destName} player:${move.toSlot})`;
      diagnostics.push(note);
      unrestoredNotes.push(note);
    }
  }

  const finalDestinationItem =
    plan.equipDestination !== null
      ? readPlayerSlotFallback(bot, { namespace: "player", slot: plan.equipDestination.equipSlot })
      : undefined;

  return {
    allConfirmed,
    reEquippedLabels,
    unrestoredSummary: unrestoredNotes.length === 0 ? null : unrestoredNotes.join("; "),
    diagnostics,
    observedEffects,
    finalDestinationItem,
  };
}

async function openStationWithEquipmentCleanup(
  execution: MinecraftActionExecution,
  context: MinecraftWindowContext,
  plan: WorkstationEquipmentPlan | null,
  target: MinecraftContainerTarget,
  acceptsType: (type: string) => boolean,
  opener?: (block: unknown) => Promise<unknown>
): Promise<
  | { readonly ok: true; readonly opened: Awaited<ReturnType<typeof openContainer>> }
  | { readonly ok: false; readonly outcome: MinecraftActionOutcome }
> {
  try {
    const opened = await openContainer(execution, context, target, acceptsType, opener);
    return { ok: true, opened };
  } catch (error) {
    if (plan === null || plan.staged.length === 0) {
      throw error;
    }
    const interrupted = error instanceof MinecraftActionInterruption;
    const stopReason = interrupted
      ? (execution.abortCause() ?? "aborted")
      : error instanceof MinecraftActionRejection
        ? error.stopReason
        : "open_window_failed";
    const baseMsg =
      error instanceof Error ? error.message : String(error);
    const finalized = await finalizeWorkstationEquipment(execution, context, plan, {
      previewOnly: false,
      workstationSucceeded: false,
      interrupted,
    });
    const diagnostics = [baseMsg, ...finalized.diagnostics];
    const restoreNote =
      finalized.unrestoredSummary !== null
        ? `; ${finalized.unrestoredSummary}`
        : finalized.reEquippedLabels.length > 0
          ? ` (restored ${finalized.reEquippedLabels.join(", ")})`
          : "";
    return {
      ok: false,
      outcome: outcome({
        status: interrupted ? "unknown" : "failed",
        sdkOutcome: interrupted ? "unknown" : "returned",
        observedOutcome: finalized.allConfirmed && !interrupted ? "not_observed" : "unknown",
        stopReason,
        expectedEffects: Object.freeze([]),
        observedEffects: Object.freeze(finalized.observedEffects),
        effectsKnown: finalized.allConfirmed,
        attribution: finalized.allConfirmed ? "not_observed" : "unknown",
        evidenceRefs: Object.freeze([]),
        diagnostics: Object.freeze(diagnostics),
        summary: `${baseMsg}${restoreNote}`,
      }),
    };
  }
}

async function closeOpenedAndRestoreEquipment(
  execution: MinecraftActionExecution,
  context: MinecraftWindowContext,
  window: object,
  plan: WorkstationEquipmentPlan | null,
  stopReason: string,
  message: string
): Promise<MinecraftActionOutcome> {
  const base = await closeOpenedZeroClickFailure(execution, window, stopReason, message);
  if (plan === null || plan.staged.length === 0) return base;
  const finalized = await finalizeWorkstationEquipment(execution, context, plan, {
    previewOnly: false,
    workstationSucceeded: false,
    interrupted: false,
  });
  const restoreNote =
    finalized.unrestoredSummary !== null
      ? `; ${finalized.unrestoredSummary}`
      : finalized.reEquippedLabels.length > 0
        ? ` (restored ${finalized.reEquippedLabels.join(", ")})`
        : "";
  return outcome({
    ...base,
    observedOutcome: finalized.allConfirmed ? "not_observed" : "unknown",
    observedEffects: Object.freeze(finalized.observedEffects),
    effectsKnown: finalized.allConfirmed,
    attribution: finalized.allConfirmed ? "not_observed" : "unknown",
    diagnostics: Object.freeze([...(base.diagnostics ?? []), ...finalized.diagnostics]),
    summary: `${base.summary}${restoreNote}`,
  });
}

export async function executeAnvil(
  execution: MinecraftActionExecution,
  request: MinecraftAnvilActionRequest,
  context: MinecraftWindowContext
): Promise<MinecraftActionOutcome> {
  const bot = execution.bot;
  const previewOnly = request.previewOnly === true;
  if (request.rename !== undefined && request.rename.length > 35) {
    reject("invalid_input", "the anvil name must not exceed 35 characters");
  }
  if (request.second === undefined && request.rename === undefined) {
    reject("invalid_input", "anvil.operate requires at least one of second or rename");
  }
  if (!previewOnly && request.destination === undefined) {
    reject("invalid_input", "destination slot is required unless previewOnly is true");
  }
  if (request.rename !== undefined && typeof bot.write !== "function") {
    reject("unsupported", "the transport cannot send the anvil name");
  }
  const anvilOpener =
    typeof bot.openAnvil === "function"
      ? (block: unknown) => bot.openAnvil?.(block) ?? Promise.reject(new Error("openAnvil unavailable"))
      : undefined;
  const anvilTarget: MinecraftContainerTarget = {
    position: request.position,
    expectedBlock: request.expectedBlock,
  };
  const anvilReserved: number[] = [];
  if (request.input.namespace === "player" && request.input.slot >= 9 && request.input.slot <= 44) {
    anvilReserved.push(request.input.slot);
  }
  if (request.second?.namespace === "player" && request.second.slot >= 9 && request.second.slot <= 44) {
    anvilReserved.push(request.second.slot);
  }
  const stageResult = await stageWorkstationEquipment({
    execution,
    context,
    stationLabel: `an ${request.expectedBlock} window`,
    openTarget: anvilTarget,
    opener: anvilOpener,
    sources: [
      {
        ref: request.input,
        role: "the anvil input",
        emptyCode: "input_slot_empty",
        unavailableCode: "input_slot_unavailable",
      },
      ...(request.second === undefined
        ? []
        : [
            {
              ref: request.second,
              role: "the second anvil input",
              emptyCode: "second_slot_empty",
              unavailableCode: "second_slot_unavailable",
            },
          ]),
    ],
    destination: previewOnly ? undefined : request.destination,
    reservedSlots: anvilReserved,
    precheckClosed: () => {
      if (request.input.namespace === "player" && request.input.slot >= 9 && request.input.slot <= 44) {
        const inputHeld = readPlayerSlotFallback(bot, request.input);
        if (inputHeld === null) {
          reject("input_slot_empty", "the anvil input is empty");
        }
      }
      if (request.second?.namespace === "player" && request.second.slot >= 9 && request.second.slot <= 44) {
        const secondHeld = readPlayerSlotFallback(bot, request.second);
        if (secondHeld === null) {
          reject("second_slot_empty", "the second anvil input is empty");
        }
      }
      if (
        !previewOnly &&
        request.destination?.namespace === "player" &&
        request.destination.slot >= 9 &&
        request.destination.slot <= 44
      ) {
        const destHeld = readPlayerSlotFallback(bot, request.destination);
        const sameAsInput =
          request.input.namespace === "player" && request.input.slot === request.destination.slot;
        const sameAsSecond =
          request.second?.namespace === "player" && request.second.slot === request.destination.slot;
        const secondCount =
          sameAsSecond ? readPlayerSlotFallback(bot, request.second!)?.count : undefined;
        const destWillClear = sameAsInput || (sameAsSecond && secondCount === 1);
        if (destHeld !== undefined && destHeld !== null && !destWillClear) {
          reject(
            "destination_mismatch",
            `the anvil destination slot holds ${destHeld.name} x${destHeld.count}; choose an empty slot or the input slot`
          );
        }
      }
    },
  });
  if (stageResult.kind === "failed") {
    return stageResult.outcome;
  }
  const equipmentPlan = stageResult.kind === "staged" ? stageResult.plan : null;
  const effectiveInputRef =
    equipmentPlan !== null && request.input.namespace === "player"
      ? (equipmentPlan.remappedRefs.get(request.input.slot) ?? request.input)
      : request.input;
  const effectiveSecondRef =
    request.second !== undefined && equipmentPlan !== null && request.second.namespace === "player"
      ? (equipmentPlan.remappedRefs.get(request.second.slot) ?? request.second)
      : request.second;
  const effectiveDestinationRef =
    previewOnly || request.destination === undefined
      ? undefined
      : equipmentPlan?.equipDestination !== null && equipmentPlan?.equipDestination !== undefined
        ? { namespace: "player" as const, slot: equipmentPlan.equipDestination.workSlot }
        : request.destination;

  const openRes = await openStationWithEquipmentCleanup(
    execution,
    context,
    equipmentPlan,
    anvilTarget,
    anvilAccepts,
    anvilOpener
  );
  if (!openRes.ok) {
    return openRes.outcome;
  }
  const opened = openRes.opened;
  const transaction = opened.transaction;
  const initial = transaction.observe();
  if (initial.inventoryStart < 3) {
    return closeOpenedAndRestoreEquipment(
      execution,
      context,
      transaction.window,
      equipmentPlan,
      "unexpected_window",
      "the opened window is not an anvil"
    );
  }
  const inputIndex = transaction.resolve(effectiveInputRef);
  if (inputIndex === null) {
    return closeOpenedAndRestoreEquipment(
      execution,
      context,
      transaction.window,
      equipmentPlan,
      "input_slot_unavailable",
      describeUnaddressablePlayerSlot(bot, effectiveInputRef, "the anvil input", "source", `an ${request.expectedBlock} window`)
    );
  }
  const input = transaction.itemAt(inputIndex);
  if (input === undefined || input === null) {
    return closeOpenedAndRestoreEquipment(
      execution,
      context,
      transaction.window,
      equipmentPlan,
      "input_slot_empty",
      request.input.namespace === "window"
        ? `the anvil input (window:${request.input.slot}) is empty; pass a player inventory slot (player:9..44) or equipped slot (5..8, 45) so anvil.operate can stage the item`
        : "the anvil input is empty"
    );
  }
  let secondIndex: number | null = null;
  let second: MinecraftObservedItem | null = null;
  if (effectiveSecondRef !== undefined) {
    secondIndex = transaction.resolve(effectiveSecondRef);
    if (secondIndex === null) {
      return closeOpenedAndRestoreEquipment(
        execution,
        context,
        transaction.window,
        equipmentPlan,
        "second_slot_unavailable",
        describeUnaddressablePlayerSlot(bot, effectiveSecondRef, "the second anvil input", "source", `an ${request.expectedBlock} window`)
      );
    }
    if (secondIndex === inputIndex) {
      return closeOpenedAndRestoreEquipment(
        execution,
        context,
        transaction.window,
        equipmentPlan,
        "invalid_input",
        "the first and second anvil inputs cannot reference the same slot"
      );
    }
    const secondObserved = transaction.itemAt(secondIndex);
    if (secondObserved === undefined || secondObserved === null) {
      return closeOpenedAndRestoreEquipment(
        execution,
        context,
        transaction.window,
        equipmentPlan,
        "second_slot_empty",
        "the second anvil input is empty"
      );
    }
    second = secondObserved;
  }
  let destinationIndex: number | null = null;
  if (!previewOnly && effectiveDestinationRef !== undefined) {
    destinationIndex = transaction.resolve(effectiveDestinationRef);
    if (destinationIndex === null) {
      return closeOpenedAndRestoreEquipment(
        execution,
        context,
        transaction.window,
        equipmentPlan,
        "destination_slot_unavailable",
        describeUnaddressablePlayerSlot(bot, effectiveDestinationRef, "the anvil destination", "destination", `an ${request.expectedBlock} window`)
      );
    }
    const existingDest = transaction.itemAt(destinationIndex);
    const destWillClear =
      destinationIndex === inputIndex ||
      (secondIndex !== null && destinationIndex === secondIndex && second !== null && second.count === 1);
    if (existingDest !== undefined && existingDest !== null && !destWillClear) {
      return closeOpenedAndRestoreEquipment(
        execution,
        context,
        transaction.window,
        equipmentPlan,
        "destination_mismatch",
        `the anvil destination slot holds ${existingDest.name} x${existingDest.count}; choose an empty slot or the input slot`
      );
    }
  }
  const levelBefore = xpLevelOf(bot);
  execution.markStarted();
  const before = transaction.observe();
  const diagnostics: string[] = [];
  let interrupted = false;
  let previewResult: MinecraftObservedItem | null = null;
  let repairCost: number | null = null;
  let preCommitStopReason: string | null = null;
  let committed = false;
  const costTracker = attachAnvilCostTracker(bot, transaction.window, initial.windowId, execution.now);
  try {
    costTracker.resetForUpdate();
    const moveFirst = await moveExact(transaction, execution, inputIndex, 0, input.count, input, inputIndex);
    diagnostics.push(...moveFirst.diagnostics);
    if (moveFirst.interrupted) {
      interrupted = true;
    } else if (!moveFirst.verified) {
      preCommitStopReason = "staging_failed";
      diagnostics.push("failed to move anvil input into slot 0");
    }
    if (!interrupted && preCommitStopReason === null && secondIndex !== null && second !== null) {
      const moveSecond = await moveExact(transaction, execution, secondIndex, 1, second.count, second, secondIndex);
      diagnostics.push(...moveSecond.diagnostics);
      if (moveSecond.interrupted) {
        interrupted = true;
      } else if (!moveSecond.verified) {
        preCommitStopReason = "staging_failed";
        diagnostics.push("failed to move second anvil input into slot 1");
      }
    }
    if (!interrupted && preCommitStopReason === null && request.rename !== undefined) {
      execution.runSdk(() => bot.write?.("name_item", buildAnvilNameItemPacket(request.rename!)));
    }
    if (!interrupted && preCommitStopReason === null) {
      let resultFirstSeenAt: number | null = null;
      await waitForState(
        execution,
        () => {
          const result = transaction.itemAt(2);
          if (result === undefined || result === null) return false;
          if (resultFirstSeenAt === null) resultFirstSeenAt = execution.now();
          return costTracker.isSettledSince(resultFirstSeenAt);
        },
        2000
      );
      previewResult = transaction.itemAt(2) ?? null;
      repairCost = costTracker.repairCost();
      if (previewOnly) {
        const previewSummary =
          previewResult === null
            ? "no valid anvil output (incompatible inputs or unchanged rename)"
            : `${formatObservedItemLabel(previewResult)}; cost=${repairCost ?? "unknown"} lvl (xp_lvl=${levelBefore ?? "unknown"}${repairCost !== null && repairCost >= ANVIL_SURVIVAL_EXPENSIVE_LEVELS ? ", Too Expensive!" : ""})`;
        diagnostics.push(`anvil preview: ${previewSummary}`);
      } else if (previewResult === null) {
        preCommitStopReason = "no_anvil_result";
        diagnostics.push("the anvil produced no output for the given inputs");
      } else if (repairCost !== null && repairCost >= ANVIL_SURVIVAL_EXPENSIVE_LEVELS) {
        preCommitStopReason = "anvil_too_expensive";
        diagnostics.push(
          `anvil repair cost is ${repairCost} levels (>= ${ANVIL_SURVIVAL_EXPENSIVE_LEVELS}, Too Expensive in survival)`
        );
      } else if (
        repairCost !== null &&
        request.maxXpLevels !== undefined &&
        repairCost > request.maxXpLevels
      ) {
        preCommitStopReason = "xp_cost_exceeds_authorization";
        diagnostics.push(
          `anvil requires ${repairCost} XP levels, exceeding authorized maxXpLevels=${request.maxXpLevels}`
        );
      } else if (repairCost !== null && levelBefore !== null && levelBefore < repairCost) {
        preCommitStopReason = "insufficient_xp";
        diagnostics.push(
          `anvil requires ${repairCost} XP levels and the player has ${levelBefore}`
        );
      } else if (
        request.expectedResult !== undefined &&
        !itemMatchesConstraint(previewResult, request.expectedResult)
      ) {
        preCommitStopReason = "expected_result_mismatch";
        diagnostics.push(
          `anvil preview ${formatObservedItemLabel(previewResult)} does not match expectedResult`
        );
      } else if (destinationIndex !== null) {
        committed = true;
        await transaction.click(2, 0, 0);
        if (bot.currentWindow === transaction.window) {
          await transaction.click(destinationIndex, 0, 0);
        }
        if (transaction.cursor() !== null) {
          await returnCursor(transaction, execution, destinationIndex);
        }
      }
    }
    if (!interrupted && bot.currentWindow === transaction.window) {
      if (previewOnly || preCommitStopReason !== null) {
        interrupted = await returnStagedSlots(
          transaction,
          execution,
          [
            { stationSlot: 0, returnIndex: inputIndex },
            { stationSlot: 1, returnIndex: secondIndex },
          ],
          diagnostics
        );
      } else if (committed && secondIndex !== null) {
        // Return unconsumed repair material left in anvil slot 1 before closing.
        interrupted = await returnStagedSlots(
          transaction,
          execution,
          [{ stationSlot: 1, returnIndex: secondIndex }],
          diagnostics
        );
      }
    }
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) {
      interrupted = true;
      await returnCursor(transaction, execution, destinationIndex ?? inputIndex);
    } else {
      throw error;
    }
  } finally {
    costTracker.dispose();
  }
  const windowStillOpen = bot.currentWindow === transaction.window;
  const synced =
    interrupted || !windowStillOpen ? false : await transaction.sync().catch(() => false);
  const after = transaction.observe();
  const levelAfter = xpLevelOf(bot);
  const deltas = totalDeltas(before, after);
  const destinationRef = request.destination;
  const resultItem =
    destinationIndex === null
      ? null
      : (windowStillOpen ? transaction.itemAt(destinationIndex) : undefined) ??
        (effectiveDestinationRef !== undefined ? readPlayerSlotFallback(bot, effectiveDestinationRef) : undefined);
  const inputAfter = windowStillOpen ? transaction.itemAt(inputIndex) : undefined;
  const slot0After = windowStillOpen ? transaction.itemAt(0) : null;
  const slot2After = windowStillOpen ? transaction.itemAt(2) : null;
  const cursorAfter = windowStillOpen ? transaction.cursor() : null;
  const sameSlotMutated =
    resultItem !== undefined &&
    resultItem !== null &&
    ((previewResult !== null && sameItemState(resultItem, previewResult)) ||
      !sameItemState(resultItem, input) ||
      (levelBefore !== null && levelAfter !== null && levelAfter < levelBefore));
  const stagedRestored =
    slot0After === null &&
    (secondIndex === null || !windowStillOpen || transaction.itemAt(1) === null) &&
    cursorAfter === null;
  const workstationCompleted = previewOnly
    ? !interrupted && preCommitStopReason === null && stagedRestored
    : !interrupted &&
      committed &&
      preCommitStopReason === null &&
      cursorAfter === null &&
      slot0After === null &&
      slot2After === null &&
      resultItem !== undefined &&
      resultItem !== null &&
      (destinationIndex === inputIndex
        ? sameSlotMutated
        : inputAfter === null || inputAfter === undefined);
  if (levelBefore !== null && levelAfter !== null && levelAfter !== levelBefore) {
    const spent = levelBefore - levelAfter;
    diagnostics.push(`anvil XP cost: ${spent} levels (${levelBefore} -> ${levelAfter})`);
    if (request.maxXpLevels !== undefined && spent > request.maxXpLevels) {
      diagnostics.push("the anvil spent more XP levels than the caller authorized");
    }
  }
  const windowEvidenceAnvil = transaction.evidence(synced);
  if (cursorAfter === null) {
    await closeIfActive(execution, transaction.window);
  } else {
    diagnostics.push("the anvil window was left open because the cursor holds items");
  }
  const equipFinalize =
    equipmentPlan === null
      ? null
      : await finalizeWorkstationEquipment(execution, context, equipmentPlan, {
          previewOnly,
          workstationSucceeded: workstationCompleted,
          interrupted,
          destinationRef,
        });
  if (equipFinalize !== null) {
    diagnostics.push(...equipFinalize.diagnostics);
  }
  const completed = workstationCompleted && (equipFinalize === null || equipFinalize.allConfirmed);
  const finalResultItem =
    equipmentPlan?.equipDestination !== null && equipmentPlan?.equipDestination !== undefined
      ? equipFinalize?.finalDestinationItem
      : resultItem;
  const cleanPreCommitRefusal =
    !interrupted &&
    !committed &&
    preCommitStopReason !== null &&
    stagedRestored &&
    (equipFinalize === null || equipFinalize.allConfirmed);
  const equipSummarySuffix =
    equipFinalize === null
      ? ""
      : equipFinalize.unrestoredSummary !== null
        ? `; ${equipFinalize.unrestoredSummary}`
        : equipFinalize.reEquippedLabels.length > 0
          ? ` (re-equipped ${equipFinalize.reEquippedLabels.join(", ")})`
          : "";
  const baseSummary = previewOnly
    ? preCommitStopReason !== null
      ? `anvil preview failed (${preCommitStopReason}) for ${input.name}`
      : previewResult === null
        ? `anvil preview: no valid result for ${input.name}`
        : `anvil preview: ${formatObservedItemLabel(previewResult)} (cost=${repairCost ?? "unknown"} lvl, xp_lvl=${levelBefore ?? "unknown"})`
    : workstationCompleted && resultItem !== undefined && resultItem !== null
      ? `anvil ${request.expectedBlock}: ${input.name} -> ${formatObservedItemLabel(resultItem)}${repairCost !== null ? ` (${repairCost} lvl)` : ""}`
      : `anvil ${request.expectedBlock}: ${input.name}${request.rename === undefined ? "" : ` -> ${request.rename}`}${preCommitStopReason !== null ? ` (${preCommitStopReason})` : ""}`;
  const summary = `${baseSummary}${equipSummarySuffix}`;
  const destObservedAlready =
    equipFinalize !== null &&
    destinationRef !== undefined &&
    equipFinalize.observedEffects.some((effect) => effect.target === slotRefKey(destinationRef));
  return outcome({
    status: interrupted ? "unknown" : completed ? "completed" : "failed",
    sdkOutcome: interrupted ? "unknown" : "returned",
    observedOutcome: completed ? "confirmed" : cleanPreCommitRefusal ? "not_observed" : "unknown",
    stopReason: completed
      ? null
      : interrupted
        ? execution.abortCause() ?? "aborted"
        : workstationCompleted && equipFinalize !== null && !equipFinalize.allConfirmed
          ? "re_equip_failed"
          : preCommitStopReason ?? "anvil_unconfirmed",
    expectedEffects: Object.freeze(
      destinationRef === undefined
        ? []
        : [
            expectedSlotEffect(destinationRef, {
              rename: request.rename ?? null,
              input: input.name,
              expected: request.expectedResult ?? null,
            }),
          ]
    ),
    observedEffects: Object.freeze([
      ...(destinationRef === undefined || destObservedAlready
        ? []
        : [observedSlotEffect(destinationRef, finalResultItem, execution.now())]),
      ...(equipFinalize?.observedEffects ?? []),
      ...(levelBefore !== null && levelAfter !== null
        ? [
            Object.freeze({
              kind: "self.experience",
              target: "self",
              observed: { before: levelBefore, after: levelAfter },
              source: "readback" as const,
              observedAt: execution.now(),
            }),
          ]
        : []),
    ]),
    effectsKnown: completed || cleanPreCommitRefusal,
    attribution: completed ? "exact_target_effect" : cleanPreCommitRefusal ? "not_observed" : "unknown",
    evidenceRefs: Object.freeze([`window:${before.sessionId}:anvil`]),
    window: windowEvidenceAnvil,
    effectAccounting: Object.freeze({
      consumed: Object.freeze(
        !previewOnly && workstationCompleted
          ? deltas
              .filter(
                (entry) =>
                  (entry.delta ?? 0) < 0 && entry.item !== request.expectedResult?.name
              )
              .filter((entry) =>
                request.second === undefined ? entry.item !== input.name : true
              )
          : []
      ),
      produced: Object.freeze([]),
      moved: Object.freeze([]),
      transformed: Object.freeze(
        !previewOnly && workstationCompleted ? [change(input.name, input.count, input.count)] : []
      ),
      residual: Object.freeze(
        after.slots
          .filter((slot) => slot.slot < after.inventoryStart && slot.item !== null)
          .map((slot) =>
            change(slot.item?.name ?? "unknown", null, slot.item?.count ?? null)
          )
      ),
    }),
    diagnostics: diagnostics.length === 0 ? undefined : Object.freeze(diagnostics),
    summary,
  });
}

// ------------------------------------------------------------------ enchanting

function enchantmentAccepts(type: string): boolean {
  return type.startsWith("minecraft:enchant");
}

function didEnchantmentMutateItem(
  beforeItem: MinecraftObservedItem,
  current: MinecraftObservedItem | null | undefined
): boolean {
  if (current === undefined || current === null) return false;
  if ((current.enchants?.length ?? 0) > (beforeItem.enchants?.length ?? 0)) return true;
  if (current.name !== beforeItem.name) return true;
  if (current.nbtHash !== null && current.nbtHash !== beforeItem.nbtHash) return true;
  return false;
}

export async function executeEnchant(
  execution: MinecraftActionExecution,
  request: MinecraftEnchantActionRequest,
  context: MinecraftWindowContext
): Promise<MinecraftActionOutcome> {
  const bot = execution.bot;
  const previewOnly = request.previewOnly === true;
  if (!previewOnly) {
    if (request.option !== 0 && request.option !== 1 && request.option !== 2) {
      reject("invalid_input", "option must be 0, 1 or 2");
    }
    if (request.lapis === undefined) {
      reject("invalid_input", "lapis slot is required unless previewOnly is true");
    }
    if (request.destination === undefined) {
      reject("invalid_input", "destination slot is required unless previewOnly is true");
    }
    if (typeof bot.write !== "function") {
      reject("unsupported", "the transport cannot send the enchant packet");
    }
  }
  if (typeof bot.openEnchantmentTable !== "function") {
    reject("unsupported", "the transport cannot open an enchanting table");
  }
  const selectedOption = (request.option ?? 0) as 0 | 1 | 2;
  const lapisNeeded = (selectedOption + 1) as 1 | 2 | 3;
  if (!previewOnly) {
    validateContainerPlayerSlot(
      bot,
      request.lapis!,
      "slot_unavailable",
      "the lapis",
      "source",
      "an enchanting_table window"
    );
  }
  const enchantOpener = (block: unknown) =>
    bot.openEnchantmentTable?.(block) ??
    Promise.reject(new Error("openEnchantmentTable unavailable"));
  const enchantTarget: MinecraftContainerTarget = {
    position: request.position,
    expectedBlock: request.expectedBlock,
  };
  const enchantReserved: number[] = [];
  if (!previewOnly && request.lapis?.namespace === "player" && request.lapis.slot >= 9 && request.lapis.slot <= 44) {
    enchantReserved.push(request.lapis.slot);
  }
  const stageResult = await stageWorkstationEquipment({
    execution,
    context,
    stationLabel: "an enchanting_table window",
    openTarget: enchantTarget,
    opener: enchantOpener,
    sources: [
      {
        ref: request.item,
        role: "the enchanting item",
        emptyCode: "item_slot_empty",
        unavailableCode: "slot_unavailable",
        checkEnchantable: true,
      },
    ],
    destination: previewOnly ? undefined : request.destination,
    reservedSlots: enchantReserved,
    precheckClosed: !previewOnly
      ? () => {
          if (request.lapis?.namespace === "player") {
            const lapisHeld = readPlayerSlotFallback(bot, request.lapis);
            if (lapisHeld === null) {
              reject("lapis_slot_empty", "the lapis slot is empty");
            }
            if (lapisHeld !== undefined) {
              if (lapisHeld.name !== "lapis_lazuli") {
                reject("invalid_lapis", `expected lapis_lazuli, got ${lapisHeld.name}`);
              }
              if (lapisHeld.count < lapisNeeded) {
                reject(
                  "insufficient_lapis",
                  `option ${selectedOption} needs ${lapisNeeded} lapis_lazuli, slot holds ${lapisHeld.count}`
                );
              }
            }
          }
          if (
            request.destination?.namespace === "player" &&
            request.destination.slot >= 9 &&
            request.destination.slot <= 44
          ) {
            const destHeld = readPlayerSlotFallback(bot, request.destination);
            const sameAsItem =
              request.item.namespace === "player" && request.item.slot === request.destination.slot;
            const sameAsLapis =
              request.lapis?.namespace === "player" && request.lapis.slot === request.destination.slot;
            const lapisCount =
              sameAsLapis ? readPlayerSlotFallback(bot, request.lapis!)?.count : undefined;
            const itemCount =
              sameAsItem ? readPlayerSlotFallback(bot, request.item)?.count : undefined;
            const destWillClear =
              (sameAsItem && itemCount === 1) || (sameAsLapis && lapisCount === lapisNeeded);
            if (destHeld !== undefined && destHeld !== null && !destWillClear) {
              reject(
                "destination_mismatch",
                `the enchant destination slot holds ${destHeld.name} x${destHeld.count}; choose an empty slot or the item's own slot when count is 1`
              );
            }
          }
        }
      : undefined,
  });
  if (stageResult.kind === "failed") {
    return stageResult.outcome;
  }
  const equipmentPlan = stageResult.kind === "staged" ? stageResult.plan : null;
  const effectiveItemRef =
    equipmentPlan !== null && request.item.namespace === "player"
      ? (equipmentPlan.remappedRefs.get(request.item.slot) ?? request.item)
      : request.item;
  const effectiveDestinationRef =
    previewOnly || request.destination === undefined
      ? undefined
      : equipmentPlan?.equipDestination !== null && equipmentPlan?.equipDestination !== undefined
        ? { namespace: "player" as const, slot: equipmentPlan.equipDestination.workSlot }
        : request.destination;

  const openRes = await openStationWithEquipmentCleanup(
    execution,
    context,
    equipmentPlan,
    enchantTarget,
    enchantmentAccepts,
    enchantOpener
  );
  if (!openRes.ok) {
    return openRes.outcome;
  }
  const opened = openRes.opened;
  const transaction = opened.transaction;
  const initial = transaction.observe();
  if (initial.inventoryStart < 2) {
    return closeOpenedAndRestoreEquipment(
      execution,
      context,
      transaction.window,
      equipmentPlan,
      "unexpected_window",
      "the opened window is not an enchanting table"
    );
  }
  const itemIndex = transaction.resolve(effectiveItemRef);
  if (itemIndex === null) {
    return closeOpenedAndRestoreEquipment(
      execution,
      context,
      transaction.window,
      equipmentPlan,
      "slot_unavailable",
      describeUnaddressablePlayerSlot(bot, effectiveItemRef, "the enchanting item", "source", "an enchanting_table window")
    );
  }
  const item = transaction.itemAt(itemIndex);
  if (item === undefined || item === null) {
    return closeOpenedAndRestoreEquipment(
      execution,
      context,
      transaction.window,
      equipmentPlan,
      "item_slot_empty",
      request.item.namespace === "window"
        ? `the enchanting target (window:${request.item.slot}) is empty; pass a player inventory slot (player:9..44) or equipped slot (5..8, 45) so enchant.operate can stage the item`
        : "the enchanting target is empty"
    );
  }
  if ((item.enchants !== null && item.enchants.length > 0) || item.name === "enchanted_book") {
    return closeOpenedAndRestoreEquipment(
      execution,
      context,
      transaction.window,
      equipmentPlan,
      "item_already_enchanted",
      `${item.name} already has enchantments; an enchanting table only enchants unenchanted items (use anvil.operate to combine)`
    );
  }
  let lapisIndex: number | null = null;
  let lapis: MinecraftObservedItem | null = null;
  let destinationIndex: number | null = null;
  if (!previewOnly) {
    lapisIndex = transaction.resolve(request.lapis!);
    destinationIndex = transaction.resolve(effectiveDestinationRef!);
    if (lapisIndex === null) {
      return closeOpenedAndRestoreEquipment(
        execution,
        context,
        transaction.window,
        equipmentPlan,
        "slot_unavailable",
        describeUnaddressablePlayerSlot(bot, request.lapis!, "the lapis", "source", "an enchanting_table window")
      );
    }
    if (lapisIndex === itemIndex) {
      return closeOpenedAndRestoreEquipment(
        execution,
        context,
        transaction.window,
        equipmentPlan,
        "invalid_input",
        "item and lapis cannot reference the same slot"
      );
    }
    if (destinationIndex === null) {
      return closeOpenedAndRestoreEquipment(
        execution,
        context,
        transaction.window,
        equipmentPlan,
        "destination_slot_unavailable",
        describeUnaddressablePlayerSlot(bot, effectiveDestinationRef!, "the enchant destination", "destination", "an enchanting_table window")
      );
    }
    const lapisObserved = transaction.itemAt(lapisIndex);
    if (lapisObserved === undefined || lapisObserved === null) {
      return closeOpenedAndRestoreEquipment(
        execution,
        context,
        transaction.window,
        equipmentPlan,
        "lapis_slot_empty",
        "the lapis slot is empty"
      );
    }
    if (lapisObserved.name !== "lapis_lazuli") {
      return closeOpenedAndRestoreEquipment(
        execution,
        context,
        transaction.window,
        equipmentPlan,
        "invalid_lapis",
        `expected lapis_lazuli, got ${lapisObserved.name}`
      );
    }
    if (lapisObserved.count < lapisNeeded) {
      return closeOpenedAndRestoreEquipment(
        execution,
        context,
        transaction.window,
        equipmentPlan,
        "insufficient_lapis",
        `option ${selectedOption} needs ${lapisNeeded} lapis_lazuli, slot holds ${lapisObserved.count}`
      );
    }
    lapis = lapisObserved;
    // Enchanted output is a unique non-stacking item; destination must be empty or freed by staging.
    const existingDest = transaction.itemAt(destinationIndex);
    const destWillClear =
      (destinationIndex === itemIndex && item.count === 1) ||
      (destinationIndex === lapisIndex && lapis.count === lapisNeeded);
    if (existingDest !== undefined && existingDest !== null && !destWillClear) {
      return closeOpenedAndRestoreEquipment(
        execution,
        context,
        transaction.window,
        equipmentPlan,
        "destination_mismatch",
        `the enchant destination slot holds ${existingDest.name} x${existingDest.count}; choose an empty slot or the item's own slot when count is 1`
      );
    }
  }

  const levelBefore = xpLevelOf(bot);
  execution.markStarted();
  const before = transaction.observe();
  const diagnostics: string[] = [];
  let interrupted = false;
  let enchantObserved = false;
  let committed = false;
  let preCommitStopReason: string | null = null;
  let optionsSummary = "";
  let expectedEnchantMatched = request.expectedEnchantment === undefined;
  const tracker = attachEnchantingTableTracker(
    bot,
    transaction.window,
    initial.windowId,
    execution.now
  );
  try {
    tracker.resetForPlacement();
    // Enchanting table slot 0 accepts at most 1 item (important for stacked books).
    const moveTarget = await moveExact(transaction, execution, itemIndex, 0, 1, item, itemIndex);
    diagnostics.push(...moveTarget.diagnostics);
    if (moveTarget.interrupted) {
      interrupted = true;
    } else if (!moveTarget.verified) {
      preCommitStopReason = "staging_failed";
      diagnostics.push("failed to place 1 target item into enchanting slot 0");
    }
    if (!interrupted && preCommitStopReason === null && !previewOnly && lapisIndex !== null && lapis !== null) {
      const moveLapis = await moveExact(
        transaction,
        execution,
        lapisIndex,
        1,
        lapisNeeded,
        lapis,
        lapisIndex
      );
      diagnostics.push(...moveLapis.diagnostics);
      if (moveLapis.interrupted) {
        interrupted = true;
      } else if (!moveLapis.verified) {
        preCommitStopReason = "staging_failed";
        diagnostics.push("failed to place lapis_lazuli into enchanting slot 1");
      }
    }
    if (!interrupted && preCommitStopReason === null) {
      const ready = await waitForState(execution, () => tracker.isSettled(), 2000);
      const options = tracker.readOptions();
      optionsSummary = formatEnchantingOptionsSummary(options);
      if (tracker.hasOptionChannel()) {
        diagnostics.push(`table options: ${optionsSummary}`);
      } else if (!ready) {
        diagnostics.push("the enchanting options were not observed; the requested option is still sent");
      }

      if (previewOnly) {
        // Preview only: never send enchant_item; return slot 0 item cleanly below.
      } else if (tracker.hasOptionChannel()) {
        const allZero = options.every((opt) => opt.requiredLevel === 0);
        const chosen = options[selectedOption]!;
        if (allZero) {
          preCommitStopReason = "item_not_enchantable";
          diagnostics.push(
            `${item.name} produced no enchantable options (all 3 slots at level 0)`
          );
        } else if (chosen.requiredLevel !== null && chosen.requiredLevel <= 0) {
          preCommitStopReason = "option_unavailable";
          diagnostics.push(`option ${selectedOption} is unavailable (required level 0)`);
        } else if (
          chosen.requiredLevel !== null &&
          request.maxXpLevels !== undefined &&
          chosen.requiredLevel > request.maxXpLevels
        ) {
          preCommitStopReason = "xp_cost_exceeds_authorization";
          diagnostics.push(
            `option ${selectedOption} requires level ${chosen.requiredLevel} (spends ${lapisNeeded} levels + ${lapisNeeded} lapis), exceeding maxXpLevels=${request.maxXpLevels}`
          );
        } else if (
          chosen.requiredLevel !== null &&
          levelBefore !== null &&
          levelBefore < chosen.requiredLevel
        ) {
          preCommitStopReason = "insufficient_xp";
          diagnostics.push(
            `option ${selectedOption} requires level ${chosen.requiredLevel} and the player has ${levelBefore}`
          );
        }
      }

      if (!previewOnly && preCommitStopReason === null && destinationIndex !== null) {
        committed = true;
        const windowId = initial.windowId;
        execution.runSdk(() =>
          bot.write?.("enchant_item", buildEnchantItemPacket(windowId, selectedOption))
        );
        const changed = await waitForState(
          execution,
          () => didEnchantmentMutateItem(item, transaction.itemAt(0)),
          3000
        );
        enchantObserved = changed;
        if (!changed) {
          diagnostics.push("the enchanted item did not expose a changed enchantment/NBT readback");
        }
        const enchanted = transaction.itemAt(0);
        if (enchanted !== undefined && enchanted !== null) {
          if (changed && request.expectedEnchantment !== undefined) {
            const targetId = request.expectedEnchantment.trim().toLowerCase().replace(/^minecraft:/, "");
            const enchants = enchanted.enchants ?? [];
            expectedEnchantMatched = enchants.some((entry) =>
              entry.toLowerCase().replace(/^minecraft:/, "").includes(targetId)
            );
            if (!expectedEnchantMatched) {
              diagnostics.push(
                `expected enchantment "${request.expectedEnchantment}" was not found in readback (${(enchanted.enchantLabels ?? enchants).join(", ") || "none"})`
              );
            }
          }
          const targetSlot = changed ? destinationIndex : itemIndex;
          const destNow = transaction.itemAt(targetSlot);
          const canMoveOut =
            destNow === null ||
            (destNow !== undefined &&
              sameItemState(destNow, enchanted) &&
              destNow.count + enchanted.count <= 64);
          if (canMoveOut) {
            await transaction.click(0, 0, 0);
            await transaction.click(targetSlot, 0, 0);
          } else {
            diagnostics.push(
              `could not move slot 0 (${enchanted.name}) into slot ${targetSlot}; left in table for close return`
            );
          }
        }
      }
    }

    if (!interrupted && bot.currentWindow === transaction.window) {
      if (previewOnly || preCommitStopReason !== null || (committed && !enchantObserved)) {
        interrupted = await returnStagedSlots(
          transaction,
          execution,
          [
            { stationSlot: 0, returnIndex: itemIndex },
            { stationSlot: 1, returnIndex: lapisIndex },
          ],
          diagnostics
        );
      } else if (committed && lapisIndex !== null) {
        interrupted = await returnStagedSlots(
          transaction,
          execution,
          [{ stationSlot: 1, returnIndex: lapisIndex }],
          diagnostics
        );
      }
    }
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) {
      interrupted = true;
      await returnCursor(transaction, execution, destinationIndex ?? itemIndex);
    } else {
      throw error;
    }
  } finally {
    tracker.dispose();
  }
  const synced = interrupted ? false : await transaction.sync().catch(() => false);
  const after = transaction.observe();
  const levelAfter = xpLevelOf(bot);
  const destinationRef = request.destination;
  const destination = destinationIndex === null ? null : transaction.itemAt(destinationIndex);
  const slot0After = transaction.itemAt(0);
  const slot1After = transaction.itemAt(1);
  const cursorAfter = transaction.cursor();
  const stagedRestored = slot0After === null && slot1After === null && cursorAfter === null;
  const workstationCompleted = previewOnly
    ? !interrupted && preCommitStopReason === null && stagedRestored
    : !interrupted &&
      committed &&
      preCommitStopReason === null &&
      destination !== undefined &&
      destination !== null &&
      cursorAfter === null &&
      enchantObserved &&
      expectedEnchantMatched;
  if (levelBefore !== null && levelAfter !== null && levelAfter !== levelBefore) {
    diagnostics.push(`enchant XP cost: ${levelBefore - levelAfter} levels (${levelBefore} -> ${levelAfter})`);
  }
  const windowEvidenceEnchant = transaction.evidence(synced);
  if (cursorAfter === null) {
    await closeIfActive(execution, transaction.window);
  } else {
    diagnostics.push("the enchanting window was left open because the cursor holds items");
  }
  const equipFinalize =
    equipmentPlan === null
      ? null
      : await finalizeWorkstationEquipment(execution, context, equipmentPlan, {
          previewOnly,
          workstationSucceeded: workstationCompleted,
          interrupted,
          destinationRef,
        });
  if (equipFinalize !== null) {
    diagnostics.push(...equipFinalize.diagnostics);
  }
  const completed = workstationCompleted && (equipFinalize === null || equipFinalize.allConfirmed);
  const finalDestinationItem =
    equipmentPlan?.equipDestination !== null && equipmentPlan?.equipDestination !== undefined
      ? equipFinalize?.finalDestinationItem
      : destination;
  const cleanPreCommitRefusal =
    !interrupted &&
    !committed &&
    preCommitStopReason !== null &&
    stagedRestored &&
    (equipFinalize === null || equipFinalize.allConfirmed);
  const resultLabel =
    destination !== undefined && destination !== null
      ? formatObservedItemLabel(destination)
      : item.name;
  const equipSummarySuffix =
    equipFinalize === null
      ? ""
      : equipFinalize.unrestoredSummary !== null
        ? `; ${equipFinalize.unrestoredSummary}`
        : equipFinalize.reEquippedLabels.length > 0
          ? ` (re-equipped ${equipFinalize.reEquippedLabels.join(", ")})`
          : "";
  const baseSummary = previewOnly
    ? preCommitStopReason !== null
      ? `enchant preview failed (${preCommitStopReason}) for ${item.name}`
      : `enchant preview for ${item.name} (xp_lvl=${levelBefore ?? "unknown"}): ${optionsSummary || "options unavailable"}`
    : workstationCompleted
      ? `enchant option ${selectedOption} -> ${resultLabel}`
      : `enchant option ${selectedOption} on ${item.name}${preCommitStopReason !== null ? ` (${preCommitStopReason})` : ""}${optionsSummary ? `; ${optionsSummary}` : ""}`;
  const summary = `${baseSummary}${equipSummarySuffix}`;
  const destObservedAlready =
    equipFinalize !== null &&
    destinationRef !== undefined &&
    equipFinalize.observedEffects.some((effect) => effect.target === slotRefKey(destinationRef));
  return outcome({
    status: interrupted ? "unknown" : completed ? "completed" : "failed",
    sdkOutcome: interrupted ? "unknown" : "returned",
    observedOutcome: completed ? "confirmed" : cleanPreCommitRefusal ? "not_observed" : "unknown",
    stopReason: completed
      ? null
      : interrupted
        ? execution.abortCause() ?? "aborted"
        : workstationCompleted && equipFinalize !== null && !equipFinalize.allConfirmed
          ? "re_equip_failed"
          : preCommitStopReason ?? "enchant_unconfirmed",
    expectedEffects: Object.freeze(
      destinationRef === undefined
        ? []
        : [
            expectedSlotEffect(destinationRef, {
              option: selectedOption,
              enchantment: request.expectedEnchantment ?? null,
            }),
          ]
    ),
    observedEffects: Object.freeze([
      ...(destinationRef === undefined || destObservedAlready
        ? []
        : [observedSlotEffect(destinationRef, finalDestinationItem, execution.now())]),
      ...(equipFinalize?.observedEffects ?? []),
      ...(levelBefore !== null && levelAfter !== null
        ? [
            Object.freeze({
              kind: "self.experience",
              target: "self",
              observed: { before: levelBefore, after: levelAfter },
              source: "readback" as const,
              observedAt: execution.now(),
            }),
          ]
        : []),
    ]),
    effectsKnown: completed || cleanPreCommitRefusal,
    attribution: completed ? "exact_target_effect" : cleanPreCommitRefusal ? "not_observed" : "unknown",
    evidenceRefs: Object.freeze([`window:${before.sessionId}:enchant`]),
    window: windowEvidenceEnchant,
    effectAccounting: Object.freeze({
      consumed: Object.freeze(
        !previewOnly && workstationCompleted ? [change("lapis_lazuli", lapisNeeded, 0)] : []
      ),
      produced: Object.freeze([]),
      moved: Object.freeze([]),
      transformed: Object.freeze(
        !previewOnly && workstationCompleted && destination !== undefined && destination !== null
          ? [
              Object.freeze({
                item: destination.name,
                before: 1,
                after: 1,
                delta: 0,
              }),
            ]
          : []
      ),
      residual: Object.freeze(
        after.slots
          .filter((slot) => slot.slot < after.inventoryStart && slot.item !== null)
          .map((slot) =>
            change(slot.item?.name ?? "unknown", null, slot.item?.count ?? null)
          )
      ),
    }),
    diagnostics: diagnostics.length === 0 ? undefined : Object.freeze(diagnostics),
    summary,
  });
}

// ------------------------------------------------------------------ brewing

const BREWING_WINDOW_TYPES: ReadonlySet<string> = new Set([
  "minecraft:brewing_stand",
]);
const BREWING_BOTTLE_ITEMS: ReadonlySet<string> = new Set([
  "potion",
  "splash_potion",
  "lingering_potion",
  "glass_bottle",
]);
const NON_STACKABLE_BREWING_ITEMS: ReadonlySet<string> = new Set([
  "potion",
  "splash_potion",
  "lingering_potion",
]);
const BREWING_BOTTLE_SLOTS = [0, 1, 2] as const;
const BREWING_INGREDIENT_SLOT = 3;
const BREWING_FUEL_SLOT = 4;
const DEFAULT_BREWING_WAIT_MS = 25_000;
const MAX_BREWING_WAIT_MS = 60_000;
const MAX_BREWING_ACTION_TIMEOUT_MS = 120_000;
const BREW_STALL_DETECT_MS = 2_500;
const BREW_MULTI_BOTTLE_SETTLE_MS = 80;
const BREW_INSPECT_TELEMETRY_SETTLE_MS = 100;
const BREW_FUEL_ABSORB_SETTLE_MS = 400;

function formatBrewingItem(item: MinecraftObservedItem | null | undefined): string {
  if (item === undefined) return "unreadable";
  if (item === null) return "empty";
  const potionTag =
    typeof item.potion === "string" && item.potion.length > 0 ? `(${item.potion})` : "";
  return `${item.name}${potionTag} x${item.count}`;
}

function formatBrewingConstraint(constraint: MinecraftItemConstraint): string {
  const potionTag =
    typeof constraint.potion === "string" && constraint.potion.trim().length > 0
      ? `(${constraint.potion.replace(/^minecraft:/, "").trim()})`
      : "";
  const countTag = constraint.count === undefined ? "" : ` x${constraint.count}`;
  return `${constraint.name}${potionTag}${countTag}`;
}

function formatBrewingState(
  bottles: readonly (MinecraftObservedItem | null | undefined)[],
  ingredient: MinecraftObservedItem | null | undefined,
  fuelSlot: MinecraftObservedItem | null | undefined,
  brewTime: number | null,
  fuelCharges: number | null
): string {
  const bottleText = BREWING_BOTTLE_SLOTS.map(
    (slot) => `w${slot}=${formatBrewingItem(bottles[slot])}`
  ).join(", ");
  const parts = [
    `bottles: ${bottleText}`,
    `ingredient: ${formatBrewingItem(ingredient)}`,
    `fuelSlot: ${formatBrewingItem(fuelSlot)}`,
  ];
  if (fuelCharges !== null) parts.push(`fuel: ${fuelCharges}/20`);
  if (brewTime !== null) parts.push(`brewTime: ${brewTime}/400`);
  return parts.join("; ");
}

function maxStackForBrewingItem(bot: MinecraftActionBotView, itemName: string): number {
  if (NON_STACKABLE_BREWING_ITEMS.has(itemName)) return 1;
  const registry = isRecord(bot.registry) ? bot.registry : null;
  const itemsByName = registry !== null && isRecord(registry.itemsByName) ? registry.itemsByName : null;
  const entry = itemsByName !== null && isRecord(itemsByName[itemName]) ? itemsByName[itemName] : null;
  const stackSize = entry === null ? null : finiteNumber(entry.stackSize);
  return stackSize !== null && Number.isInteger(stackSize) && stackSize >= 1 ? stackSize : 64;
}

function brewingSlotFingerprint(item: MinecraftObservedItem | null | undefined): string {
  if (item === undefined) return "undefined";
  if (item === null) return "null";
  return `${item.name}|${item.potion ?? ""}|${item.nbtHash ?? ""}|${item.count}`;
}

function isBottleSlotIndex(slot: number | undefined): slot is 0 | 1 | 2 {
  return slot === 0 || slot === 1 || slot === 2;
}

export function defaultBrewingActionTimeoutMs(request: MinecraftBrewingActionRequest): number {
  const budget = request.steps.reduce((sum, step) => {
    if (step.kind !== "wait_brew") return sum;
    return sum + (step.timeoutMs ?? DEFAULT_BREWING_WAIT_MS);
  }, 5_000);
  return Math.min(MAX_BREWING_ACTION_TIMEOUT_MS, Math.max(DEFAULT_BREWING_WAIT_MS, budget));
}

export async function executeBrewing(
  execution: MinecraftActionExecution,
  request: MinecraftBrewingActionRequest,
  context: MinecraftWindowContext,
  recordFact?: MinecraftContainerFactSink
): Promise<MinecraftActionOutcome> {
  const expectedBlock = request.expectedBlock ?? "brewing_stand";
  if (expectedBlock !== "brewing_stand") {
    reject("invalid_input", "expectedBlock must be brewing_stand");
  }
  if (request.steps.length === 0) {
    reject("invalid_input", "at least one brewing step is required");
  }
  for (const step of request.steps) {
    if (step.kind === "wait_brew") {
      if (
        step.timeoutMs !== undefined &&
        (!Number.isInteger(step.timeoutMs) ||
          step.timeoutMs < 1 ||
          step.timeoutMs > MAX_BREWING_WAIT_MS)
      ) {
        reject("invalid_input", `wait_brew timeoutMs must be between 1 and ${MAX_BREWING_WAIT_MS}`);
      }
      if (step.slot !== undefined && !isBottleSlotIndex(step.slot)) {
        reject("invalid_input", "wait_brew slot must be 0, 1, or 2");
      }
    } else if (step.kind === "put_bottle" || step.kind === "take_bottle") {
      if (step.slot !== undefined && !isBottleSlotIndex(step.slot)) {
        reject("invalid_input", `${step.kind} slot must be 0, 1, or 2`);
      }
    } else if (step.kind === "put_fuel" || step.kind === "put_ingredient") {
      if (!Number.isInteger(step.count) || step.count < 1 || step.count > 64) {
        reject("invalid_input", `${step.kind} count must be an integer between 1 and 64`);
      }
    } else if (step.kind === "take_ingredient" || step.kind === "take_fuel") {
      if (
        step.count !== undefined &&
        (!Number.isInteger(step.count) || step.count < 1 || step.count > 64)
      ) {
        reject("invalid_input", `${step.kind} count must be an integer between 1 and 64`);
      }
    }
  }

  const bot = execution.bot;
  const tracker = attachBrewingStandTracker(bot);
  let opened: Awaited<ReturnType<typeof openContainer>>;
  try {
    opened = await openContainer(
      execution,
      context,
      { position: request.position, expectedBlock },
      (type) => BREWING_WINDOW_TYPES.has(type)
    );
  } catch (error) {
    tracker.dispose();
    throw error;
  }

  const transaction = opened.transaction;
  try {
    const initial = transaction.observe();
    tracker.bindWindow(transaction.window, initial.windowId);
    if (initial.inventoryStart < 5) {
      if (request.closeContainer !== false && transaction.cursor() === null) {
        await closeIfActive(execution, transaction.window).catch(() => false);
      }
      reject("unexpected_window", "the opened window does not look like a brewing_stand");
    }
    recordBoundContainerFact(recordFact, opened.binding, initial, context);

    const bottleRefs: readonly MinecraftWindowSlotRef[] = BREWING_BOTTLE_SLOTS.map((slot) => ({
      namespace: "window",
      slot,
    }));
    const ingredientRef: MinecraftWindowSlotRef = {
      namespace: "window",
      slot: BREWING_INGREDIENT_SLOT,
    };
    const fuelRef: MinecraftWindowSlotRef = {
      namespace: "window",
      slot: BREWING_FUEL_SLOT,
    };

    execution.markStarted();
    const before = transaction.observe();
    const diagnostics: string[] = [];
    let interrupted = false;
    let failedStep: string | null = null;
    let failedMessage: string | null = null;
    const stopAtStep = (code: string, message: string): void => {
      failedStep = code;
      failedMessage = message;
      diagnostics.push(message);
    };
    let loadedInCall = false;

    const resolvePlayerSource = (
      explicit: MinecraftWindowSlotRef | undefined,
      constraint: MinecraftItemConstraint,
      minCount: number
    ): number | null => {
      if (explicit !== undefined) {
        const resolved = transaction.resolve(explicit);
        if (resolved === null) {
          stopAtStep(
            "source_slot_unavailable",
            describeUnaddressablePlayerSlot(
              execution.bot,
              explicit,
              "the brewing source",
              "source",
              "a brewing_stand window"
            )
          );
        }
        return resolved;
      }
      const snap = transaction.observe();
      let bestIndex: number | null = null;
      let fallbackIndex: number | null = null;
      for (const entry of snap.playerSlots) {
        if (entry.slot < 9 || entry.slot > 44 || entry.item === null) continue;
        if (!itemMatchesConstraint(entry.item, constraint)) continue;
        const idx = transaction.resolve({ namespace: "player", slot: entry.slot });
        if (idx === null) continue;
        if (entry.item.count >= minCount) {
          bestIndex = idx;
          break;
        }
        if (fallbackIndex === null) fallbackIndex = idx;
      }
      const selected = bestIndex ?? fallbackIndex;
      if (selected === null) {
        stopAtStep(
          "source_slot_empty",
          `no player inventory slot (9..44) holds ${formatBrewingConstraint(constraint)}`
        );
      }
      return selected;
    };

    const resolvePlayerDestination = (
      explicit: MinecraftWindowSlotRef | undefined,
      held: MinecraftObservedItem,
      takeCount: number,
      slotLabel: string
    ): number | null => {
      const maxStack = maxStackForBrewingItem(bot, held.name);
      let destinationIndex: number | null;
      if (explicit !== undefined) {
        destinationIndex = transaction.resolve(explicit);
        if (destinationIndex === null) {
          stopAtStep(
            "slot_unavailable",
            describeUnaddressablePlayerSlot(
              execution.bot,
              explicit,
              `the ${slotLabel} destination`,
              "destination",
              "a brewing_stand window"
            )
          );
          return null;
        }
      } else {
        const snap = transaction.observe();
        let chosen: number | null = null;
        for (const entry of snap.playerSlots) {
          if (entry.slot < 9 || entry.slot > 44) continue;
          const idx = transaction.resolve({ namespace: "player", slot: entry.slot });
          if (idx === null) continue;
          if (
            entry.item !== null &&
            sameItemState(entry.item, held) &&
            entry.item.count + takeCount <= maxStack
          ) {
            chosen = idx;
            break;
          }
          if (entry.item === null && chosen === null) {
            chosen = idx;
          }
        }
        destinationIndex = chosen;
        if (destinationIndex === null) {
          stopAtStep(
            "destination_capacity",
            maxStack === 1
              ? `no empty player slot (9..44) can hold non-stackable ${formatBrewingItem(held)}`
              : `no empty or stackable player slot (9..44) can hold the brewing_stand ${slotLabel}`
          );
          return null;
        }
      }
      const destination = transaction.itemAt(destinationIndex);
      if (destination !== undefined && destination !== null && !sameItemState(destination, held)) {
        stopAtStep(
          "destination_mismatch",
          `the brewing_stand ${slotLabel} destination holds ${formatBrewingItem(destination)}`
        );
        return null;
      }
      if (
        destination !== undefined &&
        destination !== null &&
        destination.count + takeCount > maxStack
      ) {
        stopAtStep(
          "destination_capacity",
          maxStack === 1
            ? `the brewing_stand ${slotLabel} destination already holds non-stackable ${formatBrewingItem(destination)}`
            : `the brewing_stand ${slotLabel} destination is full`
        );
        return null;
      }
      return destinationIndex;
    };

    try {
      for (const step of request.steps) {
        if (step.kind === "inspect") {
          if (!tracker.hasTelemetry() && tracker.isListening()) {
            await waitForState(
              execution,
              () => tracker.hasTelemetry(),
              BREW_INSPECT_TELEMETRY_SETTLE_MS
            );
            if (execution.signal.aborted) {
              interrupted = true;
              break;
            }
          }
          continue;
        }

        if (step.kind === "put_fuel" || step.kind === "put_ingredient") {
          const isFuel = step.kind === "put_fuel";
          const slotIndex = isFuel ? BREWING_FUEL_SLOT : BREWING_INGREDIENT_SLOT;
          const slotLabel = isFuel ? "fuel" : "ingredient";
          if (isFuel && step.item.name !== "blaze_powder") {
            stopAtStep(
              "invalid_fuel_item",
              `brewing_stand fuel slot (window:${BREWING_FUEL_SLOT}) only accepts blaze_powder, got ${step.item.name}`
            );
            break;
          }
          const stackConstraint =
            step.item.count !== undefined && step.item.count === step.count
              ? { ...step.item, count: undefined }
              : step.item;
          const sourceIndex = resolvePlayerSource(step.source, stackConstraint, step.count);
          if (sourceIndex === null) break;
          const item = transaction.itemAt(sourceIndex);
          if (item === undefined || item === null) {
            stopAtStep("source_slot_empty", `the brewing ${slotLabel} source is empty`);
            break;
          }
          if (!itemMatchesConstraint(item, stackConstraint)) {
            const omitHint =
              step.source === undefined
                ? ""
                : " (omit source to select any matching player slot)";
            stopAtStep(
              "source_item_mismatch",
              `the brewing source slot holds ${formatBrewingItem(item)}, expected ${formatBrewingConstraint(stackConstraint)}${omitHint}`
            );
            break;
          }
          if (isFuel && item.name !== "blaze_powder") {
            stopAtStep(
              "invalid_fuel_item",
              `brewing_stand fuel slot (window:${BREWING_FUEL_SLOT}) only accepts blaze_powder, got ${item.name}`
            );
            break;
          }
          if (step.count > item.count) {
            stopAtStep(
              "insufficient_item",
              `the brewing source holds ${item.count}x ${item.name}, fewer than requested ${step.count}`
            );
            break;
          }
          const destinationIndex = transaction.resolve({ namespace: "window", slot: slotIndex });
          const destination =
            destinationIndex === null ? undefined : transaction.itemAt(destinationIndex);
          if (destinationIndex === null || destination === undefined) {
            stopAtStep(
              "brewing_slot_unreadable",
              `the brewing_stand ${slotLabel} slot (window:${slotIndex}) cannot be read`
            );
            break;
          }
          const maxStack = maxStackForBrewingItem(bot, item.name);
          if (destination !== null) {
            if (!sameItemState(destination, item)) {
              const takeKind = isFuel ? "take_fuel" : "take_ingredient";
              stopAtStep(
                "brewing_slot_occupied",
                `the brewing_stand ${slotLabel} slot (window:${slotIndex}) already holds ${formatBrewingItem(destination)}; clear it first with { kind: "${takeKind}" }`
              );
              break;
            }
            if (destination.count + step.count > maxStack) {
              stopAtStep(
                "brewing_slot_full",
                `the brewing_stand ${slotLabel} slot (window:${slotIndex}) cannot fit the requested count`
              );
              break;
            }
          }
          const sourceCountBefore = item.count;
          const destBeforeCount = destination?.count ?? 0;
          const fuelBefore = isFuel ? tracker.fuel() : null;
          const moved = await moveExact(
            transaction,
            execution,
            sourceIndex,
            destinationIndex,
            step.count,
            item,
            sourceIndex
          );
          if (moved.interrupted) {
            interrupted = true;
            break;
          }
          let confirmed = moved.verified && moved.moved === step.count && transaction.cursor() === null;
          if (!confirmed && isFuel && transaction.cursor() === null) {
            // When internal blaze fuel is 0, the server can immediately consume 1 blaze_powder
            // from window:4 and bump craft_progress_bar property 1 from 0 to 20.
            const sourceAfter = transaction.itemAt(sourceIndex);
            const destAfter = transaction.itemAt(destinationIndex);
            const sourceDecreased =
              sourceCountBefore === step.count
                ? sourceAfter === null
                : sourceAfter !== null &&
                  sourceAfter !== undefined &&
                  sameItemState(sourceAfter, item) &&
                  sourceAfter.count === sourceCountBefore - step.count;
            const destCountAfter = destAfter === null ? 0 : (destAfter?.count ?? -1);
            const destMatchesAbsorbedOne =
              destCountAfter === destBeforeCount + step.count - 1 &&
              (destAfter === null || (destAfter !== undefined && sameItemState(destAfter, item)));
            if (sourceDecreased && destMatchesAbsorbedOne) {
              const fuelIncreased = await waitForState(
                execution,
                () => {
                  const fuelNow = tracker.fuel();
                  return fuelNow !== null && (fuelBefore === null ? fuelNow > 0 : fuelNow > fuelBefore);
                },
                BREW_FUEL_ABSORB_SETTLE_MS
              );
              if (execution.signal.aborted) {
                interrupted = true;
                break;
              }
              if (fuelIncreased) {
                confirmed = true;
                diagnostics.push(
                  `1x blaze_powder was immediately absorbed into the brewing_stand fuel bar (fuel=${tracker.fuel()}/20)`
                );
              }
            }
          }
          if (!confirmed) {
            const cursorResidue = transaction.cursor();
            const residueNote =
              cursorResidue === undefined
                ? "cursor unreadable"
                : cursorResidue === null
                  ? `${slotLabel} transfer did not match requested count`
                  : `cursor still holds ${describeCursor(cursorResidue)}`;
            stopAtStep(
              "brewing_transfer_unconfirmed",
              `brewing_stand ${step.kind} was not confirmed (${residueNote})`
            );
            break;
          }
          loadedInCall = true;
        } else if (step.kind === "put_bottle") {
          if (!BREWING_BOTTLE_ITEMS.has(step.item.name)) {
            stopAtStep(
              "invalid_bottle_item",
              `brewing_stand bottle slots (window:0..2) only accept potion, splash_potion, lingering_potion, or glass_bottle, got ${step.item.name}`
            );
            break;
          }
          const stackConstraint =
            step.item.count === 1 ? { ...step.item, count: undefined } : step.item;
          let targetSlot: 0 | 1 | 2 | null = null;
          if (step.slot !== undefined) {
            const existing = transaction.itemAt(step.slot);
            if (existing === undefined) {
              stopAtStep(
                "brewing_slot_unreadable",
                `the brewing_stand bottle slot (window:${step.slot}) cannot be read`
              );
              break;
            }
            if (existing !== null) {
              stopAtStep(
                "brewing_slot_occupied",
                `the brewing_stand bottle slot (window:${step.slot}) already holds ${formatBrewingItem(existing)}; clear it first with { kind: "take_bottle", slot: ${step.slot} }`
              );
              break;
            }
            targetSlot = step.slot;
          } else {
            let anyReadable = false;
            for (const candidate of BREWING_BOTTLE_SLOTS) {
              const existing = transaction.itemAt(candidate);
              if (existing !== undefined) anyReadable = true;
              if (existing === null) {
                targetSlot = candidate;
                break;
              }
            }
            if (targetSlot === null) {
              stopAtStep(
                anyReadable ? "brewing_bottles_full" : "brewing_slot_unreadable",
                anyReadable
                  ? 'all brewing_stand bottle slots (window:0..2) are occupied; take a bottle first with { kind: "take_bottle" }'
                  : "brewing_stand bottle slots (window:0..2) cannot be read"
              );
              break;
            }
          }
          const sourceIndex = resolvePlayerSource(step.source, stackConstraint, 1);
          if (sourceIndex === null) break;
          const item = transaction.itemAt(sourceIndex);
          if (item === undefined || item === null) {
            stopAtStep("source_slot_empty", "the brewing bottle source is empty");
            break;
          }
          if (!itemMatchesConstraint(item, stackConstraint)) {
            const omitHint =
              step.source === undefined
                ? ""
                : " (omit source to select any matching player slot)";
            stopAtStep(
              "source_item_mismatch",
              `the brewing source slot holds ${formatBrewingItem(item)}, expected ${formatBrewingConstraint(stackConstraint)}${omitHint}`
            );
            break;
          }
          if (!BREWING_BOTTLE_ITEMS.has(item.name)) {
            stopAtStep(
              "invalid_bottle_item",
              `brewing_stand bottle slots (window:0..2) only accept potion, splash_potion, lingering_potion, or glass_bottle, got ${item.name}`
            );
            break;
          }
          const destinationIndex = transaction.resolve({ namespace: "window", slot: targetSlot });
          if (destinationIndex === null) {
            stopAtStep(
              "brewing_slot_unreadable",
              `the brewing_stand bottle slot (window:${targetSlot}) is not addressable`
            );
            break;
          }
          const moved = await moveExact(
            transaction,
            execution,
            sourceIndex,
            destinationIndex,
            1,
            item,
            sourceIndex
          );
          if (moved.interrupted) {
            interrupted = true;
            break;
          }
          const cursorResidue = transaction.cursor();
          if (!moved.verified || moved.moved !== 1 || cursorResidue !== null) {
            const residueNote =
              cursorResidue === undefined
                ? "cursor unreadable"
                : cursorResidue === null
                  ? "bottle transfer did not confirm"
                  : `cursor still holds ${describeCursor(cursorResidue)}`;
            stopAtStep(
              "brewing_transfer_unconfirmed",
              `brewing_stand put_bottle into window:${targetSlot} was not confirmed (${residueNote})`
            );
            break;
          }
          loadedInCall = true;
        } else if (step.kind === "wait_brew") {
          const waitTimeout = step.timeoutMs ?? DEFAULT_BREWING_WAIT_MS;
          const targetSlots: readonly (0 | 1 | 2)[] =
            step.slot !== undefined ? [step.slot] : BREWING_BOTTLE_SLOTS;
          const beforeFingerprints = new Map<0 | 1 | 2, string>(
            targetSlots.map((slot) => [slot, brewingSlotFingerprint(transaction.itemAt(slot))])
          );
          const initialOccupiedTargets = targetSlots.filter((slot) => {
            const existing = transaction.itemAt(slot);
            return existing !== null && existing !== undefined;
          });
          const ingredientBefore = transaction.itemAt(BREWING_INGREDIENT_SLOT);
          const initialBrewTime = tracker.brewTime();
          const alreadyMatchedBeforeWait =
            !loadedInCall &&
            step.item !== undefined &&
            (initialBrewTime === null || initialBrewTime === 0) &&
            targetSlots.some((slot) =>
              itemMatchesConstraint(transaction.itemAt(slot) ?? null, step.item!)
            );
          if (alreadyMatchedBeforeWait) {
            continue;
          }

          const waitStartedAt = execution.now();
          let lastActiveAt = waitStartedAt;
          let sawActiveBrew = initialBrewTime !== null && initialBrewTime > 0;
          let lastObservedBrewTime = initialBrewTime;
          let firstChangeAt: number | null = null;
          let ingredientDoneAt: number | null = null;

          const ready = await waitForState(
            execution,
            () => {
              const now = execution.now();
              const currentBottles = BREWING_BOTTLE_SLOTS.map((slot) => transaction.itemAt(slot));
              const currentIngredient = transaction.itemAt(BREWING_INGREDIENT_SLOT);
              const currentFuelSlot = transaction.itemAt(BREWING_FUEL_SLOT);
              const brewTime = tracker.brewTime();
              const fuel = tracker.fuel();
              if (brewTime !== null && brewTime > 0) sawActiveBrew = true;

              const anyTargetChanged = targetSlots.some(
                (slot) =>
                  brewingSlotFingerprint(currentBottles[slot]) !== beforeFingerprints.get(slot)
              );
              const allOccupiedTargetsChanged =
                initialOccupiedTargets.length > 0 &&
                initialOccupiedTargets.every(
                  (slot) =>
                    brewingSlotFingerprint(currentBottles[slot]) !== beforeFingerprints.get(slot)
                );
              const ingredientConsumed =
                ingredientBefore !== null &&
                ingredientBefore !== undefined &&
                (currentIngredient === null ||
                  (currentIngredient !== undefined &&
                    (currentIngredient.name !== ingredientBefore.name ||
                      currentIngredient.count < ingredientBefore.count)));
              const matchingTarget =
                step.item === undefined
                  ? targetSlots.some(
                      (slot) => currentBottles[slot] !== null && currentBottles[slot] !== undefined
                    )
                  : targetSlots.some((slot) =>
                      itemMatchesConstraint(currentBottles[slot] ?? null, step.item!)
                    );

              if (anyTargetChanged) {
                firstChangeAt ??= now;
                const settled =
                  allOccupiedTargetsChanged || now - firstChangeAt >= BREW_MULTI_BOTTLE_SETTLE_MS;
                if (settled) {
                  if (step.item !== undefined && !matchingTarget) {
                    const stateText = formatBrewingState(
                      currentBottles,
                      currentIngredient,
                      currentFuelSlot,
                      brewTime,
                      fuel
                    );
                    stopAtStep(
                      "brewing_result_mismatch",
                      `brewing finished, but bottle slots do not match expected ${formatBrewingConstraint(step.item)} (${stateText})`
                    );
                    return true;
                  }
                  return true;
                }
              } else if (sawActiveBrew && brewTime === 0 && ingredientConsumed) {
                ingredientDoneAt ??= now;
                if (now - ingredientDoneAt >= BREW_MULTI_BOTTLE_SETTLE_MS) {
                  if (step.item !== undefined && !matchingTarget) {
                    const stateText = formatBrewingState(
                      currentBottles,
                      currentIngredient,
                      currentFuelSlot,
                      brewTime,
                      fuel
                    );
                    stopAtStep(
                      "brewing_result_mismatch",
                      `brewing finished, but bottle slots do not match expected ${formatBrewingConstraint(step.item)} (${stateText})`
                    );
                    return true;
                  }
                  return true;
                }
              }

              const brewTimeChanged =
                lastObservedBrewTime !== null &&
                brewTime !== null &&
                brewTime !== lastObservedBrewTime;
              lastObservedBrewTime = brewTime;
              const activelyBrewing =
                (brewTime !== null && brewTime > 0) ||
                anyTargetChanged ||
                ingredientConsumed ||
                brewTimeChanged;
              if (activelyBrewing) {
                lastActiveAt = now;
                return false;
              }

              const slotsAllReadable =
                targetSlots.every((slot) => currentBottles[slot] !== undefined) &&
                currentIngredient !== undefined &&
                currentFuelSlot !== undefined;
              if (
                slotsAllReadable &&
                transaction.isActive() &&
                waitTimeout > BREW_STALL_DETECT_MS &&
                now - lastActiveAt >= BREW_STALL_DETECT_MS
              ) {
                const stalledMs = now - lastActiveAt;
                const stateText = formatBrewingState(
                  currentBottles,
                  currentIngredient,
                  currentFuelSlot,
                  brewTime,
                  fuel
                );
                if (targetSlots.every((slot) => currentBottles[slot] === null)) {
                  stopAtStep(
                    "brewing_bottles_empty",
                    `brewing_stand bottle slots are empty — nothing to brew after ${stalledMs}ms (${stateText})`
                  );
                  return true;
                }
                if (currentIngredient === null) {
                  stopAtStep(
                    "brewing_ingredient_empty",
                    `brewing_stand ingredient slot (window:${BREWING_INGREDIENT_SLOT}) is empty after ${stalledMs}ms (${stateText}); add an ingredient with { kind: "put_ingredient" }`
                  );
                  return true;
                }
                if (
                  tracker.hasTelemetry() &&
                  currentFuelSlot === null &&
                  (fuel === null || fuel <= 0)
                ) {
                  stopAtStep(
                    "brewing_no_fuel",
                    `brewing_stand has no blaze fuel (fuel=${fuel ?? 0}/20, window:${BREWING_FUEL_SLOT} empty) after ${stalledMs}ms (${stateText}); add blaze_powder with { kind: "put_fuel" }`
                  );
                  return true;
                }
                if (tracker.hasTelemetry()) {
                  stopAtStep(
                    "brewing_not_progressing",
                    `brewing_stand made no brewing progress for ${stalledMs}ms (${stateText}); the ingredient/bottle combination may not be a valid Minecraft brewing recipe`
                  );
                  return true;
                }
              }
              return false;
            },
            waitTimeout
          );
          if (failedStep !== null) break;
          if (execution.signal.aborted) {
            interrupted = true;
            break;
          }
          if (!ready) {
            const currentBottles = BREWING_BOTTLE_SLOTS.map((slot) => transaction.itemAt(slot));
            const stateText = formatBrewingState(
              currentBottles,
              transaction.itemAt(BREWING_INGREDIENT_SLOT),
              transaction.itemAt(BREWING_FUEL_SLOT),
              tracker.brewTime(),
              tracker.fuel()
            );
            stopAtStep(
              "brewing_timeout",
              `timed out waiting for brewing_stand after ${waitTimeout}ms (${stateText}); one Minecraft brew cycle takes 20s (400 ticks)`
            );
            break;
          }
        } else if (step.kind === "take_bottle") {
          const stackConstraint =
            step.item !== undefined && step.item.count === 1
              ? { ...step.item, count: undefined }
              : step.item;
          let selectedSlot: 0 | 1 | 2 | null = null;
          if (step.slot !== undefined) {
            const held = transaction.itemAt(step.slot);
            if (held === undefined || held === null) {
              stopAtStep(
                "brewing_bottle_empty",
                `brewing_stand bottle slot (window:${step.slot}) is empty`
              );
              break;
            }
            if (stackConstraint !== undefined && !itemMatchesConstraint(held, stackConstraint)) {
              stopAtStep(
                "brewing_bottle_mismatch",
                `brewing_stand bottle slot (window:${step.slot}) holds ${formatBrewingItem(held)}, expected ${formatBrewingConstraint(stackConstraint)}`
              );
              break;
            }
            selectedSlot = step.slot;
          } else {
            let anyOccupied = false;
            for (const candidate of BREWING_BOTTLE_SLOTS) {
              const held = transaction.itemAt(candidate);
              if (held === undefined || held === null) continue;
              anyOccupied = true;
              if (stackConstraint === undefined || itemMatchesConstraint(held, stackConstraint)) {
                selectedSlot = candidate;
                break;
              }
            }
            if (selectedSlot === null) {
              if (!anyOccupied) {
                stopAtStep(
                  "brewing_bottle_empty",
                  "brewing_stand bottle slots (window:0..2) are empty"
                );
              } else {
                const observedText = BREWING_BOTTLE_SLOTS.map(
                  (slot) => `w${slot}=${formatBrewingItem(transaction.itemAt(slot))}`
                ).join(", ");
                stopAtStep(
                  "brewing_bottle_mismatch",
                  `no brewing_stand bottle slot matches ${formatBrewingConstraint(stackConstraint!)} (${observedText})`
                );
              }
              break;
            }
          }
          const sourceIndex = transaction.resolve({ namespace: "window", slot: selectedSlot });
          if (sourceIndex === null) {
            stopAtStep(
              "slot_unavailable",
              `the brewing_stand bottle slot (window:${selectedSlot}) is not addressable`
            );
            break;
          }
          const held = transaction.itemAt(sourceIndex);
          if (held === undefined || held === null) {
            stopAtStep(
              "brewing_bottle_empty",
              `brewing_stand bottle slot (window:${selectedSlot}) is empty`
            );
            break;
          }
          const takeCount = held.count;
          const destinationIndex = resolvePlayerDestination(
            step.destination,
            held,
            takeCount,
            "bottle"
          );
          if (destinationIndex === null) break;
          const moved = await moveExact(
            transaction,
            execution,
            sourceIndex,
            destinationIndex,
            takeCount,
            held,
            sourceIndex
          );
          if (moved.interrupted) {
            interrupted = true;
            break;
          }
          const cursorResidue = transaction.cursor();
          if (!moved.verified || moved.moved !== takeCount || cursorResidue !== null) {
            const residueNote =
              cursorResidue === undefined
                ? "cursor unreadable"
                : cursorResidue === null
                  ? "bottle withdrawal did not confirm"
                  : `cursor still holds ${describeCursor(cursorResidue)}`;
            stopAtStep(
              "brewing_transfer_unconfirmed",
              `brewing_stand take_bottle from window:${selectedSlot} was not confirmed (${residueNote})`
            );
            break;
          }
        } else if (step.kind === "take_ingredient" || step.kind === "take_fuel") {
          const isFuel = step.kind === "take_fuel";
          const slotIndex = isFuel ? BREWING_FUEL_SLOT : BREWING_INGREDIENT_SLOT;
          const slotLabel = isFuel ? "fuel" : "ingredient";
          const emptyCode = isFuel ? "brewing_fuel_empty" : "brewing_ingredient_empty";
          const mismatchCode = isFuel ? "brewing_fuel_mismatch" : "brewing_ingredient_mismatch";
          const sourceIndex = transaction.resolve({ namespace: "window", slot: slotIndex });
          if (sourceIndex === null) {
            stopAtStep(
              "slot_unavailable",
              `the brewing_stand ${slotLabel} slot (window:${slotIndex}) is not addressable`
            );
            break;
          }
          const held = transaction.itemAt(sourceIndex);
          if (held === undefined || held === null) {
            stopAtStep(emptyCode, `the brewing_stand ${slotLabel} slot (window:${slotIndex}) is empty`);
            break;
          }
          const stackConstraint =
            step.item !== undefined &&
            step.item.count !== undefined &&
            step.count !== undefined &&
            step.item.count === step.count
              ? { ...step.item, count: undefined }
              : step.item;
          if (stackConstraint !== undefined && !itemMatchesConstraint(held, stackConstraint)) {
            stopAtStep(
              mismatchCode,
              `the brewing_stand ${slotLabel} slot holds ${formatBrewingItem(held)}, expected ${formatBrewingConstraint(stackConstraint)}`
            );
            break;
          }
          const takeCount = step.count ?? held.count;
          if (takeCount > held.count) {
            stopAtStep(
              "insufficient_item",
              `brewing_stand ${slotLabel} slot holds ${held.name} x${held.count}, fewer than requested ${takeCount} (omit count or pass count: ${held.count} to take the full stack)`
            );
            break;
          }
          const destinationIndex = resolvePlayerDestination(
            step.destination,
            held,
            takeCount,
            slotLabel
          );
          if (destinationIndex === null) break;
          const moved = await moveExact(
            transaction,
            execution,
            sourceIndex,
            destinationIndex,
            takeCount,
            held,
            sourceIndex
          );
          if (moved.interrupted) {
            interrupted = true;
            break;
          }
          const cursorResidue = transaction.cursor();
          if (!moved.verified || moved.moved !== takeCount || cursorResidue !== null) {
            const residueNote =
              cursorResidue === undefined
                ? "cursor unreadable"
                : cursorResidue === null
                  ? `${slotLabel} withdrawal did not confirm`
                  : `cursor still holds ${describeCursor(cursorResidue)}`;
            stopAtStep(
              "brewing_transfer_unconfirmed",
              `brewing_stand ${step.kind} was not confirmed (${residueNote})`
            );
            break;
          }
        }
      }
    } catch (error) {
      if (error instanceof MinecraftActionInterruption) {
        interrupted = true;
      } else {
        if (request.closeContainer !== false && transaction.cursor() === null) {
          await closeIfActive(execution, transaction.window).catch(() => false);
        } else if (bot.currentWindow !== transaction.window) {
          emitWindowClose(transaction.window);
        }
        throw error;
      }
    }

    const synced = interrupted ? false : await transaction.sync().catch(() => false);
    const after = transaction.observe();
    const bottlesAfter = BREWING_BOTTLE_SLOTS.map((slot) => transaction.itemAt(slot));
    const ingredientAfter = transaction.itemAt(BREWING_INGREDIENT_SLOT);
    const fuelAfter = transaction.itemAt(BREWING_FUEL_SLOT);
    const brewTimeAfter = tracker.brewTime();
    const fuelChargesAfter = tracker.fuel();
    const standBefore = new Map<string, number>();
    for (const slot of before.slots) {
      if (slot.slot < 5 && slot.item !== null) {
        standBefore.set(slot.item.name, (standBefore.get(slot.item.name) ?? 0) + slot.item.count);
      }
    }
    const standAfter = new Map<string, number>();
    for (const item of [...bottlesAfter, ingredientAfter, fuelAfter]) {
      if (item !== null && item !== undefined) {
        standAfter.set(item.name, (standAfter.get(item.name) ?? 0) + item.count);
      }
    }
    const pBefore = playerTotals(before);
    const pAfter = playerTotals(after);
    const allItemNames = new Set([
      ...pBefore.keys(),
      ...pAfter.keys(),
      ...standBefore.keys(),
      ...standAfter.keys(),
    ]);
    const consumed: MinecraftActionResourceChange[] = [];
    const produced: MinecraftActionResourceChange[] = [];
    const movedItems: MinecraftActionResourceChange[] = [];
    for (const name of [...allItemNames].sort()) {
      const totalBefore = (pBefore.get(name) ?? 0) + (standBefore.get(name) ?? 0);
      const totalAfter = (pAfter.get(name) ?? 0) + (standAfter.get(name) ?? 0);
      if (totalAfter < totalBefore) {
        consumed.push(Object.freeze(change(name, totalBefore, totalAfter)));
      } else if (totalAfter > totalBefore) {
        produced.push(Object.freeze(change(name, totalBefore, totalAfter)));
      } else {
        const playerBeforeCount = pBefore.get(name) ?? 0;
        const playerAfterCount = pAfter.get(name) ?? 0;
        if (playerAfterCount !== playerBeforeCount) {
          movedItems.push(Object.freeze(change(name, playerBeforeCount, playerAfterCount)));
        }
      }
    }
    const windowEvidence = transaction.evidence(synced);
    const cursorAfter = transaction.cursor();
    if (request.closeContainer !== false && cursorAfter === null) {
      await closeIfActive(execution, transaction.window);
    } else if (bot.currentWindow !== transaction.window) {
      emitWindowClose(transaction.window);
    }
    if (!interrupted && failedStep === null && cursorAfter !== null) {
      stopAtStep(
        cursorAfter === undefined ? "cursor_unreadable" : "cursor_occupied",
        cursorAfter === undefined
          ? "the window cursor state is unreadable after brewing_stand operation"
          : cursorOccupiedMessage(bot, cursorAfter, "after the brewing_stand operation")
      );
    }
    const slotsReadable =
      bottlesAfter.every((item) => item !== undefined) &&
      ingredientAfter !== undefined &&
      fuelAfter !== undefined;
    if (!interrupted && synced && slotsReadable) {
      recordBoundContainerFact(recordFact, opened.binding, after, context);
    }
    const completed =
      !interrupted && failedStep === null && slotsReadable && cursorAfter === null;
    const stateKnown =
      !interrupted && slotsReadable && failedStep !== "brewing_transfer_unconfirmed";
    const stepNames = request.steps.map((step) => step.kind).join(", ");
    const stateText = formatBrewingState(
      bottlesAfter,
      ingredientAfter,
      fuelAfter,
      brewTimeAfter,
      fuelChargesAfter
    );
    const summaryText =
      failedStep !== null
        ? `brewing_stand stopped at ${failedStep}: ${failedMessage ?? failedStep} (steps: ${stepNames}; ${stateText})`
        : `brewing_stand steps: ${stepNames} (${stateText})`;

    return outcome({
      status: interrupted ? "unknown" : completed ? "completed" : "partial",
      sdkOutcome: interrupted ? "unknown" : "returned",
      observedOutcome: completed ? "confirmed" : stateKnown ? "not_observed" : "unknown",
      stopReason: interrupted ? (execution.abortCause() ?? "aborted") : failedStep,
      expectedEffects: Object.freeze([
        ...bottleRefs.map((ref) => expectedSlotEffect(ref, "brewing bottle slot")),
        expectedSlotEffect(ingredientRef, "brewing ingredient slot"),
        expectedSlotEffect(fuelRef, "brewing fuel slot"),
      ]),
      observedEffects: Object.freeze([
        ...bottleRefs.map((ref, index) =>
          observedSlotEffect(ref, bottlesAfter[index], execution.now())
        ),
        observedSlotEffect(ingredientRef, ingredientAfter, execution.now()),
        observedSlotEffect(fuelRef, fuelAfter, execution.now()),
        ...(brewTimeAfter !== null || fuelChargesAfter !== null
          ? [
              Object.freeze({
                kind: "world.brewing_state",
                target: `${request.position.x},${request.position.y},${request.position.z}`,
                observed: Object.freeze({
                  brewTime: brewTimeAfter,
                  fuel: fuelChargesAfter,
                }),
                source: "readback" as const,
                observedAt: execution.now(),
              }),
            ]
          : []),
      ]),
      effectsKnown: stateKnown,
      attribution: completed ? "exact_target_effect" : "unknown",
      evidenceRefs: Object.freeze([`window:${before.sessionId}:brewing_stand`]),
      window: windowEvidence,
      effectAccounting: Object.freeze({
        consumed: Object.freeze(consumed),
        produced: Object.freeze(produced),
        moved: Object.freeze(movedItems),
        transformed: Object.freeze([]),
        residual: Object.freeze(
          cursorAfter === null ? [] : [change("cursor", null, cursorAfter?.count ?? null)]
        ),
      }),
      diagnostics: Object.freeze([
        ...diagnostics,
        tracker.hasTelemetry()
          ? `brewing_stand progress telemetry was observed (fuel=${fuelChargesAfter ?? "unknown"}/20, brewTime=${brewTimeAfter ?? "unknown"}/400)`
          : "no craft_progress_bar telemetry was observed; brewing_stand slots were read directly",
      ]),
      summary: summaryText,
    });
  } finally {
    tracker.dispose();
  }
}
