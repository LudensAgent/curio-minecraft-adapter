/**
 * B10 explicit-authorized editing primitives.
 *
 * Every dig/place requires `authorization.edit === true`, an exact cell, an
 * observed before-state and a bounded action/material budget. The adapter does
 * not extend a tunnel, choose a tool or material, clear fire/liquid/monsters,
 * or continue after an unconfirmed effect.
 */

import type { MinecraftActionResult } from "../actions/types.ts";
import type { MinecraftBlockPosition, MinecraftObservationSnapshot } from "../perception/snapshot.ts";
import type { MinecraftBlockReadFact } from "../perception/blocks.ts";
import type {
  MinecraftCapabilityStatus,
  MinecraftCapabilityVec3,
  MinecraftExcavateRequest,
  MinecraftExcavateResult,
  MinecraftPlaceBlockRequest,
  MinecraftPlaceBlockResult,
  MinecraftPlaceTorchRequest,
  MinecraftPlaceTorchResult,
  MinecraftToolClass,
  MinecraftToolRequirementRequest,
  MinecraftToolRequirementResult,
} from "./types.ts";
import {
  actionIsUnknown,
  actionRef,
  assertBlockPosition,
  boundedInteger,
  capabilityResultBase,
  mapActionReceiptStatus,
  capabilityScopeCurrent,
  createCapabilityContext,
  dispatchBlocker,
  distance,
  nonEmptyString,
} from "./common.ts";
import type { MinecraftCapabilityDependencies } from "./types.ts";
import {
  AIR_BLOCKS,
  BODY_PASSABLE,
  feetOf,
  heldItemOf,
  inventoryCounts,
  isPassableBlock,
  isSupportBlock,
} from "./observe.ts";

const DIRECTIONS: Readonly<Record<string, { readonly x: number; readonly z: number }>> =
  Object.freeze({
    N: { x: 0, z: -1 },
    NE: { x: Math.SQRT1_2, z: -Math.SQRT1_2 },
    E: { x: 1, z: 0 },
    SE: { x: Math.SQRT1_2, z: Math.SQRT1_2 },
    S: { x: 0, z: 1 },
    SW: { x: -Math.SQRT1_2, z: Math.SQRT1_2 },
    W: { x: -1, z: 0 },
    NW: { x: -Math.SQRT1_2, z: -Math.SQRT1_2 },
  });

const GRAVITY_BLOCKS: ReadonlySet<string> = new Set([
  "sand",
  "red_sand",
  "gravel",
  "anvil",
  "chipped_anvil",
  "damaged_anvil",
  "concrete_powder",
  "suspicious_sand",
  "suspicious_gravel",
]);

const LIQUID_BLOCKS: ReadonlySet<string> = new Set(["water", "lava", "bubble_column"]);

const FACES: ReadonlySet<string> = new Set([
  "up",
  "down",
  "north",
  "south",
  "east",
  "west",
]);

const EYE_HEIGHT = 1.62;
const EDIT_REACH = 4.5;

function authorizationChecked(authorization: unknown): boolean {
  return (
    typeof authorization === "object" &&
    authorization !== null &&
    (authorization as { edit?: unknown }).edit === true
  );
}


function consumedOf(receipt: MinecraftActionResult, item: string): number | null {
  const change = receipt.resourceChanges.find((entry) => entry.item === item);
  if (change === undefined || change.delta === null) return null;
  return change.delta < 0 ? -change.delta : 0;
}

export async function excavate(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftExcavateRequest
): Promise<MinecraftExcavateResult> {
  const context = createCapabilityContext(deps.body, deps);
  let before: MinecraftObservationSnapshot | null = null;
  const actions: ReturnType<typeof actionRef>[] = [];
  const diagnostics: string[] = [];
  const cells: MinecraftBlockPosition[] = [];

  let stepsCleared = 0;

  function finish(
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    fields: {
      startCell: MinecraftBlockPosition | null;
      planned: number;
      lastBlock: string | null;
    },
    after: MinecraftObservationSnapshot | null
  ): MinecraftExcavateResult {
    return Object.freeze({
      ...capabilityResultBase(context, {
        status,
        stopReason,
        summary,
        beforeCaptureId: before?.captureId ?? null,
        afterCaptureId: after?.captureId ?? null,
        actions,
        diagnostics,
      }),
      direction: request.direction,
      mode: request.mode,
      startCell: fields.startCell,
      cells: Object.freeze([...cells]),
      planned: fields.planned,
      residual: Math.max(0, fields.planned - stepsCleared),
      lastBlock: fields.lastBlock,
    });
  }

  try {
    if (request.mode !== "tunnel" && request.mode !== "stairs") {
      throw new TypeError("mode must be tunnel or stairs");
    }
    const unit = DIRECTIONS[request.direction];
    if (unit === undefined) {
      throw new TypeError("direction must be a compass direction");
    }
    const length = boundedInteger(request.length, "length", 1, 16, 1);
    if (!authorizationChecked(request.authorization)) {
      return finish("rejected", "edit_authorization_required", "excavate requires authorization.edit === true", {
        startCell: null, planned: length, lastBlock: null,
      }, null);
    }
    const perStepCells = request.mode === "stairs" ? 3 : 2;
    const maxActions = boundedInteger(
      request.authorization.maxActions,
      "authorization.maxActions",
      1,
      128,
      Math.min(128, length * perStepCells)
    );
    before = deps.body.captureSnapshot();
    const start = feetOf(before);
    if (start === null) {
      return finish("blocked", "position_unreadable", "excavate needs a measured start position", {
        startCell: null, planned: length, lastBlock: null,
      }, before);
    }
    const startCell: MinecraftBlockPosition = {
      x: Math.floor(start.x),
      y: Math.floor(start.y + 0.05),
      z: Math.floor(start.z),
    };
    let lastBlock: string | null = null;

    for (let step = 1; step <= length; step += 1) {
      if (request.signal?.aborted) {
        return finish("cancelled", "aborted", "excavate was cancelled", {
          startCell, planned: length, lastBlock,
        }, deps.body.captureSnapshot());
      }
      if (!capabilityScopeCurrent(context)) {
        return finish("unknown", "scope_changed", "the environment changed during excavation", {
          startCell, planned: length, lastBlock,
        }, null);
      }
      const cell: MinecraftBlockPosition = {
        x: Math.floor(startCell.x + unit.x * step),
        y: startCell.y - (request.mode === "stairs" ? step : 0),
        z: Math.floor(startCell.z + unit.z * step),
      };
      // Clear the full walkable vertical column top-down so tunnels (2-high)
      // and descending stairs (3-high clearance) remain passable.
      const columnOffsets = request.mode === "stairs" ? [2, 1, 0] : [1, 0];
      const columnCells: readonly MinecraftBlockPosition[] = columnOffsets.map((dy) => ({
        x: cell.x,
        y: cell.y + dy,
        z: cell.z,
      }));
      const ceiling: MinecraftBlockPosition = {
        x: cell.x,
        y: cell.y + (request.mode === "stairs" ? 3 : 2),
        z: cell.z,
      };
      const support: MinecraftBlockPosition = {
        x: cell.x,
        y: cell.y - 1,
        z: cell.z,
      };
      const current = deps.body.captureSnapshot();
      const feet = feetOf(current);
      if (feet === null) {
        return finish("unknown", "position_unreadable", "the body position became unreadable", {
          startCell, planned: length, lastBlock,
        }, current);
      }
      const eye: MinecraftCapabilityVec3 = { x: feet.x, y: feet.y + EYE_HEIGHT, z: feet.z };
      const facts = deps.body.readBlocks([...columnCells, ceiling, support]).facts;
      const columnFacts = facts.slice(0, columnCells.length);
      const ceilingFact = facts[columnCells.length]!;
      const supportFact = facts[columnCells.length + 1]!;

      if (columnFacts.some((fact) => fact.status !== "observed")) {
        diagnostics.push(
          `cell evidence: column=${columnFacts.map((fact) => fact.status).join(",")}`
        );
        return finish("blocked", "cell_not_observed", "the next cell or its headroom is not currently loaded", {
          startCell, planned: length, lastBlock,
        }, current);
      }
      const footFact = columnFacts[columnFacts.length - 1]!;
      lastBlock = footFact.block;
      for (const fact of columnFacts) {
        if (fact.block !== null && LIQUID_BLOCKS.has(fact.block)) {
          return finish("blocked", "liquid_in_cell", `the next cell is ${fact.block}; excavation stops`, {
            startCell, planned: length, lastBlock: fact.block,
          }, current);
        }
        if (fact.block !== null && GRAVITY_BLOCKS.has(fact.block)) {
          return finish("blocked", "gravity_block", `the next cell is ${fact.block}; no collapse risk is taken`, {
            startCell, planned: length, lastBlock: fact.block,
          }, current);
        }
      }
      if (ceilingFact.status !== "observed") {
        return finish(
          "blocked",
          "headroom_not_observed",
          "the ceiling above the excavation is not currently loaded",
          { startCell, planned: length, lastBlock },
          current
        );
      }
      if (
        ceilingFact.block !== null &&
        (LIQUID_BLOCKS.has(ceilingFact.block) || GRAVITY_BLOCKS.has(ceilingFact.block))
      ) {
        return finish(
          "blocked",
          "headroom_blocked",
          `the ceiling above the excavation is ${ceilingFact.block}; no collapse or fluid risk is taken`,
          { startCell, planned: length, lastBlock: ceilingFact.block },
          current
        );
      }
      if (supportFact.status !== "observed") {
        return finish("blocked", "support_not_observed", "the cell below the target is not currently loaded", {
          startCell, planned: length, lastBlock,
        }, current);
      }
      if (request.mode === "stairs" && !isSupportBlock(supportFact)) {
        return finish("blocked", "support_missing", "the stairs target has no observed solid support below", {
          startCell, planned: length, lastBlock,
        }, current);
      }

      const toMine: Array<{
        readonly position: MinecraftBlockPosition;
        readonly fact: MinecraftBlockReadFact;
      }> = [];
      for (let i = 0; i < columnCells.length; i += 1) {
        const fact = columnFacts[i]!;
        if (fact.block === null || !BODY_PASSABLE.has(fact.block)) {
          toMine.push({ position: columnCells[i]!, fact });
        }
      }
      if (toMine.length === 0) {
        stepsCleared += 1;
        continue;
      }

      for (const target of toMine) {
        if (request.signal?.aborted) {
          return finish("cancelled", "aborted", "excavate was cancelled", {
            startCell, planned: length, lastBlock,
          }, deps.body.captureSnapshot());
        }
        if (cells.length >= maxActions) {
          return finish(
            "partial",
            "action_budget",
            "excavate stopped at its action budget with cells remaining",
            { startCell, planned: length, lastBlock },
            deps.body.captureSnapshot()
          );
        }
        if (
          distance(eye, {
            x: target.position.x + 0.5,
            y: target.position.y + 0.5,
            z: target.position.z + 0.5,
          }) > EDIT_REACH
        ) {
          return finish(
            "partial",
            "out_of_reach",
            `excavated ${cells.length} block(s) across ${stepsCleared}/${length} step(s); next cell (${target.position.x},${target.position.y},${target.position.z}) is outside reach — advance forward to continue`,
            { startCell, planned: length, lastBlock },
            deps.body.captureSnapshot()
          );
        }
        const blockedBeforeDig = dispatchBlocker(context, request.signal, undefined, actions.length > 0);
        if (blockedBeforeDig !== null) {
          return finish(blockedBeforeDig.status, blockedBeforeDig.stopReason, "excavate stopped before the dig dispatch", {
            startCell, planned: length, lastBlock,
          }, deps.body.captureSnapshot());
        }
        lastBlock = target.fact.block;
        const receipt = await deps.body.actions.mineCell({
          position: target.position,
          ...(target.fact.block === null ? {} : { expectedBlock: target.fact.block }),
          ...(request.tool === undefined ? {} : { tool: request.tool }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        actions.push(actionRef(receipt));
        const mapped = mapActionReceiptStatus(receipt);
        if (mapped.status !== "completed") {
          return finish(mapped.status, mapped.stopReason, `excavate stopped at step ${step}: ${mapped.stopReason}`, {
            startCell, planned: length, lastBlock,
          }, receipt.status === "unknown" ? null : deps.body.captureSnapshot());
        }
        cells.push(target.position);
      }
      stepsCleared += 1;
    }

    const last = deps.body.captureSnapshot();
    if (cells.length === 0) {
      return finish(
        "blocked",
        "cell_already_passable",
        `all ${length} requested excavation step(s) are already passable`,
        { startCell, planned: length, lastBlock },
        last
      );
    }
    const done = stepsCleared >= length;
    return finish(
      done ? "completed" : "partial",
      done ? null : "action_budget",
      done
        ? "excavate completed the requested bounded cells"
        : "excavate stopped at its action budget with cells remaining",
      { startCell, planned: length, lastBlock },
      last
    );
  } catch (error) {
    const dispatched = actions.length > 0;
    return finish(
      dispatched ? "unknown" : "rejected",
      dispatched ? "internal_error" : "invalid_input",
      error instanceof Error ? error.message : String(error),
      { startCell: null, planned: 1, lastBlock: null },
      before
    );
  }
}

export async function placeBlock(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftPlaceBlockRequest
): Promise<MinecraftPlaceBlockResult> {
  const context = createCapabilityContext(deps.body, deps);
  let before: MinecraftObservationSnapshot | null = null;
  const actions: ReturnType<typeof actionRef>[] = [];
  const diagnostics: string[] = [];

  function finish(
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    fields: {
      beforeBlock: string | null;
      placedBlock: string | null;
      consumed: number | null;
    },
    after: MinecraftObservationSnapshot | null
  ): MinecraftPlaceBlockResult {
    return Object.freeze({
      ...capabilityResultBase(context, {
        status,
        stopReason,
        summary,
        beforeCaptureId: before?.captureId ?? null,
        afterCaptureId: after?.captureId ?? null,
        actions,
        diagnostics,
      }),
      position: request.position,
      beforeBlock: fields.beforeBlock,
      placedBlock: fields.placedBlock,
      item: request.item,
      consumed: fields.consumed,
    });
  }

  try {
    assertBlockPosition(request.position, "position");
    assertBlockPosition(request.support, "support");
    const item = nonEmptyString(request.item, "item");
    if (!FACES.has(request.face)) {
      throw new TypeError("face must be up, down, north, south, east or west");
    }
    if (!authorizationChecked(request.authorization)) {
      return finish("rejected", "edit_authorization_required", "placeBlock requires authorization.edit === true", {
        beforeBlock: null, placedBlock: null, consumed: null,
      }, null);
    }
    if (request.authorization.maxActions !== undefined) {
      // One exact placement consumes one action; an explicit zero budget is invalid.
      boundedInteger(request.authorization.maxActions, "authorization.maxActions", 1, 128, 1);
    }
    before = deps.body.captureSnapshot();
    const facts = deps.body.readBlocks([request.position, request.support]).facts;
    const targetFact = facts[0];
    const supportFact = facts[1];
    if (targetFact.status !== "observed" || supportFact.status !== "observed") {
      return finish("blocked", "cell_not_observed", "the target or support cell is not currently loaded", {
        beforeBlock: targetFact.block, placedBlock: null, consumed: null,
      }, before);
    }
    if (targetFact.block !== null && !BODY_PASSABLE.has(targetFact.block)) {
      return finish("blocked", "target_occupied", `the target cell is ${targetFact.block}`, {
        beforeBlock: targetFact.block, placedBlock: null, consumed: null,
      }, before);
    }
    if (targetFact.block !== null && LIQUID_BLOCKS.has(targetFact.block)) {
      return finish("blocked", "target_liquid", "placing into liquid is not an authorized implicit bucket operation", {
        beforeBlock: targetFact.block, placedBlock: null, consumed: null,
      }, before);
    }
    if (!isSupportBlock(supportFact)) {
      return finish("blocked", "support_missing", "the reference cell is not an observed solid support", {
        beforeBlock: targetFact.block, placedBlock: null, consumed: null,
      }, before);
    }
    const feet = feetOf(before);
    if (feet !== null) {
      const feetCell = {
        x: Math.floor(feet.x),
        y: Math.floor(feet.y + 0.05),
        z: Math.floor(feet.z),
      };
      const bodyCells = [feetCell, { x: feetCell.x, y: feetCell.y + 1, z: feetCell.z }];
      if (
        bodyCells.some(
          (cell) =>
            cell.x === request.position.x &&
            cell.y === request.position.y &&
            cell.z === request.position.z
        )
      ) {
        return finish("blocked", "target_overlaps_body", "the target cell overlaps the body; no self-placement is performed", {
          beforeBlock: targetFact.block, placedBlock: null, consumed: null,
        }, before);
      }
    }
    const inventory = inventoryCounts(before);
    if (inventory === null) {
      return finish("blocked", "inventory_unreadable", "the inventory cannot confirm the material budget", {
        beforeBlock: targetFact.block, placedBlock: null, consumed: null,
      }, before);
    }
    if ((inventory.get(item) ?? 0) < 1) {
      return finish("blocked", "missing_item", `no ${item} is in the inventory; no crafting or retrieval is attempted`, {
        beforeBlock: targetFact.block, placedBlock: null, consumed: null,
      }, before);
    }

    const blockedBeforePlace = dispatchBlocker(context, request.signal, undefined, actions.length > 0);
    if (blockedBeforePlace !== null) {
      return finish(blockedBeforePlace.status, blockedBeforePlace.stopReason, "placeBlock stopped before the placement dispatch", {
        beforeBlock: targetFact.block, placedBlock: null, consumed: null,
      }, before);
    }
    const receipt = await deps.body.actions.placeCell({
      position: request.position,
      item,
      support: request.support,
      face: request.face,
      expectedPlacedBlock: item,
      ...(request.inventorySlot === undefined ? {} : { inventorySlot: request.inventorySlot }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    actions.push(actionRef(receipt));
    const after = receipt.status === "unknown" ? null : deps.body.captureSnapshot();
    const readback =
      after === null
        ? null
        : deps.body.readBlocks([request.position]).facts[0];
    const placed =
      readback !== null &&
      readback.status === "observed" &&
      readback.block === item;
    const consumed = consumedOf(receipt, item);
    if (receipt.status === "cancelled") {
      return finish("cancelled", receipt.stopReason ?? "aborted", "placeBlock was cancelled", {
        beforeBlock: targetFact.block, placedBlock: readback?.block ?? null, consumed,
      }, after);
    }
    if (actionIsUnknown(receipt)) {
      return finish("unknown", receipt.stopReason ?? "placement_unknown", "the placement effect is unknown", {
        beforeBlock: targetFact.block, placedBlock: placed ? item : null, consumed,
      }, after);
    }
    if (!placed) {
      return finish(
        receipt.status === "rejected" ? "rejected" : "partial",
        receipt.stopReason ?? "placement_not_read_back",
        "the requested block was not read back at the exact target",
        { beforeBlock: targetFact.block, placedBlock: readback?.block ?? null, consumed },
        after
      );
    }
    return finish("completed", null, "placeBlock read back the requested block at the exact target", {
      beforeBlock: targetFact.block, placedBlock: item, consumed,
    }, after);
  } catch (error) {
    const dispatched = actions.length > 0;
    return finish(
      dispatched ? "unknown" : "rejected",
      dispatched ? "internal_error" : "invalid_input",
      error instanceof Error ? error.message : String(error),
      { beforeBlock: null, placedBlock: null, consumed: null },
      before
    );
  }
}

export async function placeTorch(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftPlaceTorchRequest
): Promise<MinecraftPlaceTorchResult> {
  const context = createCapabilityContext(deps.body, deps);
  let before: MinecraftObservationSnapshot | null = null;
  const actions: ReturnType<typeof actionRef>[] = [];

  function finish(
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    fields: {
      alreadySatisfied: boolean;
      placed: boolean;
      consumed: number | null;
    },
    after: MinecraftObservationSnapshot | null
  ): MinecraftPlaceTorchResult {
    return Object.freeze({
      ...capabilityResultBase(context, {
        status,
        stopReason,
        summary,
        beforeCaptureId: before?.captureId ?? null,
        afterCaptureId: after?.captureId ?? null,
        actions,
      }),
      position: request.position,
      alreadySatisfied: fields.alreadySatisfied,
      placed: fields.placed,
      consumed: fields.consumed,
    });
  }

  try {
    assertBlockPosition(request.position, "position");
    assertBlockPosition(request.support, "support");
    if (!FACES.has(request.face)) {
      throw new TypeError("face must be up, down, north, south, east or west");
    }
    if (!authorizationChecked(request.authorization)) {
      return finish("rejected", "edit_authorization_required", "placeTorch requires authorization.edit === true", {
        alreadySatisfied: false, placed: false, consumed: null,
      }, null);
    }
    if (request.authorization.maxActions !== undefined) {
      boundedInteger(request.authorization.maxActions, "authorization.maxActions", 1, 128, 1);
    }
    before = deps.body.captureSnapshot();
    const facts = deps.body.readBlocks([request.position, request.support]).facts;
    const targetFact = facts[0];
    const supportFact = facts[1];
    if (targetFact.status !== "observed" || supportFact.status !== "observed") {
      return finish("blocked", "cell_not_observed", "the torch cell or support is not currently loaded", {
        alreadySatisfied: false, placed: false, consumed: null,
      }, before);
    }
    if (targetFact.block === "torch" || targetFact.block === "wall_torch" || targetFact.block === "soul_torch") {
      return finish("completed", "already_satisfied", "a torch is already present at the requested cell", {
        alreadySatisfied: true, placed: false, consumed: 0,
      }, before);
    }
    if (targetFact.block === null || !BODY_PASSABLE.has(targetFact.block) || LIQUID_BLOCKS.has(targetFact.block)) {
      return finish("blocked", "target_occupied", `the torch cell is ${targetFact.block ?? "unknown"}`, {
        alreadySatisfied: false, placed: false, consumed: null,
      }, before);
    }
    if (!isSupportBlock(supportFact)) {
      return finish("blocked", "support_missing", "the torch reference cell is not an observed solid support", {
        alreadySatisfied: false, placed: false, consumed: null,
      }, before);
    }
    const inventory = inventoryCounts(before);
    if (inventory === null) {
      return finish("blocked", "inventory_unreadable", "the inventory cannot confirm a torch", {
        alreadySatisfied: false, placed: false, consumed: null,
      }, before);
    }
    if ((inventory.get("torch") ?? 0) < 1) {
      return finish("blocked", "missing_item", "no torch is in the inventory; no crafting is attempted", {
        alreadySatisfied: false, placed: false, consumed: null,
      }, before);
    }
    const blockedBeforeTorch = dispatchBlocker(context, request.signal, undefined, actions.length > 0);
    if (blockedBeforeTorch !== null) {
      return finish(blockedBeforeTorch.status, blockedBeforeTorch.stopReason, "placeTorch stopped before the placement dispatch", {
        alreadySatisfied: false, placed: false, consumed: null,
      }, before);
    }
    const receipt = await deps.body.actions.placeCell({
      position: request.position,
      item: "torch",
      support: request.support,
      face: request.face,
      expectedPlacedBlock: "torch",
      ...(request.inventorySlot === undefined ? {} : { inventorySlot: request.inventorySlot }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    actions.push(actionRef(receipt));
    const after = receipt.status === "unknown" ? null : deps.body.captureSnapshot();
    const readback = after === null ? null : deps.body.readBlocks([request.position]).facts[0];
    const placed =
      readback !== null &&
      readback.status === "observed" &&
      (readback.block === "torch" || readback.block === "wall_torch");
    const consumed = consumedOf(receipt, "torch");
    if (receipt.status === "cancelled") {
      return finish("cancelled", receipt.stopReason ?? "aborted", "placeTorch was cancelled", {
        alreadySatisfied: false, placed: false, consumed,
      }, after);
    }
    if (actionIsUnknown(receipt)) {
      return finish("unknown", receipt.stopReason ?? "placement_unknown", "the torch placement effect is unknown", {
        alreadySatisfied: false, placed, consumed,
      }, after);
    }
    if (!placed) {
      return finish("partial", receipt.stopReason ?? "torch_not_read_back", "no torch was read back at the exact cell", {
        alreadySatisfied: false, placed: false, consumed,
      }, after);
    }
    return finish("completed", null, "placeTorch read back a torch at the exact cell", {
      alreadySatisfied: false, placed: true, consumed,
    }, after);
  } catch (error) {
    const dispatched = actions.length > 0;
    return finish(
      dispatched ? "unknown" : "rejected",
      dispatched ? "internal_error" : "invalid_input",
      error instanceof Error ? error.message : String(error),
      { alreadySatisfied: false, placed: false, consumed: null },
      before
    );
  }
}

/* --------------------------------------------------------- tool requirement */

const WOOD_SUFFIXES: readonly string[] = [
  "_log",
  "_wood",
  "_planks",
  "_slab",
  "_stairs",
  "_fence",
  "_fence_gate",
  "_door",
  "_trapdoor",
  "_button",
  "_pressure_plate",
  "_sign",
  "_hanging_sign",
  "_mosaic",
];

const WOOD_PREFIXES: readonly string[] = [
  "oak_",
  "spruce_",
  "birch_",
  "jungle_",
  "acacia_",
  "dark_oak_",
  "mangrove_",
  "cherry_",
  "bamboo_",
  "crimson_",
  "warped_",
];

const AXE_BLOCKS: ReadonlySet<string> = new Set([
  "bookshelf",
  "chest",
  "barrel",
  "crafting_table",
  "fletching_table",
  "cartography_table",
  "smithing_table",
  "loom",
  "lectern",
  "composter",
  "note_block",
  "jukebox",
  "beehive",
  "bee_nest",
  "melon",
  "pumpkin",
]);

const PICKAXE_BLOCKS: ReadonlySet<string> = new Set([
  "stone",
  "cobblestone",
  "deepslate",
  "cobbled_deepslate",
  "granite",
  "diorite",
  "andesite",
  "tuff",
  "calcite",
  "basalt",
  "blackstone",
  "obsidian",
  "crying_obsidian",
  "netherrack",
  "end_stone",
  "netherite_block",
  "iron_block",
  "gold_block",
  "copper_block",
  "coal_block",
  "raw_iron_block",
  "raw_copper_block",
  "raw_gold_block",
  "amethyst_block",
  "diamond_block",
  "emerald_block",
  "redstone_block",
  "lapis_block",
  "furnace",
  "blast_furnace",
  "stone_bricks",
  "bricks",
  "mossy_cobblestone",
  "smooth_stone",
  "sandstone",
  "red_sandstone",
  "quartz_block",
  "prismarine",
  "terracotta",
  "glazed_terracotta",
  "concrete",
  "iron_bars",
  "rail",
  "anvil",
  "enchanting_table",
  "brewing_stand",
  "cauldron",
  "spawner",
  "magma_block",
  "nether_bricks",
  "purpur_block",
  "amethyst_block",
]);

const SHOVEL_BLOCKS: ReadonlySet<string> = new Set([
  "dirt",
  "coarse_dirt",
  "rooted_dirt",
  "grass_block",
  "podzol",
  "mycelium",
  "farmland",
  "dirt_path",
  "sand",
  "red_sand",
  "gravel",
  "clay",
  "snow",
  "snow_block",
  "soul_sand",
  "soul_soil",
  "mud",
  "muddy_mangrove_roots",
]);

const SHEARS_BLOCKS: ReadonlySet<string> = new Set(["cobweb"]);

const DIAMOND_TIER_BLOCKS: ReadonlySet<string> = new Set([
  "obsidian",
  "crying_obsidian",
  "ancient_debris",
  "netherite_block",
]);

const IRON_TIER_BLOCKS: ReadonlySet<string> = new Set([
  "gold_block",
  "diamond_block",
  "emerald_block",
  "raw_gold_block",
]);

const STONE_TIER_BLOCKS: ReadonlySet<string> = new Set([
  "iron_block",
  "copper_block",
  "lapis_block",
  "raw_iron_block",
  "raw_copper_block",
]);

const IRON_TIER_SUFFIXES: readonly string[] = [
  "diamond_ore",
  "deepslate_diamond_ore",
  "emerald_ore",
  "deepslate_emerald_ore",
  "gold_ore",
  "deepslate_gold_ore",
  "nether_gold_ore",
  "redstone_ore",
  "deepslate_redstone_ore",
];

const STONE_TIER_SUFFIXES: readonly string[] = [
  "iron_ore",
  "deepslate_iron_ore",
  "copper_ore",
  "deepslate_copper_ore",
  "lapis_ore",
  "deepslate_lapis_ore",
];

const TIER_ORDER: Readonly<Record<string, number>> = Object.freeze({
  none: 0,
  wooden: 1,
  golden: 1,
  stone: 2,
  iron: 3,
  diamond: 4,
  netherite: 5,
});

function toolRequirementFor(block: string): {
  toolClass: MinecraftToolClass;
  minimumTier: "none" | "wooden" | "stone" | "iron" | "diamond" | "netherite";
} | null {
  if (SHEARS_BLOCKS.has(block)) return { toolClass: "shears", minimumTier: "none" };
  if (block.includes("leaves") || block.endsWith("_wool")) {
    return { toolClass: "shears", minimumTier: "none" };
  }
  const woodPrefixed =
    WOOD_PREFIXES.some((prefix) => block.startsWith(prefix)) &&
    WOOD_SUFFIXES.some((suffix) => block.endsWith(suffix));
  if (woodPrefixed || AXE_BLOCKS.has(block)) {
    return { toolClass: "axe", minimumTier: "none" };
  }
  if (SHOVEL_BLOCKS.has(block)) return { toolClass: "shovel", minimumTier: "none" };
  if (DIAMOND_TIER_BLOCKS.has(block)) {
    return { toolClass: "pickaxe", minimumTier: "diamond" };
  }
  if (IRON_TIER_BLOCKS.has(block)) {
    return { toolClass: "pickaxe", minimumTier: "iron" };
  }
  if (STONE_TIER_BLOCKS.has(block)) {
    return { toolClass: "pickaxe", minimumTier: "stone" };
  }
  if (IRON_TIER_SUFFIXES.some((suffix) => block === suffix || block.endsWith(`_${suffix}`))) {
    return { toolClass: "pickaxe", minimumTier: "iron" };
  }
  if (STONE_TIER_SUFFIXES.some((suffix) => block === suffix || block.endsWith(`_${suffix}`))) {
    return { toolClass: "pickaxe", minimumTier: "stone" };
  }
  if (block.endsWith("_ore") || block === "coal_ore" || block === "deepslate_coal_ore") {
    return { toolClass: "pickaxe", minimumTier: "wooden" };
  }
  if (
    PICKAXE_BLOCKS.has(block) ||
    block.endsWith("_stone") ||
    block.endsWith("_bricks") ||
    block.endsWith("_terracotta") ||
    block.startsWith("deepslate_") ||
    block.startsWith("quartz_")
  ) {
    return { toolClass: "pickaxe", minimumTier: "wooden" };
  }
  if (block === "sponge" || block === "wet_sponge" || block === "sculk") {
    return { toolClass: "hoe", minimumTier: "none" };
  }
  // Unclassified blocks stay unknown instead of being reported as "no tool".
  return null;
}

function heldMatches(
  heldName: string,
  required: NonNullable<ReturnType<typeof toolRequirementFor>>
): boolean {
  if (required.toolClass === "none") return true;
  const match =
    required.toolClass === "shears"
      ? heldName === "shears"
      : heldName.endsWith(`_${required.toolClass}`) || heldName === required.toolClass;
  if (!match) return false;
  if (required.minimumTier === "none") return true;
  const tierName = required.toolClass === "shears" ? "iron" : heldName.split("_")[0];
  const heldTier = TIER_ORDER[tierName] ?? 0;
  return heldTier >= (TIER_ORDER[required.minimumTier] ?? 0);
}

export function toolRequirement(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftToolRequirementRequest
): MinecraftToolRequirementResult {
  const context = createCapabilityContext(deps.body, deps);
  let before: MinecraftObservationSnapshot | null = null;
  try {
    assertBlockPosition(request.position, "position");
    before = deps.body.captureSnapshot();
    const fact: MinecraftBlockReadFact = deps.body.readBlocks([request.position]).facts[0];
    const held = heldItemOf(before);
    const required =
      fact.status === "observed" && fact.block !== null && !AIR_BLOCKS.has(fact.block)
        ? toolRequirementFor(fact.block)
        : null;
    const satisfied =
      required === null
        ? null
        : !held.known
          ? null
          : held.item === null
            ? required.toolClass === "none"
            : heldMatches(held.item.name, required);
    return Object.freeze({
      ...capabilityResultBase(context, {
        status: fact.status === "observed" ? "completed" : "blocked",
        stopReason: fact.status === "observed" ? null : `block_${fact.status}`,
        summary:
          fact.status === "observed"
            ? `tool requirement facts for ${fact.block ?? "unknown"}`
            : `the target cell is ${fact.status}; no requirement is reported`,
        beforeCaptureId: before.captureId,
        afterCaptureId: before.captureId,
        actions: [],
        ...(fact.diagnostic === undefined ? {} : { diagnostics: [fact.diagnostic] }),
      }),
      position: request.position,
      block: fact.block,
      required,
      heldItem: held.item?.name ?? null,
      heldItemKnown: held.known,
      satisfied,
    });
  } catch (error) {
    return Object.freeze({
      ...capabilityResultBase(context, {
        status: "rejected",
        stopReason: "invalid_input",
        summary: error instanceof Error ? error.message : String(error),
        beforeCaptureId: before?.captureId ?? null,
        afterCaptureId: before?.captureId ?? null,
        actions: [],
      }),
      position: request.position,
      block: null,
      required: null,
      heldItem: null,
      heldItemKnown: false,
      satisfied: null,
    });
  }
}
